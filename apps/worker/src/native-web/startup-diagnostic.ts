import { AsyncLocalStorage } from 'node:async_hooks';
import {
  PersonVmError,
  postgresShortReadErrorCode,
  type NativeWebSetupFailure,
} from '@allrice/person-vm';
import {
  databaseShortReadCapacity,
  DEntryAccountHostLeaseBusy,
} from '@allrice/database';
import { DEntryNativeUnavailable } from '../d-entry/native-owner.js';
import { AccountAuthorityLeaseBusy } from '../person-vm/model-authorization/authority-read.js';

export const nativeModelPinTiming = new AsyncLocalStorage<
  (durationMs: number) => void
>();

const vmCodes = new Set([
  'AUTHORIZATION_DENIED',
  'LEASE_LOST',
  'LEASE_CONFLICT',
  'RUNTIME_NOT_READY',
  'PROVIDER_FAILED',
  'EGRESS_UNAVAILABLE',
  'EGRESS_BINDING_INVALID',
  'WEB_ENDPOINTS_PREPARING',
  'CLEANUP_INCOMPLETE',
]);

const ioCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
  'HPE_INVALID_CONSTANT',
]);

type Failure = Omit<NativeWebSetupFailure, 'step' | 'target'>;

export const accountWorkbenchClientDisconnected = new DOMException(
  'Account workbench client disconnected',
  'AbortError',
);

/** Project known values only. Never serialize errors, messages, URLs, or headers. */
export function nativeSetupError(error: unknown, status?: number): Failure {
  const httpStatus =
    status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? status
      : undefined;
  const http = httpStatus === undefined ? {} : { httpStatus };
  if (error === 'NATIVE_JOB_EXITED')
    return { errorType: 'NativeJobExit', errorCode: error, ...http };
  try {
    if (error instanceof DEntryNativeUnavailable && error.graphRule) {
      const errorType = 'DEntryNativeUnavailable';
      return { errorType, errorCode: error.graphRule, ...http };
    }
    if (error instanceof PersonVmError) {
      const cause = Object.getOwnPropertyDescriptor(error, 'cause')?.value;
      const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
      return {
        errorType: 'PersonVmError',
        errorCode:
          cause === 'AUTH_ARTIFACT_INVALID' ||
          cause === 'AUTH_ARTIFACT_READ_FAILED'
            ? cause
            : typeof code === 'string' && vmCodes.has(code)
              ? code
              : undefined,
        ...http,
      };
    }
    if (error instanceof DOMException) {
      const name = error.name;
      if (name === 'TimeoutError' || name === 'AbortError')
        return { errorType: name, ...http };
    }
    if (error instanceof Error) {
      const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
      if (
        code === 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED' ||
        code === 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE'
      )
        return {
          errorType: 'PostgresReaderCustodyError',
          errorCode: code,
          ...http,
        };
      const readerCode = postgresShortReadErrorCode(error);
      if (readerCode)
        return {
          errorType: 'PostgresShortReadError',
          errorCode: readerCode,
          ...http,
        };
      if (code === 'CONNECTION_CLOSED' || code === 'CONNECT_TIMEOUT')
        return {
          errorType: 'PostgresConnectionError',
          errorCode: code,
          ...http,
        };
      if (typeof code === 'string' && ioCodes.has(code))
        return { errorType: 'SystemError', errorCode: code, ...http };
      if (code === 'ABORT_ERR')
        return { errorType: 'AbortError', errorCode: code, ...http };
      if (error instanceof SyntaxError)
        return { errorType: 'SyntaxError', ...http };
      if (error instanceof TypeError)
        return { errorType: 'TypeError', ...http };
    }
  } catch {
    // Diagnostics also accept opaque abort reasons and cannot throw on them.
  }
  return httpStatus === undefined
    ? { errorType: 'Error' }
    : {
        errorType: 'HttpError',
        errorCode: 'UNEXPECTED_HTTP_RESPONSE',
        ...http,
      };
}

const postgresControlCodes = new Set([
  '55P03', // lock_not_available
  '57014', // query_canceled
  '25P04', // transaction_timeout
  '40P01', // deadlock_detected
  '40001', // serialization_failure
  '53300', // too_many_connections
]);

const followFailureReasons = {
  D_ENTRY_FOLLOW_AUTHORITY_PENDING: 'proof_pending',
  D_ENTRY_FOLLOW_AUTHORITY_EXPIRED: 'proof_expired',
  D_ENTRY_FOLLOW_AUTHORITY_CHANGED: 'proof_changed',
} as const;

function followFailureCode(value: unknown) {
  if (typeof value === 'string' && Object.hasOwn(followFailureReasons, value))
    return value as keyof typeof followFailureReasons;
}

/** Diagnose the failed phase without exposing a native reply, SQL or payload. */
export function accountControlDiagnostic(error: unknown, signal?: AbortSignal) {
  const cause =
    error instanceof Error
      ? Object.getOwnPropertyDescriptor(error, 'cause')?.value
      : undefined;
  const project = (reason: unknown) => {
    if (
      reason instanceof Error &&
      reason.name === 'NativeAccountControlHttpError'
    ) {
      const status = Object.getOwnPropertyDescriptor(reason, 'status')?.value;
      if (typeof status === 'number') return nativeSetupError(reason, status);
    }
    if (reason instanceof Error) {
      const code = Object.getOwnPropertyDescriptor(reason, 'code')?.value;
      const follow =
        followFailureCode(code) ?? followFailureCode(reason.message);
      if (follow) return { errorType: 'Error', errorCode: follow };
      if (reason.message === 'D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY')
        return { errorType: 'Error', errorCode: reason.message };
      if (code === 'authorization_denied')
        return { errorType: 'Error', errorCode: 'AUTHORIZATION_DENIED' };
      if (
        reason.name === 'PostgresError' &&
        typeof code === 'string' &&
        postgresControlCodes.has(code)
      )
        return { errorType: 'PostgresError', errorCode: code };
    }
    return nativeSetupError(reason);
  };
  const detail = project(error);
  return {
    ...detail,
    ...((detail.errorType === 'PostgresShortReadError' ||
      detail.errorType === 'PostgresReaderCustodyError') && {
      readerCapacity: databaseShortReadCapacity(),
    }),
    ...(cause !== undefined && { cause: project(cause) }),
    ...(signal?.aborted && { cancellation: project(signal.reason) }),
  };
}

export function nativeFirstWriteDiagnostic(
  error: unknown,
  signal?: AbortSignal,
) {
  function reasonFor(error: unknown) {
    const seen = new Set<Error>();
    let cancelled = false;
    for (let current = error; current instanceof Error && !seen.has(current);) {
      seen.add(current);
      const { message } = current;
      const code = Object.getOwnPropertyDescriptor(current, 'code')?.value;
      const follow = followFailureCode(code) ?? followFailureCode(message);
      if (follow) return followFailureReasons[follow];
      if (
        code === 'LEASE_CONFLICT' ||
        message === 'D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY' ||
        current instanceof AccountAuthorityLeaseBusy ||
        current instanceof DEntryAccountHostLeaseBusy
      )
        return 'authority_lease_busy';
      if (
        code === 'AUTHORIZATION_DENIED' ||
        code === 'authorization_denied' ||
        message === 'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED' ||
        message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
      )
        return 'authorization_denied';
      if (code === '55P03') {
        // r1-exempt(external-text): PostgreSQL shares 55P03 between NOWAIT and lock timeouts. Its fixed prefix only labels the diagnostic.
        return message.startsWith('could not obtain lock on ')
          ? 'authority_lease_busy'
          : 'lock_timeout';
      }
      if (code === '57014')
        return message === 'canceling statement due to statement timeout'
          ? 'statement_timeout'
          : 'cancelled';
      const pool = postgresShortReadErrorCode(current);
      if (code === '53300' || (pool && pool !== 'DATABASE_SHORT_READ_DEADLINE'))
        return 'pool_wait';
      if (current.name === 'AbortError' || code === 'ABORT_ERR')
        cancelled = true;
      current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
    }
    if (cancelled) return 'cancelled';
  }
  const reason =
    reasonFor(error) ??
    (signal?.aborted && (reasonFor(signal.reason) ?? 'cancelled')) ??
    undefined;
  return {
    ...accountControlDiagnostic(error, signal),
    ...(reason && { reason }),
  };
}

export function nativeSetupTarget(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    if (
      url.protocol === 'http:' &&
      url.port &&
      ['127.0.0.1', '[::1]'].includes(url.hostname)
    )
      return url.host;
  } catch {
    // Invalid configuration is still a reportable stage without a target.
  }
}
