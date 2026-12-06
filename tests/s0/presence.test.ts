import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryPresence, presenceLeaseSeconds } from '../../packages/ws-server/src/presence.ts';

test('a device lease keeps the account online and expires on its own', async () => {
  let now = 1_000_000;
  const presence = new MemoryPresence(() => now);
  assert.equal(await presence.statusOf('acc-a'), 'offline');
  await presence.markOnline('acc-a', 'dev-1');
  assert.equal(await presence.statusOf('acc-a'), 'online');
  now += (presenceLeaseSeconds + 1) * 1000;
  assert.equal(await presence.statusOf('acc-a'), 'offline');
});

test('any live device keeps the account online after another device leaves', async () => {
  const presence = new MemoryPresence(() => 2_000_000);
  await presence.markOnline('acc-a', 'dev-1');
  await presence.markOnline('acc-a', 'dev-2');
  await presence.markOffline('acc-a', 'dev-1');
  assert.equal(await presence.statusOf('acc-a'), 'online');
  await presence.markOffline('acc-a', 'dev-2');
  assert.equal(await presence.statusOf('acc-a'), 'offline');
});

test('refresh extends only an existing lease', async () => {
  let now = 3_000_000;
  const presence = new MemoryPresence(() => now);
  await presence.refresh('acc-a', 'dev-1');
  assert.equal(await presence.statusOf('acc-a'), 'offline');
  await presence.markOnline('acc-a', 'dev-1');
  now += 80_000;
  await presence.refresh('acc-a', 'dev-1');
  now += 80_000;
  assert.equal(await presence.statusOf('acc-a'), 'online');
});

test('batch status returns one entry per requested account', async () => {
  const presence = new MemoryPresence(() => 4_000_000);
  await presence.markOnline('acc-a', 'dev-1');
  const statuses = await presence.statusOfMany(['acc-a', 'acc-b']);
  assert.deepEqual(statuses, { 'acc-a': 'online', 'acc-b': 'offline' });
});
