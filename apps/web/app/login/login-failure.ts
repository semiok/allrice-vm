import { accountDisabledCode } from '@allrice/contracts';

export const accountDisabledLoginMessage = '你的账号已冻结，请联系管理员';
export const accountDisabledLoginFailureIndex = 11;

export function isAccountDisabledLoginFailure(status: number, code: unknown) {
  return status === 403 && code === accountDisabledCode;
}

export const loginUnavailable = '暂时登录不了，请稍后再试。';
const loginErrorIndex: Record<string, number> = {
  ['403:' + accountDisabledCode]: accountDisabledLoginFailureIndex,
  '403:AUTHORIZATION_DENIED': 1,
  '401:AUTHENTICATION_REQUIRED': 2,
  '400:VALIDATION_FAILED': 2,
};

function loginErrors(entry: { adminHost: string; employeeHost: string }) {
  return [
    loginUnavailable,
    entry.adminHost && entry.employeeHost
      ? entry.adminHost === entry.employeeHost
        ? '此账号无法登录这个入口。管理员请从 /login?view=admin 登录；员工请从 /login 登录。'
        : `此账号无法登录这个入口。管理员请从 ${entry.adminHost} 登录；员工请从 ${entry.employeeHost} 登录。`
      : '此账号无法登录这个入口。',
    '账号或密码不对，请检查后重新输入。',
    '尝试次数太多，请稍后再试。',
  ];
}

export function loginFallbackError(
  index: number,
  entry: { adminHost: string; employeeHost: string },
) {
  return index === accountDisabledLoginFailureIndex
    ? accountDisabledLoginMessage
    : (loginErrors(entry)[index] ?? '');
}

/** What went wrong in plain words. The form also renders this map for fallback. */
export function loginFailure(
  status: number,
  code: unknown,
  entry: { adminHost: string; employeeHost: string },
) {
  if (isAccountDisabledLoginFailure(status, code))
    return accountDisabledLoginMessage;
  const kind =
    status === 429
      ? 3
      : typeof code === 'string'
        ? loginErrorIndex[status + ':' + code]
        : undefined;
  return loginErrors(entry)[kind ?? 0]!;
}

/** Rendered with the form so the fallback script can run before hydration. */
export function loginFallbackCopy(entry: {
  adminHost: string;
  employeeHost: string;
}) {
  return JSON.stringify([
    ...loginErrors(entry),
    '登录中…',
    '登录',
    '隐藏密码',
    '显示密码',
    '部分页面资源加载失败，你仍可直接登录，或刷新页面重试。',
    '页面脚本加载较慢，已启用快速登录。',
    loginErrorIndex,
    accountDisabledLoginMessage,
  ]);
}
