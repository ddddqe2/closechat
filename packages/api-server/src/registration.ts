/*
 * Creates a chat account and consumes an invitation as one MySQL transaction.
 * Password hashing happens before row locks; private key material is outside this database.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { inspectInvitation, normalizeUsername, registrationSchema } from '@closechat/shared/profile';
import { createDummyHash, hashPassword, verifyPassword } from './password.ts';

export type RegistrationResult =
  | { ok: true; accountId: string; username: string }
  | { ok: false; code: 'invalid_registration' | 'invalid_invitation' | 'username_unavailable' | 'registration_unavailable' };

type InviteRow = { max_uses: number; used_count: number; expires_at_ms: number | null; revoked_at_ms: number | null };

export async function createCredentialVerifier(pool: Pick<Pool, 'execute'>) {
  const dummyHash = await createDummyHash();
  return async (username: unknown, password: unknown): Promise<{ accountId: string; username: string } | null> => {
    const canonical = normalizeUsername(username);
    if (!canonical || typeof password !== 'string' || !password || password.length > 256) return null;
    const [rows] = await pool.execute(
      'SELECT BIN_TO_UUID(u.account_id) AS account_id, u.status, c.password_hash FROM users u INNER JOIN account_credentials c ON c.account_id = u.account_id WHERE u.username = ? COLLATE ascii_general_ci',
      [canonical],
    );
    const row = (rows as Array<{ account_id: string; status: string; password_hash: string }>)[0];
    const matches = await verifyPassword(row?.password_hash ?? dummyHash, password);
    return row?.status === 'active' && matches ? { accountId: row.account_id, username: canonical } : null;
  };
}

const genericInviteFailure: RegistrationResult = { ok: false, code: 'invalid_invitation' };

export async function registerAccount(pool: Pick<Pool, 'getConnection'>, input: unknown): Promise<RegistrationResult> {
  const parsed = registrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid_registration' };

  const candidate = parsed.data;
  const passwordHash = await hashPassword(candidate.password);
  const invitationDigest = createHash('sha256').update(candidate.invitationCode, 'utf8').digest();
  const accountId = randomUUID();
  const connection = await pool.getConnection();
  const usernameLock = 'closechat:username:' + candidate.username.toLowerCase();
  let hasTransaction = false;
  let canRelease = true;
  let namedLock = false;
  try {
    await connection.beginTransaction();
    hasTransaction = true;
    const [rows] = await connection.execute(
      'SELECT max_uses, used_count, UNIX_TIMESTAMP(expires_at) * 1000 AS expires_at_ms, UNIX_TIMESTAMP(revoked_at) * 1000 AS revoked_at_ms FROM invitations WHERE code_digest = ? FOR UPDATE',
      [invitationDigest],
    );
    const now = new Date();
    const invitation = (rows as InviteRow[])[0];
    const state = invitation && {
      digest: invitationDigest.toString('hex'),
      remainingUses: invitation.max_uses - invitation.used_count,
      expiresAt: invitation.expires_at_ms === null ? null : Number(invitation.expires_at_ms),
      revokedAt: invitation.revoked_at_ms === null ? null : Number(invitation.revoked_at_ms),
    };
    if (inspectInvitation(state ?? null, now.getTime()) !== 'valid') {
      await connection.rollback();
      return genericInviteFailure;
    }
    // The unique index is case-sensitive, so the case-insensitive answer is decided here,
    // under a named lock keyed by the lowercased name to keep two concurrent sign-ups apart.
    // A driver without named locks (the test fixture) still gets the check below.
    try {
      await connection.execute('SELECT GET_LOCK(?, 3)', [usernameLock]);
      namedLock = true;
    } catch { /* keep going: the pre-insert check still rejects an existing name */ }
    const [taken] = await connection.execute('SELECT 1 FROM users WHERE username = ? COLLATE ascii_general_ci LIMIT 1', [candidate.username]);
    if ((taken as unknown[]).length) {
      await connection.rollback();
      return { ok: false, code: 'username_unavailable' };
    }
    await connection.execute(
      // Visibility is written explicitly so a fresh account starts public; the column
      // defaults predate that decision and a MODIFY is not an allowed schema change.
      'INSERT INTO users (account_id, username, nickname, joined_at, profile_visibility, nickname_visibility, bio_visibility, joined_at_visibility, searchable, shares_presence)'
      + " VALUES (UUID_TO_BIN(?), ?, ?, FROM_UNIXTIME(? / 1000), 'public', 'public', 'public', 'public', TRUE, TRUE)",
      [accountId, candidate.username, candidate.username, now.getTime()],
    );
    await connection.execute(
      'INSERT INTO account_credentials (account_id, password_hash) VALUES (UUID_TO_BIN(?), ?)',
      [accountId, passwordHash],
    );
    const [updated] = await connection.execute(
      'UPDATE invitations SET used_count = used_count + 1 WHERE code_digest = ? AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > FROM_UNIXTIME(? / 1000))',
      [invitationDigest, now.getTime()],
    );
    if ((updated as { affectedRows: number }).affectedRows !== 1) throw new Error('invitation_race');
    await connection.commit();
    return { ok: true, accountId, username: candidate.username };
  } catch (error) {
    if (hasTransaction) {
      try { await connection.rollback(); } catch {
        canRelease = false;
        connection.destroy();
        return { ok: false, code: 'registration_unavailable' };
      }
    }
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      return { ok: false, code: 'username_unavailable' };
    }
    return { ok: false, code: 'registration_unavailable' };
  } finally {
    if (namedLock) await connection.execute('SELECT RELEASE_LOCK(?)', [usernameLock]).catch(() => undefined);
    if (canRelease) connection.release();
  }
}
