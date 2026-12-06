/*
 * 浏览器加密能力判定：安全上下文缺失时随机标识仍要可用，加密能力必须被如实报告。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFingerprint, randomUuid, secureCryptoAvailable } from '../../packages/frontend/src/platform-crypto.ts';

const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('uuid generation never depends on crypto.randomUUID being present', () => {
  assert.match(randomUuid(), v4);
  assert.match(randomUuid({} as never), v4);
  const generated = new Set(Array.from({ length: 200 }, () => randomUuid({} as never)));
  assert.equal(generated.size, 200);
});

test('a plain-http origin is reported as lacking Web Crypto', () => {
  // 测试进程没有 window：与浏览器里的非安全上下文一样，不得声称加密可用。
  assert.equal(secureCryptoAvailable(), false);
});
test('a fingerprint is trusted on first use and refuses substitution afterwards', () => {
  assert.equal(evaluateFingerprint(null, 'a1b2c3d4'), 'first');
  assert.equal(evaluateFingerprint('a1b2c3d4', 'A1B2C3D4'), 'match');
  assert.equal(evaluateFingerprint('a1b2c3d4', 'ffffffff'), 'changed');
  assert.throws(() => evaluateFingerprint('a1b2c3d4', '  '), /公钥指纹/);
});
