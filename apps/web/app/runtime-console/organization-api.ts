import {
  accountEntrySessionHeader,
  UuidSchema,
  withheldWriteReceiptHeader,
} from '@allrice/contracts';
import {
  authEpochRetiresDocument,
  createAuthAuthoritySourceId,
  readBrowserLoginReceipt,
  subscribeAuthEpoch,
} from '../../lib/d-entry/auth-authority-broadcast';

const messages: Record<string, string> = {
  AUTHENTICATION_REQUIRED: '登录已过期，请重新登录。',
  AUTHORIZATION_DENIED: '需要平台管理员账号。',
  NOT_FOUND: '公司、员工或部门已不存在，请刷新。',
  INVALID_REQUEST: '请检查名称、英文账号格式和密码长度。',
  FEISHU_APP_CHANGED: '飞书应用配置已更新，请刷新后重试。',
  FEISHU_APP_NOT_CONFIGURED: '请先保存飞书应用凭据。',
  FEISHU_CREDENTIALS_INVALID: '飞书未通过校验，请检查 App ID 和 App Secret。',
  FEISHU_CREDENTIALS_UNAVAILABLE:
    '暂时无法读取飞书应用凭据，请联系平台管理员。',
  FEISHU_VALIDATION_UNAVAILABLE:
    '暂时无法校验或读取飞书应用，请刷新核对后重试。',
  employee_access_busy: '员工任务正在退出，请稍后重试停用。',
  account_conflict: '员工信息已被其他操作修改，请刷新后重试。',
  organization_conflict: '公司信息已更新，请刷新后重试。',
  single_company_limit: '当前实例仅允许一家企业。',
  username_taken: '英文账号已被使用，请换一个昵称；现有账号的密码不会被覆盖。',
  email_taken: '邮箱已关联其他账号。',
  reserved_username: '这个账号名称用于平台管理，请换一个英文昵称。',
  department_conflict: '部门已被其他操作修改，请刷新后重试。',
  department_name_taken: '本公司已有同名部门，请使用现有部门或更换名称。',
  department_in_use: '部门仍有关联员工，请先调整员工的主部门，再停用。',
  department_inactive: '部门已停用，请刷新并选择可用部门。',
  department_request_conflict: '这次创建请求的内容已变更，请刷新核对已有部门。',
};
export class OrganizationApiError extends Error {
  constructor(
    readonly status: number,
    code: string,
    readonly receiptWithheld = false,
  ) {
    super(messages[code] ?? '请求未完成，请刷新核对后重试。');
  }

  get authorityLost() {
    return [401, 403, 404].includes(this.status);
  }
}

export function watchOrganizationAdminLogin(
  signal: AbortSignal,
  login: () => string | undefined,
  changed: () => void,
) {
  const receipt = readBrowserLoginReceipt();
  const check = () => {
    if (signal.aborted) return false;
    if (readBrowserLoginReceipt() === receipt) return true;
    changed();
    return false;
  };
  const cookieStore = (window as Window & { cookieStore?: EventTarget })
    .cookieStore;
  cookieStore?.addEventListener('change', check, { signal });
  window.addEventListener('focus', check, { signal });
  document.addEventListener('visibilitychange', check, { signal });
  subscribeAuthEpoch({
    sourceId: createAuthAuthoritySourceId(),
    signal,
    onAuthEpochChanged(message) {
      if (authEpochRetiresDocument(message, login())) changed();
    },
  });
  return check;
}

export async function organizationApi<T>(
  url: string,
  method = 'GET',
  input?: unknown,
  signal?: AbortSignal,
  login?: { expected?: string; received: (id: string) => void },
): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: 'no-store',
    signal,
    headers: {
      ...(input ? { 'content-type': 'application/json' } : {}),
      ...(login?.expected && {
        'x-allrice-expected-session-id': login.expected,
      }),
    },
    ...(input ? { body: JSON.stringify(input) } : {}),
  });
  if (!response.ok) {
    if (response.headers.get(withheldWriteReceiptHeader) === '1')
      throw new OrganizationApiError(response.status, '', true);
    const body = await response.json().catch(() => undefined);
    throw new OrganizationApiError(
      response.status,
      body?.error?.code ?? body?.code ?? '',
    );
  }
  const body = await response.json();
  if (login) {
    const receipt = UuidSchema.safeParse(
      response.headers.get(accountEntrySessionHeader),
    ).data;
    if (!receipt || (login.expected && receipt !== login.expected))
      throw new OrganizationApiError(401, 'AUTHENTICATION_REQUIRED');
    login.received(receipt);
  }
  return body as T;
}
export const organizationErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : '暂时无法连接，请重试。';
