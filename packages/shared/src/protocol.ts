/*
 * Defines the WebSocket envelope shared by the browser client and the push server.
 * Every server frame either answers a request_id or carries a monotonic cursor, so a
 * reconnecting client can merge without guessing what it missed.
 */
export type ChatType = 'cloud' | 'secret';
export type Presence = 'online' | 'offline' | 'unknown';

export const PROTOCOL_VERSION = 1;

/** Canonical avatar wire form shared by profiles, friend lists and conversation peers. */
export type AvatarData = string | null;

export type ClientFrame =
  | { type: 'auth'; request_id: string; token: string; device_id: string; protocol: number }
  | { type: 'sync.request'; request_id: string; cursors: Array<{ conversation_id: string; after_seq: number }> }
  | { type: 'message.send'; request_id: string; client_msg_id: string; conversation_id: string; chat_type: ChatType; ciphertext: string }
  | { type: 'sync.ack'; message_ids: string[] }
  | { type: 'message.read'; conversation_id: string; seq: number }
  | { type: 'ping'; nonce: string };

export type ServerFrame =
  | { type: 'connection.ready'; request_id: string; session_id: string; device_id: string; server_salt: string; protocol: number }
  | { type: 'sync.response'; request_id: string; messages: DeliveredMessage[]; conversations: ConversationState[];
      friends: FriendState[]; requests: FriendRequestState[]; presence: Record<string, Presence>; cursor: number }
  | { type: 'message.ack'; request_id: string; client_msg_id: string; server_msg_id: string; seq: number }
  | { type: 'message.new'; message: DeliveredMessage }
  | { type: 'conversation.update'; conversation: ConversationState }
  | { type: 'presence.update'; account_id: string; status: Presence; devices: number }
  | { type: 'friend.request'; request: FriendRequestState }
  | { type: 'friend.accepted'; friend: FriendState }
  | { type: 'friend.rejected'; account_id: string }
  | { type: 'friend.removed'; account_id: string }
  | { type: 'pong'; nonce: string }
  | { type: 'error'; request_id: string | null; code: ErrorCode; message: string };

export type ErrorCode =
  | 'auth_required' | 'auth_failed' | 'protocol_mismatch' | 'invalid_frame'
  | 'not_a_member' | 'not_friends' | 'secret_unsupported' | 'duplicate_conflict' | 'rate_limited'
  | 'server_busy' | 'internal';

export interface DeliveredMessage {
  conversation_id: string;
  server_msg_id: string;
  seq: number;
  sender_account_id: string;
  sender_device_id: string;
  chat_type: ChatType;
  /** Sealed with the receiving device's own auth_key; never the sender's envelope. */
  ciphertext: string;
  created_at: number;
}

/** Latest message preview kept in the conversation list; the server decrypts it for the list only. */
export interface MessagePreview {
  seq: number;
  text: string;
  at: number;
  sender_account_id: string;
}

export interface ConversationState {
  conversation_id: string;
  peer_account_id: string;
  peer_username: string;
  peer_nickname: string;
  peer_avatar: AvatarData;
  last_seq: number;
  last_message_at: number;
  last_message: MessagePreview | null;
  unread: number;
  is_friend: boolean;
  presence: Presence;
}

export interface FriendState {
  account_id: string;
  username: string;
  nickname: string;
  avatar: AvatarData;
  presence: Presence;
}

export interface FriendRequestState {
  account_id: string;
  username: string;
  nickname: string;
  avatar: AvatarData;
  requested_at: number;
}

const limit = (value: unknown, max: number): boolean => typeof value === 'string' && value.length > 0 && value.length <= max;

/** Structural validation only; authorization and crypto happen server side. */
export function parseClientFrame(input: unknown): ClientFrame | null {
  if (!input || typeof input !== 'object') return null;
  const frame = input as Record<string, unknown>;
  switch (frame.type) {
    case 'auth':
      return limit(frame.request_id, 64) && typeof frame.token === 'string' && frame.token.length <= 4096
        && limit(frame.device_id, 64) && frame.protocol === PROTOCOL_VERSION ? frame as ClientFrame : null;
    case 'sync.request':
      return limit(frame.request_id, 64) && Array.isArray(frame.cursors) && frame.cursors.length <= 200
        && frame.cursors.every((item) => item && typeof item === 'object'
          && limit((item as Record<string, unknown>).conversation_id, 64)
          && Number.isSafeInteger((item as Record<string, unknown>).after_seq)
          && ((item as Record<string, unknown>).after_seq as number) >= 0)
        ? frame as ClientFrame : null;
    case 'message.send':
      return limit(frame.request_id, 64) && limit(frame.client_msg_id, 64) && limit(frame.conversation_id, 64)
        && (frame.chat_type === 'cloud' || frame.chat_type === 'secret')
        && typeof frame.ciphertext === 'string' && frame.ciphertext.length > 0 && frame.ciphertext.length <= 1_048_576
        ? frame as ClientFrame : null;
    case 'sync.ack':
      return Array.isArray(frame.message_ids) && frame.message_ids.length > 0 && frame.message_ids.length <= 200
        && frame.message_ids.every(id => limit(id, 64)) ? frame as ClientFrame : null;
    case 'message.read':
      return limit(frame.conversation_id, 64) && Number.isSafeInteger(frame.seq) && (frame.seq as number) >= 0
        ? frame as ClientFrame : null;
    case 'ping':
      return limit(frame.nonce, 64) ? frame as ClientFrame : null;
    default:
      return null;
  }
}
