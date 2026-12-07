/*
 * Owns the single WebSocket connection for the authenticated shell and folds its frames
 * into the two list stores. Pages subscribe to the same socket for message-level work.
 */
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { ServerFrame } from '@closechat/shared/protocol';
import { base64ToBytes, openMessage, type DeviceSession } from '@closechat/shared/client-crypto';
import { ChatSocket, socketStore } from './socket.ts';
import {
  applyPresence, conversationsStore, friendsStore, removeFriend, setConversations, upsertConversation, upsertFriend,
} from './stores.ts';
import { api, type Friend, type FriendRequest } from './api.ts';

const SocketContext = createContext<ChatSocket | null>(null);

export function useSocket(): ChatSocket {
  const socket = useContext(SocketContext);
  if (!socket) throw new Error('socket context missing');
  return socket;
}

function toFriend(entry: { account_id: string; username: string; nickname: string; avatar: string | null; presence?: Friend['presence'] }): Friend {
  return { account_id: entry.account_id, username: entry.username, nickname: entry.nickname, avatar: entry.avatar, presence: entry.presence ?? 'unknown' };
}

function toRequest(entry: FriendRequest): FriendRequest {
  return { account_id: entry.account_id, username: entry.username, nickname: entry.nickname, avatar: entry.avatar, requested_at: entry.requested_at };
}

export function SocketProvider({ token, deviceId, device, children }: {
  token: () => string; deviceId: string; device: DeviceSession; children: ReactNode;
}) {
  const chats = useMemo(() => new ChatSocket({
    token, deviceId, keys: device,
    cursors: () => conversationsStore.get().conversations.map(entry => ({
      conversation_id: entry.conversation_id, after_seq: entry.last_seq,
    })),
    frame: () => undefined,
    authFailed: () => { socketStore.set({ state: 'closed', attempt: 0, problem: '登录状态已失效，请重新登录', synced: false }); },
  }), [token, deviceId, device]);

  const wired = useRef(false);
  useEffect(() => {
    if (wired.current) return;
    wired.current = true;
    const unsubscribe = chats.subscribe((frame: ServerFrame) => {
      if (frame.type === 'message.new' || frame.type === 'sync.response') {
        const offscreen = (frame.type === 'message.new' ? [frame.message] : frame.messages)
          .filter(message => !chats.hasTimeline(message.conversation_id));
        if (offscreen.length) void Promise.all(offscreen.map(async message => {
          try {
            await openMessage(device.authKey, base64ToBytes(message.ciphertext), 'server-to-client');
            return message.server_msg_id;
          } catch { return null; }
        })).then(ids => chats.ackSync(ids.filter((id): id is string => id !== null)));
      }
      if (frame.type === 'sync.response') {
        setConversations(frame.conversations);
        friendsStore.set({ phase: 'ready', friends: frame.friends.map(toFriend), requests: frame.requests.map(toRequest), error: '' });
        for (const [accountId, presence] of Object.entries(frame.presence)) applyPresence(accountId, presence);
        return;
      }
      if (frame.type === 'conversation.update') { upsertConversation(frame.conversation); return; }
      if (frame.type === 'presence.update') { applyPresence(frame.account_id, frame.status); return; }
      if (frame.type === 'friend.accepted') { upsertFriend(toFriend(frame.friend)); removeRequest(frame.friend.account_id); return; }
      if (frame.type === 'friend.request') {
        const state = friendsStore.get();
        if (!state.requests.some(entry => entry.account_id === frame.request.account_id)) {
          friendsStore.set({ ...state, requests: [toRequest(frame.request), ...state.requests] });
        }
        return;
      }
      if (frame.type === 'friend.rejected' || frame.type === 'friend.removed') {
        removeFriend(frame.account_id);
        const state = conversationsStore.get();
        setConversations(state.conversations.map(entry =>
          entry.peer_account_id === frame.account_id ? { ...entry, is_friend: false } : entry));
        return;
      }
      if (frame.type === 'error' && frame.code === 'not_friends') {
        // The server is the authority; reflect the change instead of retrying silently.
        void api.conversations().then(result => setConversations(result.conversations)).catch(() => undefined);
      }
    });
    chats.start();
    const reconnect = () => { if (socketStore.get().state !== 'ready') chats.reconnectNow(); };
    window.addEventListener('online', reconnect);
    return () => {
      unsubscribe();
      window.removeEventListener('online', reconnect);
      chats.stop();
      wired.current = false;
    };
  }, [chats, device]);

  return <SocketContext.Provider value={chats}>{children}</SocketContext.Provider>;
}

function removeRequest(accountId: string): void {
  const state = friendsStore.get();
  friendsStore.set({ ...state, requests: state.requests.filter(entry => entry.account_id !== accountId) });
}
