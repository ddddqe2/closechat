import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '../../shared/src/crypto.ts';
import type { MessageHeader, Direction } from '../../shared/src/crypto.ts';
import { ChatGateway } from '../src/gateway.ts';
import { MemoryDeviceKeys, MemoryStore } from '../src/memory-store.ts';

const NOW = 1_800_000_000_000;
const envelope = (key: Buffer, payload: Buffer, direction: Direction, header?: MessageHeader) => sealMessage(key, encodePlaintext(header ?? {
  salt: 7n, sessionId: 8n, msgId: 9n, seqNo: 0, timestamp: Math.floor(NOW / 1000),
}, payload), direction);
const opened = (key: Buffer, packet: Buffer, direction: Direction) =>
  decodePlaintext(openMessage(key, packet, direction)).payload;

interface Fixture { clientKey: Buffer; open: (packet: Buffer) => Buffer; seal: (payload: Buffer, header?: MessageHeader) => Buffer; }

function makeFixture(): Fixture {
  const clientKey = Buffer.from(randomBytes(256));
  return {
    clientKey,
    // Inbound packets use the client-to-server derivation; outbound uses the mirror direction.
    seal: (packet, header) => envelope(clientKey, packet, 'client-to-server', header),
    open: (packet: Buffer) => opened(clientKey, packet, 'server-to-client'),
  };
}

async function harness() {
  const store = new MemoryStore();
  const keys = new MemoryDeviceKeys();
  const fixtures = new Map<string, Fixture>();
  for (const [account, device] of [['acc-a', 'dev-a'], ['acc-b', 'dev-b'], ['acc-b', 'dev-b2']] as const) {
    store.registerDevice(account, device);
    const fixture = makeFixture();
    fixtures.set(device, fixture);
    keys.register(device, {
      seal: (payload) => envelope(fixture.clientKey, payload, 'server-to-client'),
      open: (packet) => decodePlaintext(openMessage(fixture.clientKey, packet, 'client-to-server')),
    });
  }
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  const gateway = new ChatGateway({
    store, keys, now: () => NOW,
    auth: {
      async resolve(token, deviceId) {
        const table: Record<string, { accountId: string; devices: string[] }> = {
          'token-a': { accountId: 'acc-a', devices: ['dev-a'] },
          'token-b': { accountId: 'acc-b', devices: ['dev-b', 'dev-b2'] },
        };
        const entry = table[token];
        return entry && entry.devices.includes(deviceId) ? { accountId: entry.accountId } : null;
      },
    },
  });
  const server = createServer();
  server.on('upgrade', gateway.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    store, fixtures,
    url: 'ws://127.0.0.1:' + address.port + '/ws',
    async close() {
      await gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class Client {
  readonly socket: WebSocket;
  readonly frames: any[] = [];
  private readonly waiters: Array<{ match: (frame: any) => boolean; resolve: (frame: any) => void }> = [];

  static async open(url: string): Promise<Client> {
    const client = new Client(url);
    await once(client.socket, 'open');
    return client;
  }

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on('message', (data) => {
      const frame = JSON.parse(data.toString());
      this.frames.push(frame);
      for (const waiter of this.waiters.slice()) {
        if (waiter.match(frame)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    });
    this.socket.on('error', () => undefined);
  }

  send(frame: unknown): void { this.socket.send(JSON.stringify(frame)); }

  next(match: (frame: any) => boolean, label: string, timeout = 4000): Promise<any> {
    const found = this.frames.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), timeout);
      this.waiters.push({ match, resolve: (frame) => { clearTimeout(timer); resolve(frame); } });
    });
  }

  async auth(token: string, deviceId: string): Promise<any> {
    this.send({ type: 'auth', request_id: 'auth-1', token, device_id: deviceId, protocol: 1 });
    return this.next((frame) => (frame.type === 'connection.ready' || frame.type === 'error') && frame.request_id === 'auth-1', 'authentication');
  }

  private sequence = 0;

  seal(fixture: Fixture, payload: Buffer): Buffer {
    const ready = this.frames.find(frame => frame.type === 'connection.ready');
    assert.ok(ready);
    const timestamp = Math.floor(NOW / 1000);
    const seqNo = ++this.sequence;
    return fixture.seal(payload, { salt: BigInt(ready.server_salt), sessionId: BigInt(ready.session_id),
      timestamp, seqNo, msgId: (BigInt(timestamp) << 32n) | (BigInt(seqNo) << 2n) });
  }

  close(): void { this.socket.close(); }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('frames are rejected until the socket authenticates', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const client = await Client.open(h.url);
  t.after(() => client.close());
  client.send({ type: 'ping', nonce: 'x' });
  assert.equal((await client.next((frame) => frame.type === 'error', 'auth error')).code, 'auth_required');
  const ready = await client.auth('token-a', 'dev-a');
  assert.equal(ready.type, 'connection.ready');
  assert.equal(ready.protocol, 1);
  const forged = await Client.open(h.url);
  t.after(() => forged.close());
  assert.equal((await forged.auth('token-forged', 'dev-a')).code, 'auth_failed');
  const wrongDevice = await Client.open(h.url);
  t.after(() => wrongDevice.close());
  assert.equal((await wrongDevice.auth('token-a', 'dev-b')).code, 'auth_failed');
});

test('a committed message is acknowledged and delivered sealed to the peer', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  const receiver = h.fixtures.get('dev-b')!;
  a.send({
    type: 'message.send', request_id: 'r1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'hello' }))).toString('base64'),
  });
  const ack = await a.next((frame) => frame.type === 'message.ack' && frame.client_msg_id === 'c1', 'ack');
  assert.equal(ack.seq, 1);
  const incoming = await b.next((frame) => frame.type === 'message.new', 'message');
  assert.equal(incoming.message.sender_account_id, 'acc-a');
  assert.equal(incoming.message.seq, 1);
  const body = JSON.parse(receiver.open(Buffer.from(incoming.message.ciphertext, 'base64')).toString('utf8'));
  assert.equal(body.text, 'hello');
  // The recipient envelope must be sealed with the recipient key, so the sender cannot open it.
  assert.throws(() => sender.open(Buffer.from(incoming.message.ciphertext, 'base64')));
});

test('a resend with the same client_msg_id is idempotent and does not duplicate delivery', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  const frame = {
    type: 'message.send', request_id: 'r1', client_msg_id: 'same', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'once' }))).toString('base64'),
  };
  a.send(frame);
  const first = await a.next((f) => f.type === 'message.ack', 'first ack');
  a.send({ ...frame, request_id: 'wire-replay' });
  assert.equal((await a.next(f => f.type === 'error' && f.request_id === 'wire-replay', 'replayed envelope')).code, 'invalid_frame');
  a.send({ ...frame, request_id: 'r2', ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'once' }))).toString('base64') });
  const second = await a.next((f) => f.type === 'message.ack' && f.request_id === 'r2', 'second ack');
  assert.equal(second.server_msg_id, first.server_msg_id);
  assert.equal(second.seq, first.seq);
  await sleep(150);
  assert.equal(b.frames.filter((f) => f.type === 'message.new').length, 1);
});

test('secret chat and non-member senders are refused without writing', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const outsider = await Client.open(h.url);
  t.after(() => outsider.close());
  await outsider.auth('token-a', 'dev-a');
  const sender = h.fixtures.get('dev-a')!;
  const payload = outsider.seal(sender, Buffer.from(JSON.stringify({ text: 'x' }))).toString('base64');
  outsider.send({ type: 'message.send', request_id: 's1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'secret', ciphertext: payload });
  assert.equal((await outsider.next((f) => f.type === 'error' && f.request_id === 's1', 'secret')).code, 'secret_unsupported');
  outsider.send({ type: 'message.send', request_id: 's2', client_msg_id: 'c2', conversation_id: 'conv-unknown', chat_type: 'cloud', ciphertext: payload });
  assert.equal((await outsider.next((f) => f.type === 'error' && f.request_id === 's2', 'member')).code, 'not_a_member');
  assert.deepEqual(await h.store.history('conv-1', { afterSeq: 0, limit: 10, order: 'ascending' }), []);
});

test('an offline device receives missed messages through sync and stays ordered', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  const sender = h.fixtures.get('dev-a')!;
  for (const [index, text] of ['one', 'two'].entries()) {
    a.send({
      type: 'message.send', request_id: 'r' + index, client_msg_id: 'c' + index,
      conversation_id: 'conv-1', chat_type: 'cloud',
      ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text }))).toString('base64'),
    });
    await a.next((f) => f.type === 'message.ack' && f.client_msg_id === 'c' + index, 'ack ' + index);
  }
  const b = await Client.open(h.url);
  t.after(() => b.close());
  await b.auth('token-b', 'dev-b');
  b.send({ type: 'sync.request', request_id: 'sync-1', cursors: [{ conversation_id: 'conv-1', after_seq: 0 }] });
  const sync = await b.next((f) => f.type === 'sync.response', 'sync');
  assert.deepEqual(sync.messages.map((message: any) => message.seq), [1, 2]);
  const receiver = h.fixtures.get('dev-b')!;
  assert.deepEqual(sync.messages.map((message: any) =>
    JSON.parse(receiver.open(Buffer.from(message.ciphertext, 'base64')).toString('utf8')).text), ['one', 'two']);
  assert.equal(sync.cursor, 2);
  assert.equal(sync.conversations.length, 1);
  const firstId = sync.messages[0].server_msg_id;
  const secondId = sync.messages[1].server_msg_id;
  assert.equal((await h.store.drain('dev-b', 0, 10)).length, 2);
  b.send({ type: 'sync.ack', message_ids: [firstId] });
  for (let attempt = 0; attempt < 20 && (await h.store.drain('dev-b', 0, 10)).length === 2; attempt++) await sleep(10);
  assert.deepEqual((await h.store.drain('dev-b', 0, 10)).map(message => message.server_msg_id), [secondId]);
  assert.equal((await h.store.drain('dev-b2', 0, 10)).length, 2);
});

test('presence is aggregated per account and reported to peers', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  const b = await Client.open(h.url);
  await b.auth('token-b', 'dev-b');
  const presence = await a.next((f) => f.type === 'presence.update' && f.account_id === 'acc-b', 'presence');
  assert.equal(presence.status, 'online');
  b.close();
  const offline = await a.next((f) => f.type === 'presence.update' && f.account_id === 'acc-b' && f.status === 'offline', 'offline');
  assert.equal(offline.devices, 0);
});

test('read position advances unread counts without inventing receipts', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  a.send({
    type: 'message.send', request_id: 'r1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'unread' }))).toString('base64'),
  });
  await a.next((f) => f.type === 'message.ack', 'ack');
  const withUnread = await b.next((f) => f.type === 'conversation.update' && f.conversation.unread === 1, 'unread');
  assert.equal(withUnread.conversation.is_friend, true);
  b.send({ type: 'message.read', conversation_id: 'conv-1', seq: 1 });
  const cleared = await b.next((f) => f.type === 'conversation.update' && f.conversation.unread === 0, 'cleared');
  assert.equal(cleared.conversation.last_seq, 1);
});

test('a burst above the frame budget is throttled with a rate_limited error', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  for (let index = 0; index < 30; index++) a.send({ type: 'ping', nonce: 'n' + index });
  const limited = await a.next((f) => f.type === 'error' && f.code === 'rate_limited', 'rate limit');
  assert.equal(limited.code, 'rate_limited');
});
