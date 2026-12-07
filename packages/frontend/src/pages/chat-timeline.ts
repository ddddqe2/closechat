/*
 * Maintains one contiguous history window, with an independent live delivery buffer.
 * A jump replaces the window with a bounded page. Realtime updates can redact any
 * loaded or later fetched row without inserting a distant page into the visible list.
 * Scrolling, measurement and centring belong to the list component; this hook only
 * answers which rows are loaded and which direction still has pages.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { base64ToBytes, openMessage, type DeviceSession } from '@closechat/shared/client-crypto';
import type { MessageContent, SendMessageBody, ServerFrame } from '@closechat/shared/protocol';
import { api, describeError, type HistoryMessage } from '../api.ts';
import type { sharedChat } from '../session-channel.ts';

export interface TimelineMessage extends MessageContent {
  key: string;
  seq: number;
  own: boolean;
  /** Account that wrote the row; the recall line names this account, not the reader. */
  from: string;
  /** System rows only: the sequence whose timeline slot this row occupies. */
  anchor?: number;
  at: number;
  status: 'sending' | 'sent' | 'failed';
  clientMsgId?: string;
  command?: SendMessageBody;
}

type Direction = 'latest' | 'older' | 'newer' | 'around';

export function resolveImagePreview(width: number, height: number): { width: number; ratio: number } {
  const sourceRatio = width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 1;
  const ratio = Math.max(2 / 7, Math.min(7 / 2, sourceRatio));
  return { width: Math.min(320, 390 * ratio, Math.sqrt(58_000 * ratio)), ratio };
}
const pendingTimeoutMs = 8000;
const maxLiveBuffer = 200;

export function mergeTimeline(previous: TimelineMessage[], rows: TimelineMessage[], recalled: ReadonlySet<number>): TimelineMessage[] {
  const merged = new Map(previous.map(row => [row.key, row]));
  for (const row of rows) {
    const current = merged.get(row.key);
    if (current?.is_recalled && !row.is_recalled) continue;
    merged.set(row.key, row);
  }
  return [...merged.values()].sort((a, b) => a.seq - b.seq).map(row => {
    if (recalled.has(row.seq) && !row.is_recalled) {
      return { key: row.key, seq: row.seq, own: row.own, from: row.from, at: row.at, status: row.status, text: '', is_recalled: true };
    }
    if (row.reply_to && recalled.has(row.reply_to.reply_to_msg_id) && !row.reply_recalled) return { ...row, reply_recalled: true };
    return row;
  });
}

export function useChatTimeline(conversationId: string, accountId: string, keys: DeviceSession, socket: typeof sharedChat, lastSeq: number) {
  const [windowRows, setRows] = useState<TimelineMessage[]>([]);
  const [pendingRows, setPendingRows] = useState<TimelineMessage[]>([]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState('');
  const [problemKind, setProblemKind] = useState<'toast' | 'dialog'>('toast');
  const [notice, setNotice] = useState('');
  const reportProblem = useCallback((message: string, kind: 'toast' | 'dialog' = 'toast') => {
    setProblem(message);
    setProblemKind(kind);
  }, []);
  const [pageError, setPageError] = useState<{ direction: Direction; seq?: number; message: string }>();
  const [busy, setBusy] = useState<Direction>();
  const [hasOlder, setHasOlder] = useState(false);
  const [hasNewer, setHasNewer] = useState(false);
  const [recallPending, setRecallPending] = useState<number>();
  const following = useRef(true);
  const [isFollowing, setIsFollowing] = useState(true);
  const follow = useCallback((value: boolean) => {
    if (following.current === value) return;
    following.current = value;
    setIsFollowing(value);
  }, []);
  const reported = useRef(0);
  const currentLast = useRef(lastSeq);
  currentLast.current = lastSeq;
  const timers = useRef(new Map<string, number>());
  const optimistic = useRef(new Map<string, TimelineMessage>());
  const recallAction = useRef<{ id: string; timer: number }>();
  const active = useRef<AbortController>();
  const bounds = useRef({ first: 0, last: 0, older: false, newer: false, loaded: false });
  const live = useRef(new Map<number, TimelineMessage>());
  const recalled = useRef(new Set<number>());

  const decode = useCallback(async (message: HistoryMessage): Promise<TimelineMessage> => {
    const payload = await openMessage(keys.authKey, base64ToBytes(message.ciphertext), 'server-to-client');
    const content = JSON.parse(new TextDecoder().decode(payload)) as MessageContent;
    if (typeof content.text !== 'string') throw new Error('消息格式不正确');
    return { ...content, key: 'message:' + message.seq, seq: message.seq,
      own: message.sender === accountId, from: message.sender, at: message.at, status: 'sent',
      ...(message.anchor_seq === undefined ? {} : { anchor: message.anchor_seq }) };
  }, [accountId, keys]);

  const apply = useCallback((rows: TimelineMessage[], replace = false) => {
    for (const row of rows) {
      if (row.system?.kind === 'recall') recalled.current.add(row.system.target_seq);
      if (row.is_recalled) recalled.current.add(row.seq);
      if (row.reply_recalled && row.reply_to) recalled.current.add(row.reply_to.reply_to_msg_id);
    }
    const affected = new Set(recalled.current);
    setRows(previous => mergeTimeline(replace ? [] : previous, rows, affected));
  }, []);

  const flushLive = useCallback(() => {
    const window = bounds.current;
    if (!window.loaded) return;
    const contiguous: TimelineMessage[] = [];
    for (const row of live.current.values()) {
      if (row.seq >= window.first && row.seq <= window.last) contiguous.push(row);
    }
    if (!window.newer) {
      while (live.current.has(window.last + 1)) contiguous.push(live.current.get(++window.last)!);
      if (!window.first && contiguous.length) window.first = contiguous[0]!.seq;
    }
    apply(contiguous);
  }, [apply]);

  const load = useCallback(async (direction: Direction, seq?: number) => {
    const window = bounds.current;
    if ((direction === 'older' && (!window.older || active.current)) ||
        (direction === 'newer' && (!window.newer || active.current))) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(direction);
    setPageError(undefined);
    if (direction === 'latest' && !window.loaded) setPhase('loading');
    const opts = direction === 'older' ? { before_seq: window.first }
      : direction === 'newer' ? { after_seq: window.last }
        : direction === 'around' && seq !== undefined ? { around_seq: seq } : {};
    try {
      const page = await api.history(conversationId, opts, controller.signal);
      const rows = await Promise.all(page.messages.map(decode));
      if (controller.signal.aborted) return;
      const replace = direction === 'latest' || direction === 'around';
      if (direction === 'around') follow(false);
      else if (direction === 'latest') follow(true);
      const older = direction === 'newer' ? window.older : page.has_more;
      const newer = direction === 'older' ? window.newer : page.has_newer;
      bounds.current = {
        first: direction === 'newer' ? window.first : page.next_before ?? (replace ? 0 : window.first),
        last: direction === 'older' ? window.last : page.next_after ?? (replace ? 0 : window.last),
        older, newer, loaded: true,
      };
      apply(rows, replace);
      flushLive();
      setHasOlder(older);
      setHasNewer(newer);
      setPhase('ready');
      if (direction === 'latest') reportProblem('');
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = describeError(error);
      if (!bounds.current.loaded) { setPhase('error'); reportProblem(message); }
      else setPageError({ direction, message, ...(seq !== undefined ? { seq } : {}) });
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setBusy(undefined);
      }
    }
  }, [apply, conversationId, decode, flushLive, follow]);

  useEffect(() => {
    void load('latest');
    return () => { active.current?.abort(); active.current = undefined; };
  }, [load]);

  const reportRead = useCallback(() => {
    const window = bounds.current;
    if (!window.loaded || window.newer || !following.current || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (window.last <= reported.current || !socket.hasSynced) return;
    reported.current = window.last;
    socket.markRead(conversationId, window.last);
  }, [conversationId, socket]);

  useEffect(() => {
    document.addEventListener('visibilitychange', reportRead);
    window.addEventListener('focus', reportRead);
    return () => {
      document.removeEventListener('visibilitychange', reportRead);
      window.removeEventListener('focus', reportRead);
    };
  }, [reportRead]);

  useEffect(() => {
    let disposed = false;
    let receiving = Promise.resolve();
    const unsubscribe = socket.subscribe((frame: ServerFrame) => {
      if (frame.type === 'message.new' || frame.type === 'sync.response') {
        const incoming = (frame.type === 'message.new' ? [frame.message] : frame.messages)
          .filter(message => message.conversation_id === conversationId);
        receiving = receiving.then(async () => {
          if (disposed) return;
          for (const message of incoming) {
            try {
              const row = await decode({ seq: message.seq, sender: message.sender_account_id, at: message.created_at,
                ciphertext: message.ciphertext, ...(message.anchor_seq === undefined ? {} : { anchor_seq: message.anchor_seq }) });
              if (disposed) return;
              if (row.system?.kind === 'recall') recalled.current.add(row.system.target_seq);
              if (row.is_recalled) recalled.current.add(row.seq);
              live.current.set(row.seq, row);
              if (live.current.size > maxLiveBuffer) live.current.delete(live.current.keys().next().value!);
            } catch { if (!disposed) reportProblem('收到了一条无法解密的消息'); }
          }
          flushLive();
          const current = bounds.current;
          const hasGap = incoming.some(message => message.seq > current.last);
          if (current.loaded && !current.newer && !active.current && (hasGap || (frame.type === 'sync.response' && current.last < currentLast.current))) {
            current.newer = true;
            setHasNewer(true);
            if (following.current) void load('newer');
          }
        });
        return;
      }
      if (frame.type === 'message.ack') {
        const timer = timers.current.get(frame.client_msg_id);
        if (timer !== undefined) window.clearTimeout(timer);
        timers.current.delete(frame.client_msg_id);
        const pending = optimistic.current.get(frame.client_msg_id);
        optimistic.current.delete(frame.client_msg_id);
        if (pending && !live.current.has(frame.seq) && !frame.duplicate && frame.seq > bounds.current.last) {
          live.current.set(frame.seq, { ...pending, seq: frame.seq, key: 'message:' + frame.seq, status: 'sent' });
          flushLive();
        }
        setPendingRows(previous => previous.filter(row => row.clientMsgId !== frame.client_msg_id));
        return;
      }
      if ((frame.type === 'message.recall.ack' || frame.type === 'error') && recallAction.current?.id === frame.request_id) {
        window.clearTimeout(recallAction.current.timer);
        recallAction.current = undefined;
        setRecallPending(undefined);
        if (frame.type === 'error') reportProblem(frame.code === 'recall_forbidden' ? '只能撤回自己发送的消息' : '撤回失败，请重试');
        else setNotice('已撤回消息');
        return;
      }
      if (frame.type === 'error' && frame.request_id && timers.current.has(frame.request_id)) {
        window.clearTimeout(timers.current.get(frame.request_id));
        timers.current.delete(frame.request_id);
        setPendingRows(previous => previous.map(row => row.clientMsgId === frame.request_id ? { ...row, status: 'failed' } : row));
        if (frame.code === 'message_upgrade_pending') { reportProblem('图片与引用功能尚未启用，请联系部署者完成升级', 'dialog'); }
        if (frame.code === 'invalid_attachment') reportProblem('这张图片已失效，请重新选择图片');
        if (frame.code === 'invalid_reply') reportProblem('原消息已无法引用，请取消引用后重发');
        if (frame.code === 'not_friends') reportProblem('请先添加对方为好友', 'dialog');
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
      timers.current.forEach(timer => window.clearTimeout(timer));
      timers.current.clear();
      window.clearTimeout(recallAction.current?.timer);
    };
  }, [conversationId, decode, flushLive, load, reportProblem, socket]);

  function scroll(element: HTMLElement, movement: number): void {
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    follow(!bounds.current.newer && remaining < 48);
    if (!pageError) {
      if (movement < 0 && element.scrollTop < 96) void load('older');
      if (movement > 0 && remaining < 96) void load('newer');
    }
    reportRead();
  }

  function locate(seq: number): void {
    follow(false);
    if (!windowRows.some(row => row.seq === seq)) void load('around', seq);
  }

  function send(command: SendMessageBody, content: MessageContent, clientMsgId?: string): boolean {
    let id: string;
    try { id = socket.sendMessage(conversationId, command, clientMsgId); }
    catch { reportProblem('连接尚未就绪，请重试'); return false; }
    reportProblem('');
    const timer = window.setTimeout(() => {
      timers.current.delete(id);
      setPendingRows(previous => previous.map(row => row.clientMsgId === id ? { ...row, status: 'failed' } : row));
    }, pendingTimeoutMs);
    timers.current.set(id, timer);
    const pending: TimelineMessage = {
      ...content, key: 'local:' + id, seq: Number.MAX_SAFE_INTEGER, own: true, from: accountId,
      at: Date.now(), status: 'sending', clientMsgId: id, command,
    };
    optimistic.current.set(id, pending);
    setPendingRows(previous => [...previous.filter(row => row.clientMsgId !== id), pending]);
    if (bounds.current.newer) void load('latest');
    else follow(true);
    return true;
  }

  function requestRecall(seq: number): void {
    if (recallAction.current) return;
    try {
      const id = socket.recall(conversationId, seq);
      reportProblem('');
      setRecallPending(seq);
      recallAction.current = { id, timer: window.setTimeout(() => {
        recallAction.current = undefined;
        setRecallPending(undefined);
        reportProblem('撤回确认超时，请重试');
      }, pendingTimeoutMs) };
    } catch { reportProblem('连接尚未就绪，请重试'); }
  }

  // 稳定的数组身份：列表的投影与行布局以它做记忆化，不能每帧都换新数组。
  const messages = useMemo(() => hasNewer ? windowRows : [...windowRows, ...pendingRows], [hasNewer, pendingRows, windowRows]);
  // 已读游标是账号级的：任何一台设备推进它，其余设备都不再显示未读。所以只有用户真的在
  // 这个会话里操作过，才允许把新到的消息算作已读；开着窗口发呆不等于读过。
  const interactedAt = useRef(Date.now());
  useEffect(() => {
    const touched = () => { interactedAt.current = Date.now(); reportRead(); };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const event of events) document.addEventListener(event, touched, { passive: true });
    return () => { for (const event of events) document.removeEventListener(event, touched); };
  }, [reportRead]);
  useEffect(() => {
    if (Date.now() - interactedAt.current < 5_000) reportRead();
  }, [isFollowing, messages, reportRead]);

  return { messages, phase, problem, problemKind, notice, clearNotice: () => setNotice(''),
    pageError, busy, hasOlder, hasNewer, following: isFollowing, follow, scroll, load, locate, send,
    requestRecall, recallPending };
}

export type ChatTimeline = ReturnType<typeof useChatTimeline>;
