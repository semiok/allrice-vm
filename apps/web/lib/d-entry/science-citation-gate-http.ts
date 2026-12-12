import {
  ScienceGateOverrideInputSchema,
  UuidSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  ScienceCitationGateError,
  ScienceReviewBoardError,
  applyScienceGateOverride,
} from '@allrice/database';
import { apiProblem, isRequestValidationError } from '../api-error-response';
import { extractPgConcurrencyError } from '../execution/responses';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { getRequestContext } from '../identity/session';
import { workbenchFileHeaders } from '../workbench-files';
import {
  EmployeePanelAccessLost,
  withEmployeePanelAccessLoss,
} from './employee-panels-context';

export interface ScienceCitationGateHttpDependencies {
  memberContext(request: Request): Promise<RequestContext | null>;
  applyOverride: typeof applyScienceGateOverride;
}

const MAX_WRITE_BODY_BYTES = 32_768;

function applyHeaders(response: Response, extra?: Record<string, string>) {
  for (const [key, value] of Object.entries(workbenchFileHeaders))
    response.headers.set(key, value);
  if (extra) {
    for (const [key, value] of Object.entries(extra))
      response.headers.set(key, value);
  }
  return response;
}

async function readBoundedJson(
  request: Request,
  maxBytes = MAX_WRITE_BODY_BYTES,
) {
  if (
    request.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase() !== 'application/json'
  ) {
    throw new SyntaxError('Expected application/json content-type');
  }
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await request.body?.cancel().catch(() => {});
    throw new SyntaxError('Request body exceeds limit');
  }
  const body = request.body;
  if (!body) throw new SyntaxError('Request body required');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SyntaxError('Request body exceeds limit');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks, bytes),
    );
  } catch {
    throw new SyntaxError('Request body must be valid UTF-8 JSON');
  }
  return JSON.parse(decoded) as unknown;
}

function assertExpectedSessionAndScopeHeaders(
  request: Request,
  context: RequestContext,
  employeeInstanceId: string,
) {
  const expectedSession = request.headers.get('x-allrice-expected-session-id');
  if (expectedSession !== null && expectedSession !== context.sessionId)
    throw new EmployeePanelAccessLost('login');

  const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
  if (
    expectedViewer !== null &&
    expectedViewer.toLowerCase() !== context.actor.id.toLowerCase()
  )
    throw new EmployeePanelAccessLost('login');

  for (const orgHeader of [
    request.headers.get('x-allrice-expected-organization-id'),
    request.headers.get('x-allrice-organization-id'),
  ]) {
    if (
      orgHeader !== null &&
      orgHeader.toLowerCase() !== context.organizationId.toLowerCase()
    )
      throw new EmployeePanelAccessLost('workspace');
  }

  for (const employeeHeader of [
    request.headers.get('x-allrice-expected-employee-id'),
    request.headers.get('x-allrice-employee-id'),
  ]) {
    if (
      employeeHeader !== null &&
      employeeHeader.toLowerCase() !== employeeInstanceId.toLowerCase()
    )
      throw new EmployeePanelAccessLost('employee');
  }
}

function assertExpectedWorkspaceHeaders(request: Request, workspaceId: string) {
  for (const workspaceHeader of [
    request.headers.get('x-allrice-expected-workspace-id'),
    request.headers.get('x-allrice-workspace-id'),
  ]) {
    if (
      workspaceHeader !== null &&
      workspaceHeader.toLowerCase() !== workspaceId.toLowerCase()
    )
      throw new EmployeePanelAccessLost('workspace');
  }
}

function assertWorkspaceAuthorized(
  context: RequestContext,
  workspaceId: string,
) {
  if (context.workspaceId?.toLowerCase() === workspaceId.toLowerCase()) return;
  if (
    context.workspaceId !== null ||
    !context.memberships.some(
      (member) =>
        member.active &&
        member.userId.toLowerCase() === context.actor.id.toLowerCase() &&
        member.organizationId.toLowerCase() ===
          context.organizationId.toLowerCase() &&
        (member.workspaceId === null ||
          member.workspaceId.toLowerCase() === workspaceId.toLowerCase()),
    )
  ) {
    throw new EmployeePanelAccessLost('workspace');
  }
}

function extractTransientPgSqlState(error: unknown): string | undefined {
  let cursor: unknown = error;
  for (
    let depth = 0;
    depth < 6 && cursor && typeof cursor === 'object';
    depth += 1
  ) {
    if ('code' in cursor && typeof cursor.code === 'string') {
      if (cursor.code === '57014' || cursor.code === '53300') {
        return cursor.code;
      }
    }
    cursor = 'cause' in cursor ? cursor.cause : undefined;
  }
  return undefined;
}

/**
 * Error mapper enforcing D4.8 & Playbook §3.5:
 *   1. Auth/access/domain errors ALWAYS take priority over wrapped PG SQLSTATE causes.
 *   2. Blocked citation receipts map to 403 AUTHORIZATION_DENIED
 *      (without x-allrice-panel-access-loss).
 *   3. D4.8 PG error mapping: 40P01/55P03/40001 and transient saturation
 *      (57014/53300) map to retryable 503 + Retry-After: 1; 23505 unique
 *      violation maps to non-retryable 409 CONFLICT.
 *   4. Unhandled errors return safe JSON 500 with zero SQL/secret leakage.
 */
export function mapScienceCitationGateError(error: unknown): Response {
  if (error instanceof EmployeePanelAccessLost) {
    const status = error.code === 'not_found' ? 404 : 403;
    const response = apiProblem({
      status,
      code: status === 404 ? 'RESOURCE_NOT_FOUND' : 'AUTHORIZATION_DENIED',
      message:
        status === 404
          ? '请求的科研质检回执或员工范围已不可访问。'
          : '当前登录身份、工作区或员工范围已变化，请刷新页面。',
      retryable: false,
    });
    return applyHeaders(withEmployeePanelAccessLoss(response, error));
  }

  if (error instanceof IdentityError) {
    const isAuth = error.code === 'authentication_failed';
    const response = apiProblem({
      status: isAuth ? 401 : 403,
      code: isAuth ? 'AUTHENTICATION_REQUIRED' : 'AUTHORIZATION_DENIED',
      message: isAuth ? '登录已失效，请重新登录。' : '当前账号无权访问此资源。',
      retryable: false,
    });
    return applyHeaders(withEmployeePanelAccessLoss(response, error));
  }

  if (error instanceof DataAccessError) {
    const status =
      error.code === 'authentication_required'
        ? 401
        : error.code === 'not_found'
          ? 404
          : 403;
    const code =
      status === 401
        ? 'AUTHENTICATION_REQUIRED'
        : status === 404
          ? 'RESOURCE_NOT_FOUND'
          : 'AUTHORIZATION_DENIED';
    const message =
      status === 401
        ? '登录已失效，请重新登录。'
        : status === 404
          ? '请求的资源不存在或无权访问。'
          : '当前账号无权执行此操作。';
    return applyHeaders(
      apiProblem({ status, code, message, retryable: false }),
    );
  }

  if (
    error instanceof ScienceReviewBoardError &&
    error.code === 'invalid_annotation_state'
  ) {
    return applyHeaders(
      apiProblem({
        status: 409,
        code: 'CONFLICT',
        message:
          '修订清单与当前版本或批注不匹配。请刷新评审板，基于最新版本重新生成修订草稿。',
        retryable: false,
      }),
    );
  }

  if (error instanceof ScienceCitationGateError) {
    if (
      error.code === 'receipt_not_found' ||
      error.code === 'employee_not_found'
    ) {
      return applyHeaders(
        apiProblem({
          status: 404,
          code: 'RESOURCE_NOT_FOUND',
          message:
            error.code === 'receipt_not_found'
              ? '未找到对应的科研质检回执。'
              : '所选员工不存在或已停用，请刷新后重试。',
          retryable: false,
        }),
      );
    }
    if (error.code === 'receipt_blocked_unoverridable') {
      return applyHeaders(
        apiProblem({
          status: 403,
          code: 'AUTHORIZATION_DENIED',
          message:
            '该交付包含确证已撤稿或伪造的引用，硬阻断项禁止人工放行，请移除或更正引文后重新生成交付。',
          retryable: false,
        }),
      );
    }
    const conflictMessages: Record<
      Exclude<
        typeof error.code,
        | 'receipt_not_found'
        | 'employee_not_found'
        | 'receipt_blocked_unoverridable'
      >,
      string
    > = {
      receipt_not_warn: '仅警告（warn）状态的质检回执允许人工确认放行。',
      receipt_already_published:
        '该质检回执已完成放行并发布正式版本，请刷新页面查看。',
      receipt_digest_mismatch:
        '候选草稿摘要与质检回执不匹配，请刷新页面核对最新版本。',
      receipt_warning_mismatch:
        '提交的警告项清单与当前回执不完全一致，请核对全部警告后重试。',
      receipt_draft_missing:
        '对应的私有草稿对象不存在或已失效，请重新生成交付。',
      pack_not_enabled:
        '当前公司或该员工未启用材料科研行业包，无法执行放行操作。',
      override_conflict:
        '该回执正在被其他并发请求处理，请刷新页面核对最新状态。',
    };
    return applyHeaders(
      apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: conflictMessages[error.code],
        retryable: false,
      }),
    );
  }

  if (error instanceof SyntaxError || isRequestValidationError(error)) {
    return applyHeaders(
      apiProblem({
        status: 400,
        code: 'VALIDATION_FAILED',
        message: '请求参数格式无效，请检查警告项与放行理由（5-500 字）后重试。',
        retryable: false,
      }),
    );
  }

  const pg = extractPgConcurrencyError(error);
  if (pg) {
    console.warn(
      'Science citation gate route hit PostgreSQL concurrency error',
      {
        sqlState: pg.code,
        ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
        ...(pg.tableName ? { tableName: pg.tableName } : {}),
      },
    );
    if (pg.code === '23505') {
      return applyHeaders(
        apiProblem({
          status: 409,
          code: 'CONFLICT',
          message:
            '该质检回执状态已发生冲突或已被放行，请刷新页面核对最新状态。',
          retryable: false,
        }),
      );
    }
    return applyHeaders(
      apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '质检放行请求正在并发处理，请稍后重试。',
        retryable: true,
      }),
      { 'Retry-After': '1' },
    );
  }

  const transientSqlState = extractTransientPgSqlState(error);
  if (transientSqlState) {
    console.warn(
      'Science citation gate route hit transient PostgreSQL unavailability',
      { sqlState: transientSqlState },
    );
    return applyHeaders(
      apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '科研质检服务当前繁忙，请稍后重试。',
        retryable: true,
      }),
      { 'Retry-After': '1' },
    );
  }

  console.error('Unhandled science citation gate route error', {
    name: error instanceof Error ? error.name : typeof error,
  });
  return applyHeaders(
    apiProblem({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: '科研质检放行服务暂时不可用，请稍后重试。',
      retryable: true,
    }),
  );
}

/**
 * Uses the unmodifiedEmptyDefault factory pattern so `scripts/row-lock-audit.test.ts`
 * traces real production callees with zero allowlist edits.
 */
export function createScienceCitationGateHandlers(
  dependencies: Partial<ScienceCitationGateHttpDependencies> = {},
) {
  return {
    async postReceiptOverride(
      request: Request,
      route: {
        params: Promise<{ panelEmployeeInstanceId: string; receiptId: string }>;
      },
    ): Promise<Response> {
      try {
        if (!sameOriginBrowserWrite(request))
          throw new DataAccessError('authorization_denied');

        const context = dependencies.memberContext
          ? await dependencies.memberContext(request)
          : await getRequestContext(request);
        if (!context || context.actor.type !== 'user')
          throw new DataAccessError('authentication_required');

        const { panelEmployeeInstanceId, receiptId } = await route.params;
        const normalizedEmployeeId = UuidSchema.parse(
          panelEmployeeInstanceId,
        ).toLowerCase();
        const normalizedReceiptId = UuidSchema.parse(receiptId).toLowerCase();

        // Check session/viewer/org/employee identity headers BEFORE parsing
        // request body so stale tabs never get masked as 400 VALIDATION_FAILED.
        assertExpectedSessionAndScopeHeaders(
          request,
          context,
          normalizedEmployeeId,
        );

        const body = ScienceGateOverrideInputSchema.parse(
          await readBoundedJson(request),
        );
        const normalizedWorkspaceId = body.workspaceId.toLowerCase();

        assertExpectedWorkspaceHeaders(request, normalizedWorkspaceId);
        assertWorkspaceAuthorized(context, normalizedWorkspaceId);

        const result = dependencies.applyOverride
          ? await dependencies.applyOverride(
              context,
              normalizedEmployeeId,
              normalizedReceiptId,
              body,
            )
          : await applyScienceGateOverride(
              context,
              normalizedEmployeeId,
              normalizedReceiptId,
              body,
            );
        return applyHeaders(Response.json(result));
      } catch (error) {
        return mapScienceCitationGateError(error);
      }
    },
  };
}
