/*
 * Implements AES-256-IGE and the MTProto 2.0 message envelope used for device traffic.
 * IGE is composed over the platform AES primitive; every packet authenticates the
 * plaintext with a keyed msg_key, so a wrong key or a modified byte fails closed.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const BLOCK = 16;
const MSG_KEY_BYTES = 16;
const AUTH_KEY_ID_BYTES = 8;

export type Direction = 'client-to-server' | 'server-to-client';

export class CryptoError extends Error {
  readonly code: 'bad_length' | 'bad_msg_key' | 'bad_padding' | 'bad_structure';
  constructor(code: CryptoError['code'], message: string) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

function assertKey(authKey: Buffer): void {
  if (authKey.length !== 256) throw new CryptoError('bad_length', 'auth_key must be 256 bytes');
}

function aesEcb(key: Buffer, block: Buffer, encrypt: boolean): Buffer {
  const cipher = encrypt ? createCipheriv('aes-256-ecb', key, null) : createDecipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

/** IGE encryption: c_i = E(p_i xor c_{i-1}) xor p_{i-1}, seeded by the two IV halves. */
export function igeEncrypt(key: Buffer, iv: Buffer, plaintext: Buffer): Buffer {
  if (iv.length !== 32) throw new CryptoError('bad_length', 'IGE IV must be 32 bytes');
  if (plaintext.length === 0 || plaintext.length % BLOCK !== 0) {
    throw new CryptoError('bad_length', 'IGE plaintext must be a non-empty multiple of 16 bytes');
  }
  let prevCipher = iv.subarray(0, BLOCK);
  let prevPlain = iv.subarray(BLOCK, 32);
  const out = Buffer.alloc(plaintext.length);
  for (let offset = 0; offset < plaintext.length; offset += BLOCK) {
    const plain = plaintext.subarray(offset, offset + BLOCK);
    const mixed = Buffer.alloc(BLOCK);
    for (let index = 0; index < BLOCK; index++) mixed[index] = plain[index]! ^ prevCipher[index]!;
    const encrypted = aesEcb(key, mixed, true);
    const cipherBlock = Buffer.alloc(BLOCK);
    for (let index = 0; index < BLOCK; index++) cipherBlock[index] = encrypted[index]! ^ prevPlain[index]!;
    cipherBlock.copy(out, offset);
    prevCipher = cipherBlock;
    prevPlain = plain;
  }
  return out;
}

/** IGE decryption: p_i = D(c_i xor p_{i-1}) xor c_{i-1}, with the same seeding. */
export function igeDecrypt(key: Buffer, iv: Buffer, ciphertext: Buffer): Buffer {
  if (iv.length !== 32) throw new CryptoError('bad_length', 'IGE IV must be 32 bytes');
  if (ciphertext.length === 0 || ciphertext.length % BLOCK !== 0) {
    throw new CryptoError('bad_length', 'IGE ciphertext must be a non-empty multiple of 16 bytes');
  }
  let prevCipher = iv.subarray(0, BLOCK);
  let prevPlain = iv.subarray(BLOCK, 32);
  const out = Buffer.alloc(ciphertext.length);
  for (let offset = 0; offset < ciphertext.length; offset += BLOCK) {
    const cipherBlock = ciphertext.subarray(offset, offset + BLOCK);
    const mixed = Buffer.alloc(BLOCK);
    for (let index = 0; index < BLOCK; index++) mixed[index] = cipherBlock[index]! ^ prevPlain[index]!;
    const decrypted = aesEcb(key, mixed, false);
    const plain = Buffer.alloc(BLOCK);
    for (let index = 0; index < BLOCK; index++) plain[index] = decrypted[index]! ^ prevCipher[index]!;
    plain.copy(out, offset);
    prevCipher = cipherBlock;
    prevPlain = plain;
  }
  return out;
}

export function authKeyId(authKey: Buffer): Buffer {
  assertKey(authKey);
  return createHash('sha256').update(authKey).digest().subarray(0, AUTH_KEY_ID_BYTES);
}

function deriveMessageKeys(authKey: Buffer, plaintext: Buffer, direction: Direction) {
  const slice = direction === 'client-to-server'
    ? authKey.subarray(88, 120)
    : authKey.subarray(96, 128);
  const msgKey = createHash('sha256').update(slice).update(plaintext).digest().subarray(8, 8 + MSG_KEY_BYTES);
  const shaA = createHash('sha256').update(msgKey).update(authKey.subarray(0, 36)).digest();
  const shaB = createHash('sha256').update(authKey.subarray(40, 76)).update(msgKey).digest();
  const aesKey = Buffer.concat([shaA.subarray(0, 8), shaB.subarray(8, 24), shaA.subarray(24, 32)]);
  const aesIv = Buffer.concat([shaB.subarray(0, 8), shaA.subarray(8, 24), shaB.subarray(24, 32)]);
  return { msgKey, aesKey, aesIv };
}

/** Serialized wire form: auth_key_id(8) | msg_key(16) | AES-256-IGE ciphertext. */
export function sealMessage(authKey: Buffer, plaintext: Buffer, direction: Direction): Buffer {
  assertKey(authKey);
  if (plaintext.length % BLOCK !== 0) throw new CryptoError('bad_length', 'plaintext must be block aligned');
  const { msgKey, aesKey, aesIv } = deriveMessageKeys(authKey, plaintext, direction);
  return Buffer.concat([authKeyId(authKey), msgKey, igeEncrypt(aesKey, aesIv, plaintext)]);
}

export function openMessage(authKey: Buffer, packet: Buffer, direction: Direction): Buffer {
  assertKey(authKey);
  const header = AUTH_KEY_ID_BYTES + MSG_KEY_BYTES;
  if (packet.length <= header || (packet.length - header) % BLOCK !== 0) {
    throw new CryptoError('bad_length', 'packet length is not a valid sealed message');
  }
  const expected = authKeyId(authKey);
  const received = packet.subarray(0, AUTH_KEY_ID_BYTES);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new CryptoError('bad_structure', 'auth_key_id does not match the device key');
  }
  const msgKey = packet.subarray(AUTH_KEY_ID_BYTES, header);
  const ciphertext = packet.subarray(header);
  const shaA = createHash('sha256').update(msgKey).update(authKey.subarray(0, 36)).digest();
  const shaB = createHash('sha256').update(authKey.subarray(40, 76)).update(msgKey).digest();
  const aesKey = Buffer.concat([shaA.subarray(0, 8), shaB.subarray(8, 24), shaA.subarray(24, 32)]);
  const aesIv = Buffer.concat([shaB.subarray(0, 8), shaA.subarray(8, 24), shaB.subarray(24, 32)]);
  const plaintext = igeDecrypt(aesKey, aesIv, ciphertext);
  const slice = direction === 'client-to-server' ? authKey.subarray(88, 120) : authKey.subarray(96, 128);
  const check = createHash('sha256').update(slice).update(plaintext).digest().subarray(8, 8 + MSG_KEY_BYTES);
  if (!timingSafeEqual(check, msgKey)) throw new CryptoError('bad_msg_key', 'message integrity check failed');
  return plaintext;
}

export interface MessageHeader {
  salt: bigint;
  sessionId: bigint;
  msgId: bigint;
  seqNo: number;
  timestamp: number;
}

const HEADER_BYTES = 8 + 8 + 8 + 4 + 4 + 4;
const MIN_PADDING = 12;
const MAX_PADDING_EXTRA_BLOCKS = 4;

export function encodePlaintext(header: MessageHeader, payload: Buffer): Buffer {
  if (payload.length === 0 || payload.length > 0xffff_ffff) {
    throw new CryptoError('bad_length', 'payload length is outside the supported range');
  }
  const body = Buffer.alloc(HEADER_BYTES);
  body.writeBigInt64LE(header.salt, 0);
  body.writeBigInt64LE(header.sessionId, 8);
  body.writeBigInt64LE(header.msgId, 16);
  body.writeUInt32LE(header.seqNo, 24);
  body.writeUInt32LE(header.timestamp, 28);
  body.writeUInt32LE(payload.length, 32);
  const unpadded = Buffer.concat([body, payload]);
  // MTProto padding runs 12..1024 bytes and keeps the plaintext block aligned.
  let padLength = (BLOCK - (unpadded.length % BLOCK)) % BLOCK;
  if (padLength < MIN_PADDING) padLength += BLOCK;
  padLength += BLOCK * Math.floor(Math.random() * MAX_PADDING_EXTRA_BLOCKS);
  return Buffer.concat([unpadded, randomBytes(padLength)]);
}

export function decodePlaintext(plaintext: Buffer): { header: MessageHeader; payload: Buffer } {
  if (plaintext.length < HEADER_BYTES + BLOCK) throw new CryptoError('bad_structure', 'plaintext is too short');
  const header: MessageHeader = {
    salt: plaintext.readBigInt64LE(0),
    sessionId: plaintext.readBigInt64LE(8),
    msgId: plaintext.readBigInt64LE(16),
    seqNo: plaintext.readUInt32LE(24),
    timestamp: plaintext.readUInt32LE(28),
  };
  const payloadLength = plaintext.readUInt32LE(32);
  if (payloadLength === 0 || HEADER_BYTES + payloadLength > plaintext.length) {
    throw new CryptoError('bad_structure', 'declared payload length does not fit the plaintext');
  }
  const padding = plaintext.length - HEADER_BYTES - payloadLength;
  if (padding < MIN_PADDING || padding > 1024) {
    throw new CryptoError('bad_padding', 'padding length is outside the protocol range');
  }
  return { header, payload: plaintext.subarray(HEADER_BYTES, HEADER_BYTES + payloadLength) };
}
