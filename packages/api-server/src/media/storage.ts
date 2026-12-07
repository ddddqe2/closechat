/*
 * Stores immutable encrypted media under portable keys and keeps physical locations opaque.
 * The router selects a backend for new writes while historical reads resolve the recorded
 * backend independently of write health. Callers publish metadata only after all writes succeed.
 */
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mediaDataRoot } from '../local-paths.ts';
import { log } from '../log.ts';

export interface MediaStore {
  readonly id: string;
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string, limit: number): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  probe(): Promise<void | 'restricted'>;
  presignPut?(key: string, size: number): Promise<string>;
}

export interface UploadTarget { key: string; url: string | null; }
export interface UploadPlan { backendId: string; local: boolean; targets: UploadTarget[] }

export interface MediaBlob {
  key: string;
  bytes: Buffer;
}

const validKey = /^(?:media|avatar|export)\/[0-9]{4}-(?:0[1-9]|1[0-2])\/[a-f0-9]{2}\/[a-f0-9-]{36}\/[a-z0-9_]+\.enc$/;
const cloudTimeout = 8_000;
const retryAfter = 30_000;
const failureThreshold = 3;
const s3DefaultEndpoint = 'https://cn-nb2.rains3.com';
const s3DefaultRegion = 'cn-nb2';
const uploadTtlSeconds = 900;

function objectKey(key: string): string {
  if (!validKey.test(key)) throw new Error('invalid_media_key');
  return key;
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export class LocalMediaStore implements MediaStore {
  readonly id = 'local';

  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async probe(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    const segments = objectKey(key).split('/');
    const filename = segments.pop()!;
    const directory = resolve(this.root, ...segments);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = resolve(directory, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
      await link(temporary, resolve(directory, filename));
    } finally {
      await unlink(temporary).catch(error => { if (!missingFile(error)) log('media', '本地暂存文件清理失败'); });
    }
  }

  async get(key: string, limit: number): Promise<Buffer | null> {
    try {
      const file = await open(resolve(this.root, ...objectKey(key).split('/')), 'r');
      try {
        const { size, mode } = await file.stat();
        if (size > limit || (mode & 0o170000) !== 0o100000) throw new Error('media_size_mismatch');
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
          if (!bytesRead) throw new Error('media_size_mismatch');
          offset += bytesRead;
        }
        return bytes;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (missingFile(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(resolve(this.root, ...objectKey(key).split('/')));
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
  }
}

interface S3Location {
  endpoint: string;
  baseUrl: string;
  accessUrl: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}

function safeHttpUrl(value: string, allowPath: boolean): string | null {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (!allowPath && url.pathname !== '/') return null;
    return url.origin + (allowPath ? url.pathname.replace(/\/+$/, '') : '');
  } catch {
    return null;
  }
}

/**
 * SigV4 签名绑定源站主机与 /桶名/键。浏览器可以走绑定桶的自定义域名，
 * 但边缘回源会把主机换回源站并补回桶前缀，因此交付时只换主机、去掉桶前缀，
 * 查询串里的签名参数必须原样保留。见 docs/media/storage.md 的签名与交付说明。
 */
export function deliverOnPublicBase(signedUrl: string, base: string, bucket: string): string {
  if (!base) return signedUrl;
  let signed: URL;
  let target: URL;
  try { signed = new URL(signedUrl); target = new URL(base); } catch { return signedUrl; }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return signedUrl;
  const basePath = target.pathname.replace(/\/+$/, '');
  if (target.origin === signed.origin && !basePath) return signedUrl;
  const prefix = '/' + bucket + '/';
  const rest = signed.pathname.startsWith(prefix) ? signed.pathname.slice(bucket.length + 1) : signed.pathname;
  return target.origin + basePath + rest + signed.search;
}

function s3Location(input: Record<string, unknown>): S3Location {
  const { endpoint, bucket, region, forcePathStyle, accessKeyId, secretAccessKey } = input;
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl : '';
  const accessUrl = typeof input.accessUrl === 'string' ? input.accessUrl : '';
  if (typeof endpoint !== 'string'
    || typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
    || typeof region !== 'string' || !/^[a-z0-9-]{1,63}$/.test(region) || typeof forcePathStyle !== 'boolean'
    || typeof accessKeyId !== 'string' || !accessKeyId || typeof secretAccessKey !== 'string' || !secretAccessKey) {
    throw new Error('invalid_s3_configuration');
  }
  const endpointUrl = safeHttpUrl(endpoint, false);
  if (!endpointUrl) throw new Error('invalid_s3_endpoint');
  const publicBase = accessUrl.trim() || baseUrl.trim();
  const delivered = publicBase ? safeHttpUrl(publicBase, true) : '';
  if (publicBase && !delivered) throw new Error('invalid_s3_public_base');
  return { endpoint: endpointUrl, baseUrl: baseUrl.trim(), accessUrl: delivered ?? '', bucket, region, forcePathStyle, accessKeyId, secretAccessKey };
}

export class S3MediaStore implements MediaStore {
  readonly id: string;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBase: string;

  constructor(location: S3Location) {
    const parsed = s3Location({ ...location });
    this.id = 's3-' + createHash('sha256').update(parsed.endpoint + '/' + parsed.bucket).digest('hex');
    this.bucket = parsed.bucket;
    this.publicBase = parsed.accessUrl || parsed.baseUrl;
    this.client = new S3Client({
      endpoint: parsed.endpoint, region: parsed.region, forcePathStyle: parsed.forcePathStyle,
      credentials: { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey }, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async presignPut(key: string, size: number): Promise<string> {
    const signed = await getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucket, Key: objectKey(key), ContentLength: size, ContentType: 'application/octet-stream',
    }), { expiresIn: uploadTtlSeconds, signableHeaders: new Set(['content-length']) });
    return deliverOnPublicBase(signed, this.publicBase, this.bucket);
  }

  async probe(): Promise<void | 'restricted'> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(3_000) });
    } catch (error) {
      // AWS may require ListBucket for HeadBucket even when all object actions are granted.
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 403) return 'restricted';
      throw error;
    }
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: objectKey(key), Body: bytes, ContentLength: bytes.length,
      ContentType: 'application/octet-stream', IfNoneMatch: '*',
    }), { abortSignal: AbortSignal.timeout(cloudTimeout) });
  }

  async get(key: string, limit: number): Promise<Buffer | null> {
    const timeout = AbortSignal.timeout(cloudTimeout);
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: objectKey(key) }), { abortSignal: timeout });
      const body = result.Body as Readable | undefined;
      if (!body) throw new Error('missing_s3_body');
      const abort = () => body.destroy(new Error('media_read_timeout'));
      timeout.addEventListener('abort', abort, { once: true });
      try {
        if (timeout.aborted) abort();
        if ((result.ContentLength ?? 0) > limit) throw new Error('media_size_mismatch');
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of body) {
          const bytes = Buffer.from(chunk as Uint8Array);
          length += bytes.length;
          if (length > limit) throw new Error('media_size_mismatch');
          chunks.push(bytes);
        }
        return Buffer.concat(chunks, length);
      } finally {
        timeout.removeEventListener('abort', abort);
        body.destroy();
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === 'NoSuchKey') return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey(key) }), { abortSignal: AbortSignal.timeout(cloudTimeout) });
  }
}

async function writeBundle(store: MediaStore, blobs: readonly MediaBlob[]): Promise<void> {
  const written: string[] = [];
  try {
    for (const blob of blobs) {
      await store.put(blob.key, blob.bytes);
      written.push(blob.key);
    }
  } catch (error) {
    await Promise.allSettled(written.map(key => store.delete(key)));
    throw error;
  }
}

export class MediaStorage {
  private readonly locations = new Map<string, MediaStore>();
  private failures = 0;
  private resumeAt = 0;
  private recovery?: Promise<void>;
  private probeTimer?: NodeJS.Timeout;
  private needsWriteConfirmation = false;

  private readonly local: MediaStore;
  private readonly primary: MediaStore | undefined;

  constructor(local: MediaStore, primary?: MediaStore, historical: readonly MediaStore[] = []) {
    this.local = local;
    this.primary = primary;
    for (const store of [...historical, local, ...(primary ? [primary] : [])]) this.locations.set(store.id, store);
  }

  async start(): Promise<void> {
    try {
      await this.local.probe();
      if (!this.primary) log('media', '新图片写入本地存储');
    } catch {
      log('media', '本地媒体目录不可用');
    }
    if (this.primary) {
      await this.probePrimary();
      this.probeTimer = setInterval(() => { void this.recoverPrimary(); }, retryAfter).unref();
    }
  }

  async close(): Promise<void> {
    clearInterval(this.probeTimer);
    await this.recovery;
  }

  private async recoverPrimary(): Promise<void> {
    if (!this.primary || !this.resumeAt || Date.now() < this.resumeAt) return;
    this.recovery ??= this.probePrimary().finally(() => { delete this.recovery; });
    await this.recovery;
  }

  private async probePrimary(): Promise<void> {
    try {
      const result = await this.primary!.probe();
      this.resumeAt = 0;
      this.failures = 0;
      this.needsWriteConfirmation = result === 'restricted';
      log('media', this.needsWriteConfirmation ? 'S3 桶探测权限受限，等待首笔对象写入确认' : 'S3 桶探测通过，新图片优先写入 S3');
    } catch {
      this.resumeAt = Date.now() + retryAfter;
      log('media', 'S3 桶探测失败，新图片暂写本地');
    }
  }

  async put(blobs: readonly MediaBlob[]): Promise<string> {
    await this.recoverPrimary();
    if (this.primary && !this.resumeAt) {
      try {
        await writeBundle(this.primary, blobs);
        this.failures = 0;
        if (this.needsWriteConfirmation) {
          this.needsWriteConfirmation = false;
          log('media', 'S3 对象写入已确认');
        }
        return this.primary.id;
      } catch {
        if (++this.failures >= failureThreshold && !this.resumeAt) {
          this.resumeAt = Date.now() + retryAfter;
          log('media', 'S3 连续写入失败，新图片暂写本地');
        }
      }
    }
    await writeBundle(this.local, blobs);
    return this.local.id;
  }

  async planUpload(keys: readonly string[], sizes: readonly number[]): Promise<UploadPlan> {
    await this.recoverPrimary();
    if (this.primary && !this.resumeAt && this.primary.presignPut) {
      try {
        const targets: UploadTarget[] = [];
        for (const [index, key] of keys.entries()) {
          targets.push({ key, url: await this.primary.presignPut(key, sizes[index]!) });
        }
        return { backendId: this.primary.id, local: false, targets };
      } catch {
        if (++this.failures >= failureThreshold && !this.resumeAt) {
          this.resumeAt = Date.now() + retryAfter;
          log('media', 'S3 连续签名失败，新图片暂写本地');
        }
      }
    }
    return { backendId: this.local.id, local: true, targets: keys.map(key => ({ key, url: null })) };
  }

  isLocal(backendId: string): boolean {
    return backendId === this.local.id;
  }

  async writeLocal(key: string, bytes: Buffer): Promise<void> {
    await this.local.put(key, bytes);
  }

  async get(backendId: string, key: string, size: number, sha256: string): Promise<Buffer | null> {
    const authoritative = this.locations.get(backendId);
    const verify = (bytes: Buffer) => bytes.length === size && createHash('sha256').update(bytes).digest('hex') === sha256;
    let unavailable = !authoritative;
    if (authoritative) {
      try {
        const direct = await authoritative.get(key, size);
        if (direct && verify(direct)) return direct;
        if (direct) unavailable = true;
      } catch {
        unavailable = true;
      }
    }
    for (const store of this.locations.values()) {
      if (store === authoritative) continue;
      try {
        const bytes = await store.get(key, size);
        if (bytes && verify(bytes)) return bytes;
        if (bytes) unavailable = true;
      } catch {
        unavailable = true;
      }
    }
    if (unavailable) throw new Error('media_backend_unavailable');
    return null;
  }

  async discard(backendId: string, keys: readonly string[]): Promise<void> {
    const store = backendId === this.local.id ? this.local : backendId === this.primary?.id ? this.primary : undefined;
    if (!store) throw new Error('media_backend_is_read_only');
    await Promise.all(keys.map(key => store.delete(key)));
  }
}

export function createMediaStorage(env: NodeJS.ProcessEnv): MediaStorage {
  const local = new LocalMediaStore(mediaDataRoot(env.CLOSECHAT_DATA_ROOT));
  const bucket = env.CLOSECHAT_S3_BUCKET?.trim();
  const accessKeyId = env.CLOSECHAT_S3_ACCESS_KEY?.trim();
  const secretAccessKey = env.CLOSECHAT_S3_SECRET_KEY?.trim();
  const style = env.CLOSECHAT_S3_FORCE_PATH_STYLE?.trim() || '1';
  const historical: MediaStore[] = [];
  let primary: MediaStore | undefined;
  if (bucket || accessKeyId || secretAccessKey) {
    try {
      if (style !== '0' && style !== '1') throw new Error('invalid_s3_path_style');
      primary = new S3MediaStore(s3Location({
        endpoint: env.CLOSECHAT_S3_ENDPOINT?.trim() || s3DefaultEndpoint,
        baseUrl: env.CLOSECHAT_S3_BASE_URL?.trim() || '',
        accessUrl: env.CLOSECHAT_S3_ACCESS_URL?.trim() || '',
        region: env.CLOSECHAT_S3_REGION?.trim() || s3DefaultRegion,
        forcePathStyle: style === '1', bucket, accessKeyId, secretAccessKey,
      }));
    } catch {
      log('media', 'S3 配置无效，请核对端点、桶、区域与凭据');
    }
  }
  if (env.CLOSECHAT_S3_READ_BACKENDS?.trim()) {
    try {
      const entries: unknown = JSON.parse(env.CLOSECHAT_S3_READ_BACKENDS);
      if (!Array.isArray(entries) || entries.length > 8) throw new Error('invalid_s3_read_backends');
      historical.push(...entries.map(entry => new S3MediaStore(s3Location(entry))));
    } catch {
      log('media', '历史 S3 配置无效，请核对 CLOSECHAT_S3_READ_BACKENDS');
    }
  }
  return new MediaStorage(local, primary, historical);
}
