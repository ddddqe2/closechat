/*
 * MySQL adapters for the push server contract and chat session bookkeeping.
 * Message bodies are sealed with AES-256-GCM before insert; device auth keys live in a
 * separate key database and are sealed with the deployment KEK. Conversation summaries
 * are decrypted server side because this service is semi-end-to-end by design.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import type { ConversationState } from '@closechat/shared/protocol';
import type { AppendInput, AppendResult, DeviceKeyStore, HistoryQuery, MessageStore, StoredMessage } from '@closechat/shared/chat-store';
import type { SessionPorts } from './session.ts';
import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '@closechat/shared/crypto';

const GCM_TAG = 16;
const PREVIEW_LIMIT = 120;
const MAX_LISTED_CONVERSATIONS = 200;

function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function open(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length <= 12 + GCM_TAG) throw new Error('invalid_sealed_body');
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(12, 12 + GCM_TAG);
  const ciphertext = sealed.subarray(12 + GCM_TAG);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const messageColumns = `BIN_TO_UUID(m.conversation_id) AS conversation_id, m.seq, BIN_TO_UUID(m.message_id) AS message_id,
  BIN_TO_UUID(m.sender_account_id) AS sender_account_id, BIN_TO_UUID(m.sender_device_id) AS sender_device_id,
  m.chat_type, m.body_ciphertext, m.created_at`;

/** A rotated refresh token stays usable this long, so concurrent pages cannot log each other out. */
const refreshGraceMs = 60_000;

export class MySqlChatStore implements MessageStore, DeviceKeyStore, SessionPorts {
  private readonly bodyKey: Buffer;

  private readonly kek: Buffer;

  private readonly business: Pool;

  private readonly keys: Pool;

  constructor(business: Pool, keys: Pool, messageKey: string, kekKey: string) {
    this.business = business;
    this.keys = keys;
    this.bodyKey = Buffer.from(messageKey, 'base64url');
    this.kek = Buffer.from(kekKey, 'base64url');
    if (this.bodyKey.length !== 32 || this.kek.length !== 32) {
      throw new Error('Message key and KEK must each decode to 32 bytes');
    }
  }

  async participants(conversationId: string): Promise<string[]> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id FROM conversation_members WHERE conversation_id = UUID_TO_BIN(?)',
      [conversationId],
    );
    return (rows as Array<{ account_id: string }>).map((row) => row.account_id);
  }

  async devicesOf(accountId: string): Promise<string[]> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(device_id) AS device_id FROM devices WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [accountId],
    );
    return (rows as Array<{ device_id: string }>).map((row) => row.device_id);
  }

  async friendsOf(accountId: string) {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, u.nickname, u.avatar_base64, u.shares_presence
         FROM friends f JOIN users u ON u.account_id = f.friend_id
        WHERE f.account_id = UUID_TO_BIN(?) AND f.status = 'accepted' AND u.status = 'active'
        ORDER BY u.username`,
      [accountId],
    );
    return (rows as Array<Record<string, any>>).map(row => ({
      account_id: row.account_id, username: row.username, nickname: row.nickname,
      avatar: (row.avatar_base64 as string | null) ?? null, shares_presence: Boolean(row.shares_presence),
    }));
  }

  async pendingRequests(accountId: string) {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, u.nickname, u.avatar_base64, u.shares_presence,
              UNIX_TIMESTAMP(f.updated_at) * 1000 AS requested_at
         FROM friends f JOIN users u ON u.account_id = f.account_id
        WHERE f.friend_id = UUID_TO_BIN(?) AND f.requested_by = f.account_id AND f.status = 'pending' AND u.status = 'active'
        ORDER BY f.updated_at DESC`,
      [accountId],
    );
    return (rows as Array<Record<string, any>>).map(row => ({
      account_id: row.account_id, username: row.username, nickname: row.nickname,
      avatar: (row.avatar_base64 as string | null) ?? null, shares_presence: Boolean(row.shares_presence),
      requested_at: Number(row.requested_at),
    }));
  }

  async append(input: AppendInput): Promise<AppendResult> {
    if (input.chatType === 'secret') throw new Error('secret_unsupported');
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [membership] = await connection.execute(
        'SELECT 1 AS member FROM conversation_members WHERE conversation_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?)',
        [input.conversationId, input.senderAccountId],
      );
      if (!(membership as unknown[]).length) throw new Error('not_a_member');
      const existing = await this.findByClientId(connection, input.senderDeviceId, input.clientMsgId);
      if (existing) {
        await connection.rollback();
        return { duplicate: true, stored: this.mapStored(existing) };
      }
      const [seqRows] = await connection.execute(
        'UPDATE conversations SET seq = LAST_INSERT_ID(seq + 1) WHERE conversation_id = UUID_TO_BIN(?)',
        [input.conversationId],
      );
      const affected = (seqRows as { affectedRows: number }).affectedRows;
      if (affected !== 1) throw new Error('conversation_missing');
      const [nextRows] = await connection.query('SELECT LAST_INSERT_ID() AS next_seq');
      const seq = Number((nextRows as Array<{ next_seq: number }>)[0]!.next_seq);
      const messageId = randomUUID();
      await connection.execute(
        'INSERT INTO messages (conversation_id, seq, message_id, sender_account_id, sender_device_id, client_msg_id, chat_type, body_ciphertext, key_version, created_at) VALUES (UUID_TO_BIN(?), ?, UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, 1, FROM_UNIXTIME(? / 1000))',
        [input.conversationId, seq, messageId, input.senderAccountId, input.senderDeviceId, input.clientMsgId, input.chatType, seal(this.bodyKey, Buffer.from(input.body, 'utf8')), input.now],
      );
      await connection.execute(
        'INSERT INTO message_deliveries (device_id, conversation_id, seq) SELECT d.device_id, m.conversation_id, ? FROM conversation_members m JOIN devices d ON d.account_id = m.account_id WHERE m.conversation_id = UUID_TO_BIN(?) AND d.revoked_at IS NULL',
        [seq, input.conversationId],
      );
      await connection.commit();
      return {
        duplicate: false,
        stored: {
          conversation_id: input.conversationId, server_msg_id: messageId, seq,
          sender_account_id: input.senderAccountId, sender_device_id: input.senderDeviceId,
          chat_type: 'cloud', body: input.body, created_at: input.now,
        },
      };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      // A concurrent retry wins the unique key; the losing insert must still answer idempotently.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        const raced = await this.findByClientId(this.business, input.senderDeviceId, input.clientMsgId);
        if (raced) return { duplicate: true, stored: this.mapStored(raced) };
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  private async findByClientId(executor: Pick<Pool, 'execute'>, deviceId: string, clientMsgId: string) {
    const [rows] = await executor.execute(
      `SELECT ${messageColumns} FROM messages m WHERE m.sender_device_id = UUID_TO_BIN(?) AND m.client_msg_id = ? LIMIT 1`,
      [deviceId, clientMsgId],
    );
    return (rows as Record<string, any>[])[0];
  }

  private mapStored(row: Record<string, any>): StoredMessage {
    return {
      conversation_id: row.conversation_id, server_msg_id: row.message_id, seq: Number(row.seq),
      sender_account_id: row.sender_account_id, sender_device_id: row.sender_device_id,
      chat_type: row.chat_type, body: open(this.bodyKey, Buffer.from(row.body_ciphertext)).toString('utf8'),
      created_at: new Date(row.created_at).getTime(),
    };
  }

  async history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]> {
    const limit = Math.min(Math.max(query.limit, 1), 500);
    if (query.order === 'descending') {
      const before = query.beforeSeq ?? null;
      const after = query.afterSeq ?? null;
      const [rows] = await this.business.execute(
        `SELECT ${messageColumns} FROM messages m
          WHERE m.conversation_id = UUID_TO_BIN(?)
            AND (? IS NULL OR m.seq < ?)
            AND (? IS NULL OR m.seq > ?)
          ORDER BY m.seq DESC LIMIT ?`,
        [conversationId, before, before, after, after, limit],
      );
      return (rows as Record<string, any>[]).map((row) => this.mapStored(row)).reverse();
    }
    const [rows] = await this.business.execute(
      `SELECT ${messageColumns} FROM messages m
        WHERE m.conversation_id = UUID_TO_BIN(?) AND m.seq > ?
        ORDER BY m.seq ASC LIMIT ?`,
      [conversationId, query.afterSeq ?? 0, limit],
    );
    return (rows as Record<string, any>[]).map((row) => this.mapStored(row));
  }

  async conversationFor(accountId: string, conversationId: string): Promise<ConversationState | null> {
    const [rows] = await this.business.execute(
      `SELECT c.seq, BIN_TO_UUID(p.account_id) AS peer_id, p.username, p.nickname, p.avatar_base64, p.shares_presence,
              f.status AS friend_status,
              (SELECT COUNT(*) FROM messages msg LEFT JOIN conversation_reads r
                 ON r.conversation_id = msg.conversation_id AND r.account_id = UUID_TO_BIN(?)
               WHERE msg.conversation_id = c.conversation_id AND msg.sender_account_id <> UUID_TO_BIN(?)
                 AND msg.seq > COALESCE(r.last_seq, 0)) AS unread,
              (SELECT UNIX_TIMESTAMP(msg.created_at) * 1000 FROM messages msg WHERE msg.conversation_id = c.conversation_id ORDER BY msg.seq DESC LIMIT 1) AS last_at,
              (SELECT msg.body_ciphertext FROM messages msg WHERE msg.conversation_id = c.conversation_id ORDER BY msg.seq DESC LIMIT 1) AS last_body,
              (SELECT BIN_TO_UUID(msg.sender_account_id) FROM messages msg WHERE msg.conversation_id = c.conversation_id ORDER BY msg.seq DESC LIMIT 1) AS last_sender
         FROM conversations c
         JOIN conversation_members me ON me.conversation_id = c.conversation_id AND me.account_id = UUID_TO_BIN(?)
         JOIN conversation_members pm ON pm.conversation_id = c.conversation_id AND pm.account_id <> UUID_TO_BIN(?)
         JOIN users p ON p.account_id = pm.account_id
         LEFT JOIN friends f ON f.account_id = UUID_TO_BIN(?) AND f.friend_id = p.account_id
        WHERE c.conversation_id = UUID_TO_BIN(?) LIMIT 1`,
      [accountId, accountId, accountId, accountId, accountId, conversationId],
    );
    const row = (rows as Record<string, any>[])[0];
    if (!row?.peer_id) return null;
    let preview = null as ConversationState['last_message'];
    if (row.last_body) {
      try {
        const text = open(this.bodyKey, Buffer.from(row.last_body)).toString('utf8');
        preview = {
          seq: Number(row.seq), text: text.length > PREVIEW_LIMIT ? text.slice(0, PREVIEW_LIMIT) + '…' : text,
          at: Number(row.last_at ?? 0), sender_account_id: row.last_sender,
        };
      } catch {
        preview = null;
      }
    }
    return {
      conversation_id: conversationId, peer_account_id: row.peer_id,
      peer_username: row.username, peer_nickname: row.nickname || row.username,
      peer_avatar: row.avatar_base64 ?? null,
      last_seq: Number(row.seq), last_message_at: Number(row.last_at ?? 0), last_message: preview,
      unread: Number(row.unread ?? 0), is_friend: row.friend_status === 'accepted', presence: 'unknown',
    };
  }

  async listConversations(accountId: string): Promise<ConversationState[]> {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(m.conversation_id) AS conversation_id FROM conversation_members m
        JOIN conversations c ON c.conversation_id = m.conversation_id
       WHERE m.account_id = UUID_TO_BIN(?) ORDER BY c.created_at DESC LIMIT ` + MAX_LISTED_CONVERSATIONS,
      [accountId],
    );
    const out: ConversationState[] = [];
    for (const row of rows as Array<{ conversation_id: string }>) {
      const state = await this.conversationFor(accountId, row.conversation_id);
      if (state) out.push(state);
    }
    return out.sort((a, b) => b.last_message_at - a.last_message_at);
  }

  async markRead(accountId: string, conversationId: string, seq: number): Promise<ConversationState> {
    await this.business.execute(
      'INSERT INTO conversation_reads (account_id, conversation_id, last_seq) SELECT UUID_TO_BIN(?), UUID_TO_BIN(?), ? FROM DUAL WHERE EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?)) ON DUPLICATE KEY UPDATE last_seq = GREATEST(last_seq, VALUES(last_seq))',
      [accountId, conversationId, seq, conversationId, accountId],
    );
    const state = await this.conversationFor(accountId, conversationId);
    if (!state) throw new Error('conversation_missing');
    return state;
  }

  async confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void> {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => 'UUID_TO_BIN(?)').join(', ');
    await this.business.execute(
      'DELETE d FROM message_deliveries d JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq WHERE d.device_id = UUID_TO_BIN(?) AND m.message_id IN (' + placeholders + ')',
      [deviceId, ...messageIds],
    );
  }

  async drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]> {
    const [rows] = await this.business.execute(
      `SELECT ${messageColumns} FROM message_deliveries d
         JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq
        WHERE d.device_id = UUID_TO_BIN(?) AND d.delivered_at IS NULL AND m.seq > ?
        ORDER BY m.seq ASC LIMIT ?`,
      [deviceId, cursor, limit],
    );
    return (rows as Record<string, any>[]).map((row) => this.mapStored(row));
  }

  async isFriend(accountId: string, conversationId: string): Promise<boolean> {
    const state = await this.conversationFor(accountId, conversationId);
    return state?.is_friend ?? false;
  }

  async sealForDevice(deviceId: string, plaintext: Buffer): Promise<string> {
    const key = await this.deviceKey(deviceId);
    const timestamp = Math.floor(Date.now() / 1000);
    const header = { salt: 0n, sessionId: 0n, msgId: BigInt(timestamp) << 32n, seqNo: 0, timestamp };
    try { return sealMessage(key, encodePlaintext(header, plaintext), 'server-to-client').toString('base64'); }
    finally { key.fill(0); }
  }

  async openFromDevice(deviceId: string, packet: Buffer): ReturnType<DeviceKeyStore['openFromDevice']> {
    const key = await this.deviceKey(deviceId);
    try { return decodePlaintext(openMessage(key, packet, 'client-to-server')); }
    finally { key.fill(0); }
  }

  private async deviceKey(deviceId: string): Promise<Buffer> {
    const [rows] = await this.keys.execute(
      'SELECT sealed_key FROM device_auth_keys WHERE device_id = UUID_TO_BIN(?) AND retired_at IS NULL ORDER BY key_version DESC LIMIT 1',
      [deviceId],
    );
    const row = (rows as Array<{ sealed_key: Buffer }>)[0];
    if (!row) throw new Error('device_unknown');
    return open(this.kek, row.sealed_key);
  }

  async isSessionActive(sessionId: string, accountId: string, deviceId: string): Promise<boolean> {
    const [rows] = await this.business.execute(
      'SELECT 1 AS active FROM chat_refresh_sessions s JOIN users u ON u.account_id = s.account_id JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id WHERE s.session_id = UUID_TO_BIN(?) AND s.account_id = UUID_TO_BIN(?) AND s.device_id = UUID_TO_BIN(?) AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3) AND d.revoked_at IS NULL AND u.status = \'active\' LIMIT 1',
      [sessionId, accountId, deviceId],
    );
    return (rows as unknown[]).length === 1;
  }

  async hasActiveAuthKey(deviceId: string): Promise<boolean> {
    const [rows] = await this.keys.execute(
      'SELECT 1 AS active FROM device_auth_keys WHERE device_id = UUID_TO_BIN(?) AND retired_at IS NULL LIMIT 1',
      [deviceId],
    );
    return (rows as unknown[]).length === 1;
  }

  async ensureDevice(accountId: string, deviceId: string, label: string): Promise<boolean> {
    const [mine] = await this.business.execute(
      'SELECT 1 AS present FROM devices WHERE device_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [deviceId, accountId],
    );
    if ((mine as unknown[]).length) return true;
    const [countRows] = await this.business.execute(
      'SELECT COUNT(*) AS total FROM devices WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [accountId],
    );
    if (Number((countRows as Array<{ total: number }>)[0]?.total ?? 0) >= 10) return false;
    await this.business.execute(
      'INSERT IGNORE INTO devices (device_id, account_id, label) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?)',
      [deviceId, accountId, label.slice(0, 128)],
    );
    const [confirmed] = await this.business.execute(
      'SELECT 1 AS present FROM devices WHERE device_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [deviceId, accountId],
    );
    return (confirmed as unknown[]).length > 0;
  }

  async saveDeviceKey(input: { accountId: string; deviceId: string; authKey: Buffer }): Promise<{ authKeyId: string }> {
    const authKeyId = createHash('sha256').update(input.authKey).digest().subarray(0, 8);
    const [owned] = await this.business.execute(
      'SELECT 1 AS present FROM devices WHERE device_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [input.deviceId, input.accountId],
    );
    if (!(owned as unknown[]).length) throw new Error('device_unknown');
    await this.keys.execute(
      'INSERT INTO device_auth_keys (device_id, key_version, auth_key_id, sealed_key) VALUES (UUID_TO_BIN(?), 1, ?, ?) ON DUPLICATE KEY UPDATE auth_key_id = VALUES(auth_key_id), sealed_key = VALUES(sealed_key), retired_at = NULL',
      [input.deviceId, authKeyId, seal(this.kek, input.authKey)],
    );
    return { authKeyId: authKeyId.toString('hex') };
  }

  async createSession(input: { sessionId: string; accountId: string; deviceId: string; refreshDigest: string; expiresAt: number }): Promise<void> {
    await this.business.execute(
      'INSERT INTO chat_refresh_sessions (session_id, account_id, device_id, refresh_digest, expires_at, created_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), UNHEX(?), FROM_UNIXTIME(? / 1000), NOW(3))',
      [input.sessionId, input.accountId, input.deviceId, input.refreshDigest, input.expiresAt],
    );
  }

  async rotateSession(input: { sessionId: string; presentedDigest: string; nextDigest: string; rotatedAt: number }): ReturnType<SessionPorts['rotateSession']> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT BIN_TO_UUID(s.account_id) AS account_id, BIN_TO_UUID(s.device_id) AS device_id, u.username, s.refresh_digest, s.revoked_at, s.expires_at FROM chat_refresh_sessions s JOIN users u ON u.account_id = s.account_id WHERE s.session_id = UUID_TO_BIN(?) FOR UPDATE',
        [input.sessionId],
      );
      const row = (rows as Record<string, any>[])[0];
      if (!row || row.revoked_at || !row.expires_at || new Date(row.expires_at).getTime() <= input.rotatedAt) {
        await connection.rollback();
        return { status: 'missing' };
      }
      const stored = Buffer.from(row.refresh_digest as Buffer);
      const presented = Buffer.from(input.presentedDigest, 'hex');
      if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
        const [consumed] = await connection.execute(
          'SELECT consumed_at FROM chat_refresh_consumed WHERE session_id = UUID_TO_BIN(?) AND refresh_digest = ?',
          [input.sessionId, presented],
        );
        const consumedRows = consumed as Array<{ consumed_at: Date | string }>;
        if (!consumedRows.length) {
          await connection.rollback();
          return { status: 'missing' };
        }
        // Two tabs, a retried request or a second page load can present the token that was
        // just rotated. Inside the grace window that is a race, not a replay: rotate again
        // instead of revoking the whole family and signing the user out.
        const consumedAt = new Date(consumedRows[0]!.consumed_at).getTime();
        if (input.rotatedAt - consumedAt > refreshGraceMs) {
          await connection.execute('UPDATE chat_refresh_sessions SET revoked_at = NOW(3) WHERE session_id = UUID_TO_BIN(?)', [input.sessionId]);
          await connection.commit();
          return { status: 'reused' };
        }
        await connection.execute(
          'UPDATE chat_refresh_sessions SET refresh_digest = UNHEX(?), rotated_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?)',
          [input.nextDigest, input.rotatedAt, input.sessionId],
        );
        await connection.commit();
        return { status: 'rotated', accountId: row.account_id, deviceId: row.device_id, username: row.username };
      }
      await connection.execute(
        'INSERT INTO chat_refresh_consumed (session_id, refresh_digest, consumed_at) VALUES (UUID_TO_BIN(?), ?, ?)',
        [input.sessionId, stored, new Date(input.rotatedAt)],
      );
      await connection.execute(
        'UPDATE chat_refresh_sessions SET refresh_digest = UNHEX(?), rotated_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?)',
        [input.nextDigest, input.rotatedAt, input.sessionId],
      );
      await connection.commit();
      return { status: 'rotated', accountId: row.account_id, deviceId: row.device_id, username: row.username };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  async revokeSession(sessionId: string, at: number): Promise<void> {
    await this.business.execute(
      'UPDATE chat_refresh_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [at, sessionId],
    );
  }
}
