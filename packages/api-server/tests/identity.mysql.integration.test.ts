import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPool } from 'mysql2/promise';
import { runSchemaCommand } from '../src/schema-cli.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatApi } from '../src/http.ts';
import { EP } from '@closechat/shared/endpoints';
import { createAdmissionRedis, AdmissionLimiter } from '../src/rate-limit.ts';
import { createCredentialVerifier, registerAccount } from '../src/registration.ts';

const urls = {
  business: process.env.CLOSECHAT_TEST_DATABASE_URL,
  keys: process.env.CLOSECHAT_TEST_KEY_DATABASE_URL,
  audit: process.env.CLOSECHAT_TEST_AUDIT_DATABASE_URL,
};

function fixtureUrl(value: string | undefined, name: string): URL {
  if (!value) throw new Error('Missing isolated test database URL');
  const url = new URL(value);
  if (url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' + name || !url.username || !url.password) {
    throw new Error('Integration tests only accept the isolated loopback database ' + name);
  }
  return url;
}

test('schema source is replayable and supports registration transactions', { skip: !process.env.CI && !urls.business && !urls.keys && !urls.audit && !process.env.CLOSECHAT_TEST_REDIS_URL }, async (t) => {
  const targets = [
    [fixtureUrl(urls.business, 'closechat_test'), 'CLOSECHAT_DB'],
    [fixtureUrl(urls.keys, 'closechat_keys_test'), 'CLOSECHAT_KEY_DB'],
    [fixtureUrl(urls.audit, 'closechat_audit_test'), 'CLOSECHAT_AUDIT_DB'],
  ] as const;
  const pools = targets.map(([url]) => createPool({
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: url.pathname.slice(1), connectionLimit: 8,
    waitForConnections: true, queueLimit: 16, multipleStatements: false, timezone: 'Z',
    // 夹具固定在回环上，MySQL 8 的 caching_sha2_password 需要取公钥才能完成无 TLS 认证。
    allowPublicKeyRetrieval: true,
  }));
  const redisAddress = process.env.CLOSECHAT_TEST_REDIS_URL!;
  if (!/^redis:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/15$/.test(redisAddress)) throw new Error('Redis fixture must use loopback database 15');
  const redis = createAdmissionRedis(redisAddress);
  t.after(() => redis.disconnect());
  await redis.connect();
  const limiter = new AdmissionLimiter(redis, Buffer.alloc(32, 21).toString('base64url'), 'schema-test:' + randomUUID() + ':');
  try {
    const cwd = await mkdtemp(join(tmpdir(), 'closechat-mysql-schema-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {};
    for (const [url, prefix] of targets) {
      env[prefix + '_CLIENT'] = 'mysql';
      env[prefix + '_MYSQL_HOST'] = url.hostname;
      env[prefix + '_MYSQL_PORT'] = url.port || '3306';
      env[prefix + '_MYSQL_DATABASE'] = url.pathname.slice(1);
      env[prefix + '_MYSQL_SCHEMA_USER'] = decodeURIComponent(url.username);
      env[prefix + '_MYSQL_SCHEMA_PASSWORD'] = decodeURIComponent(url.password);
    }
    const run = async (args: string[]) => {
      const output: string[] = [];
      await runSchemaCommand(args, cwd, env, message => output.push(message));
      return output.join('\n');
    };
    const apply = async () => {
      const digest = /sha256=([a-f0-9]{64})/.exec(await run(['plan']))?.[1];
      assert.ok(digest);
      return run(['sync', '--digest=' + digest]);
    };
    await apply();
    assert.match(await apply(), /applied=0 /);
    const business = pools[0]!;
    const digest = createHash('sha256').update('schema-fixture-code').digest();
    await business.execute('INSERT INTO invitations (invitation_id, code_digest, max_uses, used_count, expires_at, revoked_at, created_by) VALUES (UUID_TO_BIN(?), ?, 1, 0, NULL, NULL, UUID_TO_BIN(?))', [randomUUID(), digest, randomUUID()]);
    assert.match(await apply(), /applied=0 /);
    const suffix = randomUUID().slice(0, 8);
    const results = await Promise.all(['first-' + suffix, 'second-' + suffix].map(username => registerAccount(business, {
      username, password: 'correct horse battery staple', confirmation: 'correct horse battery staple', invitationCode: 'schema-fixture-code',
    })));
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.filter(result => !result.ok && result.code === 'invalid_invitation').length, 1);
    const [[usage]] = await business.query('SELECT used_count FROM invitations WHERE code_digest = ?', [digest]) as [[{ used_count: number }], unknown];
    assert.equal(usage?.used_count, 1);
    const winner = results.find(result => result.ok);
    assert.ok(winner?.ok);
    assert.deepEqual(await (await createCredentialVerifier(business))(winner.username, 'correct horse battery staple'), { accountId: winner.accountId, username: winner.username });
    assert.equal(await (await createCredentialVerifier(business))(winner.username, 'incorrect password'), null);

    const server = createChatApi({ pool: business, registrationLimiter: limiter }).listen(0, '127.0.0.1');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    await business.execute('INSERT INTO invitations (invitation_id, code_digest, max_uses, created_by) VALUES (UUID_TO_BIN(?), ?, 1, UUID_TO_BIN(?))', [randomUUID(), createHash('sha256').update('http-schema-code').digest(), randomUUID()]);
    const send = async () => {
      const response = await fetch('http://127.0.0.1:' + address.port + EP.auth.register, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ username: 'http-' + suffix, password: 'correct horse battery staple', confirmation: 'correct horse battery staple', invitationCode: 'http-schema-code' }),
      });
      await response.arrayBuffer();
      return response;
    };
    assert.equal((await send()).status, 201);
    for (let count = 0; count < 4; count++) assert.equal((await send()).status, 400);
    assert.equal((await send()).status, 429);
    redis.disconnect();
    assert.equal((await send()).status, 503);
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
  }
});
