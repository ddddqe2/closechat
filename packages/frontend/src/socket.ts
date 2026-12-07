/*
 * WebSocket client state machine: authenticate, sync, send, keepalive and backed-off
 * reconnect. Only connection.ready opens the send gate; the caller additionally waits
 * for its first sync.response before treating the session as ready.
 */
import { PROTOCOL_VERSION, type ClientFrame, type SendMessageBody, type ServerFrame } from '@closechat/shared/protocol';
import { base64ToBytes, bytesToBase64, sealMessage, type DeviceSession } from '@closechat/shared/client-crypto';
import { createStore } from './stores.ts';
import { randomUuid } from './platform-crypto.ts';

export type SocketState = 'idle' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting' | 'closed';

export interface SocketStatus {
  state: SocketState;
  attempt: number;
  problem: string;
  /** True after the first sync.response; sending waits for it. */
  synced: boolean;
}

export const socketStore = createStore<SocketStatus>({ state: 'idle', attempt: 0, problem: '', synced: false });

export interface ChatSocketOptions {
  token(): string;
  deviceId: string;
  keys: DeviceSession;
  /** Device cursor per conversation, taken when the socket reaches ready. */
  cursors(): Array<{ conversation_id: string; after_seq: number }>;
  frame(frame: ServerFrame): void;
  authFailed(): void;
}

interface WireContext { salt: bigint; sessionId: bigint; seqNo: number; lastMsgId: bigint }

const heartbeatMs = 25_000;
const staleMs = 60_000;
const maxBackoffMs = 15_000;

export class ChatSocket {
  private readonly options: ChatSocketOptions;

  private readonly listeners = new Set<(frame: ServerFrame) => void>();
  private readonly timelineSubscriptions = new Set<string>();

  claimTimeline(conversationId: string): () => void {
    this.timelineSubscriptions.add(conversationId);
    return () => { this.timelineSubscriptions.delete(conversationId); };
  }

  hasTimeline(conversationId: string): boolean {
    return this.timelineSubscriptions.has(conversationId);
  }

  subscribe(listener: (frame: ServerFrame) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private socket: WebSocket | null = null;

  private wire: WireContext | null = null;

  private attempt = 0;

  private intentional = false;

  private heartbeat: number | null = null;

  private lastPong = 0;

  private retryTimer: number | null = null;

  private synced = false;

  constructor(options: ChatSocketOptions) {
    this.options = options;
  }

  get hasSynced(): boolean { return this.synced; }

  start(): void {
    this.intentional = false;
    if (this.socket) return;
    this.connect();
  }

  stop(): void {
    this.intentional = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.wire = null;
    socketStore.set({ state: 'closed', attempt: 0, problem: '', synced: false });
  }

  /** Used by the "已断开，点击重连" action; skips the remaining backoff. */
  reconnectNow(): void {
    if (this.socket) return;
    this.intentional = false;
    this.attempt = 0;
    this.connect();
  }

  private sealing = Promise.resolve();

  sendMessage(conversationId: string, body: SendMessageBody, clientMsgId = randomUuid()): string {
    this.sendSealed(clientMsgId, body, ciphertext => ({
      type: 'message.send', request_id: clientMsgId, client_msg_id: clientMsgId,
      conversation_id: conversationId, chat_type: 'cloud', ciphertext,
    }));
    return clientMsgId;
  }

  recall(conversationId: string, seq: number): string {
    const id = randomUuid();
    this.sendSealed(id, { action: 'recall', conversation_id: conversationId, seq }, ciphertext => ({
      type: 'message.recall', request_id: id, conversation_id: conversationId, seq, ciphertext,
    }));
    return id;
  }

  private sendSealed(requestId: string, body: unknown, frame: (ciphertext: string) => ClientFrame): void {
    const wire = this.wire;
    const socket = this.socket;
    if (!wire || !socket || socket.readyState !== WebSocket.OPEN || !this.synced) throw new Error('socket_not_ready');
    this.sealing = this.sealing.then(async () => {
      if (this.socket !== socket || this.wire !== wire || socket.readyState !== WebSocket.OPEN) throw new Error('socket_not_ready');
      const timestamp = Math.floor(Date.now() / 1000);
      let msgId = (BigInt(timestamp) << 32n) | BigInt((Math.floor(Math.random() * 0x1_0000_0000) & 0xffff_fffc) >>> 0);
      if (msgId <= wire.lastMsgId) msgId = wire.lastMsgId + 4n;
      const seqNo = ++wire.seqNo;
      wire.lastMsgId = msgId;
      const sealed = await sealMessage(this.options.keys.authKey, new TextEncoder().encode(JSON.stringify(body)), 'client-to-server', {
        salt: wire.salt, sessionId: wire.sessionId, msgId, seqNo, timestamp,
      });
      if (this.socket !== socket || this.wire !== wire || socket.readyState !== WebSocket.OPEN) throw new Error('socket_not_ready');
      this.emit(frame(bytesToBase64(sealed)));
    }).catch(() => this.handle({ type: 'error', request_id: requestId, code: 'internal', message: '消息加密或发送失败' }));
  }

  markRead(conversationId: string, seq: number): void {
    if (!this.wire || this.socket?.readyState !== WebSocket.OPEN) return;
    this.emit({ type: 'message.read', conversation_id: conversationId, seq });
  }

  ackSync(messageIds: string[]): void {
    if (!messageIds.length || this.socket?.readyState !== WebSocket.OPEN) return;
    this.emit({ type: 'sync.ack', message_ids: messageIds });
  }

  private emit(frame: ClientFrame): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  private setState(state: SocketState, problem = ''): void {
    const synced = state === 'ready' ? socketStore.get().synced : false;
    socketStore.set({ state, attempt: this.attempt, problem, synced });
  }

  private connect(): void {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const path = (import.meta.env.VITE_CLOSECHAT_WS_PATH as string | undefined) ?? '/ws';
    this.attempt += 1;
    this.setState(this.attempt > 1 ? 'reconnecting' : 'connecting');
    let socket: WebSocket;
    try { socket = new WebSocket(scheme + '://' + location.host + path); }
    catch { this.scheduleReconnect('无法建立连接'); return; }
    this.socket = socket;
    socket.onopen = () => {
      this.setState('authenticating');
      socket.send(JSON.stringify({
        type: 'auth', request_id: 'auth-' + randomUuid(),
        token: this.options.token(), device_id: this.options.deviceId, protocol: PROTOCOL_VERSION,
      }));
    };
    socket.onmessage = (event) => {
      let frame: ServerFrame;
      try { frame = JSON.parse(String(event.data)) as ServerFrame; } catch { return; }
      this.handle(frame);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.wire = null;
      this.clearTimers();
      if (this.intentional) { this.setState('closed'); return; }
      this.scheduleReconnect('连接已断开');
    };
    socket.onerror = () => { /* onclose carries the retry decision. */ };
  }

  private handle(frame: ServerFrame): void {
    if (frame.type === 'connection.ready') {
      const wire: WireContext = {
        salt: BigInt(frame.server_salt), sessionId: BigInt(frame.session_id), seqNo: 0, lastMsgId: 0n,
      };
      this.wire = wire;
      this.lastPong = Date.now();
      this.startHeartbeat();
      this.setState('ready');
      this.emit({ type: 'sync.request', request_id: 'sync-' + randomUuid(), cursors: this.options.cursors() });
      this.options.frame(frame);
      return;
    }
    if (frame.type === 'sync.response') {
      this.synced = true;
      socketStore.set({ state: 'ready', attempt: this.attempt, problem: '', synced: true });
    }
    if (frame.type === 'error' && frame.code === 'auth_failed') {
      this.intentional = true;
      this.setState('closed', frame.message);
      this.options.authFailed();
      return;
    }
    if (frame.type === 'pong') { this.lastPong = Date.now(); return; }
    for (const listener of this.listeners) listener(frame);
    this.options.frame(frame);
  }

  private startHeartbeat(): void {
    this.clearTimers();
    this.heartbeat = window.setInterval(() => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastPong > staleMs) { this.socket.close(); return; }
      this.emit({ type: 'ping', nonce: String(Date.now()) });
    }, heartbeatMs);
  }

  private clearTimers(): void {
    if (this.heartbeat !== null) { window.clearInterval(this.heartbeat); this.heartbeat = null; }
    if (this.retryTimer !== null) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  private scheduleReconnect(problem: string): void {
    this.setState('reconnecting', problem);
    const base = Math.min(800 * 2 ** Math.min(this.attempt - 1, 4), maxBackoffMs);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (navigator.onLine === false) { this.scheduleReconnect('网络离线'); return; }
      this.connect();
    }, delay);
  }
}

export { base64ToBytes };
