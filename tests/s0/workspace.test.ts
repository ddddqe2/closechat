import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { mkdtempSync, writeFileSync, readFileSync as read } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateEnvironment } from '../../scripts/check-workspace.ts';
import { reconcileEnvFile } from '../../packages/api-server/src/env-reconcile.ts';

const fixture = () => parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));

test('example satisfies the development configuration contract', () => {
  assert.deepEqual(validateEnvironment(fixture()), []);
});

test('media download mode must be present and use one of the documented values', () => {
  const env = fixture();
  assert.equal(env.CLOSECHAT_MEDIA_DOWNLOAD_MODE, 'direct');
  const fault = (message: string) => message.includes('CLOSECHAT_MEDIA_DOWNLOAD_MODE');
  for (const value of ['', 'relay ', 'Relay', 'proxy']) {
    env.CLOSECHAT_MEDIA_DOWNLOAD_MODE = value;
    assert.equal(validateEnvironment(env).filter(fault).length, 1, 'rejects ' + JSON.stringify(value));
  }
  env.CLOSECHAT_MEDIA_DOWNLOAD_MODE = 'relay';
  assert.deepEqual(validateEnvironment(env), []);
  delete (env as Record<string, string>).CLOSECHAT_MEDIA_DOWNLOAD_MODE;
  assert.equal(validateEnvironment(env).filter(fault).length, 1, 'a missing key is a defect, not a default');
});

test('rejects listener collisions, overlapping paths and shared origins', () => {
  const env = fixture();
  env.CLOSECHAT_DEV_ADMIN_PORT = env.CLOSECHAT_DEV_HTTP_PORT;
  env.CLOSECHAT_ADMIN_PATH = '/api/v1/admin';
  // Self-hosted deployments carry a port; the origin rule must accept it and still reject a duplicate.
  env.CLOSECHAT_PUBLIC_URL = 'https://chat.example.test:8443';
  env.CLOSECHAT_ADMIN_URL = env.CLOSECHAT_PUBLIC_URL;
  assert.equal(validateEnvironment(env).length, 3);
});

test('accepts a production origin with a custom port and rejects a non-HTTPS one', () => {
  const env = fixture();
  env.CLOSECHAT_PUBLIC_URL = 'https://chat.example.test:8443';
  env.CLOSECHAT_ADMIN_URL = 'https://admin.example.test:9443';
  assert.deepEqual(validateEnvironment(env).filter(message => message.includes('origin')), []);
  env.CLOSECHAT_ADMIN_URL = 'http://admin.example.test:9443';
  assert.equal(validateEnvironment(env).filter(message => message.includes('origin')).length, 1);
});

test('rejects invalid ports and a bind value that is not an address', () => {
  const env = fixture();
  env.CLOSECHAT_HOST = 'not-an-address';
  env.CLOSECHAT_HTTP_PORT = '65536';
  assert.equal(validateEnvironment(env).length, 2);
  // Public binding is a deployment choice, not a configuration error.
  const publicBind = fixture();
  publicBind.CLOSECHAT_HOST = '0.0.0.0';
  publicBind.CLOSECHAT_ADMIN_HOST = '0.0.0.0';
  assert.deepEqual(validateEnvironment(publicBind), []);
});

test('rejects wrong database and populated example secrets', () => {
  const env = fixture();
  env.CLOSECHAT_DB_MYSQL_DATABASE = 'other_fixture';
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  env.CLOSECHAT_REDIS_URL = 'redis://fixture:fixture@localhost:6379';
  env.CLOSECHAT_AUDIT_DSN = 'fixture-only';
  assert.equal(validateEnvironment(env).length, 4);
});

test('environment reconcile appends only keys the local file has never seen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'closechat-env-'));
  writeFileSync(join(dir, '.env.example'), [
    '# ---------- 运行时 ----------',
    '# 说明行',
    'NODE_ENV=development',
    'CLOSECHAT_HOST=127.0.0.1',
    '',
    '# ---------- 新增 ----------',
    '# 区段说明',
    'CLOSECHAT_NEW_PORT=19000',
    'CLOSECHAT_ANOTHER=1',
  ].join('\n'));
  writeFileSync(join(dir, '.env'), 'NODE_ENV=production\n# CLOSECHAT_ANOTHER=0\n');
  const result = reconcileEnvFile(dir);
  assert.deepEqual(result.added, ['CLOSECHAT_HOST', 'CLOSECHAT_NEW_PORT']);
  const after = read(join(dir, '.env'), 'utf8');
  assert.ok(after.startsWith('NODE_ENV=production\n'));
  assert.equal(after.match(/CLOSECHAT_ANOTHER=/g)?.length, 1, 'a commented key counts as present and is not appended twice');
  assert.ok(after.includes('# ---------- 新增 ----------'), 'the section note travels with its key');
  assert.deepEqual(reconcileEnvFile(dir).added, [], 'a second run adds nothing');
});

test('local configuration requires a database password', () => {
  const env = fixture();
  assert.equal(validateEnvironment(env, true).length, 1);
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  assert.deepEqual(validateEnvironment(env, true), []);
});
