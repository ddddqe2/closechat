/*
 * Projects the shared browser connection into this tab's conversation and friend stores.
 */
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import type { ServerFrame } from '@closechat/shared/protocol';
import { socketStore } from './socket.ts';
import { sharedChat } from './session-channel.ts';
import {
  applyPresence, conversationsStore, friendsStore, removeFriend, setConversations, upsertConversation, upsertFriend,
} from './stores.ts';
import { api, type Friend, type FriendRequest } from './api.ts';

const SocketContext = createContext<typeof sharedChat | null>(null);

export function useSocket(): typeof sharedChat {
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

export function SocketProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const unsubscribe = sharedChat.subscribe((frame: ServerFrame) => {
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
    const reconnect = () => { if (socketStore.get().state !== 'ready') sharedChat.reconnectNow(); };
    window.addEventListener('online', reconnect);
    return () => {
      unsubscribe();
      window.removeEventListener('online', reconnect);
    };
  }, []);

  return <SocketContext.Provider value={sharedChat}>{children}</SocketContext.Provider>;
}

function removeRequest(accountId: string): void {
  const state = friendsStore.get();
  friendsStore.set({ ...state, requests: state.requests.filter(entry => entry.account_id !== accountId) });
}
