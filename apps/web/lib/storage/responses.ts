import {
  DataAccessError,
  LegacyScheduleRetiredError,
  EmployeeInstanceError,
  EmployeeMemoryConflict,
  EmployeeMemoryWriteOutcomeUnknown,
  EmployeeRuntimeContentError,
  IdentityError,
} from '@allrice/database';
import { SignedAccessError } from '@allrice/storage';

import {
  apiProblem,
  type ApiProblemCode,
  isRequestValidationError,
} from '../api-error-response';
import {
  executionErrorResponse,
  extractPgConcurrencyError,
} from '../execution/responses';
import { employeeHubErrorResponse } from '../employeehub/responses';

export type StorageErrorOptions = {
  onUnexpectedError?: (error: unknown) => void;
};
export function storageErrorResponse(
  error: unknown,
  options: StorageErrorOptions = {},
) {
  if (error instanceof EmployeeMemoryWriteOutcomeUnknown) {
    options.onUnexpectedError?.(error);
    return apiProblem({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: '暂时无法确认记忆操作结果。请核对原操作。',
      retryable: false,
    });
  }
  if (error instanceof EmployeeMemoryConflict) {
    const response = apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: '记忆已变化，请重新读取后再操作。',
      retryable: false,
      details: error.details,
    });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
  if (error instanceof LegacyScheduleRetiredError) {
    const response = apiProblem({
      status: 410,
      code: 'CONFLICT',
      message:
        '历史定时任务仅支持查看、暂停和删除。后续执行请在对话中创建新任务。',
      retryable: false,
    });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
  if (
    error instanceof EmployeeInstanceError ||
    error instanceof EmployeeRuntimeContentError
  )
    return employeeHubErrorResponse(error);
  if (error instanceof IdentityError) return executionErrorResponse(error);
  let status = 400;
  let code: ApiProblemCode = 'VALIDATION_FAILED';
  let message = 'Storage request validation failed';
  if (error instanceof DataAccessError) {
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
      code = 'NOT_FOUND';
      message = 'Storage object not found';
    } else if (error.code === 'quota_exceeded') {
      status = 413;
      code = 'QUOTA_EXCEEDED';
      message = 'Workspace storage quota exceeded';
    } else if (error.code === 'grant_invalid') {
      status = 403;
      code = 'SIGNED_ACCESS_DENIED';
      message = 'Signed access denied';
    }
  } else if (error instanceof SignedAccessError) {
    status = 403;
    code = 'SIGNED_ACCESS_DENIED';
    message = 'Signed access denied';
  } else if (!isRequestValidationError(error)) {
    const pg = extractPgConcurrencyError(error);
    if (pg?.code === '23505')
      return apiProblem({
        status: 409,
        code: 'CONFLICT',
        message: '数据已变化，请重新读取。',
        retryable: false,
      });
    if (pg && ['40P01', '55P03', '40001'].includes(pg.code))
      return apiProblem({
        status: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '服务繁忙，请稍后重试。',
        retryable: true,
      });
    if (options.onUnexpectedError) options.onUnexpectedError(error);
    else
      console.error('Unhandled storage request error', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown failure',
      });
    status = 500;
    code = 'INTERNAL_ERROR';
    message = 'Storage request failed';
  }
  return apiProblem({ status, code, message });
}
