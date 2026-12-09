import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdmissionLimiter } from '../../packages/api-server/src/rate-limit.ts';
import { decorate, type SocialDeps } from '../../packages/api-server/src/social.ts';
import type { ConversationState } from '../../packages/shared/src/protocol.ts';

const state: ConversationState = {
  conversation_id: 'conv-1', peer_account_id: 'peer', peer_username: 'peer', peer_nickname: 'Peer',
  peer_avatar: null, last_seq: 3, last_message_at: 1000, last_message: null,
  unread: 0, is_friend: true, presence: 'online',
};

test('a Redis presence outage degrades to unknown instead of failing conversation history', async () => {
  const deps = {
    store: { friendsOf: async () => [{ account_id: 'peer', username: 'peer', nickname: 'Peer', avatar: null, shares_presence: true }] },
    presence: async () => { throw new Error('redis unavailable'); },
  } as unknown as SocialDeps;
  const [conversation] = await decorate(deps, 'me', [state]);
  assert.equal(conversation?.presence, 'unknown');
});
