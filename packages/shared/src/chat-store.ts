/*
 * Persistence contracts shared by the HTTP and WebSocket server packages.
 * Stored messages carry plaintext bodies; sealing for a device happens at the edge.
 */
import type { MessageHeader } from './crypto.ts';
import type { ChatType, ConversationState } from './protocol.ts';

export interface AppendInput {
  conversationId: string;
  senderAccountId: string;
  senderDeviceId: string;
  clientMsgId: string;
  chatType: ChatType;
  body: string;
  now: number;
}

export interface AppendResult {
  duplicate: boolean;
  stored: StoredMessage;
}

/** A committed message before per-device sealing. */
export interface StoredMessage {
  conversation_id: string;
  server_msg_id: string;
  seq: number;
  sender_account_id: string;
  sender_device_id: string;
  chat_type: ChatType;
  body: string;
  created_at: number;
}

export interface HistoryQuery {
  /** Return messages strictly after this sequence; used for catch-up. */
  afterSeq?: number;
  /** Return messages strictly before this sequence; used for paging backwards. */
  beforeSeq?: number;
  limit: number;
  /** Oldest-first for catch-up, newest-first for a backward page. */
  order: 'ascending' | 'descending';
}

export interface HistoryPageParams { before_seq?: unknown; after_seq?: unknown; limit?: unknown }

const MAX_PAGE = 50;

/**
 * The first page of a conversation is its newest page, read backwards. Treating "no cursor"
 * as an ascending query returns the oldest rows instead, which hides every newer message
 * behind a cursor the UI never had.
 */
export function resolveHistoryQuery(params: HistoryPageParams): HistoryQuery {
  const limit = Number(params.limit);
  const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE) : MAX_PAGE;
  const before = Number(params.before_seq);
  const after = Number(params.after_seq);
  if (Number.isSafeInteger(before) && before >= 0) return { beforeSeq: before, limit: size, order: 'descending' };
  // A catch-up read is the only ascending case, and it always names its cursor.
  if (Number.isSafeInteger(after) && after >= 0) return { afterSeq: after, limit: size, order: 'ascending' };
  return { limit: size, order: 'descending' };
}

export interface MessageStore {
  participants(conversationId: string): Promise<string[]>;
  devicesOf(accountId: string): Promise<string[]>;
  friendsOf(accountId: string): Promise<Array<{ account_id: string; username: string; nickname: string; avatar: string | null; shares_presence: boolean }>>;
  pendingRequests(accountId: string): Promise<Array<{ account_id: string; username: string; nickname: string; avatar: string | null; shares_presence: boolean; requested_at: number }>>;
  append(input: AppendInput): Promise<AppendResult>;
  history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]>;
  conversationFor(accountId: string, conversationId: string): Promise<ConversationState | null>;
  listConversations(accountId: string): Promise<ConversationState[]>;
  markRead(accountId: string, conversationId: string, seq: number): Promise<ConversationState>;
  confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void>;
  drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]>;
  isFriend(accountId: string, conversationId: string): Promise<boolean>;
}

export interface DeviceKeyStore {
  sealForDevice(deviceId: string, plaintext: Buffer): Promise<string>;
  openFromDevice(deviceId: string, packet: Buffer): Promise<{ header: MessageHeader; payload: Buffer }>;
}
