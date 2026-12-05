/*
 * Creates a chat account and consumes an invitation as one MySQL transaction.
 * Password hashing happens before row locks; private key material is outside this database.
 */
import { createHash, randomUUID } from 'node:crypto';
import { argon2id, hash, verify } from 'argon2';
import type { Pool } from 'mysql2/promise';
import { inspectInvitation, registrationSchema } from '@closechat/shared/auth';
import { normalizeUsername } from '@closechat/shared/profile';

export type RegistrationResult =
  | { ok: true; accountId: string; username: string }
  | { ok: false; code: 'invalid_registration' | 'invalid_invitation' | 'username_unavailable' | 'registration_unavailable' };

type InviteRow = { max_uses: number; used_count: number; expires_at: Date | null; revoked_at: Date | null };

const passwordPolicy = { type: argon2id, memoryCost: 65_536, timeCost: 3, parallelism: 1, hashLength: 32 };

export async function createCredentialVerifier(pool: Pick<Pool, 'execute'>) {
  const dummyHash = await hash(randomUUID(), passwordPolicy);
  return async (username: unknown, password: unknown): Promise<{ accountId: string; username: string } | null> => {
    const canonical = normalizeUsername(username);
    if (!canonical || typeof password !== 'string' || !password || password.length > 256) return null;
    const [rows] = await pool.execute(
      'SELECT BIN_TO_UUID(u.account_id) AS account_id, u.status, c.password_hash FROM users u INNER JOIN account_credentials c ON c.account_id = u.account_id WHERE u.username = ?',
      [canonical],
    );
    const row = (rows as Array<{ account_id: string; status: string; password_hash: string }>)[0];
    const matches = await verify(row?.password_hash ?? dummyHash, password);
    return row?.status === 'active' && matches ? { accountId: row.account_id, username: canonical } : null;
  };
}

const genericInviteFailure: RegistrationResult = { ok: false, code: 'invalid_invitation' };

export async function registerAccount(pool: Pick<Pool, 'getConnection'>, input: unknown): Promise<RegistrationResult> {
  const parsed = registrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid_registration' };

  const candidate = parsed.data;
  const passwordHash = await hash(candidate.password, passwordPolicy);
  const invitationDigest = createHash('sha256').update(candidate.invitationCode, 'utf8').digest();
  const accountId = randomUUID();
  const connection = await pool.getConnection();
  let hasTransaction = false;
  let canRelease = true;
  try {
    await connection.beginTransaction();
    hasTransaction = true;
    const [rows] = await connection.execute(
      'SELECT max_uses, used_count, expires_at, revoked_at FROM invitations WHERE code_digest = ? FOR UPDATE',
      [invitationDigest],
    );
    const now = new Date();
    const invitation = (rows as InviteRow[])[0];
    const state = invitation && {
      digest: invitationDigest.toString('hex'),
      remainingUses: invitation.max_uses - invitation.used_count,
      expiresAt: invitation.expires_at?.getTime() ?? null,
      revokedAt: invitation.revoked_at?.getTime() ?? null,
    };
    if (inspectInvitation(state ?? null, now.getTime()) !== 'valid') {
      await connection.rollback();
      return genericInviteFailure;
    }
    await connection.execute(
      'INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, ?)',
      [accountId, candidate.username, candidate.username, now],
    );
    await connection.execute(
      'INSERT INTO account_credentials (account_id, password_hash) VALUES (UUID_TO_BIN(?), ?)',
      [accountId, passwordHash],
    );
    const [updated] = await connection.execute(
      'UPDATE invitations SET used_count = used_count + 1 WHERE code_digest = ? AND revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?)',
      [invitationDigest, now],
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
    if (canRelease) connection.release();
  }
}
