import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { ADMIN_REQUEST_HEADER, ADMIN_SESSION_COOKIE } from '../../packages/shared/src/admin.ts';
import { createAdminApp } from '../../packages/api-server/src/admin/admin-app.ts';
import { AdminService } from '../../packages/api-server/src/admin/admin-service.ts';
import { generateTotpSecret, sealMfaCredential, totpCode, totpStep } from '../../packages/api-server/src/admin/mfa.ts';
import { hashPassword } from '../../packages/api-server/src/password.ts';
import { FakeAdminStore, FakeAuditStore } from './admin-fixtures.ts';

const password = 'correct horse battery staple';

async function serve(t: any) {
  const store = new FakeAdminStore();
  const audit = new FakeAuditStore();
  const kek = randomBytes(32);
  const secret = generateTotpSecret();
  const accountId = store.addAccount({ username: 'alice', passwordHash: await hashPassword(password), mfaCiphertext: sealMfaCredential(kek, secret, 0) });
  store.grants.set('grant-1', { accountId, role: 'admin', grantedBy: accountId, grantedAt: 0, expiresAt: null });
  const service = new AdminService({ store, audit, adminSecret: randomBytes(32), kek });
  const app = createAdminApp({ service, adminPath: '/admin', isProduction: false });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port + '/admin/api/v1';
  return {
    secret,
    async request(path: string, init: { method?: string; body?: unknown; cookie?: string; marker?: boolean } = {}) {
      const headers: Record<string, string> = {};
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      if (init.cookie) headers.cookie = init.cookie;
      if (init.marker !== false && init.method && init.method !== 'GET') headers[ADMIN_REQUEST_HEADER] = '1';
      const response = await fetch(base + path, {
        method: init.method ?? 'GET', headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(4000),
      });
      const payload = await response.json().catch(() => null) as any;
      const setCookie = response.headers.getSetCookie().find(value => value.startsWith(ADMIN_SESSION_COOKIE + '='));
      return { status: response.status, payload, cookie: setCookie?.split(';')[0] ?? null, rawCookie: setCookie };
    },
  };
}

test('bootstrap state is readable before any session exists', async (t) => {
  const api = await serve(t);
  const state = await api.request('/bootstrap/state');
  assert.equal(state.status, 200);
  assert.equal(state.payload.data.initialized, false);
});

test('bootstrap rejects a mismatched code without consuming the token and accepts a valid retry', async (t) => {
  const store = new FakeAdminStore();
  const now = 1_800_000_000_000;
  const service = new AdminService({ store, audit: new FakeAuditStore(), adminSecret: randomBytes(32), kek: randomBytes(32), now: () => now });
  const token = randomBytes(32).toString('base64url');
  await store.stageBootstrapToken(service.tokenDigest(token, 'action'), now + 60_000);
  const server = createAdminApp({ service, adminPath: '/admin', isProduction: false }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const step = totpStep(now);
  const neighboringCodes = [-1, 0, 1].map(offset => totpCode(secret, step + offset));
  const wrong = ['000000', '000001', '000002', '000003'].find(code => !neighboringCodes.includes(code))!;
  const redeem = (code: string) => fetch('http://127.0.0.1:' + address.port + '/admin/api/v1/bootstrap/redeem', {
    method: 'POST', headers: { 'content-type': 'application/json', [ADMIN_REQUEST_HEADER]: '1' },
    body: JSON.stringify({ token, username: 'root-fixture', password: 'root-fixture-Passphrase-2026', mfa_secret: secret, mfa_code: code }),
    signal: AbortSignal.timeout(4000),
  });
  const rejected = await redeem(wrong);
  assert.equal(rejected.status, 400);
  const response = await rejected.json();
  assert.equal(response.code, 'invalid_mfa_code');
  assert.deepEqual(response.data.fields, { mfa_code: 'invalid_mfa_code' });
  assert.equal(store.root.bootstrapConsumed, false);
  const accepted = await redeem(totpCode(secret, step));
  assert.equal(accepted.status, 200);
  await accepted.json();
  assert.equal(store.root.initialized, true);
});

test('protected routes reject missing sessions and missing request markers', async (t) => {
  const api = await serve(t);
  assert.equal((await api.request('/users')).status, 401);
  const noMarker = await api.request('/login', { method: 'POST', body: { username: 'alice', password }, marker: false });
  assert.equal(noMarker.status, 403);
  assert.equal(noMarker.payload.code, 'request_header_required');
});

test('login sets an HttpOnly session cookie and the session reads users', async (t) => {
  const api = await serve(t);
  const rejected = await api.request('/login', { method: 'POST', body: { username: 'alice', password: 'wrong password value', totp: '000000' } });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.payload.code, 'invalid_credentials');

  const accepted = await api.request('/login', {
    method: 'POST', body: { username: 'alice', password, totp: totpCode(api.secret, totpStep(Date.now())) },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.data.actor.username, 'alice');
  assert.ok(accepted.cookie);
  assert.match(accepted.rawCookie ?? '', /HttpOnly/);
  assert.match(accepted.rawCookie ?? '', /SameSite=Strict/);

  const users = await api.request('/users', { cookie: accepted.cookie! });
  assert.equal(users.status, 200);
  assert.equal(users.payload.data.users.length, 1);
  assert.equal(users.payload.data.users[0].username, 'alice');

  const logout = await api.request('/logout', { method: 'POST', cookie: accepted.cookie!, body: {} });
  assert.equal(logout.status, 200);
  assert.equal((await api.request('/users', { cookie: accepted.cookie! })).status, 401);
});

test('an uninitialised deployment refuses login until bootstrap completes', async (t) => {
  const store = new FakeAdminStore();
  const service = new AdminService({ store, audit: new FakeAuditStore(), adminSecret: randomBytes(32), kek: randomBytes(32) });
  const app = createAdminApp({ service, adminPath: '/admin', isProduction: false });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch('http://127.0.0.1:' + address.port + '/admin/api/v1/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', [ADMIN_REQUEST_HEADER]: '1' },
    body: JSON.stringify({ username: 'alice', password }),
  });
  assert.equal(response.status, 401);
});
