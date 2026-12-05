import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCredentialVerifier, registerAccount } from '../packages/api-server/src/registration.ts';
import { inspectInvitation, registrationSchema } from '../packages/shared/src/auth.ts';

const valid = { username: 'Alice-Dev', password: 'correct horse battery staple', confirmation: 'correct horse battery staple', invitationCode: 'invite-code-123456' };

test('normalizes username and rejects unknown registration fields', () => {
  assert.equal(registrationSchema.parse(valid).username, 'alice-dev');
  assert.equal(registrationSchema.safeParse({ ...valid, isAdmin: true }).success, false);
});

test('reports field-specific username, password and confirmation errors', () => {
  assert.equal(registrationSchema.safeParse({ ...valid, username: '-bad' }).success, false);
  assert.equal(registrationSchema.safeParse({ ...valid, password: 'short', confirmation: 'short' }).success, false);
  const mismatch = registrationSchema.safeParse({ ...valid, confirmation: 'different password' });
  assert.equal(mismatch.success, false);
  if (!mismatch.success) assert.deepEqual(mismatch.error.issues[0]?.path, ['confirmation']);
});

test('invitation validation fails closed at expiry, exhaustion and revocation boundaries', () => {
  const open = { digest: 'digest', remainingUses: 1, expiresAt: 1000, revokedAt: null };
  assert.equal(inspectInvitation(null, 1), 'missing');
  assert.equal(inspectInvitation(open, 999), 'valid');
  assert.equal(inspectInvitation(open, 1000), 'expired');
  assert.equal(inspectInvitation({ ...open, remainingUses: 0 }, 1), 'exhausted');
  assert.equal(inspectInvitation({ ...open, revokedAt: 1 }, 1), 'revoked');
  assert.equal(inspectInvitation({ ...open, expiresAt: null }, 1), 'valid');
});

function registrationFixture(mode: 'valid' | 'expired' | 'credential-failure' | 'duplicate' | 'no-update') {
  const calls: string[] = [];
  const passwords: string[] = [];
  const connection = {
    async beginTransaction() { calls.push('begin'); },
    async execute(sql: string, values: unknown[]) {
      if (sql.startsWith('SELECT')) {
        calls.push('lock');
        assert.match(sql, /FOR UPDATE$/);
        assert.equal(Buffer.isBuffer(values[0]), true);
        return [[{ max_uses: 1, used_count: 0, expires_at: mode === 'expired' ? new Date(0) : null, revoked_at: null }]];
      }
      if (sql.startsWith('INSERT INTO users')) {
        calls.push('user');
        assert.equal(values[1], 'alice-dev');
        if (mode === 'duplicate') throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      } else if (sql.startsWith('INSERT INTO account_credentials')) {
        calls.push('credential');
        passwords.push(String(values[1]));
        if (mode === 'credential-failure') throw new Error('fixture insert failure');
      } else if (sql.startsWith('UPDATE invitations')) {
        calls.push('consume');
        return [{ affectedRows: mode === 'no-update' ? 0 : 1 }];
      } else assert.fail('Unexpected SQL');
      return [{ affectedRows: 1 }];
    },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() { calls.push('release'); },
    destroy() { calls.push('destroy'); },
  };
  return { calls, passwords, pool: { async getConnection() { return connection; } } as unknown as Parameters<typeof registerAccount>[0] };
}

test('registration locks the invite, stores an Argon2id hash and commits all writes', async () => {
  const fixture = registrationFixture('valid');
  const result = await registerAccount(fixture.pool, valid);
  assert.equal(result.ok, true);
  assert.deepEqual(fixture.calls, ['begin', 'lock', 'user', 'credential', 'consume', 'commit', 'release']);
  assert.match(fixture.passwords[0] ?? '', /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  const other = registrationFixture('valid');
  await registerAccount(other.pool, valid);
  assert.notEqual(fixture.passwords[0], other.passwords[0]);
});

test('registration rolls back on expired invitation, duplicate name, credential failure and zero-row consumption', async () => {
  const cases = [
    ['expired', 'invalid_invitation', ['begin', 'lock', 'rollback', 'release']],
    ['duplicate', 'username_unavailable', ['begin', 'lock', 'user', 'rollback', 'release']],
    ['credential-failure', 'registration_unavailable', ['begin', 'lock', 'user', 'credential', 'rollback', 'release']],
    ['no-update', 'registration_unavailable', ['begin', 'lock', 'user', 'credential', 'consume', 'rollback', 'release']],
  ] as const;
  for (const [mode, code, expected] of cases) {
    const fixture = registrationFixture(mode);
    assert.deepEqual(await registerAccount(fixture.pool, valid), { ok: false, code });
    assert.deepEqual(fixture.calls, expected);
  }
});

test('credential verification grants only active, matching accounts', async () => {
  const fixture = registrationFixture('valid');
  assert.equal((await registerAccount(fixture.pool, valid)).ok, true);
  let status = 'active';
  const verifyCredentials = await createCredentialVerifier({
    async execute(_sql: string, values: string[]) {
      return [values[0] === 'alice-dev' ? [{ account_id: 'account-a', status, password_hash: fixture.passwords[0] }] : []];
    },
  } as unknown as Parameters<typeof createCredentialVerifier>[0]);
  assert.deepEqual(await verifyCredentials('ALICE-DEV', valid.password), { accountId: 'account-a', username: 'alice-dev' });
  assert.equal(await verifyCredentials('alice-dev', 'wrong password'), null);
  assert.equal(await verifyCredentials('other-dev', valid.password), null);
  status = 'suspended';
  assert.equal(await verifyCredentials('alice-dev', valid.password), null);
});
