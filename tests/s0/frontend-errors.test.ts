import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapBootstrapErrors } from '../../packages/frontend/src/admin/bootstrap-errors.ts';

test('bootstrap MFA rejection maps mfa_code to the visible code field', () => {
  assert.deepEqual(mapBootstrapErrors({ mfa_code: 'invalid_mfa_code' }), {
    code: '验证码不正确，请读取验证器当前显示的 6 位数字后重试',
  });
});
