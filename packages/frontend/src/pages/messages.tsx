/*
 * Message list and conversation view. The list and the friend list use different
 * stores, different routes and different components. Connection state is shown only in
 * this list header; the chat header answers "is the peer reachable", not "is my socket up".
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Badge, Button, Spinner, Text, Textarea, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import type { ServerFrame } from '@closechat/shared/protocol';
import { base64ToBytes, openMessage } from '@closechat/shared/client-crypto';
import { api, describeError, type Conversation, type HistoryMessage } from '../api.ts';
import { conversationsStore, sessionStore, useStore } from '../stores.ts';
import { socketStore, socketStore as socketStatus } from '../socket.ts';
import { useSocket } from '../socket-context.tsx';
import { ProfileDialog } from './profile.tsx';
import { navigate, usePath } from '../router.tsx';
import { formatClock, formatDayDivider, formatListTime, startOfDay } from '../format.ts';
import { AvatarView, EmptyState, ErrorState, LoadingState, PageHeader, PresenceBadge } from '../ui.tsx';

const useStyles = makeStyles({
  root: { display: 'grid', gridTemplateColumns: 'minmax(180px, 30%) minmax(0, 1fr)', height: '100%', minHeight: 0, '@media (max-width: 767px)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
  listPane: {
    display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0,
    borderRight: '1px solid ' + tokens.colorNeutralStroke2,
  },
  chatPane: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, backgroundColor: tokens.colorNeutralBackground1 },
  hiddenNarrow: { '@media (max-width: 767px)': { display: 'none' } },
  onlyNarrow: { display: 'none', '@media (max-width: 767px)': { display: 'flex' } },
  listBody: { flexGrow: 1, overflowY: 'auto', minHeight: 0 },
  row: {
    display: 'flex', alignItems: 'center', gap: '10px', width: '100%', textAlign: 'left',
    padding: '10px 14px', border: 'none', borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
    background: 'transparent', color: 'inherit', cursor: 'pointer', minWidth: 0,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
  },
  rowActive: { backgroundColor: tokens.colorNeutralBackground1Selected },
  rowAvatar: { border: 'none', background: 'none', padding: 0, display: 'flex', flexShrink: 0, cursor: 'pointer', borderRadius: tokens.borderRadiusCircular },
  rowMain: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: '2px' },
  rowTitle: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  rowMeta: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px', flexShrink: 0 },
  messages: {
    flexGrow: 1, overflowY: 'auto', minHeight: 0, padding: '12px 16px',
    display: 'flex', flexDirection: 'column', gap: '8px',
  },
  divider: { display: 'flex', justifyContent: 'center', margin: '8px 0 4px' },
  dividerText: {
    fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3,
    backgroundColor: tokens.colorNeutralBackground2, padding: '2px 8px', borderRadius: tokens.borderRadiusCircular,
  },
  bubbleRow: { display: 'flex', alignSelf: 'flex-start', alignItems: 'flex-start', gap: '8px', maxWidth: 'min(92%, 36rem)' },
  bubbleRowOwn: { alignSelf: 'flex-end', flexDirection: 'row-reverse' },
  bubbleStack: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, width: 'fit-content' },
  bubbleStackOwn: { alignItems: 'flex-end' },
  chatOverlay: {
    position: 'fixed', inset: 0, zIndex: 12, display: 'flex', flexDirection: 'column',
    backgroundColor: tokens.colorNeutralBackground1,
  },
  avatarButton: { minWidth: '36px', width: '36px', height: '36px', padding: 0, flexShrink: 0 },
  bubble: {
    padding: '8px 12px', borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground2,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: tokens.fontSizeBase300,
    width: 'fit-content', maxWidth: '100%',
  },
  bubbleOwn: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorNeutralForeground1 },
  bubbleMeta: { fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3, marginTop: '2px', display: 'flex', gap: '6px', alignItems: 'center' },
  retry: { fontSize: tokens.fontSizeBase100, color: tokens.colorPaletteRedForeground1, cursor: 'pointer', background: 'none', border: 'none', padding: 0, textDecoration: 'underline' },
  composer: { borderTop: '1px solid ' + tokens.colorNeutralStroke2, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px' },
  composerRow: { display: 'flex', gap: '8px', alignItems: 'flex-end' },
  notice: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    padding: '8px 16px', backgroundColor: tokens.colorNeutralBackground3, borderBottom: '1px solid ' + tokens.colorNeutralStroke2,
  },
  hanchor: { display: 'flex', justifyContent: 'center', padding: '4px 0' },
});

interface UiMessage {
  key: string;
  seq: number;
  own: boolean;
  text: string;
  at: number;
  status: 'sending' | 'sent' | 'failed';
  clientMsgId?: string;
}

const pendingTimeoutMs = 8000;

/** Phones get a dedicated chat route so the list and the thread never split the screen. */
function narrowScreen(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 767px)').matches;
}

function storedKey(conversationId: string, seq: number): string {
  return conversationId + ':' + seq;
}

function ConnectionStatus() {
  const socket = useSocket();
  const status = useStore(socketStatus);
  if (status.state === 'ready') return null;
  if (status.state === 'closed') {
    return <Button size="small" appearance="secondary" onClick={() => socket.reconnectNow()}>已断开，点击重连</Button>;
  }
  return <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>连接中</Text>;
}

function summaryOf(conversation: Conversation, accountId: string): string {
  const last = conversation.last_message;
  if (!last) return conversation.is_friend ? '还没有消息' : '非好友，历史保留';
  const prefix = last.sender_account_id === accountId ? '我：' : '';
  return prefix + last.text.replace(/\s+/g, ' ');
}

export function MessagesPage({ conversationId }: { conversationId?: string }) {
  const styles = useStyles();
  const state = useStore(conversationsStore);
  const accountId = sessionStore.get().identity?.account_id ?? '';

  const load = useCallback(async () => {
    conversationsStore.set({ ...conversationsStore.get(), phase: 'loading', error: '' });
    try {
      const result = await api.conversations();
      conversationsStore.set({ phase: 'ready', conversations: result.conversations, error: '' });
    } catch (error) {
      conversationsStore.set({ phase: 'error', conversations: conversationsStore.get().conversations, error: describeError(error) });
    }
  }, []);

  useEffect(() => { if (state.phase === 'idle') void load(); }, [load, state.phase]);

  const active = conversationId ? state.conversations.find(entry => entry.conversation_id === conversationId) ?? null : null;
  const [listProfile, setListProfile] = useState<string | null>(null);

  return (
    <div className={styles.root}>
      {listProfile ? <ProfileDialog key={listProfile} username={listProfile} onClose={() => setListProfile(null)} /> : null}
      <section className={mergeClasses(styles.listPane, conversationId ? styles.hiddenNarrow : '')}>
        <PageHeader title="消息" actions={<ConnectionStatus />} />
        <div className={styles.listBody}>
          {state.phase === 'loading' || state.phase === 'idle' ? <LoadingState label="正在加载会话" /> : null}
          {state.phase === 'error' ? <ErrorState message={state.error || '会话列表加载失败'} onRetry={() => void load()} /> : null}
          {state.phase === 'ready' && state.conversations.length === 0
            ? <EmptyState title="暂无消息" description="在好友列表中选择联系人即可开始聊天" /> : null}
          {state.conversations.map(conversation => (
            <button key={conversation.conversation_id} type="button"
              className={mergeClasses(styles.row, conversation.conversation_id === conversationId ? styles.rowActive : '')}
              aria-current={conversation.conversation_id === conversationId ? 'true' : undefined}
              onClick={() => navigate(narrowScreen() ? '/chat/' + conversation.conversation_id : '/messages/' + conversation.conversation_id)}>
              <button type="button" className={styles.rowAvatar} aria-label={'查看 ' + conversation.peer_username + ' 的资料'}
                onClick={(event) => { event.stopPropagation(); setListProfile(conversation.peer_username); }}>
                <AvatarView name={conversation.peer_nickname || conversation.peer_username} src={conversation.peer_avatar} size={40} />
              </button>
              <span className={styles.rowMain}>
                <span className={styles.rowTitle}>
                  <Text weight="semibold" className={styles.ellipsis}>{conversation.peer_username}</Text>
                  {conversation.is_friend ? null : <Badge size="small" appearance="outline" color="warning">非好友</Badge>}
                </span>
                <Text size={200} className={styles.ellipsis} style={{ color: tokens.colorNeutralForeground3 }}>
                  {summaryOf(conversation, accountId)}
                </Text>
              </span>
              <span className={styles.rowMeta}>
                <Text size={100} style={{ color: tokens.colorNeutralForeground3 }}>{formatListTime(conversation.last_message_at)}</Text>
                {conversation.unread > 0 ? <Badge size="small" appearance="filled">{conversation.unread > 99 ? '99+' : conversation.unread}</Badge> : null}
              </span>
            </button>
          ))}
        </div>
      </section>
      <section className={mergeClasses(styles.chatPane, conversationId ? '' : styles.hiddenNarrow)}>
        {active
          ? <ChatPane key={active.conversation_id} conversation={active} />
          : (
            <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}>
              <EmptyState title="选择一个会话" description="消息与好友是两个独立列表，未读与在线状态各自更新" />
            </div>
          )}
      </section>
    </div>
  );
}

function ChatPane({ conversation, backTo = '/messages' }: { conversation: Conversation; backTo?: string }) {
  const styles = useStyles();
  const socket = useSocket();
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const keys = sessionStore.get().device!;
  const status = useStore(socketStatus);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState('');
  const [olderProblem, setOlderProblem] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(new Map<string, { text: string; timer: number }>());
  const reported = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const preserve = useRef<number | null>(null);
  const atBottom = useRef(true);

  const conversationId = conversation.conversation_id;
  const canSend = status.state === 'ready' && status.synced && conversation.is_friend;

  const decrypt = useCallback(async (ciphertext: string) => {
    const payload = await openMessage(keys.authKey, base64ToBytes(ciphertext), 'server-to-client');
    const body = JSON.parse(new TextDecoder().decode(payload)) as { text?: unknown };
    if (typeof body.text !== 'string') throw new Error('消息格式不正确');
    return body.text;
  }, [keys]);

  const reportRead = useCallback((seq: number) => {
    if (seq <= reported.current) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    reported.current = seq;
    socket.markRead(conversationId, seq);
  }, [conversationId, socket]);

  const loadInitial = useCallback(async () => {
    setPhase('loading');
    setProblem('');
    try {
      const page = await api.history(conversationId);
      const rows = await Promise.all(page.messages.map(async (message: HistoryMessage) => ({
        key: storedKey(conversationId, message.seq), seq: message.seq,
        own: message.sender === accountId, text: await decrypt(message.ciphertext),
        at: message.at, status: 'sent' as const,
      })));
      setMessages(rows);
      setHasMore(page.has_more);
      setNextBefore(page.next_before);
      setPhase('ready');
      reported.current = 0;
      reportRead(rows.at(-1)?.seq ?? 0);
    } catch (error) {
      setPhase('error');
      setProblem(describeError(error));
    }
  }, [accountId, conversationId, decrypt, reportRead]);

  useEffect(() => { void loadInitial(); }, [loadInitial]);

  useEffect(() => {
    const unsubscribe = socket.subscribe((frame: ServerFrame) => {
      const incoming = frame.type === 'message.new' ? [frame.message]
        : frame.type === 'sync.response' ? frame.messages.filter(message => message.conversation_id === conversationId)
          : [];
      if (incoming.length > 0) {
        void (async () => {
          const accepted: string[] = [];
          for (const message of incoming) {
            const key = storedKey(conversationId, message.seq);
            let text: string;
            // A message is acknowledged only after it is decrypted and merged.
            try { text = await decrypt(message.ciphertext); } catch { setProblem('收到一条无法解密的设备消息'); continue; }
            accepted.push(message.server_msg_id);
            setMessages(previous => previous.some(entry => entry.key === key) ? previous
              : [...previous, { key, seq: message.seq, own: message.sender_account_id === accountId, text, at: message.created_at, status: 'sent' as const }]
                .sort((a, b) => a.seq - b.seq));
            reportRead(message.seq);
          }
          if (accepted.length > 0) socket.ackSync(accepted);
        })();
      }
      if (frame.type === 'message.new' || frame.type === 'sync.response') return;
      if (frame.type === 'message.ack') {
        const entry = pending.current.get(frame.client_msg_id);
        if (!entry) return;
        window.clearTimeout(entry.timer);
        pending.current.delete(frame.client_msg_id);
        setMessages(previous => {
          const filtered = previous.filter(message => message.clientMsgId !== frame.client_msg_id);
          if (filtered.some(message => message.seq === frame.seq)) return filtered;
          return [...filtered, {
            key: storedKey(conversationId, frame.seq), seq: frame.seq, own: true, text: entry.text,
            at: Date.now(), status: 'sent' as const,
          }].sort((a, b) => a.seq - b.seq);
        });
        return;
      }
      if (frame.type === 'error' && pending.current.has(frame.request_id ?? '')) {
        const id = frame.request_id!;
        const entry = pending.current.get(id);
        if (!entry) return;
        window.clearTimeout(entry.timer);
        pending.current.delete(id);
        setMessages(previous => previous.map(message =>
          message.clientMsgId === id ? { ...message, status: 'failed' as const } : message));
      }
    });
    return unsubscribe;
  }, [accountId, conversationId, decrypt, reportRead, socket]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const top = messages.at(-1)?.seq ?? 0;
      reportRead(top);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [messages, reportRead]);

  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    if (preserve.current !== null) {
      element.scrollTop = element.scrollHeight - preserve.current;
      preserve.current = null;
      return;
    }
    if (atBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages]);

  const loadOlder = async () => {
    if (loadingOlder || !hasMore || nextBefore === null) return;
    setLoadingOlder(true);
    setOlderProblem('');
    const element = list.current;
    const previousHeight = element?.scrollHeight ?? 0;
    try {
      const page = await api.history(conversationId, { before_seq: nextBefore });
      const rows = await Promise.all(page.messages.map(async (message: HistoryMessage) => ({
        key: storedKey(conversationId, message.seq), seq: message.seq,
        own: message.sender === accountId, text: await decrypt(message.ciphertext),
        at: message.at, status: 'sent' as const,
      })));
      preserve.current = previousHeight;
      setMessages(previous => {
        const seen = new Set(previous.map(message => message.key));
        return [...rows.filter(row => !seen.has(row.key)), ...previous].sort((a, b) => a.seq - b.seq);
      });
      setHasMore(page.has_more);
      setNextBefore(page.next_before);
    } catch (error) {
      setOlderProblem(describeError(error));
    } finally {
      setLoadingOlder(false);
    }
  };

  const send = (text: string, clientMsgId?: string) => {
    const value = text.trim();
    if (!value || !canSend) return;
    let id: string;
    try { id = socket.sendText(conversationId, value, clientMsgId); }
    catch (error) { setProblem(describeError(error)); return; }
    const timer = window.setTimeout(() => {
      pending.current.delete(id);
      setMessages(previous => previous.map(message => message.clientMsgId === id ? { ...message, status: 'failed' as const } : message));
    }, pendingTimeoutMs);
    pending.current.set(id, { text: value, timer });
    setMessages(previous => {
      if (previous.some(message => message.clientMsgId === id)) {
        return previous.map(message => message.clientMsgId === id ? { ...message, status: 'sending' } : message);
      }
      return [...previous, {
        key: 'local:' + id, seq: Number.MAX_SAFE_INTEGER, own: true, text: value,
        at: Date.now(), status: 'sending', clientMsgId: id,
      }];
    });
    setDraft('');
  };

  const rendered = useMemo(() => {
    const items: Array<{ type: 'divider'; key: string; label: string } | { type: 'message'; key: string; message: UiMessage }> = [];
    let previousDay = -1;
    for (const message of messages) {
      const day = startOfDay(message.at);
      if (day !== previousDay) {
        items.push({ type: 'divider', key: 'd:' + day, label: formatDayDivider(message.at) });
        previousDay = day;
      }
      items.push({ type: 'message', key: message.key, message });
    }
    return items;
  }, [messages]);

  const peerName = conversation.peer_username;
  const self = useStore(sessionStore).profile;
  const path = usePath();
  const back = new URLSearchParams(path.split('?')[1]).get('from') === 'friends' ? '/friends' : backTo;
  const [profileName, setProfileName] = useState<string | null>(null);
  const avatar = (own: boolean) => {
    const name = own ? self?.username : peerName;
    const image = own ? self?.avatar : conversation.peer_avatar;
    return <Button appearance="subtle" className={styles.avatarButton} aria-label={'查看 ' + (name ?? '') + ' 的资料'}
      disabled={!name} onClick={() => setProfileName(name ?? null)}>
      <AvatarView name={name ?? ''} src={image ?? null} size={32} />
    </Button>;
  };
  const subtitle = conversation.is_friend ? undefined : <Badge size="small" appearance="outline" color="warning">非好友</Badge>;

  const reason = !conversation.is_friend ? '已删除好友，无法发送消息'
    : status.state !== 'ready' ? '连接中，暂不能发送'
      : !status.synced ? '正在同步历史，稍后即可发送' : '';

  return (
    <>
      <PageHeader
        title={<span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Button className={styles.onlyNarrow} appearance="secondary" size="small"
            style={{ color: tokens.colorNeutralForeground1, textDecoration: 'none' }}
            onClick={() => navigate(back)}>返回</Button>
          <span style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            {avatar(false)}
            <span className={styles.ellipsis}>{peerName}</span>
            {conversation.is_friend ? <PresenceBadge presence={status.state === 'ready' && status.synced ? conversation.presence : 'unknown'} /> : null}
          </span>
        </span>}
        subtitle={subtitle}
      />
      {conversation.is_friend ? null : (
        <div className={styles.notice} role="status">
          <Text size={200}>你们已不是好友，历史消息仍然保留。</Text>
          <Button size="small" appearance="secondary" onClick={async () => {
            setNotice('');
            try { await api.friendAction('request', conversation.peer_username); setNotice('已发送好友请求'); }
            catch (error) { setNotice(describeError(error)); }
          }}>重新添加</Button>
        </div>
      )}
      <div className={styles.messages} ref={list}
        onScroll={() => {
          const element = list.current;
          if (!element) return;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}>
        {phase === 'loading' ? <LoadingState label="正在加载历史" /> : null}
        {phase === 'error' ? <ErrorState message={problem || '历史消息加载失败'} onRetry={() => void loadInitial()} /> : null}
        {phase === 'ready' && hasMore ? (
          <div className={styles.hanchor}>
            <Button size="small" appearance="secondary" disabled={loadingOlder} onClick={() => void loadOlder()}
              icon={loadingOlder ? <Spinner size="tiny" /> : null}>
              {loadingOlder ? '加载中…' : '加载更早的消息'}
            </Button>
          </div>
        ) : null}
        {phase === 'ready' && !hasMore && messages.length > 0
          ? <div className={styles.divider}><span className={styles.dividerText}>没有更多</span></div> : null}
        {olderProblem ? <ErrorState message={olderProblem} onRetry={() => void loadOlder()} /> : null}
        {phase === 'ready' && messages.length === 0
          ? <EmptyState title="发条消息开始聊天" description={conversation.is_friend ? '按 Enter 发送，Shift+Enter 换行' : '重新成为好友后才能发送'} />
          : null}
        {rendered.map(item => item.type === 'divider'
          ? <div key={item.key} className={styles.divider}><span className={styles.dividerText}>{item.label}</span></div>
          : (
            <div key={item.key} className={mergeClasses(styles.bubbleRow, item.message.own ? styles.bubbleRowOwn : '')}>
              {avatar(item.message.own)}
              <div className={mergeClasses(styles.bubbleStack, item.message.own ? styles.bubbleStackOwn : '')}>
                <div className={mergeClasses(styles.bubble, item.message.own ? styles.bubbleOwn : '')}>{item.message.text}</div>
                <div className={styles.bubbleMeta}>
                  <span>{formatClock(item.message.at)}</span>
                  {item.message.status === 'sending' ? <span>发送中</span> : null}
                  {item.message.status === 'failed' ? (
                    <button type="button" className={styles.retry}
                      onClick={() => send(item.message.text, item.message.clientMsgId ?? undefined)}>发送失败，点击重试</button>
                  ) : null}
                </div>
              </div>
            </div>
          ))}
      </div>
      {problem && phase === 'ready' ? <Text size={200} role="alert" style={{ color: tokens.colorPaletteRedForeground1, padding: '0 16px' }}>{problem}</Text> : null}
      {notice ? <Text size={200} style={{ padding: '0 16px', color: tokens.colorNeutralForeground3 }}>{notice}</Text> : null}
      {profileName ? <ProfileDialog key={profileName} username={profileName} onClose={() => setProfileName(null)} /> : null}
      <div className={styles.composer}>
        {reason ? <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>{reason}</Text> : null}
        <div className={styles.composerRow}>
          <Textarea
            value={draft}
            disabled={!conversation.is_friend}
            placeholder={conversation.is_friend ? '输入消息' : '非好友状态下无法输入'}
            resize="none"
            rows={2}
            style={{ flexGrow: 1 }}
            onChange={(_, data) => setDraft(data.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (canSend && draft.trim()) send(draft);
              }
            }}
          />
          <Button appearance="primary" disabled={!canSend || !draft.trim()} onClick={() => send(draft)}>发送</Button>
        </div>
      </div>
    </>
  );
}

/**
 * Phone-sized chat: the conversation list and the chat never share a screen, so this route
 * renders one pane at full width with its own back action instead of the three-column shell.
 */
export function ChatOnlyPage({ conversationId }: { conversationId: string }) {
  const styles = useStyles();
  const state = useStore(conversationsStore);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(state.phase === 'ready' ? 'ready' : 'loading');
  const [problem, setProblem] = useState('');
  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const result = await api.conversations();
      conversationsStore.set({ phase: 'ready', conversations: result.conversations, error: '' });
      setPhase('ready');
    } catch (error) {
      setProblem(describeError(error));
      setPhase('error');
    }
  }, []);
  useEffect(() => { if (state.phase !== 'ready') void load(); }, [load, state.phase]);
  const conversation = state.conversations.find(entry => entry.conversation_id === conversationId) ?? null;
  return (
    // Overlay instead of hiding the shell: the outgoing page keeps its exact geometry while
    // this one slides over it, so the route transition never reflows the previous screen.
    <section className={styles.chatOverlay} role="dialog" aria-label="聊天">
      {conversation ? <ChatPane key={conversation.conversation_id} conversation={conversation} backTo="/messages" />
        : phase === 'error' ? <ErrorState message={problem || '会话加载失败'} onRetry={() => void load()} />
          : <LoadingState label="正在加载会话" />}
    </section>
  );
}

export { socketStore };
