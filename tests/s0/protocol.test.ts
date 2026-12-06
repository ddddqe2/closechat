import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTOCOL_VERSION, parseClientFrame } from '../../packages/shared/src/protocol.ts';

test('known client frames parse and unknown shapes are refused', () => {
  assert.ok(parseClientFrame({ type: 'ping', nonce: 'n' }));
  assert.ok(parseClientFrame({ type: 'auth', request_id: 'r', token: 't', device_id: 'd', protocol: PROTOCOL_VERSION }));
  assert.equal(parseClientFrame({ type: 'auth', request_id: 'r', token: 't', device_id: 'd', protocol: PROTOCOL_VERSION + 1 }), null);
  assert.equal(parseClientFrame({ type: 'unknown' }), null);
  assert.equal(parseClientFrame(null), null);
});

test('message frames bound the envelope size and chat type', () => {
  const base = { type: 'message.send', request_id: 'r', client_msg_id: 'c', conversation_id: 'v', ciphertext: 'AAAA' };
  assert.ok(parseClientFrame({ ...base, chat_type: 'cloud' }));
  assert.equal(parseClientFrame({ ...base, chat_type: 'e2ee' }), null);
  assert.equal(parseClientFrame({ ...base, chat_type: 'cloud', ciphertext: '' }), null);
  assert.equal(parseClientFrame({ ...base, chat_type: 'cloud', ciphertext: 'A'.repeat(1_048_577) }), null);
});

test('sync cursors are limited and must be non-negative integers', () => {
  assert.ok(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: [{ conversation_id: 'c', after_seq: 0 }] }));
  assert.equal(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: [{ conversation_id: 'c', after_seq: -1 }] }), null);
  assert.equal(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: Array.from({ length: 201 }, () => ({ conversation_id: 'c', after_seq: 1 })) }), null);
});

test('read and acknowledgement frames reject malformed input', () => {
  assert.ok(parseClientFrame({ type: 'message.read', conversation_id: 'c', seq: 3 }));
  assert.equal(parseClientFrame({ type: 'message.read', conversation_id: 'c', seq: 1.5 }), null);
  assert.ok(parseClientFrame({ type: 'sync.ack', message_ids: ['a'] }));
  assert.equal(parseClientFrame({ type: 'sync.ack', message_ids: [] }), null);
});
