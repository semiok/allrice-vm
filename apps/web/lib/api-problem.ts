import {
  accountDisabledCode,
  accountEntrySessionHeader,
  ApiErrorSchema,
  sessionRevocationReasonHeader,
  UuidSchema,
} from '@allrice/contracts';
import type {
  ApiErrorCodeSchema,
  MemoryConflictDetails,
} from '@allrice/contracts';

export type ApiProblemCode = (typeof ApiErrorCodeSchema.options)[number];

export type ApiProblemOptions = {
  status: number;
  code: ApiProblemCode;
  message: string;
  retryable?: boolean;
  requestId?: string;
  details?: MemoryConflictDetails;
};

/** Edge-safe canonical JSON error envelope shared by routes and proxy gates. */
export function apiProblem({
  status,
  code,
  message,
  retryable = status >= 500,
  requestId = crypto.randomUUID(),
  details,
}: ApiProblemOptions) {
  if (details && status !== 409)
    throw new Error('Memory conflicts require HTTP 409');
  const body = ApiErrorSchema.parse({
    error: {
      code,
      message,
      requestId,
      retryable,
      ...(details ? { details } : {}),
    },
  });
  return Response.json(body, { status });
}

export function authenticationRequiredProblem(
  message = 'Authentication required',
) {
  return apiProblem({
    status: 401,
    code: 'AUTHENTICATION_REQUIRED',
    message,
    retryable: false,
  });
}

export function authorizationDeniedProblem(message = 'Access denied') {
  return apiProblem({
    status: 403,
    code: 'AUTHORIZATION_DENIED',
    message,
    retryable: false,
  });
}

export function accountDisabledReply(loginSessionId?: string) {
  return {
    status: 403,
    body: ApiErrorSchema.parse({
      error: {
        code: accountDisabledCode,
        message: 'Account disabled',
        requestId: crypto.randomUUID(),
        retryable: false,
      },
    }),
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'application/json',
      ...(loginSessionId && {
        [accountEntrySessionHeader]: loginSessionId,
        [sessionRevocationReasonHeader]: accountDisabledCode,
      }),
    },
  };
}

export function accountDisabledProblem(loginSessionId?: string) {
  const { body, ...init } = accountDisabledReply(loginSessionId);
  return Response.json(body, init);
}

export function accountDisabledLoginId(response: Response) {
  if (
    response.status !== 403 ||
    response.headers.get(sessionRevocationReasonHeader) !== accountDisabledCode
  )
    return undefined;
  return UuidSchema.safeParse(response.headers.get(accountEntrySessionHeader))
    .data;
}
