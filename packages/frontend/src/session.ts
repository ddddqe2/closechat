/*
 * Session lifecycle for the browser: device identity, sign-in, handshake, restore after
 * reload and periodic token refresh. The device id persists; auth keys never do, so a
 * reload performs a fresh handshake and re-seals queued deliveries with the new key.
 */
import { performHandshake, pinnedFingerprint, type DeviceSession } from '@closechat/shared/client-crypto';
import { ApiError, api, describeError, setAccessToken, type SessionIdentity, type UserProfile } from './api.ts';
import { sessionStore } from './stores.ts';
import { evaluateFingerprint, randomUuid } from './platform-crypto.ts';

const deviceStoragePrefix = 'closechat.device.';
const refreshIntervalMs = 10 * 60 * 1000;
const retryDelayMs = 20 * 1000;

/**
 * Device identity per account. The server's device table keys on device_id alone, so one
 * browser could otherwise be bound to a single account forever: the second account on that
 * browser had its insert ignored and every sign-in answered as a credential failure.
 */
export function deviceId(username: string): string {
  const key = deviceStoragePrefix + username.trim().toLowerCase();
  try {
    const stored = localStorage.getItem(key);
    if (stored && /^[0-9a-f-]{36}$/.test(stored)) return stored;
  } catch { /* Storage can be unavailable; a fresh id still binds this tab only. */ }
  const created = randomUuid();
  try { localStorage.setItem(key, created); } catch { /* The session survives until reload. */ }
  return created;
}

const fingerprintKey = 'closechat.server-fingerprint';

function storedFingerprint(): string | null {
  try { return localStorage.getItem(fingerprintKey); } catch { return null; }
}

/** Records the fingerprint on first contact and refuses a silent substitution afterwards. */
async function handshake(): Promise<DeviceSession> {
  const material = await api.handshakeFingerprint();
  const decision = evaluateFingerprint(storedFingerprint(), material.fingerprint);
  if (decision === 'changed') {
    throw new Error('服务器公钥指纹与这台设备首次连接时不一致，连接已中止；如果确实换过密钥，请在设置里清除已记住的指纹');
  }
  // The pinned key is whatever this server published; trust comes from the first-use record
  // and the fingerprint shown in settings, not from a value compiled into the build.
  const keys = await performHandshake(material.public_key, material.fingerprint, api.handshakeTransport);
  if (decision === 'first') {
    try { localStorage.setItem(fingerprintKey, material.fingerprint.toLowerCase()); } catch { /* private mode */ }
  }
  return keys;
}

export function rememberedFingerprint(): string | null { return storedFingerprint(); }

export function forgetFingerprint(): void {
  try { localStorage.removeItem(fingerprintKey); } catch { /* private mode */ }
}

async function enter(identity: SessionIdentity): Promise<void> {
  const keys = await handshake();
  const profile = await api.profile();
  sessionStore.set({
    identity: { account_id: identity.account_id, username: identity.username, device_id: identity.device_id, session_id: identity.session_id },
    device: keys, profile, phase: 'authenticated', problem: '',
  });
}

let booting: Promise<void> | null = null;

/** Called once at startup; a missing or expired refresh cookie lands on the sign-in page. */
export function bootSession(): Promise<void> {
  booting ??= (async () => {
    try {
      const identity = await api.refresh();
      await enter(identity);
    } catch (error) {
      setAccessToken('');
      const message = error instanceof ApiError && error.status === 0 ? describeError(error) : '';
      sessionStore.set({ identity: null, device: null, profile: null, phase: 'unauthenticated', problem: message });
    } finally {
      booting = null;
    }
  })();
  return booting;
}

export async function signIn(username: string, password: string): Promise<void> {
  const identity = await api.login(username.trim(), password, deviceId(username));
  await enter(identity);
}

export async function signOut(): Promise<void> {
  try { await api.logout(); } catch { /* Revocation may fail offline; local state is cleared regardless. */ }
  sessionStore.set({ identity: null, device: null, profile: null, phase: 'unauthenticated', problem: '' });
}

export async function reloadProfile(): Promise<UserProfile> {
  const profile = await api.profile();
  const current = sessionStore.get();
  sessionStore.set({ ...current, profile });
  return profile;
}

export function saveProfile(profile: UserProfile): void {
  const current = sessionStore.get();
  sessionStore.set({ ...current, profile });
}

/** Keeps the short-lived access token fresh; a rejected refresh ends the session. */
export function startTokenRefresh(onExpired: () => void): () => void {
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const identity = await api.refresh();
      const current = sessionStore.get();
      sessionStore.set({ ...current, identity: {
        account_id: identity.account_id, username: identity.username,
        device_id: identity.device_id, session_id: identity.session_id,
      } });
    } catch (error) {
      // A restarting server or a dropped connection is not a rejected session: only an
      // explicit 400/401 ends it, everything else retries on the next short tick.
      const rejected = error instanceof ApiError && (error.status === 400 || error.status === 401);
      if (stopped) return;
      if (rejected) onExpired();
      else window.setTimeout(() => { void tick(); }, retryDelayMs);
    }
  };
  const timer = window.setInterval(() => { void tick(); }, refreshIntervalMs);
  return () => { stopped = true; window.clearInterval(timer); };
}
