/*
 * Break-glass reset for a lost or replaced authenticator. It runs on the server host with the
 * deployment credentials, clears the TOTP credential and revokes that account's admin sessions,
 * so the operator can sign in with the password alone and enrol the new device. Every run is
 * written to the audit log with the operator's stated reason.
 *
 * Usage: pnpm run admin:reset-mfa -- <username> [--reason=<文本>] --confirm
 */
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '../config.ts';
import { mysqlPool, resolveDatabaseTargets } from '../database.ts';
import { AdminStore } from './admin-store.ts';
import { AuditStore } from './audit-store.ts';
import { log } from '../log.ts';

function argument(argv: readonly string[], name: string): string | null {
  const prefix = '--' + name + '=';
  const inline = argv.find(value => value.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = argv.indexOf('--' + name);
  return index >= 0 ? (argv[index + 1] ?? '') : null;
}

async function main(): Promise<void> {
  loadEnvironment();
  const argv = process.argv.slice(2);
  const username = argv.find(value => !value.startsWith('--'))?.trim().toLowerCase() ?? '';
  const confirmed = argv.includes('--confirm');
  const reason = argument(argv, 'reason') ?? '';

  if (!username) throw new Error('用法：pnpm run admin:reset-mfa -- <用户名> [--reason=<文本>] --confirm');

  const targets = resolveDatabaseTargets(process.env, false, ['business', 'audit']);
  if (targets.some(target => target.client !== 'mysql')) throw new Error('管理端恢复需要 MySQL 仓储');
  const business = mysqlPool(targets[0]!, 4);
  const auditPool = mysqlPool(targets[1]!, 2);
  try {
    const store = new AdminStore(business);
    const audit = new AuditStore(business, auditPool);
    const credential = await store.findCredential(username);
    if (!credential) throw new Error('没有这个管理账号：' + username);

    if (!confirmed) {
      log('mfa', '预演：未写入任何数据', { username, account_id: credential.accountId, hint: '确认后追加 --confirm 执行' });
      return;
    }

    const now = Date.now();
    await store.clearMfa(credential.accountId);
    await store.revokeAccountSessions(credential.accountId, now);
    await audit.append({
      requestId: randomUUID(),
      actorId: null,
      action: 'admin.mfa.reset',
      targetType: 'account',
      targetId: credential.accountId,
      outcome: 'success',
      metadata: { username, reason: reason || '设备更换或丢失，本机断链恢复', client: 'local-cli' },
      occurredAt: now,
    });
    await audit.deliverPending(50).catch(() => undefined);
    log('mfa', '已清除二次验证并撤销该账号的管理会话', { username, account_id: credential.accountId });
    log('mfa', '下一步：用口令登录管理端，页面会要求绑定新的验证器');
  } finally {
    await Promise.allSettled([business.end(), auditPool.end()]);
  }
}

main().catch((error) => {
  log('error', error instanceof Error ? error.message : '执行失败');
  process.exitCode = 1;
});
