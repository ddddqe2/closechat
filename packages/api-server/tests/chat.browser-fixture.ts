/* Runs the built chat page against the isolated MySQL, Redis and media fixture. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { chromium, type Page } from 'playwright';
import { ChatGateway } from '@closechat/ws-server/src/gateway.ts';
import { messageContent } from '@closechat/shared/chat-store';
import { DeviceHandshake, loadServerKeys } from '../src/handshake.ts';
import { createServer } from 'node:http';
import { createChatApi } from '../src/http.ts';
import type { ChatImages } from '../src/media/images.ts';
import type { MySqlChatStore } from '../src/mysql-store.ts';
import type { AdmissionLimiter } from '../src/rate-limit.ts';
import type { ChatSessions } from '../src/session.ts';
import { handleProfileRead, handleSocial, type SocialDeps } from '../src/social.ts';

export async function verifyChatBrowser(t: TestContext, fixture: {
  pool: Pool; store: MySqlChatStore; sessions: ChatSessions; limiter: AdmissionLimiter; media: ChatImages;
  conversationId: string; users: [{ name: string; id: string; deviceId: string }, { name: string; id: string; deviceId: string }];
  image: Buffer;
}): Promise<void> {
  const { pool, store, sessions, limiter, media, conversationId, users } = fixture;
  const [sender, receiver] = users;
  const password = 'fixture chat login only';
  const baseline = await store.conversationFor(sender.id, conversationId);
  assert.ok(baseline);
  assert.ok(baseline.last_seq < 128);
  let last = baseline.last_seq;
  let templateSeq = 0;
  const seedThrough = async (end: number) => {
    while (last < end) {
      const length = Math.min(end - last, 400);
      const seqs = Array.from({ length }, (_, index) => last + index + 1);
      await pool.execute(
        'INSERT INTO messages (conversation_id, seq, message_id, sender_account_id, sender_device_id, client_msg_id, chat_type, body_ciphertext, key_version, created_at) ' +
        "SELECT template.conversation_id, positions.seq, UUID_TO_BIN(UUID()), UUID_TO_BIN(?), UUID_TO_BIN(?), CONCAT('fixture-', positions.seq), 'cloud', template.body_ciphertext, 1, UTC_TIMESTAMP(3) " +
        "FROM messages template JOIN JSON_TABLE(?, '$[*]' COLUMNS(seq BIGINT PATH '$')) positions ON TRUE WHERE template.conversation_id = UUID_TO_BIN(?) AND template.seq = ?",
        [sender.id, sender.deviceId, JSON.stringify(seqs), conversationId, templateSeq],
      );
      last += length;
    }
    await pool.execute('UPDATE conversations SET seq = ? WHERE conversation_id = UUID_TO_BIN(?)', [last, conversationId]);
  };
  // The raw history fixture reuses one authenticated body and never enters the device queue.
  const textTemplate = await store.append({ conversationId, senderAccountId: sender.id, senderDeviceId: sender.deviceId,
    clientMsgId: 'browser-template', chatType: 'cloud', body: '历史夹具消息', now: Date.now() });
  templateSeq = textTemplate.stored.seq;
  last = templateSeq;
  const append = (id: string, body: string, replySeq?: number) => store.append({ conversationId,
    senderAccountId: sender.id, senderDeviceId: sender.deviceId, clientMsgId: id, chatType: 'cloud', body, now: Date.now(),
    ...(replySeq ? { replySeq } : {}),
  });
  await seedThrough(127);
  const target = await append('browser-anchor', '远端引用锚点');
  assert.equal(target.stored.seq, 128);
  last = target.stored.seq;
  await seedThrough(3528);
  const reply = await append('browser-reply', '第三页回复', target.stored.seq);
  last = reply.stored.seq;
  await seedThrough(3650);

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const handshake = new DeviceHandshake(loadServerKeys(privateKey), store);
  const authenticate = async (token: string) => {
    const claims = sessions.verifyAccess(token);
    return claims && await store.isSessionActive(claims.sessionId, claims.sub, claims.deviceId) ? claims : null;
  };
  const gateway = new ChatGateway({ store, keys: store, auth: { async resolve(token, deviceId) {
    const claims = await authenticate(token);
    return claims?.deviceId === deviceId && await store.hasActiveAuthKey(deviceId) ? { accountId: claims.sub } : null;
  } } });
  const social: SocialDeps = {
    pool, store, presence: async () => ({}),
    events: { toAccount: (id, frame) => gateway.emit(id, frame), publishMessage: message => gateway.publishCommitted(message) },
    history: (messages, deviceId) => Promise.all(messages.map(async message => ({
      seq: message.seq, sender: message.sender_account_id, at: message.created_at,
      ...(message.anchorSeq === undefined ? {} : { anchor_seq: message.anchorSeq }),
      ciphertext: await store.sealForDevice(deviceId, Buffer.from(JSON.stringify(messageContent(message)))),
    }))),
  };
  const server = createServer(createChatApi({ pool, registrationLimiter: limiter, sessions, sessionPorts: store, handshake,
    ensureDevice: (id, deviceId, label) => store.ensureDevice(id, deviceId, label),
    verifyCredentials: async (name, value) => {
      const user = value === password ? users.find(entry => entry.name === name) : undefined;
      return user ? { accountId: user.id, username: user.name } : null;
    },
    authenticate: ctx => authenticate(ctx.get('authorization').slice(7)),
    social: (ctx, claims) => handleSocial(ctx, social, claims),
    profileRead: (ctx, viewer, name) => handleProfileRead(ctx, social, viewer, name),
    media: (ctx, claims, path) => media.handle(ctx, claims, path),
    webRoot: fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
    devPage: () => undefined,
  }).callback());
  server.on('upgrade', gateway.handleUpgrade);
  server.listen(0, '127.0.0.1');
  t.after(async () => { await gateway.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const login = async (user: typeof sender, width: number): Promise<Page> => {
    const page = await browser.newPage({ viewport: { width, height: 780 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(15_000);
    await page.goto(base + '/login');
    await page.getByLabel('用户名').fill(user.name);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name: '稍后再说，先进入聊天' }).click();
    const name = users.find(entry => entry.id !== user.id)!.name;
    await page.getByText(name, { exact: true }).first().click();
    await page.getByRole('textbox', { name: '输入消息' }).waitFor();
    return page;
  };
  const bad = await browser.newPage({ viewport: { width: 960, height: 780 }, reducedMotion: 'reduce' });
  await bad.goto(base + '/login');
  await bad.getByLabel('用户名').fill(sender.name);
  await bad.getByLabel('密码', { exact: true }).fill('wrong password');
  await bad.getByRole('button', { name: '登录', exact: true }).click();
  await bad.getByText('登录失败').waitFor();
  await bad.close();

  const [desktop, mobile] = await Promise.all([login(sender, 960), login(receiver, 320)]);
  const earlier = mobile.getByRole('button', { name: '加载更早的消息' });
  await earlier.click();
  await earlier.click();
  await mobile.getByRole('button', { name: /远端引用锚点/ }).click();
  await mobile.getByText('远端引用锚点', { exact: true }).waitFor();
  await mobile.getByRole('button', { name: '加载更新的消息' }).click();
  await mobile.getByRole('button', { name: '返回引用消息' }).click();
  await mobile.getByText('第三页回复', { exact: true }).waitFor();
  await mobile.getByRole('button', { name: '回到最新消息' }).click();
  await mobile.getByRole('button', { name: '回到最新消息' }).waitFor({ state: 'hidden' });

  let resumePreview: () => void = () => undefined;
  const previewGate = new Promise<void>(resolve => { resumePreview = resolve; });
  await mobile.route('**/api/v1/media/*/preview', async route => { await previewGate; await route.continue(); });
  await desktop.locator('input[type=file]').setInputFiles({ name: 'wide.png', mimeType: 'image/png', buffer: fixture.image });
  await desktop.getByRole('textbox', { name: '输入消息' }).fill('浏览器图文夹具');
  await desktop.route('**/api/v1/media/uploads/**', route => route.abort());
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  await desktop.getByText('图片发送失败').waitFor();
  await desktop.unroute('**/api/v1/media/uploads/**');
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  const caption = mobile.getByText('浏览器图文夹具', { exact: true });
  await caption.waitFor();
  const frame = mobile.locator('[data-media-preview]').last();
  const before = await frame.boundingBox();
  assert.ok(before && before.width > 120 && before.height < 220);
  resumePreview();
  await mobile.getByRole('button', { name: '查看大图' }).last().waitFor();
  await frame.locator('img').evaluate('image => image.decode()');
  const after = await frame.boundingBox();
  assert.deepEqual([after?.width, after?.height], [before.width, before.height]);
  await mobile.getByRole('button', { name: '查看大图' }).last().click();
  await mobile.getByRole('dialog').getByAltText('聊天图片大图').waitFor();
  await mobile.keyboard.press('Escape');
  for (const width of [320, 600, 960]) {
    await mobile.setViewportSize({ width, height: 780 });
    assert.ok(await mobile.evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
  }
  const own = desktop.getByText('浏览器图文夹具', { exact: true });
  await own.waitFor();
  await own.hover();
  await desktop.getByRole('button', { name: '更多消息操作' }).last().click();
  await desktop.getByRole('menuitem', { name: '撤回' }).click();
  await caption.waitFor({ state: 'detached' });
  await mobile.getByText('撤回了一条消息', { exact: false }).last().waitFor();
  await fixture.pool.execute(
    "UPDATE friends SET status = 'removed' WHERE (account_id = UUID_TO_BIN(?) AND friend_id = UUID_TO_BIN(?)) OR (account_id = UUID_TO_BIN(?) AND friend_id = UUID_TO_BIN(?))",
    [sender.id, receiver.id, receiver.id, sender.id],
  );
  await desktop.getByRole('textbox', { name: '输入消息' }).fill('非好友状态下不应发出');
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  const blocked = desktop.getByRole('dialog');
  await blocked.getByText('请先添加对方为好友').waitFor();
  await blocked.getByRole('button', { name: '知道了' }).click();
}
