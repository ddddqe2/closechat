/*
 * Process-local implementation of the delivery contract, used for development and
 * for exercising the gateway without a database. Restarting it loses state by design.
 */
import type { AppendInput, AppendResult, DeviceKeyStore, HistoryQuery, MessageStore, StoredMessage } from '@closechat/shared/chat-store';
import type { ConversationState } from '@closechat/shared/protocol';

interface Conversation {
  id: string;
  chatType: 'cloud';
  participants: string[];
  seq: number;
  createdAt: number;
}

const preview = (body: string): string => (body.length > 120 ? body.slice(0, 120) + '…' : body);

export class MemoryStore implements MessageStore {
  private readonly conversations = new Map<string, Conversation>();
  private readonly messages = new Map<string, StoredMessage[]>();
  private readonly idempotency = new Map<string, StoredMessage>();
  private readonly queues = new Map<string, StoredMessage[]>();
  private readonly reads = new Map<string, number>();
  private readonly friendPairs = new Map<string, Set<string>>();
  private readonly devices = new Map<string, string[]>();
  private readonly conversationFriends = new Set<string>();

  registerDevice(accountId: string, deviceId: string): void {
    const list = this.devices.get(accountId) ?? [];
    if (!list.includes(deviceId)) list.push(deviceId);
    this.devices.set(accountId, list);
  }

  addConversation(id: string, participants: string[], friends = true): void {
    this.conversations.set(id, { id, chatType: 'cloud', participants, seq: 0, createdAt: Date.now() });
    if (!friends) return;
    this.conversationFriends.add(id);
    for (const account of participants) {
      const peers = this.friendPairs.get(account) ?? new Set<string>();
      for (const other of participants) if (other !== account) peers.add(other);
      this.friendPairs.set(account, peers);
    }
  }

  async participants(conversationId: string): Promise<string[]> {
    return this.conversations.get(conversationId)?.participants.slice() ?? [];
  }

  async devicesOf(accountId: string): Promise<string[]> {
    return (this.devices.get(accountId) ?? []).slice();
  }

  async friendsOf(accountId: string) {
    return [...(this.friendPairs.get(accountId) ?? [])].map(peer => ({
      account_id: peer, username: peer, nickname: peer, avatar: null, shares_presence: true,
    }));
  }

  async pendingRequests() {
    return [];
  }

  async append(input: AppendInput): Promise<AppendResult> {
    const key = input.senderAccountId + ':' + input.senderDeviceId + ':' + input.clientMsgId;
    const existing = this.idempotency.get(key);
    if (existing) return { stored: existing, duplicate: true };
    const conversation = this.conversations.get(input.conversationId);
    if (!conversation) throw new Error('conversation_missing');
    conversation.seq += 1;
    const stored: StoredMessage = {
      conversation_id: conversation.id,
      server_msg_id: conversation.id + ':' + conversation.seq,
      seq: conversation.seq,
      sender_account_id: input.senderAccountId,
      sender_device_id: input.senderDeviceId,
      chat_type: 'cloud',
      body: input.body,
      created_at: input.now,
    };
    const list = this.messages.get(conversation.id) ?? [];
    list.push(stored);
    this.messages.set(conversation.id, list);
    this.idempotency.set(key, stored);
    for (const account of conversation.participants) {
      for (const device of this.devices.get(account) ?? []) {
        const queue = this.queues.get(device) ?? [];
        queue.push(stored);
        this.queues.set(device, queue);
      }
    }
    return { stored, duplicate: false };
  }

  async history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]> {
    const all = this.messages.get(conversationId) ?? [];
    const filtered = all.filter(message =>
      (query.afterSeq === undefined || message.seq > query.afterSeq)
      && (query.beforeSeq === undefined || message.seq < query.beforeSeq));
    // Same shape as the SQL adapter: a backward page is the last N rows, returned oldest-first.
    if (query.order === 'descending') return filtered.slice(-query.limit);
    return filtered.slice(0, query.limit);
  }

  async conversationFor(accountId: string, conversationId: string): Promise<ConversationState | null> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || !conversation.participants.includes(accountId)) return null;
    const peer = conversation.participants.find((id) => id !== accountId) ?? accountId;
    const last = this.messages.get(conversationId)?.at(-1);
    const read = this.reads.get(accountId + '|' + conversationId) ?? 0;
    return {
      conversation_id: conversationId,
      peer_account_id: peer, peer_username: peer, peer_nickname: peer, peer_avatar: null,
      last_seq: conversation.seq,
      last_message_at: last?.created_at ?? conversation.createdAt,
      last_message: last ? { seq: last.seq, text: preview(last.body), at: last.created_at, sender_account_id: last.sender_account_id } : null,
      unread: (this.messages.get(conversationId) ?? []).filter((m) => m.seq > read && m.sender_account_id !== accountId).length,
      is_friend: await this.isFriend(accountId, conversationId),
      presence: 'unknown',
    };
  }

  async listConversations(accountId: string): Promise<ConversationState[]> {
    const result: ConversationState[] = [];
    for (const conversation of this.conversations.values()) {
      if (!conversation.participants.includes(accountId)) continue;
      const state = await this.conversationFor(accountId, conversation.id);
      if (state) result.push(state);
    }
    return result.sort((a, b) => b.last_message_at - a.last_message_at);
  }

  async markRead(accountId: string, conversationId: string, seq: number): Promise<ConversationState> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || !conversation.participants.includes(accountId)) throw new Error('conversation_missing');
    const bounded = Math.min(seq, conversation.seq);
    const key = accountId + '|' + conversationId;
    const previous = this.reads.get(key) ?? 0;
    if (bounded > previous) this.reads.set(key, bounded);
    const state = await this.conversationFor(accountId, conversationId);
    if (!state) throw new Error('conversation_missing');
    return state;
  }

  async confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void> {
    const ids = new Set(messageIds);
    this.queues.set(deviceId, (this.queues.get(deviceId) ?? []).filter(message => !ids.has(message.server_msg_id)));
  }

  async drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]> {
    const queue = this.queues.get(deviceId) ?? [];
    return queue.filter((message) => message.seq > cursor).slice(0, limit);
  }

  async isFriend(accountId: string, conversationId: string): Promise<boolean> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) return false;
    return conversation.participants.includes(accountId) && this.conversationFriends.has(conversationId);
  }
}

export class MemoryDeviceKeys implements DeviceKeyStore {
  private readonly sealed = new Map<string, { open: (packet: Buffer) => Awaited<ReturnType<DeviceKeyStore['openFromDevice']>>; seal: (plaintext: Buffer) => Buffer }>();

  register(deviceId: string, keys: { open: (packet: Buffer) => Awaited<ReturnType<DeviceKeyStore['openFromDevice']>>; seal: (plaintext: Buffer) => Buffer }): void {
    this.sealed.set(deviceId, keys);
  }

  async sealForDevice(deviceId: string, plaintext: Buffer): Promise<string> {
    const entry = this.sealed.get(deviceId);
    if (!entry) throw new Error('device_unknown');
    return entry.seal(plaintext).toString('base64');
  }

  async openFromDevice(deviceId: string, packet: Buffer): ReturnType<DeviceKeyStore['openFromDevice']> {
    const entry = this.sealed.get(deviceId);
    if (!entry) throw new Error('device_unknown');
    return entry.open(packet);
  }
}
