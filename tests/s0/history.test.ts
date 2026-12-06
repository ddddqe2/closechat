/*
 * 历史分页判据：首屏必须是最新一页，向上翻页以返回页的第一条为游标。
 * 夹具用内存仓储，与 MySQL 适配器保持同样的返回形状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveHistoryQuery } from '../../packages/shared/src/chat-store.ts';
import { MemoryStore } from '../../packages/ws-server/src/memory-store.ts';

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
