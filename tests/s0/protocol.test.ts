import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTOCOL_VERSION, parseClientFrame, parseSendMessageBody } from '../../packages/shared/src/protocol.ts';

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

test('inline media preserves ordered UTF-16 positions and rejects malformed placements', () => {
  const first = '019adbbe-5100-7000-8000-000000000002';
  const second = '019adbbe-5100-7000-8000-000000000003';
  const text = '前😄后';
  const one = { media_id: first, offset: 1 };
  const two = { media_id: second, offset: 3 };
  assert.deepEqual(parseSendMessageBody({ text, inline_media: [one, two] }), { text, inline_media: [one, two] });
  assert.deepEqual(parseSendMessageBody({ text: '', media_id: first }), { text: '', media_id: first });
  for (const inline_media of [[one, one], [two, one], [null], [{ ...one, offset: 2 }], [{ ...one, offset: 9 }], []]) {
    assert.equal(parseSendMessageBody({ text, inline_media }), null);
  }
  assert.equal(parseSendMessageBody({ text, media_id: first, inline_media: [two] }), null);
});
