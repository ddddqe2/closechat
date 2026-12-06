/* Maps bootstrap validation keys to the names used by the controlled form fields. */
export function mapBootstrapErrors(fields: Record<string, string>): Record<string, string> {
  const mapped: Record<string, string> = {};
  for (const [key, code] of Object.entries(fields)) {
    if (key === 'mfa_code') mapped.code = code === 'invalid_mfa_code' ? '验证码不正确，请读取验证器当前显示的 6 位数字后重试' : '验证码格式不正确';
    else if (key === 'password') mapped.password = '口令不符合要求，请检查强度要求';
    else if (key === 'username') mapped.username = '用户名不符合规则';
    else if (key === 'token') mapped.token = '初始化令牌无效或已过期';
    else mapped[key] = '请检查该字段';
  }
  return mapped;
}
