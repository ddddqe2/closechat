import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createCipheriv, createDecipheriv, createHash, generateKeyPairSync, getDiffieHellman,
  publicEncrypt, constants, randomBytes,
} from 'node:crypto';
import { DeviceHandshake, HandshakeFailure, loadServerKeys } from '../../packages/api-server/src/handshake.ts';

const PRIME = BigInt('0x' + getDiffieHellman('modp14').getPrime().toString('hex'));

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

// Pollard rho: the device only receives pq, so the test factors it like a real client must.
function factorize(value: bigint): [bigint, bigint] {
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  let x = 2n;
  let y = 2n;
  let factor = 1n;
  while (factor === 1n) {
    x = (x * x + 1n) % value;
    y = (y * y + 1n) % value;
    y = (y * y + 1n) % value;
    factor = gcd(x > y ? x - y : y - x, value);
  }
  return [factor, value / factor];
}

const sealGcm = (key: Buffer, plaintext: Buffer) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
};
const openGcm = (key: Buffer, sealed: Buffer) => {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
};

function encodeParams(publicPem: string, clientNonce: Buffer, serverNonce: Buffer, p: bigint, q: bigint, newNonce: Buffer): string {
  const payload = Buffer.alloc(16 + 16 + 4 + 4 + 32);
  clientNonce.copy(payload, 0);
  serverNonce.copy(payload, 16);
  payload.writeUInt32BE(Number(p), 32);
  payload.writeUInt32BE(Number(q), 36);
  newNonce.copy(payload, 40);
  return publicEncrypt(
    { key: publicPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    payload,
  ).toString('base64');
}

function fixture(clock = { value: 1_800_000_000_000 }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const material = loadServerKeys(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const saved: Array<{ accountId: string; deviceId: string; authKey: Buffer }> = [];
  const handshake = new DeviceHandshake(material, {
    async saveDeviceKey(input) {
      saved.push(input);
      return { authKeyId: createHash('sha256').update(input.authKey).digest().subarray(0, 8).toString('hex') };
    },
  }, () => clock.value);
  return { handshake, saved, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), clock, material };
}

test('device and server derive the same auth_key through the full exchange', async () => {
  const f = fixture();
  const clientNonce = randomBytes(16);
  const started = f.handshake.start({ clientNonce: clientNonce.toString('hex'), accountId: 'acc-a', deviceId: 'dev-a' });
  assert.equal(started.fingerprint, f.material.fingerprint.toString('hex'));

  const pq = BigInt('0x' + started.pq);
  const [p, q] = factorize(pq);
  assert.equal(p * q, pq);

  const newNonce = randomBytes(32);
  const encryptedParams = encodeParams(f.publicPem, clientNonce, Buffer.from(started.serverNonce, 'hex'), p, q, newNonce);

  const dh = f.handshake.requestDh({ serverNonce: started.serverNonce, encryptedParams });
  assert.equal(dh.dhPrime, getDiffieHellman('modp14').getPrime().toString('hex'));
  const tempKey = createHash('sha256').update(newNonce).update(Buffer.from(started.serverNonce, 'hex')).digest();
  const gA = BigInt('0x' + openGcm(tempKey, Buffer.from(dh.sealed, 'base64')).toString('hex'));

  const privateB = BigInt('0x' + randomBytes(32).toString('hex')) % (PRIME - 3n) + 2n;
  const gB = modPow(2n, privateB, PRIME);
  const clientAuthKey = Buffer.from(modPow(gA, privateB, PRIME).toString(16).padStart(512, '0'), 'hex');
  const encryptedGB = sealGcm(tempKey, Buffer.from(gB.toString(16).padStart(512, '0'), 'hex')).toString('base64');

  const completed = await f.handshake.complete({ serverNonce: started.serverNonce, encryptedGB });
  assert.equal(f.saved.length, 1);
  assert.deepEqual(f.saved[0]!.authKey, clientAuthKey);
  assert.equal(f.saved[0]!.deviceId, 'dev-a');
  assert.equal(completed.authKeyId, createHash('sha256').update(clientAuthKey).digest().subarray(0, 8).toString('hex'));
});

test('the exchange rejects wrong nonces, tampered envelopes and replayed completions', async () => {
  const f = fixture();
  const clientNonce = randomBytes(16);
  const started = f.handshake.start({ clientNonce: clientNonce.toString('hex'), accountId: 'acc-a', deviceId: 'dev-a' });
  const [p, q] = factorize(BigInt('0x' + started.pq));

  const goodParams = (nonce: string) => encodeParams(
    f.publicPem, clientNonce, Buffer.from(nonce, 'hex'), p, q, randomBytes(32));

  assert.throws(() => f.handshake.requestDh({ serverNonce: 'ff'.repeat(16), encryptedParams: goodParams(started.serverNonce) }),
    (error: unknown) => error instanceof HandshakeFailure && error.code === 'unknown_handshake');
  // A live pending record with a mismatched server nonce must fail on the nonce check, not earlier.
  const live = new DeviceHandshake(f.material, { async saveDeviceKey() { return { authKeyId: '00' }; } }, () => f.clock.value);
  const liveStart = live.start({ clientNonce: clientNonce.toString('hex'), accountId: 'acc-a', deviceId: 'dev-a' });
  assert.throws(() => live.requestDh({
    serverNonce: liveStart.serverNonce,
    encryptedParams: encodeParams(f.publicPem, clientNonce, Buffer.from('ab'.repeat(16), 'hex'), p, q, randomBytes(32)),
  }), (error: unknown) => error instanceof HandshakeFailure && error.code === 'nonce_mismatch');
  assert.throws(() => f.handshake.requestDh({ serverNonce: started.serverNonce, encryptedParams: 'not-a-sealed-blob' }),
    (error: unknown) => error instanceof HandshakeFailure && error.code === 'bad_key');

  // A factorization that does not match the issued composite is refused.
  const mismatched = new DeviceHandshake(f.material, { async saveDeviceKey() { return { authKeyId: '00' }; } }, () => f.clock.value);
  const second = mismatched.start({ clientNonce: clientNonce.toString('hex'), accountId: 'acc-a', deviceId: 'dev-a' });
  assert.throws(() => mismatched.requestDh({ serverNonce: second.serverNonce, encryptedParams: goodParams(second.serverNonce) }),
    (error: unknown) => error instanceof HandshakeFailure && error.code === 'bad_factorization');

  f.clock.value += 120_001;
  assert.throws(() => f.handshake.requestDh({ serverNonce: started.serverNonce, encryptedParams: goodParams(started.serverNonce) }),
    (error: unknown) => error instanceof HandshakeFailure && error.code === 'expired');
});

test('a completed handshake cannot be replayed', async () => {
  const f = fixture();
  const clientNonce = randomBytes(16);
  const started = f.handshake.start({ clientNonce: clientNonce.toString('hex'), accountId: 'acc-a', deviceId: 'dev-a' });
  const [p, q] = factorize(BigInt('0x' + started.pq));
  const newNonce = randomBytes(32);
  const encryptedParams = encodeParams(f.publicPem, clientNonce, Buffer.from(started.serverNonce, 'hex'), p, q, newNonce);
  const dh = f.handshake.requestDh({ serverNonce: started.serverNonce, encryptedParams });
  const tempKey = createHash('sha256').update(newNonce).update(Buffer.from(started.serverNonce, 'hex')).digest();
  const gA = BigInt('0x' + openGcm(tempKey, Buffer.from(dh.sealed, 'base64')).toString('hex'));
  const privateB = BigInt('0x' + randomBytes(32).toString('hex')) % (PRIME - 3n) + 2n;
  const gB = modPow(2n, privateB, PRIME);
  const encryptedGB = sealGcm(tempKey, Buffer.from(gB.toString(16).padStart(512, '0'), 'hex')).toString('base64');
  await f.handshake.complete({ serverNonce: started.serverNonce, encryptedGB });
  await assert.rejects(f.handshake.complete({ serverNonce: started.serverNonce, encryptedGB }),
    (error: unknown) => error instanceof HandshakeFailure && error.code === 'unknown_handshake');
});

test('browser WebCrypto completes the Node handshake and exchanges IGE packets', async () => {
  const f = fixture();
  const client = await import('../../packages/shared/src/client-crypto.ts');
  const server = await import('../../packages/shared/src/crypto.ts');
  const { createPublicKey } = await import('node:crypto');
  const der = createPublicKey(f.publicPem).export({ type: 'spki', format: 'der' }).toString('base64');
  const transport = {
    async start(clientNonce: string) { return f.handshake.start({ clientNonce, accountId: 'acc-a', deviceId: 'dev-a' }); },
    async dh(serverNonce: string, encryptedParams: string) { return f.handshake.requestDh({ serverNonce, encryptedParams }); },
    async complete(serverNonce: string, encryptedGB: string) { return f.handshake.complete({ serverNonce, encryptedGB }); },
  };
  await assert.rejects(client.performHandshake(der, '00000000', transport), /指纹/);
  const session = await client.performHandshake(der, f.handshake.fingerprintHex(), transport);
  const key = f.saved[0]!.authKey;
  assert.deepEqual(Buffer.from(session.authKey), key);
  const text = Buffer.from('CloseChat 跨端验证');
  const packet = await client.sealMessage(session.authKey, text, 'client-to-server');
  assert.deepEqual(server.decodePlaintext(server.openMessage(key, Buffer.from(packet), 'client-to-server')).payload, text);
  const encoded = server.encodePlaintext({ salt: 1n, sessionId: 2n, msgId: 3n, seqNo: 4, timestamp: 5 }, text);
  assert.deepEqual(Buffer.from(await client.openMessage(session.authKey, server.sealMessage(key, encoded, 'server-to-client'), 'server-to-client')), text);
});
