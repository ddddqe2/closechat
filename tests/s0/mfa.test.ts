import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import {
  decodeBase32, detectTotpSkew, encodeBase32, generateTotpSecret, openMfaCredential, sealMfaCredential, totpCode, totpStep, verifyTotp,
} from '../../packages/api-server/src/admin/mfa.ts';

const rfcSecret = encodeBase32(Buffer.from('12345678901234567890', 'utf8'));

test('TOTP matches the RFC 6238 reference vectors', () => {
  assert.equal(totpCode(rfcSecret, 1), '287082');
  assert.equal(totpCode(rfcSecret, 37_037_036), '081804');
  assert.equal(totpStep(59_000), 1);
  assert.equal(totpStep(60_000), 2);
});

test('base32 round-trips arbitrary bytes', () => {
  for (const length of [1, 5, 20, 32]) {
    const bytes = randomBytes(length);
    assert.deepEqual([...decodeBase32(encodeBase32(bytes))], [...bytes]);
  }
  assert.equal(generateTotpSecret().length, 32);
});

test('verification accepts one step of drift and refuses a consumed step', () => {
  const secret = generateTotpSecret();
  const now = 1_800_000_000_000;
  const step = totpStep(now);
  const current = totpCode(secret, step);
  assert.equal(verifyTotp(secret, current, now).ok, true);
  assert.equal(verifyTotp(secret, totpCode(secret, step - 1), now).ok, true);
  assert.equal(verifyTotp(secret, totpCode(secret, step - 2), now).ok, false);
  const consumed = verifyTotp(secret, current, now);
  assert.equal(consumed.ok, true);
  assert.equal(verifyTotp(secret, current, now, consumed.step).ok, false);
  assert.equal(verifyTotp(secret, '12345', now).ok, false);
  assert.equal(verifyTotp(secret, 'abcdef', now).ok, false);
});

test('a rejected code reports how far the clocks disagree', () => {
  const secret = generateTotpSecret();
  const now = 1_800_000_000_000;
  const step = totpStep(now);
  // Two minutes behind an authenticator device: four steps out, far past the one-step tolerance.
  assert.equal(verifyTotp(secret, totpCode(secret, step + 4), now).ok, false);
  assert.equal(detectTotpSkew(secret, totpCode(secret, step + 4), now), 4);
  assert.equal(detectTotpSkew(secret, totpCode(secret, step - 3), now), -3);
  assert.equal(detectTotpSkew(secret, totpCode(secret, step), now), null);
  assert.equal(detectTotpSkew(secret, '000000', now), null);
  // Manual entry with spaces still reaches the same step.
  const spaced = totpCode(secret, step + 2).replace(/(\d{3})(\d{3})/, '$1 $2');
  assert.equal(verifyTotp(secret, spaced, now).ok, false);
  assert.equal(detectTotpSkew(secret, spaced, now), 2);
});

test('sealed MFA credentials fail closed when altered', () => {
  const kek = randomBytes(32);
  const sealed = sealMfaCredential(kek, generateTotpSecret(), 42);
  const opened = openMfaCredential(kek, sealed);
  assert.equal(opened.lastStep, 42);
  assert.equal(opened.secret.length, 32);
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => openMfaCredential(kek, tampered));
  assert.throws(() => openMfaCredential(randomBytes(32), sealed));
});
