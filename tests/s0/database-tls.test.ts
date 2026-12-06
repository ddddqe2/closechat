import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveDatabaseTargets, resolveTls } from '../../packages/api-server/src/database.ts';

function fixture(overrides: Record<string, string> = {}) {
  const base: Record<string, string> = {
    NODE_ENV: 'development',
    CLOSECHAT_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_DB_MYSQL_PORT: '3306', CLOSECHAT_DB_MYSQL_USER: 'croom', CLOSECHAT_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_DB_MYSQL_DATABASE: 'qzx_croom',
    CLOSECHAT_KEY_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_KEY_DB_MYSQL_PORT: '3306', CLOSECHAT_KEY_DB_MYSQL_USER: 'croom', CLOSECHAT_KEY_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_KEY_DB_MYSQL_DATABASE: 'qzx_croom_keys',
    CLOSECHAT_AUDIT_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_AUDIT_DB_MYSQL_PORT: '3306', CLOSECHAT_AUDIT_DB_MYSQL_USER: 'croom', CLOSECHAT_AUDIT_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_AUDIT_DB_MYSQL_DATABASE: 'qzx_croom_audit',
  };
  return { ...base, ...overrides };
}

test('loopback databases run without a CA and without any switch', () => {
  const targets = resolveDatabaseTargets(fixture());
  assert.deepEqual(targets.map(target => (target.client === 'mysql' ? target.tls : 'file')), ['disabled', 'disabled', 'disabled']);
});

test('a private network database needs an explicit development opt-out', () => {
  const lan = { CLOSECHAT_DB_MYSQL_HOST: '192.168.1.185' };
  assert.throws(() => resolveDatabaseTargets(fixture(lan)), /SSL_CA_FILE/);
  const targets = resolveDatabaseTargets(fixture({ ...lan, CLOSECHAT_DB_MYSQL_TLS: 'off' }));
  assert.equal(targets[0]!.client === 'mysql' && targets[0]!.tls, 'disabled');
});

test('the opt-out is honoured everywhere and only warns', () => {
  const lan = { CLOSECHAT_DB_MYSQL_HOST: '192.168.1.185', CLOSECHAT_DB_MYSQL_TLS: 'off' };
  // 生产与公网地址都不再阻止启动：显式选择就照办，运维看那一行警告自己判断。
  for (const env of [fixture({ ...lan, NODE_ENV: 'production' }), fixture({ ...lan, CLOSECHAT_DB_MYSQL_HOST: '203.0.113.10' })]) {
    const target = resolveDatabaseTargets(env)[0]!;
    assert.equal(target.client === 'mysql' && target.tls, 'disabled');
  }
});

test('a CA file always wins and forces verified TLS', () => {
  const result = resolveTls({ base: 'CLOSECHAT_DB_MYSQL', host: '203.0.113.10', ca: 'ca.pem', env: { NODE_ENV: 'production' } });
  assert.equal(result, 'required');
  const target = resolveDatabaseTargets(fixture({
    CLOSECHAT_DB_MYSQL_HOST: '203.0.113.10',
    CLOSECHAT_DB_MYSQL_SSL_CA_FILE: 'ca.pem',
  }))[0]!;
  assert.equal(target.client === 'mysql' && target.tls, 'required');
  assert.equal(target.client === 'mysql' && target.ca, 'ca.pem');
});

test('unknown TLS settings fail closed', () => {
  assert.throws(() => resolveDatabaseTargets(fixture({
    CLOSECHAT_DB_MYSQL_HOST: '192.168.1.185', CLOSECHAT_DB_MYSQL_TLS: 'prefer',
  })), /未知的数据库 TLS 设置/);
});

test('single layout places all three table groups in the one existing database', () => {
  const targets = resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'single' }));
  assert.deepEqual(targets.map(target => (target.client === 'mysql' ? target.name : 'file')), ['qzx_croom', 'qzx_croom', 'qzx_croom']);
  assert.equal(new Set(targets.map(target => (target.client === 'mysql' ? target.name : 'file'))).size, 1);
});

test('schema commands fall back to the deployment account when no schema account is configured', () => {
  const operator = resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'single' }), true);
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.user, 'croom');
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.password, 'pw');
});

test('an unknown database layout fails closed', () => {
  assert.throws(() => resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'merged' })), /未知的数据库布局/);
});
