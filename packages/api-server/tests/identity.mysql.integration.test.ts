import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from 'mysql2/promise';
import { createCredentialVerifier, registerAccount } from '../src/registration.ts';

const configuredUrl = process.env.CLOSECHAT_TEST_DATABASE_URL;
const configuredAuditUrl = process.env.CLOSECHAT_TEST_AUDIT_DATABASE_URL;

function validateFixtureUrl(value: string | undefined, database: string): URL {
  if (!value) throw new Error('CLOSECHAT_TEST_DATABASE_URL is required');
  const url = new URL(value);
  if (url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' + database) {
    throw new Error('Integration tests require a loopback URL for ' + database);
  }
  if (!url.username || !url.password) throw new Error('Integration fixture credentials are required');
  return url;
}

test('applies identity migrations idempotently and serializes invite consumption', async () => {
  const url = validateFixtureUrl(configuredUrl, 'closechat_test');
  const auditUrl = validateFixtureUrl(configuredAuditUrl, 'closechat_audit_test');
  const pool = createPool({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    connectionLimit: 8,
    waitForConnections: true,
    queueLimit: 16,
    multipleStatements: false,
    timezone: 'Z',
  });
  const auditPool = createPool({
    host: auditUrl.hostname, port: Number(auditUrl.port || 3306),
    user: decodeURIComponent(auditUrl.username), password: decodeURIComponent(auditUrl.password),
    database: auditUrl.pathname.slice(1), timezone: 'Z',
  });
  try {
    const applyMigrations = async () => {
      for (const [file, target] of [['001-identity.sql', pool], ['002-audit-store.sql', auditPool]] as const) {
        const sql = await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8');
        for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) await target.query(statement);
      }
    };
    await applyMigrations();

    const invitation = randomUUID();
    const code = 'fixture-' + randomUUID();
    const digest = createHash('sha256').update(code).digest();
    await pool.execute(
      'INSERT INTO invitations (invitation_id, code_digest, max_uses, used_count, expires_at, revoked_at, created_by) VALUES (UUID_TO_BIN(?), ?, 1, 0, NULL, NULL, UUID_TO_BIN(?))',
      [invitation, digest, randomUUID()],
    );
    await applyMigrations();
    const suffix = randomUUID().slice(0, 8);
    const candidates = ['first-' + suffix, 'second-' + suffix].map((username) => registerAccount(pool, {
      username,
      password: 'correct horse battery staple',
      confirmation: 'correct horse battery staple',
      invitationCode: code,
    }));
    const results = await Promise.all(candidates);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.filter((result) => !result.ok && result.code === 'invalid_invitation').length, 1);
    const [[usage]] = await pool.query('SELECT used_count FROM invitations WHERE code_digest = ?', [digest]) as [[{ used_count: number }], unknown];
    assert.equal(usage?.used_count, 1);

    const winner = results.find((result) => result.ok);
    assert.ok(winner?.ok);
    const verifyCredentials = await createCredentialVerifier(pool);
    assert.deepEqual(await verifyCredentials(winner.username, 'correct horse battery staple'), {
      accountId: winner.accountId,
      username: winner.username,
    });
    assert.equal(await verifyCredentials(winner.username, 'incorrect password'), null);

    const [rows] = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('messages', 'device_auth_keys', 'message_keys', 'admin_audit_events')",
    );
    assert.deepEqual(rows, []);
    const [auditRows] = await auditPool.query(
      "SELECT 1 AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'admin_audit_events'",
    );
    assert.deepEqual(auditRows, [{ present: 1 }]);
  } finally {
    await Promise.all([pool.end(), auditPool.end()]);
  }
});
