import { accountDisabledProblem } from '../api-problem';
import { CodexSubscriptionError } from '@allrice/database';
import {
  DataAccessError,
  EmployeeAccessBusyError,
  EmployeeInstanceError,
  DevMaintenanceError,
  IdentityError,
  QueueError,
  UsageBudgetReviewError,
} from '@allrice/database';

import {
  apiProblem,
  type ApiProblemCode,
  isRequestValidationError,
} from '../api-error-response';

export type PgConcurrencyErrorCode = '40P01' | '40001' | '55P03' | '23505';

export type PgConcurrencyErrorInfo = {
  code: PgConcurrencyErrorCode;
  constraintName?: string;
  tableName?: string;
};

const pgConcurrencyCodes = new Set<string>([
  '40P01',
  '40001',
  '55P03',
  '23505',
]);
const pgRetryableLockCodes = new Set<PgConcurrencyErrorCode>([
  '40P01',
  '40001',
  '55P03',
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function extractPgConcurrencyError(
  error: unknown,
): PgConcurrencyErrorInfo | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 6 && current !== null && current !== undefined;
    depth++
  ) {
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const candidate = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      table_name?: unknown;
      table?: unknown;
      cause?: unknown;
    };
    if (
      typeof candidate.code === 'string' &&
      pgConcurrencyCodes.has(candidate.code)
    ) {
      const constraintName =
        nonEmptyString(candidate.constraint_name) ??
        nonEmptyString(candidate.constraint);
      const tableName =
        nonEmptyString(candidate.table_name) ?? nonEmptyString(candidate.table);
      return {
        code: candidate.code as PgConcurrencyErrorCode,
        ...(constraintName ? { constraintName } : {}),
        ...(tableName ? { tableName } : {}),
      };
    }
    current = candidate.cause;
  }
  return null;
}

export function pgConcurrencyErrorResponse(
  error: unknown,
  { log = true, lockUnavailable = false } = {},
): Response | null {
  const pg = extractPgConcurrencyError(error);
  if (!pg) return null;
  if (log)
    console.warn('Mapped PostgreSQL concurrency error', {
      sqlState: pg.code,
      ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
      ...(pg.tableName ? { tableName: pg.tableName } : {}),
    });
  let response: Response;
  if (
    pg.code === '55P03' ||
    (lockUnavailable && pgRetryableLockCodes.has(pg.code))
  )
    response = apiProblem({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: '当前资源正被其他操作占用，请稍后重试。',
      retryable: true,
    });
  else if (pg.code === '23505')
    response = apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: '数据刚刚被其他并发操作更新，请刷新后重试。',
      retryable: true,
    });
  else
    response = apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: '操作与其他并发修改发生冲突，请稍后重试。',
      retryable: true,
    });
  response.headers.set('cache-control', 'private, no-store');
  return response;
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Bounded short-backoff retry for pure-SQL idempotent operations on transient PG lock/conflict errors. */
export async function retryPgConcurrency<T>(
  operation: () => Promise<T>,
  options: {
    delaysMs?: readonly number[];
    retryOnUniqueConflict?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const delays = options.delaysMs ?? [60, 140];
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const pg = extractPgConcurrencyError(error);
      const canRetry =
        pg !== null &&
        (pgRetryableLockCodes.has(pg.code) ||
          (options.retryOnUniqueConflict === true && pg.code === '23505'));
      if (!canRetry || attempt >= delays.length || options.signal?.aborted)
        throw error;
      await waitWithSignal(delays[attempt]!, options.signal);
      if (options.signal?.aborted) throw error;
    }
  }
}

const publicationConflicts: Readonly<Record<string, string>> = {
  platform_employee_materialized_key_immutable:
    '员工已配发，不能更改员工 Key。名称和简介仍可更新。',
  cloud_runner_unavailable:
    '该租户尚无可用的云端计算环境，暂未发布。连接并验证云端沙箱后重试，所选工具会自动配置使用授权。',
  platform_employee_published_revision_immutable:
    '已发布版本不能重新编译。请先保存为新草稿，再编译和试用。',
  platform_employee_draft_unavailable: '当前草稿不可用，请刷新并保存新草稿。',
  platform_employee_publish_snapshot_changed:
    '待发布的配置或资源版本已变化，请刷新并重新试用当前版本。',
  platform_employee_publish_policy_changed:
    '目标工作区的策略已变化，请重新预检并确认发布范围。无需仅因策略变化重复模型试用。',
  platform_employee_publish_workspace_unavailable:
    '发布目标工作区已不可用，请刷新并重新选择。',
  platform_employee_publish_provider_unavailable:
    '模型服务健康状态已变化，请确认服务恢复后重新发布。',
  platform_employee_publish_test_unavailable:
    '当前确切运行包没有有效的成功试用记录，请重新试用后发布。',
};

export function executionErrorResponse(error: unknown) {
  if (error instanceof EmployeeAccessBusyError)
    return apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: '任务正在更新执行状态，本次修改未生效。请稍后重试。',
      retryable: true,
    });
  if (
    error instanceof EmployeeInstanceError &&
    error.code === 'employee_port_slots_full'
  )
    return apiProblem({
      status: 409,
      code: 'QUOTA_EXCEEDED',
      message: error.message,
      retryable: false,
    });
  if (error instanceof DevMaintenanceError)
    return apiProblem({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: '系统正在维护，请稍后重试。',
    });
  if (error instanceof CodexSubscriptionError)
    return apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: error.message,
      retryable: false,
    });
  if (error instanceof UsageBudgetReviewError)
    return apiProblem({
      status: 409,
      code: 'CONFLICT',
      retryable: false,
      message:
        error.code === 'USAGE_REVIEW_CONFLICT'
          ? '该异常用量已审批或原始记录已变化，请刷新后核对。'
          : '仅可处理已结束、无活动任务的普通订阅异常；API 用量须另行核对。',
    });
  if (
    error instanceof Error &&
    Object.hasOwn(publicationConflicts, error.message)
  )
    return apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: publicationConflicts[error.message]!,
      retryable: false,
    });
  let status = 400;
  let code: ApiProblemCode = 'VALIDATION_FAILED';
  let message = 'Execution request validation failed';
  let retryable = false;
  if (error instanceof IdentityError) {
    if (error.code === 'account_disabled')
      return accountDisabledProblem(error.loginSessionId);
    if (error.code === 'authentication_failed') {
      status = 401;
      code = 'AUTHENTICATION_REQUIRED';
      message = 'Authentication required';
    } else if (
      error.code === 'authorization_denied' ||
      error.code === 'tenant_context_invalid'
    ) {
      status = 403;
      code = 'AUTHORIZATION_DENIED';
      message = 'Access denied';
    }
  } else if (error instanceof DataAccessError) {
    if (error.code === 'authentication_required') {
      status = 401;
      code = 'AUTHENTICATION_REQUIRED';
      message = 'Authentication required';
    } else if (error.code === 'authorization_denied') {
      status = 403;
      code = 'AUTHORIZATION_DENIED';
      message = 'Access denied';
    } else if (error.code === 'not_found') {
      status = 404;
      code = 'RESOURCE_NOT_FOUND';
      message = 'Run not found';
    }
  } else if (error instanceof QueueError) {
    if (error.code === 'not_found') {
      status = 404;
      code = 'RESOURCE_NOT_FOUND';
      message = 'Run not found';
    } else if (error.code === 'conflict' || error.code === 'lease_lost') {
      status = 409;
      code = 'CONFLICT';
      message = 'Run state changed; refresh and retry';
    } else if (error.code === 'cursor_invalid') {
      status = 400;
      code = 'CURSOR_INVALID';
      message = 'Run event cursor is invalid';
    } else if (error.code === 'policy_denied') {
      status = 403;
      code = 'AUTHORIZATION_DENIED';
      message = 'Frozen execution policy denied this run';
    }
  } else if (!isRequestValidationError(error)) {
    const pgResponse = pgConcurrencyErrorResponse(error);
    if (pgResponse) return pgResponse;
    console.error('Unhandled execution request error', {
      name: error instanceof Error ? error.name : 'UnknownError',
      message: error instanceof Error ? error.message : 'Unknown failure',
    });
    status = 500;
    code = 'INTERNAL_ERROR';
    message = 'Execution request failed';
    retryable = true;
  }
  return apiProblem({ status, code, message, retryable });
}
