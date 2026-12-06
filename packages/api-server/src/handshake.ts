/*
 * Device key agreement. A pinned RSA anchor authenticates the DH exchange so the
 * device and this server derive the same auth_key, which never travels the wire.
 * Nonces and a short-lived pending record stop replay; the group is OpenSSL modp14.
 */
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  constants, getDiffieHellman, privateDecrypt, randomBytes, randomInt, timingSafeEqual,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';

const PENDING_TTL_MS = 120_000;
const NEW_NONCE_BYTES = 32;
const DH_BYTES = 256;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const DH_PRIME = getDiffieHellman('modp14').getPrime();
const DH_GENERATOR = 2n;
const P = BigInt('0x' + DH_PRIME.toString('hex'));

export type HandshakeError =
  | 'unknown_handshake' | 'expired' | 'fingerprint_mismatch' | 'nonce_mismatch'
  | 'bad_factorization' | 'bad_key' | 'not_authorized' | 'already_completed';

export class HandshakeFailure extends Error {
  readonly code: HandshakeError;
  constructor(code: HandshakeError) {
    super(code);
    this.name = 'HandshakeFailure';
    this.code = code;
  }
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

const SMALL_PRIMES = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];

export function isProbablePrime(value: bigint): boolean {
  if (value < 2n) return false;
  for (const small of SMALL_PRIMES) {
    if (value === small) return true;
    if (value % small === 0n) return false;
  }
  let d = value - 1n;
  let shift = 0;
  while ((d & 1n) === 0n) { d >>= 1n; shift += 1; }
  for (const base of SMALL_PRIMES) {
    let x = modPow(base, d, value);
    if (x === 1n || x === value - 1n) continue;
    let witnessed = false;
    for (let step = 1; step < shift; step++) {
      x = (x * x) % value;
      if (x === value - 1n) { witnessed = true; break; }
    }
    if (!witnessed) return false;
  }
  return true;
}

export function generateComposite(): { pq: bigint; p: bigint; q: bigint } {
  const nextPrime = (): bigint => {
    for (;;) {
      const candidate = (1n << 30n) | BigInt(randomInt(1, 2 ** 30));
      if (isProbablePrime(candidate)) return candidate;
    }
  };
  const p = nextPrime();
  let q = nextPrime();
  while (q === p) q = nextPrime();
  return { pq: p * q, p, q };
}

function gcmSeal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function gcmOpen(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length <= IV_BYTES + TAG_BYTES) throw new HandshakeFailure('bad_key');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

export interface DeviceKeyStorePort {
  /** Seals and persists the agreed auth_key for this device; replaces any prior key. */
  saveDeviceKey(input: { accountId: string; deviceId: string; authKey: Buffer }): Promise<{ authKeyId: string }>;
}

interface PendingHandshake {
  clientNonce: Buffer;
  serverNonce: Buffer;
  composite: bigint;
  salt: Buffer;
  accountId: string;
  deviceId: string;
  createdAt: number;
  privateA: bigint | null;
  tempKey: Buffer | null;
}

export interface ServerKeyMaterial {
  publicKeyPem: string;
  /** SPKI DER as base64: the client imports this at runtime instead of pinning a build. */
  publicKeyDerBase64: string;
  privateKey: KeyObject;
  fingerprint: Buffer;
}

export function loadServerKeys(privateKeyPem: string): ServerKeyMaterial {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('Server key must be RSA');
  const details = privateKey.asymmetricKeyDetails;
  if (!details || (details.modulusLength ?? 0) < 2048) throw new Error('Server RSA key must be at least 2048 bits');
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeyDerBase64: der.toString('base64'),
    privateKey,
    fingerprint: createHash('sha256').update(der).digest().subarray(0, 4),
  };
}

export class DeviceHandshake {
  private readonly pending = new Map<string, PendingHandshake>();
  private readonly keys: ServerKeyMaterial;
  private readonly store: DeviceKeyStorePort;
  private readonly now: () => number;

  constructor(keys: ServerKeyMaterial, store: DeviceKeyStorePort, now: () => number = Date.now) {
    this.keys = keys;
    this.store = store;
    this.now = now;
  }

  fingerprintHex(): string {
    return this.keys.fingerprint.toString('hex');
  }

  publicKeyPem(): string {
    return this.keys.publicKeyPem;
  }

  publicKeyDer(): string {
    return this.keys.publicKeyDerBase64;
  }

  start(input: { clientNonce: string; accountId: string; deviceId: string }) {
    if (!/^[a-f0-9]{32}$/.test(input.clientNonce)) throw new HandshakeFailure('nonce_mismatch');
    const clientNonce = Buffer.from(input.clientNonce, 'hex');
    if (clientNonce.length !== 16) throw new HandshakeFailure('nonce_mismatch');
    this.sweep();
    if (this.pending.size >= 512) throw new HandshakeFailure('not_authorized');
    const { pq } = generateComposite();
    const serverNonce = randomBytes(16);
    const salt = randomBytes(8);
    this.pending.set(serverNonce.toString('hex'), {
      clientNonce, serverNonce, composite: pq, salt,
      accountId: input.accountId, deviceId: input.deviceId,
      createdAt: this.now(), privateA: null, tempKey: null,
    });
    return {
      pq: pq.toString(16), serverNonce: serverNonce.toString('hex'),
      salt: salt.toString('hex'), fingerprint: this.fingerprintHex(),
      expiresIn: PENDING_TTL_MS / 1000,
    };
  }

  requestDh(input: { serverNonce: string; encryptedParams: string; owner?: { accountId: string; deviceId: string } }) {
    const entry = this.require(input.serverNonce, input.owner);
    // Binary layout keeps the RSA-OAEP payload far below the 190-byte ceiling of a 2048-bit key.
    let raw: Buffer;
    try {
      raw = privateDecrypt(
        { key: this.keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(input.encryptedParams, 'base64'),
      );
    } catch {
      throw new HandshakeFailure('bad_key');
    }
    if (raw.length !== 16 + 16 + 4 + 4 + NEW_NONCE_BYTES) throw new HandshakeFailure('bad_key');
    const clientNonce = raw.subarray(0, 16);
    const serverNonce = raw.subarray(16, 32);
    if (!timingSafeEqual(clientNonce, entry.clientNonce)) throw new HandshakeFailure('nonce_mismatch');
    if (!timingSafeEqual(serverNonce, entry.serverNonce)) throw new HandshakeFailure('nonce_mismatch');
    const p = BigInt(raw.readUInt32BE(32));
    const q = BigInt(raw.readUInt32BE(36));
    if (p * q !== entry.composite || p === q || !isProbablePrime(p) || !isProbablePrime(q)) {
      throw new HandshakeFailure('bad_factorization');
    }
    const newNonce = raw.subarray(40);

    const privateA = BigInt('0x' + randomBytes(32).toString('hex')) % (P - 3n) + 2n;
    entry.privateA = privateA;
    entry.tempKey = createHash('sha256').update(newNonce).update(entry.serverNonce).digest();
    const gA = modPow(DH_GENERATOR, privateA, P).toString(16).padStart(DH_BYTES * 2, '0');
    return {
      g: Number(DH_GENERATOR), dhPrime: DH_PRIME.toString('hex'), gA,
      salt: entry.salt.toString('hex'), sealed: gcmSeal(entry.tempKey, Buffer.from(gA, 'hex')).toString('base64'),
    };
  }

  async complete(input: { serverNonce: string; encryptedGB: string; owner?: { accountId: string; deviceId: string } }) {
    const entry = this.require(input.serverNonce, input.owner);
    if (!entry.privateA || !entry.tempKey) throw new HandshakeFailure('unknown_handshake');
    let gB: bigint;
    try {
      const sealed = Buffer.from(input.encryptedGB, 'base64');
      gB = BigInt('0x' + gcmOpen(entry.tempKey, sealed).toString('hex'));
    } catch (error) {
      if (error instanceof HandshakeFailure) throw error;
      throw new HandshakeFailure('bad_key');
    }
    if (gB <= 1n || gB >= P - 1n) throw new HandshakeFailure('bad_key');
    const shared = modPow(gB, entry.privateA, P);
    const authKey = Buffer.from(shared.toString(16).padStart(DH_BYTES * 2, '0'), 'hex');
    this.pending.delete(input.serverNonce);
    const saved = await this.store.saveDeviceKey({
      accountId: entry.accountId, deviceId: entry.deviceId, authKey,
    });
    const expectedId = createHash('sha256').update(authKey).digest().subarray(0, 8).toString('hex');
    if (!timingSafeEqual(Buffer.from(saved.authKeyId, 'hex'), Buffer.from(expectedId, 'hex'))) {
      throw new HandshakeFailure('bad_key');
    }
    return { authKeyId: expectedId };
  }

  private require(serverNonce: string, owner?: { accountId: string; deviceId: string }): PendingHandshake {
    const entry = this.pending.get(serverNonce);
    if (!entry || (owner && (owner.accountId !== entry.accountId || owner.deviceId !== entry.deviceId))) {
      throw new HandshakeFailure('unknown_handshake');
    }
    if (this.now() - entry.createdAt > PENDING_TTL_MS) {
      this.pending.delete(serverNonce);
      throw new HandshakeFailure('expired');
    }
    return entry;
  }

  private sweep(): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [key, entry] of this.pending) if (entry.createdAt < cutoff) this.pending.delete(key);
  }
}
