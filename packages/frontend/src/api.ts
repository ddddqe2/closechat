/*
 * HTTP client for the versioned chat API. The access token lives only in memory; the
 * refresh token is an HttpOnly cookie, so a reload restores the session without ever
 * exposing long-lived credentials to page script.
 */
import { EP } from '@closechat/shared/endpoints';
import type { HandshakeTransport } from '@closechat/shared/client-crypto';

export interface SessionIdentity {
  account_id: string;
  username: string;
  device_id: string;
  access_token: string;
  access_expires_at: number;
  session_id: string;
}

export interface PrivacySettings {
  profile: 'public' | 'friends' | 'self';
  nickname: 'public' | 'friends' | 'self';
  bio: 'public' | 'friends' | 'self';
  joinedAt: 'public' | 'friends' | 'self';
  isSearchable: boolean;
  sharesPresence: boolean;
}

export interface UserProfile {
  account_id: string;
  username: string;
  nickname: string;
  bio: string;
  joined_at: string;
  avatar: string | null;
  privacy: PrivacySettings;
  /** Renames left today; the server owns the counter. */
  username_changes_remaining?: number;
}

export interface ProfileView {
  username: string;
  avatar: string | null;
  nickname?: string;
  bio?: string;
  joinedAt?: string;
  presence?: 'online' | 'offline' | 'unknown';
  relationship: 'guest' | 'self' | 'friend' | 'available' | 'pending_in' | 'pending_out';
  homepageAvailable: boolean;
}

export interface Friend {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  presence: 'online' | 'offline' | 'unknown';
}

export interface FriendRequest {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  requested_at: number;
}

export interface ConversationSummary {
  seq: number;
  text: string;
  at: number;
  sender_account_id: string;
}

export interface Conversation {
  conversation_id: string;
  peer_account_id: string;
  peer_username: string;
  peer_nickname: string;
  peer_avatar: string | null;
  last_seq: number;
  last_message_at: number;
  last_message: ConversationSummary | null;
  unread: number;
  is_friend: boolean;
  presence: 'online' | 'offline' | 'unknown';
}

export interface HistoryMessage {
  seq: number;
  ciphertext: string;
  sender: string;
  at: number;
}

export class ApiError extends Error {
  readonly code: string;

  readonly status: number;

  readonly fields: Record<string, string>;

  constructor(code: string, status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.fields = fields;
  }
}

let accessToken = '';

export function setAccessToken(token: string): void { accessToken = token; }

export function hasAccessToken(): boolean { return accessToken.length > 0; }

export function currentAccessToken(): string { return accessToken; }

function headersFor(init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  if (accessToken) headers.set('authorization', 'Bearer ' + accessToken);
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') headers.set('x-closechat-request', '1');
  return headers;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: headersFor(init), credentials: 'same-origin' });
  } catch {
    throw new ApiError('network', 0, '网络不可用，请检查连接');
  }
  const payload = await response.json().catch(() => null) as
    { code?: unknown; message?: unknown; data?: unknown } | null;
  if (!response.ok) {
    const code = typeof payload?.code === 'string' ? payload.code : 'request_failed';
    const message = typeof payload?.message === 'string' ? payload.message : '请求失败';
    const fields = (payload?.data as { fields?: Record<string, string> } | null)?.fields ?? {};
    throw new ApiError(code, response.status, message, fields);
  }
  return (payload?.data ?? null) as T;
}

const send = <T>(path: string, body: unknown, method = 'POST') => call<T>(path, { method, body: JSON.stringify(body) });

let refreshInFlight: Promise<SessionIdentity> | null = null;

export const api = {
  register: (input: { username: string; password: string; confirmation: string; invitationCode: string }) =>
    send<{ accountId: string; username: string }>(EP.auth.register, input),
  async login(username: string, password: string, deviceId: string): Promise<SessionIdentity> {
    const identity = await send<SessionIdentity>(EP.auth.login, { username, password, device_id: deviceId });
    setAccessToken(identity.access_token);
    return identity;
  },
  /**
   * Refresh tokens rotate on every use, and the server treats a second use as a replay.
   * Two callers in the same tab must therefore share one request instead of racing.
   */
  refresh(): Promise<SessionIdentity> {
    refreshInFlight ??= send<SessionIdentity>(EP.auth.refresh, {})
      .then((identity) => { setAccessToken(identity.access_token); return identity; })
      .finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  },
  async logout(): Promise<void> {
    await send<null>(EP.auth.logout, {});
    setAccessToken('');
  },
  handshakeFingerprint: () => call<{ fingerprint: string; public_key: string }>(EP.auth.handshake),
  handshakeTransport: {
    start: (clientNonce: string) => send<{ pq: string; serverNonce: string; salt: string; fingerprint: string }>(EP.auth.handshake + '/start', { client_nonce: clientNonce }),
    dh: (serverNonce: string, encryptedParams: string) => send<{ g: number; dhPrime: string; gA: string; sealed: string }>(EP.auth.handshake + '/dh', { server_nonce: serverNonce, encrypted_params: encryptedParams }),
    complete: (serverNonce: string, encryptedGB: string) => send<{ authKeyId: string }>(EP.auth.handshake + '/complete', { server_nonce: serverNonce, encrypted_g_b: encryptedGB }),
  } as HandshakeTransport,
  profile: () => call<UserProfile>(EP.profile.self),
  updateProfile: (patch: { username?: string; nickname?: string; bio?: string; avatar?: string | null; privacy?: Partial<PrivacySettings> }) =>
    call<UserProfile>(EP.profile.self, { method: 'PATCH', body: JSON.stringify(patch) }),
  lookup: (username: string) => call<{ result: { username: string; avatar: string | null; relationship: 'available' | 'friend' | 'pending' | 'self' } | null }>(EP.profile.lookup + '?username=' + encodeURIComponent(username)),
  profileOf: (username: string, card = false) => call<ProfileView>(EP.profile.byUsername(username) + (card ? '?view=card' : '')),
  friends: () => call<{ friends: Friend[] }>(EP.friends.list),
  requests: () => call<{ requests: FriendRequest[] }>(EP.friends.requests),
  friendAction: (action: 'request' | 'accept' | 'reject' | 'remove', username: string) => send<{ status: string }>(EP.friends[action], { username }),
  conversations: () => call<{ conversations: Conversation[] }>(EP.conversations.list),
  openConversation: (username: string) => send<{ conversation_id: string; conversation: Conversation | null }>(EP.conversations.open, { username }),
  history: (conversationId: string, query: { before_seq?: number; after_seq?: number; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.before_seq !== undefined) params.set('before_seq', String(query.before_seq));
    if (query.after_seq !== undefined) params.set('after_seq', String(query.after_seq));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    const suffix = params.toString();
    return call<{ messages: HistoryMessage[]; conversation: Conversation; has_more: boolean; next_before: number | null }>(
      EP.conversations.messages(conversationId) + (suffix ? '?' + suffix : ''),
    );
  },
  markRead: (conversationId: string, seq: number) => send<{ conversation: Conversation }>(EP.conversations.read(conversationId), { seq }),
};

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '操作未能完成，请重试';
}
