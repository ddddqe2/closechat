/*
 * 传输保密判据：会话摘要与头像只能以设备封包出现。明文只允许存在于服务端仓储和
 * 浏览器内存，任何线上 JSON 里出现 text 或 data:image 都算回归。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectAvatar, projectConversation } from '../../packages/shared/src/projection.ts';
import { messageContent, type StoredConversationState } from '../../packages/shared/src/chat-store.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Stands in for a device key: base64 of the JSON, so the test can peel it back open. */
const fakeSeal = async (_deviceId: string, plaintext: Uint8Array): Promise<string> => Buffer.from(plaintext).toString('base64');
const unseal = (ciphertext: string): unknown => JSON.parse(decoder.decode(Buffer.from(ciphertext, 'base64')));

function state(overrides: Partial<StoredConversationState> = {}): StoredConversationState {
  return {
    conversation_id: 'conv', peer_account_id: 'peer', peer_username: 'kanadex', peer_nickname: 'kanadex',
    peer_avatar: 'data:image/webp;base64,AAAA', last_seq: 7, last_message_at: 5,
    last_message: { seq: 7, text: '这他妈是明文', at: 5, sender_account_id: 'peer' },
    unread: 0, is_friend: true, presence: 'unknown', ...overrides,
  };
}

test('conversation projection never exposes the summary text or avatar data URL', async () => {
  const wire = await projectConversation(state(), 'offline', 'device-a', fakeSeal);
  const json = JSON.stringify(wire);
  assert.equal(json.includes('这他妈是明文'), false, 'summary text must not appear in the wire JSON');
  assert.equal(json.includes('data:image/webp'), false, 'avatar data URL must not appear in the wire JSON');
  assert.equal('text' in (wire.last_message ?? {}), false);
  assert.equal(typeof wire.last_message?.ciphertext, 'string');
  assert.equal(typeof wire.peer_avatar?.ciphertext, 'string');
  assert.deepEqual(unseal(wire.last_message!.ciphertext), { text: '这他妈是明文' });
  assert.deepEqual(unseal(wire.peer_avatar!.ciphertext), { avatar: 'data:image/webp;base64,AAAA' });
});

test('the same state is sealed per device and stays readable after the seal', async () => {
  const wire = await projectConversation(state(), 'online', 'device-b', fakeSeal);
  assert.equal(wire.presence, 'online');
  assert.deepEqual(unseal(wire.last_message!.ciphertext), { text: '这他妈是明文' });
  const empty = await projectConversation(state({ last_message: null, peer_avatar: null }), 'unknown', 'device-a', fakeSeal);
  assert.equal(empty.last_message, null);
  assert.equal(empty.peer_avatar, null);
  assert.equal(await projectAvatar(fakeSeal, null, 'device-a'), null);
});

test('system and recall rows still travel as sealed message bodies', () => {
  const recalled = { text: '', system: { kind: 'recall' as const, target_seq: 3 } };
  const content = messageContent({ conversation_id: 'conv', server_msg_id: 'id', seq: 4,
    sender_account_id: 'peer', sender_device_id: 'device-b', chat_type: 'cloud', body: '', content: recalled, created_at: 1 });
  assert.equal(content.system?.kind, 'recall');
  assert.equal(content.text, '');
});
