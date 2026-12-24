export const loginUnavailable = '暂时登录不了，请稍后再试。';

/** What went wrong in plain words; the login API's status and code, never shown. */
export function loginFailure(
  status: number,
  code: unknown,
  entry: { adminHost: string; employeeHost: string },
) {
  if (status === 403 && code === 'AUTHORIZATION_DENIED')
    return `此账号无法登录这个入口。管理员请从 ${entry.adminHost} 登录；员工请从 ${entry.employeeHost} 登录。`;
  // A wrong password is 401; an account that cannot exist fails validation.
  if (
    (status === 401 && code === 'AUTHENTICATION_REQUIRED') ||
    (status === 400 && code === 'VALIDATION_FAILED')
  )
    return '账号或密码不对，请检查后重新输入。';
  if (status === 429) return '尝试次数太多，请稍后再试。';
  return loginUnavailable;
}

/** Rendered with the form so the fall-back script can run before hydration. */
export function loginFallbackCopy(entry: {
  adminHost: string;
  employeeHost: string;
}) {
  return JSON.stringify([
    loginUnavailable,
    loginFailure(403, 'AUTHORIZATION_DENIED', entry),
    loginFailure(401, 'AUTHENTICATION_REQUIRED', entry),
    loginFailure(429, undefined, entry),
    '登录中…',
    '登录',
    '隐藏密码',
    '显示密码',
    '部分页面资源加载失败，你仍可直接登录，或刷新页面重试。',
    '页面脚本加载较慢，已启用快速登录。',
  ]);
}
