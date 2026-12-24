import { accountEntrySessionHeader } from '@allrice/contracts';
import { employeeHubErrorResponse } from '../employeehub/responses';
import { executionErrorResponse } from '../execution/responses';
import { EmployeeInstanceError, IdentityError } from '@allrice/database';
import { apiProblem } from '../api-error-response';
import { DEntryDependencyUnavailable } from './release-policy';
import { DEntryWorkerProblem } from './native-worker';

export function dEntryErrorResponse(error: unknown) {
  if (error instanceof DEntryWorkerProblem)
    return Response.json(error.problem, {
      status: error.status,
      headers: { 'cache-control': 'private, no-store' },
    });
  if (error instanceof DEntryDependencyUnavailable)
    return apiProblem({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'The selected entry is not available',
      retryable: false,
    });
  return error instanceof EmployeeInstanceError
    ? employeeHubErrorResponse(error)
    : executionErrorResponse(error);
}

export function identityDenialResponse(
  error: unknown,
  expectedSession: string | null,
  status: number,
  includeSession = false,
) {
  if (
    !(error instanceof IdentityError) ||
    !error.loginSessionId ||
    !['tenant_context_invalid', 'authorization_denied'].includes(error.code)
  )
    return;
  const { loginSessionId } = error;
  const headers = { 'cache-control': 'private, no-store' };
  if (expectedSession !== null && expectedSession !== loginSessionId)
    return new Response(null, { status: 401, headers });
  return new Response(null, {
    status: status === 410 && expectedSession === null ? 403 : status,
    headers: {
      ...headers,
      ...(includeSession && { [accountEntrySessionHeader]: loginSessionId }),
    },
  });
}
