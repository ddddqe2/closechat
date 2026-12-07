import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliverOnPublicBase, LocalMediaStore, MediaStorage, S3MediaStore, type MediaStore } from '../../packages/api-server/src/media/storage.ts';

import { uploadImageVariants } from '../../packages/frontend/src/image-upload.ts';
import { api, ApiError } from '../../packages/frontend/src/api.ts';

const key = 'media/2026-12/42/019adbbe-5100-7000-8000-000000000042/original.enc';
const previewKey = key.replace('original', 'preview');
const bytes = Buffer.from('encrypted bytes');
const digest = createHash('sha256').update(bytes).digest('hex');
const s3 = { endpoint: 'https://cn-nb2.rains3.com', region: 'cn-nb2', forcePathStyle: true,
  accessKeyId: 'fixture', secretAccessKey: 'fixture-only' };

test('image initialization sends both ciphertext sizes under variants', async t => {
  const sizes = { original: { size: 1200 }, preview: { size: 350 } };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: {} }, { status: 201 }));
  await api.initImage('fixture-conversation', { width: 120, height: 90, ...sizes });
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0]!.arguments as unknown as [string, RequestInit];
  assert.match(url, /\/media\/uploads\/fixture-conversation\/init$/u);
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(String(init.body)), { width: 120, height: 90, variants: sizes, multipart: true });
});

test('signed delivery swaps only the public host and bucket prefix', () => {
  const signed = 'https://cn-nb2.rains3.com/eee111111/media/2026-12/42/id/original.enc?X-Amz-Signature=abc';
  assert.equal(deliverOnPublicBase(signed, 'https://s3.geometryos.cn', 'eee111111'),
    'https://s3.geometryos.cn/media/2026-12/42/id/original.enc?X-Amz-Signature=abc');
  assert.equal(deliverOnPublicBase(signed, 'https://edge.example.com/eee111111', 'eee111111'),
    'https://edge.example.com/eee111111/media/2026-12/42/id/original.enc?X-Amz-Signature=abc');
  assert.equal(deliverOnPublicBase(signed, '', 'eee111111'), signed);
  assert.equal(deliverOnPublicBase(signed, 'https://cn-nb2.rains3.com', 'eee111111'), signed);
  assert.equal(deliverOnPublicBase(signed, 'ftp://s3.geometryos.cn', 'eee111111'), signed);
});

test('presigned PUT signs the source endpoint and delivers the custom domain', async () => {
  const store = new S3MediaStore({ ...s3, bucket: 'eee111111', baseUrl: '', accessUrl: 'https://s3.geometryos.cn' });
  const url = new URL(await store.presignPut(key, 128));
  assert.equal(url.origin, 'https://s3.geometryos.cn');
  assert.equal(url.pathname.startsWith('/eee111111/'), false);
  assert.equal(url.searchParams.get('X-Amz-Signature')?.length, 64);
  const pathStore = new S3MediaStore({ ...s3, bucket: 'eee111111', baseUrl: 'https://edge.example.com/eee111111', accessUrl: '' });
  assert.equal(new URL(await pathStore.presignPut(key, 128)).pathname.startsWith('/eee111111/media/'), true);
});

test('multipart uploads run in parallel and retry only the failed slice', async t => {
  const calls: Array<[string, string]> = [];
  let inFlight = 0;
  let peak = 0;
  const origin = 'https://s3.invalid';
  t.mock.method(api, 'putImageBytes', async (url: string, body: Blob) => {
    peak = Math.max(peak, ++inFlight);
    try {
      calls.push([url, await body.text()]);
      if (url.endsWith('/part-2') && calls.filter(([value]) => value === url).length === 1) {
        throw new ApiError('image_upload_failed', 503, 'fixture retry');
      }
    } finally { inFlight--; }
  });
  await uploadImageVariants({ media_id: 'fixture', key: '', key_prefix: '', mode: 's3', uploads: {
    original: { size: 5, parts: [{ number: 1, size: 3, url: origin + '/part-1' }, { number: 2, size: 2, url: origin + '/part-2' }] },
    preview: { size: 1, url: origin + '/preview' },
  } }, { original: new Blob(['abcde']), preview: new Blob(['p']) });
  assert.equal(peak, 3);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/part-1')), [[origin + '/part-1', 'abc']]);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/part-2')), [[origin + '/part-2', 'de'], [origin + '/part-2', 'de']]);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/preview')), [[origin + '/preview', 'p']]);
});

function remote(id: string) {
  const objects = new Map<string, Buffer>();
  const control = { unavailable: false, failPreview: false, reads: 0, writes: 0 };
  const store: MediaStore = {
    id,
    async probe() { if (control.unavailable) throw new Error('offline'); },
    async put(objectKey, body) {
      control.writes++;
      if (control.unavailable || (control.failPreview && objectKey === previewKey)) throw new Error('offline');
      objects.set(objectKey, body);
    },
    async get(objectKey) { control.reads++; return objects.get(objectKey) ?? null; },
    async delete(objectKey) { objects.delete(objectKey); },
  };
  return { store, control, objects };
}

test('only capable clients get multipart tickets and an incomplete plan aborts its sessions', async () => {
  const bucket = remote('fixture-s3').store;
  const calls: string[] = [];
  let failPreview = false;
  bucket.presignPut = async objectKey => {
    calls.push('put:' + objectKey);
    if (failPreview && objectKey === previewKey) throw new Error('fixture signing failure');
    return 'https://s3.invalid/single';
  };
  bucket.startMultipart = async objectKey => {
    calls.push('start:' + objectKey);
    return { uploadId: 'fixture-upload', parts: [] };
  };
  bucket.abortMultipart = async (objectKey, uploadId) => { calls.push('abort:' + objectKey + ':' + uploadId); };
  const storage = new MediaStorage(new LocalMediaStore(tmpdir()), bucket);
  const threshold = 8 * 1024 * 1024;
  await storage.planUpload([key], [threshold + 1]);
  await storage.planUpload([key], [threshold], true);
  failPreview = true;
  const fallback = await storage.planUpload([key, previewKey], [threshold + 1, 123], true);
  assert.equal(fallback.local, true);
  assert.deepEqual(calls, ['put:' + key, 'put:' + key, 'start:' + key, 'put:' + previewKey, 'abort:' + key + ':fixture-upload']);
});

test('media keeps old positions after adding a bucket, rotating it and falling back on write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'closechat-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = new LocalMediaStore(root);
  const a = remote('bucket-a');
  const b = remote('bucket-b');
  assert.equal(await new MediaStorage(local).put([{ key, bytes }]), 'local');
  const first = new MediaStorage(local, a.store);
  await first.start();
  t.after(() => first.close());
  assert.equal(await first.put([{ key: previewKey, bytes }]), a.store.id);
  const rotated = new MediaStorage(local, b.store, [a.store]);
  await rotated.start();
  t.after(() => rotated.close());
  assert.deepEqual(await rotated.get('local', key, bytes.length, digest), bytes);
  assert.deepEqual(await rotated.get(a.store.id, previewKey, bytes.length, digest), bytes);
  assert.equal(b.control.reads, 0);
  await assert.rejects(rotated.discard(a.store.id, [previewKey]), /read_only/);
  b.control.failPreview = true;
  const other = key.replace('000042', '000043');
  const partial = [{ key: other, bytes }, { key: previewKey, bytes }];
  assert.equal(await rotated.put(partial), 'local');
  assert.equal(b.objects.has(other), false);
  assert.deepEqual(await rotated.get('local', other, bytes.length, digest), bytes);
});

test('read-through verifies exact size and digest; local paths reject traversal and overwrites', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'closechat-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = new LocalMediaStore(root);
  const bucket = remote('bucket');
  const storage = new MediaStorage(local, bucket.store);
  await assert.rejects(local.put('../private.enc', bytes), /invalid_media_key/);
  await local.put(key, bytes);
  await assert.rejects(local.put(key, Buffer.from('overwrite')), { code: 'EEXIST' });
  await assert.rejects(local.get(key, 1), /media_size_mismatch/);
  assert.deepEqual(await storage.get(bucket.store.id, key, bytes.length, digest), bytes);
  await assert.rejects(storage.get('local', key, bytes.length, '0'.repeat(64)), /unavailable/);
  await local.delete(key);
  assert.equal(await storage.get('local', key, bytes.length, digest), null);
});
