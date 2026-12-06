import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  authKeyId, CryptoError, decodePlaintext, encodePlaintext, igeDecrypt, igeEncrypt, openMessage, sealMessage,
} from '../../packages/shared/src/crypto.ts';
import { aesDecryptBlock, aesEncryptBlock, igeDecryptPortable, igeEncryptPortable } from '../../packages/shared/src/aes.ts';

const HEADER_BYTES = 40;
const BLOCK = 16;

const ecb = (key: Buffer, block: Buffer, decrypt = false) => {
  const cipher = decrypt
    ? createDecipheriv('aes-256-ecb', key, null)
    : createCipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
};

// Expected values are derived here from the IGE definition itself, not by calling the implementation.
function referenceEncrypt(key: Buffer, iv: Buffer, plaintext: Buffer): Buffer {
  const blocks = plaintext.length / 16;
  const out = Buffer.alloc(plaintext.length);
  let previousCipher = iv.subarray(0, 16);
  let previousPlain = iv.subarray(16, 32);
  for (let index = 0; index < blocks; index++) {
    const plain = plaintext.subarray(index * 16, index * 16 + 16);
    const mixed = Buffer.from(plain.map((byte, offset) => byte ^ previousCipher[offset]!));
    const cipher = ecb(key, mixed);
    const result = Buffer.from(cipher.map((byte, offset) => byte ^ previousPlain[offset]!));
    result.copy(out, index * 16);
    previousCipher = result;
    previousPlain = plain;
  }
  return out;
}

test('IGE matches an independent block-by-block derivation for one and many blocks', () => {
  const key = Buffer.from(randomBytes(32));
  const iv = Buffer.from(randomBytes(32));
  for (const length of [16, 32, 48, 256, 1040]) {
    const plaintext = Buffer.from(randomBytes(length));
    assert.deepEqual(igeEncrypt(key, iv, plaintext), referenceEncrypt(key, iv, plaintext), 'length ' + length);
  }
});

test('IGE round-trips and rejects misaligned or empty input', () => {
  const key = Buffer.from(randomBytes(32));
  const iv = Buffer.from(randomBytes(32));
  const plaintext = Buffer.from(randomBytes(640));
  const ciphertext = igeEncrypt(key, iv, plaintext);
  assert.notDeepEqual(ciphertext, plaintext);
  assert.deepEqual(igeDecrypt(key, iv, ciphertext), plaintext);
  assert.throws(() => igeEncrypt(key, iv, Buffer.alloc(15)), /block aligned|multiple of 16/);
  assert.throws(() => igeEncrypt(key, iv, Buffer.alloc(0)), CryptoError);
  assert.throws(() => igeDecrypt(key, Buffer.alloc(16), ciphertext), CryptoError);
});

test('IGE never degenerates to ECB: identical blocks encrypt differently', () => {
  const key = Buffer.from(randomBytes(32));
  const iv = Buffer.from(randomBytes(32));
  const block = Buffer.alloc(16, 7);
  const ciphertext = igeEncrypt(key, iv, Buffer.concat([block, block]));
  assert.notDeepEqual(ciphertext.subarray(0, 16), ciphertext.subarray(16, 32));
});

function sealed(plaintext: Buffer, direction: 'client-to-server' | 'server-to-client' = 'client-to-server') {
  const authKey = Buffer.from(randomBytes(256));
  return { authKey, packet: sealMessage(authKey, plaintext, direction) };
}

test('sealed packets round-trip in both directions with the right header layout', () => {
  const payload = Buffer.alloc(256, 3);
  for (const direction of ['client-to-server', 'server-to-client'] as const) {
    const { authKey, packet } = sealed(payload, direction);
    assert.deepEqual(packet.subarray(0, 8), authKeyId(authKey));
    assert.equal((packet.length - 24) % 16, 0);
    assert.deepEqual(openMessage(authKey, packet, direction), payload);
  }
});

test('direction separation prevents replaying a packet the other way', () => {
  const payload = Buffer.alloc(64, 9);
  const { authKey, packet } = sealed(payload, 'client-to-server');
  assert.throws(() => openMessage(authKey, packet, 'server-to-client'), CryptoError);
});

test('tampering anywhere on the wire is rejected', () => {
  const payload = Buffer.alloc(128, 1);
  const { authKey, packet } = sealed(payload);
  const offsets = new Set([0, 3, 7, 8, 20, 23, 24, 40, 64, packet.length - 1]);
  for (let offset = 24; offset < packet.length; offset += 16) offsets.add(offset);
  for (const offset of offsets) {
    const copy = Buffer.from(packet);
    copy[offset] = copy[offset]! ^ 0x01;
    assert.throws(() => openMessage(authKey, copy, 'client-to-server'), CryptoError, 'offset ' + offset);
  }
});

test('wrong or short keys and truncated packets fail closed', () => {
  const payload = Buffer.alloc(64, 4);
  const { packet } = sealed(payload);
  assert.throws(() => openMessage(Buffer.alloc(256), packet, 'client-to-server'), CryptoError);
  assert.throws(() => openMessage(Buffer.alloc(255), packet, 'client-to-server'), CryptoError);
  assert.throws(() => openMessage(Buffer.alloc(256), packet.subarray(0, 20), 'client-to-server'), CryptoError);
  assert.throws(() => openMessage(Buffer.alloc(256), Buffer.alloc(40), 'client-to-server'), CryptoError);
});

test('plaintext header carries salt, session, id, sequence, timestamp and exact payload length', () => {
  const seen: number[] = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const payload = Buffer.from(randomBytes(1 + attempt * 37));
    const plaintext = encodePlaintext({
      salt: 1234567890123456789n, sessionId: -42n, msgId: 9007199254740993n,
      seqNo: 7, timestamp: 1_800_000_000,
    }, payload);
    assert.equal(plaintext.length % 16, 0);
    assert.equal((plaintext.length - HEADER_BYTES - payload.length) % 16, (BLOCK - ((HEADER_BYTES + payload.length) % BLOCK)) % BLOCK);
    seen.push(plaintext.length - payload.length);
    const decoded = decodePlaintext(plaintext);
    assert.deepEqual(decoded.payload, payload);
    assert.equal(decoded.header.salt, 1234567890123456789n);
    assert.equal(decoded.header.sessionId, -42n);
    assert.equal(decoded.header.msgId, 9007199254740993n);
    assert.equal(decoded.header.seqNo, 7);
    assert.equal(decoded.header.timestamp, 1_800_000_000);
  }
  assert.ok(new Set(seen).size > 1, 'padding must vary between messages');
  assert.ok(seen.every((length) => length >= 12 && length <= 1024));
});

test('decoding rejects impossible declared lengths and bad padding', () => {
  const payload = Buffer.alloc(32, 5);
  const plaintext = encodePlaintext({ salt: 0n, sessionId: 1n, msgId: 2n, seqNo: 0, timestamp: 0 }, payload);
  const tooLong = Buffer.from(plaintext);
  tooLong.writeUInt32LE(0xffff_ffff, 32);
  assert.throws(() => decodePlaintext(tooLong), CryptoError);
  const zero = Buffer.from(plaintext);
  zero.writeUInt32LE(0, 32);
  assert.throws(() => decodePlaintext(zero), CryptoError);
  assert.throws(() => decodePlaintext(Buffer.alloc(20)), CryptoError);
});

test('portable AES-256 and IGE match the native implementation bit for bit', () => {
  const key = Buffer.from(randomBytes(32));
  const block = Buffer.from(randomBytes(16));
  const nativeBlock = ecb(key, block);
  assert.deepEqual(Buffer.from(aesEncryptBlock(new Uint8Array(key), new Uint8Array(block))), nativeBlock);
  assert.deepEqual(Buffer.from(aesDecryptBlock(new Uint8Array(key), new Uint8Array(nativeBlock))), block);
  for (const length of [16, 32, 160, 1040]) {
    const iv = Buffer.from(randomBytes(32));
    const plaintext = Buffer.from(randomBytes(length));
    const portable = igeEncryptPortable(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(plaintext));
    assert.deepEqual(Buffer.from(portable), igeEncrypt(key, iv, plaintext), 'encrypt length ' + length);
    assert.deepEqual(Buffer.from(igeDecryptPortable(new Uint8Array(key), new Uint8Array(iv), portable)), plaintext);
  }
});
