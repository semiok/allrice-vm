import { DataAccessError, IdentityError } from '@allrice/database';
import { isRequestValidationError } from './api-error-response';
import {
  administrationError,
  administrationHeaders,
} from './identity/administration';
import { pgConcurrencyErrorResponse } from './execution/responses';

export function unavailableThreadDiagnostics() {
  return Response.json(
    { error: 'TRAJECTORY_UNAVAILABLE' },
    { status: 503, headers: administrationHeaders },
  );
}

export function threadDiagnosticsError(error: unknown) {
  if (
    error instanceof DataAccessError ||
    error instanceof IdentityError ||
    isRequestValidationError(error)
  )
    return administrationError(error);
  const conflict = pgConcurrencyErrorResponse(error, {
    log: false,
    lockUnavailable: true,
  });
  if (conflict) return conflict;
  let cause: unknown = error;
  for (
    let depth = 0;
    cause && typeof cause === 'object' && depth < 6;
    depth++
  ) {
    if (
      (cause instanceof DOMException && cause.name === 'TimeoutError') ||
      ('code' in cause &&
        (cause.code === '57014' ||
          cause.code === '53300' ||
          cause.code === 'CONNECT_TIMEOUT'))
    )
      return unavailableThreadDiagnostics();
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return administrationError(error);
}
