/*
 * Argon2id hashing used by chat credentials and the root administrator alike.
 * The cost parameters are fixed so a login always performs the same work whether or
 * not the account exists.
 */
import { argon2id, hash, verify } from 'argon2';

const policy = { type: argon2id, memoryCost: 65_536, timeCost: 3, parallelism: 1, hashLength: 32 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, policy);
}

export function verifyPassword(encoded: string, password: string): Promise<boolean> {
  return verify(encoded, password);
}

/** A verifier must still spend Argon2id time when no credential row matched. */
export async function createDummyHash(): Promise<string> {
  return hash('closechat-dummy-credential', policy);
}
