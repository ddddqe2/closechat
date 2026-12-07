import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserTimeZone, formatClockInZone, normalizeMessageEnding } from '../../packages/frontend/src/format.ts';

const instant = Date.parse('2026-12-07T12:15:17.793Z');

test('one epoch instant renders the browser wall clock without a fixed offset', () => {
  assert.equal(formatClockInZone(instant, 'UTC'), '12:15');
  assert.equal(formatClockInZone(instant, 'Asia/Shanghai'), '20:15');
  assert.equal(formatClockInZone(instant, 'America/New_York'), '07:15');
  assert.equal(formatClockInZone(instant, 'Europe/Berlin'), '13:15');
  assert.ok(browserTimeZone().length > 0);
});

test('an invalid zone falls back to the browser clock instead of throwing', () => {
  assert.match(formatClockInZone(instant, 'not/a-zone'), /^\d{2}:\d{2}$/);
});

test('send removes only a lone terminal line break and copy removes all terminal breaks', () => {
  assert.equal(normalizeMessageEnding('正文\n'), '正文');
  assert.equal(normalizeMessageEnding('正文\r\n'), '正文');
  assert.equal(normalizeMessageEnding('前\n后\n\n'), '前\n后\n\n');
  assert.equal(normalizeMessageEnding('前\n后\r\n\n', true), '前\n后');
  assert.equal(normalizeMessageEnding(' 正文 '), ' 正文 ');
});
