/*
 * 时间线投影与窗口判据：撤回行必须落在原消息的位置，锚点缺失时退回自己的序号，
 * 以及窗口只挂载视口附近的行。夹具体积用 3650 条消息，和真实会话的规模一致。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisplayRows, layoutRows, preserveTimelineOffset, rowSequence, visibleRows, type DisplayRow } from '../../packages/frontend/src/pages/timeline-rows.ts';
import { mergeTimeline, type TimelineMessage } from '../../packages/frontend/src/pages/chat-timeline.ts';

const DAY = 86_400_000;

function message(seq: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage {
  return { key: 'message:' + seq, seq, own: false, from: 'acc-b', at: seq * 1000, status: 'sent', text: 'm' + seq, ...overrides };
}

const carrier = (seq: number, target: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage => ({
  key: 'message:' + seq, seq, own: true, from: 'acc-a', at: seq * 1000, status: 'sent', text: '',
  system: { kind: 'recall', target_seq: target }, anchor: target, ...overrides,
});

test('a recall line replaces the message it targets and never renders at the carrier position', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: 0 }),
    message(3, { at: 0, is_recalled: true }),
    message(4, { at: 0 }),
    carrier(5, 3),
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'recall@' + row.seq : 'm' + row.message.seq),
    ['m1', 'm2', 'recall@3', 'm4']);
  const line = rows.find(row => row.kind === 'notice');
  assert.ok(line && line.kind === 'notice');
  assert.deepEqual(line.system, { kind: 'recall', target_seq: 3 });
  assert.equal(line.from, 'acc-b');
});

test('a non-recall system row pinned to an anchor renders after the anchor', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: 0 }),
    { key: 'message:9', seq: 9, own: false, from: 'acc-b', at: 0, status: 'sent', text: '',
      system: { kind: 'friend_added' }, anchor: 2 },
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'system@' + row.seq : 'm' + row.message.seq),
    ['m1', 'm2', 'system@9']);
});

test('an anchored row falls back to its own slot when the anchor is not loaded', () => {
  const rows = buildDisplayRows([
    message(6, { at: 0 }),
    { key: 'message:9', seq: 9, own: false, from: 'acc-b', at: 0, status: 'sent', text: '',
      system: { kind: 'friend_added' }, anchor: 2 },
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'system@' + row.seq : 'm' + row.message.seq),
    ['m6', 'system@9']);
});

test('day dividers follow the slot a row occupies', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: DAY }),
    message(3, { at: DAY, is_recalled: true }),
    carrier(4, 3),
  ]);
  assert.deepEqual(rows.map(row => row.kind === 'divider' ? 'divider' : row.kind === 'notice' ? 'recall@' + row.seq : 'm' + row.message.seq),
    ['divider', 'm1', 'divider', 'm2', 'recall@3']);
});

test('a merged timeline keeps the redaction and the writer identity', () => {
  const rows = mergeTimeline([message(1), message(2, { reply_to: { reply_to_msg_id: 1, quote_text: 'q', sender_account_id: 'acc-b' } })],
    [], new Set([1]));
  assert.equal(rows[0]?.is_recalled, true);
  assert.equal(rows[0]?.from, 'acc-b');
  assert.equal(rows[1]?.reply_recalled, true);
});

test('3650 rows mount only the viewport slice and keep the spacers total in step', () => {
  const history = Array.from({ length: 3650 }, (_, index) => message(index + 1, { at: index * 1000, text: 'x'.repeat(120) }));
  const rows = buildDisplayRows(history);
  const layout = layoutRows(rows, new Map());
  assert.ok(rows.length >= 3650);
  const middle = visibleRows(layout, layout.total / 2, 780);
  assert.ok(middle.end - middle.start <= 80, 'mounted rows stay bounded: ' + (middle.end - middle.start));
  assert.ok(middle.start > 0 && middle.end < rows.length);
  assert.equal(layout.offsets[middle.end - 1]! + layout.heights[middle.end - 1]! + middle.bottom, layout.total,
    'mounted rows plus the bottom pad must add up to the total height');
  assert.equal(middle.top, layout.offsets[middle.start]);
  const last = visibleRows(layout, layout.total, 780);
  assert.equal(last.end, rows.length);
  assert.ok(last.bottom <= 1);
  const first = visibleRows(layout, 0, 780);
  assert.equal(first.start, 0);
  assert.equal(first.top, 0);
  assert.equal(rowSequence(rows[1]!), 1);
});

test('prepending history preserves the previous message below the loading control and date label', () => {
  const edge: DisplayRow = { kind: 'edge', edge: 'older', key: 'edge:older', at: 0, day: 0 };
  const previousRows = [edge, ...buildDisplayRows([message(3), message(4)])];
  const rows = [edge, ...buildDisplayRows([message(1), message(2), message(3), message(4)])];
  const previous = { rows: previousRows, layout: layoutRows(previousRows, new Map()) };
  const layout = layoutRows(rows, new Map());
  const oldAnchor = previousRows.findIndex(row => rowSequence(row) === 3);
  const newAnchor = rows.findIndex(row => rowSequence(row) === 3);
  for (const top of [0, previous.layout.offsets[1]!, previous.layout.offsets[oldAnchor]! + 5]) {
    const restored = preserveTimelineOffset(previous, rows, layout, top);
    assert.ok(restored > top);
    assert.equal(layout.offsets[newAnchor]! - restored, previous.layout.offsets[oldAnchor]! - top);
  }
});
