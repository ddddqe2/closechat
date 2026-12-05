import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { validateEnvironment } from '../scripts/check-workspace.ts';

const fixture = () => parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'));

test('example satisfies the development configuration contract', () => {
  assert.deepEqual(validateEnvironment(fixture()), []);
});

test('rejects listener collisions, overlapping paths and shared origins', () => {
  const env = fixture();
  env.CLOSECHAT_DEV_WS_PORT = env.CLOSECHAT_DEV_API_PORT;
  env.CLOSECHAT_ADMIN_PATH = '/api/v1/admin';
  env.CLOSECHAT_ADMIN_URL = env.CLOSECHAT_PUBLIC_URL;
  assert.equal(validateEnvironment(env).length, 3);
});

test('rejects invalid ports and non-loopback development binding', () => {
  const env = fixture();
  env.CLOSECHAT_HOST = '0.0.0.0';
  env.CLOSECHAT_API_PORT = '65536';
  assert.equal(validateEnvironment(env).length, 2);
});

test('rejects wrong database and populated example secrets', () => {
  const env = fixture();
  env.CLOSECHAT_DB_MYSQL_DATABASE = 'other_fixture';
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  env.CLOSECHAT_REDIS_URL = 'redis://fixture:fixture@localhost:6379';
  env.CLOSECHAT_AUDIT_DSN = 'fixture-only';
  assert.equal(validateEnvironment(env).length, 4);
});

test('local configuration requires a database password', () => {
  const env = fixture();
  assert.equal(validateEnvironment(env, true).length, 1);
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  assert.deepEqual(validateEnvironment(env, true), []);
});
