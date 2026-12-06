import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adminPasswordIssues, hasPasswordUsernameOverlap, auditActionLabel, can, permissionRoles, roleRankOf, sanitizeAuditMetadata, strongestRole,
  type AdminRole,
} from '../../packages/shared/src/admin.ts';

test('the permission matrix denies by default and scales with role', () => {
  assert.equal(can('viewer', 'users.read'), true);
  assert.equal(can('viewer', 'users.status'), false);
  assert.equal(can('moderator', 'users.status'), true);
  assert.equal(can('moderator', 'invitations.write'), false);
  assert.equal(can('admin', 'invitations.write'), true);
  assert.equal(can('admin', 'grants.write'), false);
  assert.equal(can('superadmin', 'grants.write'), true);
  assert.equal(can('superadmin', 'root.transfer'), false);
  assert.equal(can(null, 'users.read'), false);
  for (const [permission, roles] of Object.entries(permissionRoles)) {
    for (const role of roles) assert.equal(can(role as AdminRole, permission as keyof typeof permissionRoles), true);
  }
});

test('role ranking keeps the strongest granted role', () => {
  assert.equal(strongestRole([]), null);
  assert.equal(strongestRole(['viewer', 'admin']), 'admin');
  assert.equal(strongestRole(['superadmin', 'viewer']), 'superadmin');
  assert.ok(roleRankOf('superadmin') > roleRankOf('admin'));
  assert.ok(roleRankOf('admin') > roleRankOf('moderator'));
  assert.ok(roleRankOf('moderator') > roleRankOf('viewer'));
});

test('every audit action has a label, including the local device-reset path', () => {
  assert.equal(auditActionLabel('admin.mfa.reset'), '重置二次验证（本机断链恢复）');
  assert.equal(auditActionLabel('root.bootstrap'), '根管理员初始化');
  for (const action of ['admin.mfa.reset', 'admin.mfa.enroll', 'root.transfer']) {
    assert.notEqual(auditActionLabel(action), action, action + ' 未登记中文名');
  }
  assert.deepEqual(
    sanitizeAuditMetadata({ username: 'qzx', reason: '手机更换', via: 'x' }),
    { username: 'qzx', reason: '手机更换' },
    'reason 属于白名单，未知字段被丢弃',
  );
});

test('audit metadata is a closed vocabulary', () => {
  const sanitized = sanitizeAuditMetadata({
    username: 'alice', role: 'admin', max_uses: 5, expires_at: 1_700_000_000_000,
    message_body: 'secret text', password: 'hunter2', nested: { a: 1 },
  });
  assert.deepEqual(sanitized, { username: 'alice', role: 'admin', max_uses: '5', expires_at: '1700000000000' });
  assert.deepEqual(sanitizeAuditMetadata({ username: 'bad\u0000name' }), {});
  assert.deepEqual(sanitizeAuditMetadata(null), {});
  assert.equal(auditActionLabel('grant.create'), '授予管理权限');
  assert.equal(auditActionLabel('unknown.action'), 'unknown.action');
});

test('root password policy rejects weak secrets and allows username overlap', () => {
  assert.deepEqual(adminPasswordIssues('Str0ng-Passphrase-2026'), []);
  assert.ok(adminPasswordIssues('short').includes('password_too_short'));
  assert.ok(adminPasswordIssues('alllowercaseletters').includes('password_too_simple'));
  assert.deepEqual(adminPasswordIssues('Alice-Str0ng-Passphrase'), []);
  assert.equal(hasPasswordUsernameOverlap('ALICE-1234567890', 'alice'), true);
  assert.equal(hasPasswordUsernameOverlap('ZZZZZ-123456789012345', 'alice'), false);
  assert.ok(adminPasswordIssues('x'.repeat(300)).includes('password_too_long'));
  assert.deepEqual(adminPasswordIssues(undefined), ['password_required']);
});
