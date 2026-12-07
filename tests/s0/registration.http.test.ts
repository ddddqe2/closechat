import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createChatIngress } from '../../packages/api-server/src/http.ts';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { EP } from '../../packages/shared/src/endpoints.ts';
import { AdmissionLimiter } from '../../packages/api-server/src/rate-limit.ts';
import type { ChatApiDependencies } from '../../packages/api-server/src/http.ts';

const input = {
  username: 'Alice-Dev', password: 'correct horse battery staple',
  confirmation: 'correct horse battery staple', invitationCode: 'fixture-invitation',
};

test('registration HTTP enforces payload and admission before database work', async (t) => {
  let mode: 'allow' | 'limit' | 'error' = 'allow';
  let admissionCalls = 0;
  const transaction: string[] = [];
  const pool = {
    async getConnection() {
      return {
        async beginTransaction() { transaction.push('begin'); },
        async execute(sql: string) {
          // Named locks and the case-insensitive name probe are part of the contract now.
          if (sql.includes('LOCK')) return [[{ locked: 1 }]];
          if (sql.startsWith('SELECT 1 FROM users')) return [[]];
          if (sql.startsWith('SELECT')) return [[{ max_uses: 1, used_count: 0, expires_at_ms: null, revoked_at_ms: null }]];
          return [{ affectedRows: 1 }];
        },
        async commit() { transaction.push('commit'); },
        async rollback() { transaction.push('rollback'); },
        release() { transaction.push('release'); },
      };
    },
  } as unknown as ChatApiDependencies['pool'];
  const webRoot = await mkdtemp(join(tmpdir(), 'closechat-ingress-'));
  t.after(() => rm(webRoot, { recursive: true }));
  await mkdir(join(webRoot, 'assets'));
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>CloseChat fixture</title>');
  await writeFile(join(webRoot, 'assets', 'entry.js'), '/* fixture asset */');
  const origin = 'https://chat.example.invalid';
  const server = createChatIngress({ pool, webRoot, adminPath: '/operations', registrationLimiter: {
    async registration(address: string, code: string) {
      admissionCalls++;
      assert.equal(address, '127.0.0.1');
      assert.equal(code, input.invitationCode);
      if (mode === 'error') throw new Error('Redis fixture unavailable');
      return mode === 'limit' ? { allowed: false, retryAfterSeconds: 20 } : { allowed: true };
    },
  } }, origin);
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const send = (body: string, type = 'application/json') => fetch(base + EP.auth.register, {
    method: 'POST', body, headers: { 'content-type': type, 'x-forwarded-for': '192.0.2.1' },
    signal: AbortSignal.timeout(4000),
  });
  for (const [path, status, fragment] of [
    ['/', 200, 'CloseChat fixture'], ['/login', 200, 'CloseChat fixture'],
    ['/assets/entry.js', 200, 'fixture asset'], ['/assets/missing.js', 404, 'not_found'],
    ['/api/v2/auth/register', 404, 'not_found'], ['/operations', 404, 'not_found'],
    ['/admin', 404, 'not_found'], ['/ws', 426, 'upgrade_required'],
  ] as const) {
    const response = await fetch(base + path, { headers: { accept: 'text/html' } });
    assert.equal(response.status, status, path);
    assert.ok((await response.text()).includes(fragment), path);
  }
  function upgrade(path: string, browserOrigin: string): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const probe = request(base + path, { headers: { connection: 'Upgrade', upgrade: 'websocket', origin: browserOrigin } }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      probe.setTimeout(3000, () => probe.destroy(new Error('Upgrade fixture timed out')));
      probe.on('error', reject);
      probe.end();
    });
  }
  assert.equal(await upgrade('/operations', origin), 404);
  assert.equal(await upgrade('/ws', 'https://other.example.invalid'), 403);
  assert.equal(await upgrade('/ws', origin), 503);
  const malformed = await send('{');
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { code: string }).code, 'invalid_request');
  const fieldError = await send(JSON.stringify({ ...input, confirmation: 'different' }));
  assert.equal(fieldError.status, 400);
  assert.equal((await fieldError.json() as { data: { fields: { confirmation: string } } }).data.fields.confirmation, 'password_mismatch');
  const wrongType = await send(JSON.stringify(input), 'text/plain');
  assert.equal(wrongType.status, 415);
  await wrongType.arrayBuffer();
  const large = await send(JSON.stringify({ body: 'x'.repeat(17000) }));
  assert.equal(large.status, 413);
  await large.arrayBuffer();
  assert.equal(admissionCalls, 0);
  mode = 'limit';
  const limited = await send(JSON.stringify(input));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '20');
  await limited.arrayBuffer();
  mode = 'error';
  const outage = await send(JSON.stringify(input));
  assert.equal(outage.status, 503);
  assert.equal((await outage.json() as { code: string }).code, 'admission_unavailable');
  assert.deepEqual(transaction, []);
  mode = 'allow';
  const registered = await send(JSON.stringify(input));
  assert.equal(registered.status, 201);
  assert.equal(registered.headers.get('cache-control'), 'no-store');
  assert.equal((await registered.json() as { data: { username: string } }).data.username, 'Alice-Dev');
  assert.deepEqual(transaction, ['begin', 'commit', 'release']);
});

test('Redis admission scopes are private and normalize equivalent source networks', async () => {
  const calls: unknown[][] = [];
  const redis = { async eval(...args: unknown[]) { calls.push(args); return 1200; } };
  const limiter = new AdmissionLimiter(redis as unknown as ConstructorParameters<typeof AdmissionLimiter>[0], Buffer.alloc(32, 9).toString('base64url'), 'fixture:');
  assert.deepEqual(await limiter.registration('::ffff:192.0.2.1', 'fixture-invitation'), { allowed: false, retryAfterSeconds: 2 });
  await limiter.registration('192.0.2.1', 'fixture-invitation');
  await limiter.registration('2001:db8:42::1', 'fixture-invitation');
  await limiter.registration('2001:db8:42::2', 'fixture-invitation');
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[2], calls[3]);
  assert.doesNotMatch(JSON.stringify(calls), /192\.0\.2\.1|fixture-invitation/);
});

test('websocket upgrades are forwarded to the internal push upstream with the hop secret', async (t) => {
  const upstream = createServer((socket) => {
    socket.once('data', (chunk: Buffer) => {
      const text = chunk.toString('latin1');
      if (text.includes('X-CloseChat-Hop: secret-fixture') && text.startsWith('GET /ws ')) {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      } else {
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      }
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === 'object');
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const origin = 'https://chat.example.invalid';
  const server = createChatIngress({ pool: null as any, registrationLimiter: { registration: async () => ({ allowed: true }) } },
    origin, undefined, { port: upstreamAddress.port, host: '127.0.0.1', hopSecret: 'secret-fixture' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const probe = request('http://127.0.0.1:' + address.port + '/ws', {
      headers: { connection: 'Upgrade', upgrade: 'websocket', origin, 'sec-websocket-key': 'fixture', 'sec-websocket-version': '13' },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    // A 101 response arrives as an upgrade event, not as a normal response.
    probe.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    probe.setTimeout(4000, () => probe.destroy(new Error('probe timed out')));
    probe.on('error', reject);
    probe.end();
  });
  assert.equal(status, 101);
});
