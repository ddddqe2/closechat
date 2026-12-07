/*
 * 历史分页判据：首屏必须是最新一页，向上翻页以返回页的第一条为游标。
 * 夹具用内存仓储，与 MySQL 适配器保持同样的返回形状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHistoryWindow, resolveHistoryQuery, type HistoryQuery } from '../../packages/shared/src/chat-store.ts';
import { MemoryStore } from '../../packages/ws-server/src/memory-store.ts';
import { mergeTimeline, resolveImagePreview, type TimelineMessage } from '../../packages/frontend/src/pages/chat-timeline.ts';

test('an initial page reads backwards from the newest message', () => {
  assert.deepEqual(resolveHistoryQuery({}), { limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ before_seq: '120' }), { beforeSeq: 120, limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ after_seq: '7' }), { afterSeq: 7, limit: 50, order: 'ascending' });
  assert.deepEqual(resolveHistoryQuery({ limit: '500' }), { limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ limit: '5' }), { limit: 5, order: 'descending' });
});

test('the first page contains the newest rows and never the oldest', async () => {
  const store = new MemoryStore();
  store.registerDevice('acc-a', 'dev-a');
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  for (let index = 1; index <= 120; index++) {
    await store.append({
      conversationId: 'conv-1', senderAccountId: 'acc-b', senderDeviceId: 'dev-b',
      clientMsgId: 'c-' + index, chatType: 'cloud', body: 'm' + index, now: index,
    });
  }
  const first = await store.history('conv-1', resolveHistoryQuery({}));
  assert.equal(first.length, 50);
  assert.equal(first[0]!.seq, 71);
  assert.equal(first.at(-1)!.seq, 120);

  const older = await store.history('conv-1', resolveHistoryQuery({ before_seq: String(first[0]!.seq) }));
  assert.equal(older.length, 50);
  assert.equal(older.at(-1)!.seq, 70);
  assert.equal(older[0]!.seq, 21);

  const catchUp = await store.history('conv-1', resolveHistoryQuery({ after_seq: '115' }));
  assert.deepEqual(catchUp.map(message => message.seq), [116, 117, 118, 119, 120]);
});

test('a quote on page 3 locates page 71 in two bounded queries then pages in either direction', async () => {
  const store = new MemoryStore();
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  const lastSeq = 3650;
  for (let seq = 1; seq <= lastSeq; seq++) {
    await store.append({ conversationId: 'conv-1', senderAccountId: 'acc-a', senderDeviceId: 'dev-a',
      clientMsgId: 'c-' + seq, chatType: 'cloud', body: 'message ' + seq, now: seq,
      ...(seq === 3529 ? { replySeq: 128 } : {}) });
  }
  const calls: HistoryQuery[] = [];
  const loader = { history(id: string, query: HistoryQuery) { calls.push(query); return store.history(id, query); } };
  const third = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ before_seq: 3551 }), lastSeq);
  assert.ok(third);
  const anchor = third.messages.find(row => row.seq === 3529)?.content?.reply_to?.reply_to_msg_id;
  assert.equal(anchor, 128);
  calls.length = 0;
  const page = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({}), lastSeq, anchor);
  assert.ok(page?.hasOlder && page.hasNewer);
  assert.deepEqual(calls.map(({ beforeSeq, afterSeq, limit }) => [beforeSeq, afterSeq, limit]), [[129, undefined, 26], [undefined, 128, 26]]);
  assert.equal(page.messages.length, 50);
  assert.equal(page.messages[0]?.seq, 104);
  assert.equal(page.messages.at(-1)?.seq, 153);
  const older = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ before_seq: 104 }), lastSeq);
  assert.equal(older?.messages.at(-1)?.seq, 103);
  const newer = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ after_seq: 153 }), lastSeq);
  assert.equal(newer?.messages[0]?.seq, 154);
  assert.equal(newer?.messages.at(-1)?.seq, 203);
  assert.equal(await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({}), lastSeq, 9999), null);
});

test('recall redaction wins over a stale history response and preserves dependent snapshots', () => {
  const target: TimelineMessage = { seq: 2, key: 'message:2', own: true, at: 1, status: 'sent', text: 'secret' };
  const reply: TimelineMessage = { ...target, seq: 9, key: 'message:9', text: 'reply',
    reply_to: { reply_to_msg_id: 2, quote_text: 'selected quote', sender_account_id: 'acc-a' } };
  const recalled = new Set([2]);
  const rows = mergeTimeline([target, reply], [], recalled);
  assert.equal(rows[0]?.text, '');
  assert.equal(rows[1]?.reply_to?.quote_text, 'selected quote');
  assert.equal(rows[1]?.reply_recalled, true);
  assert.equal(mergeTimeline(rows, [target], recalled)[0]?.is_recalled, true);
  assert.deepEqual(resolveImagePreview(1, 1), resolveImagePreview(8192, 8192));
  assert.ok(resolveImagePreview(1, 4096).width >= 130);
  assert.ok(resolveImagePreview(4096, 1).ratio <= 2.2);
});
