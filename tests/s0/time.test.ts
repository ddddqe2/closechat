import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserTimeZone, formatClockInZone } from '../../packages/frontend/src/format.ts';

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
