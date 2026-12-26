import type { RequestContext } from '@allrice/contracts';
import {
  recordThreadDiagnostic,
  threadDiagnosticScope,
} from '@allrice/database/thread-diagnostics';
import type { DEntryStartupTimingReport } from '../d-entry/startup-timing.js';

export function observeThreadStartup(
  context: RequestContext,
  key: string,
  threadId?: string | null,
  forward?: (report: DEntryStartupTimingReport) => void,
  waitWindowMs?: number,
) {
  return (report: DEntryStartupTimingReport) => {
    const ready = report.outcome === 'ready';
    const exceeded =
      ready && waitWindowMs !== undefined && report.elapsedMs >= waitWindowMs;
    recordThreadDiagnostic({
      key,
      scope: threadDiagnosticScope(context, threadId),
      source: 'startup',
      status: ready ? (exceeded ? 'recovered' : 'observed') : 'failed',
      code: ready
        ? exceeded
          ? 'STARTUP_WAIT_EXCEEDED'
          : 'STARTUP_READY'
        : (report.failureCode ?? 'STARTUP_FAILED'),
      stage: report.failedPhase,
      durationMs: report.elapsedMs,
      phases: report.phases,
    });
    forward?.(report);
  };
}

export function recordThreadEntryFailure(input: {
  key: string;
  context?: RequestContext;
  threadId?: string | null;
  vmId?: string;
  status: number;
  error: unknown;
  durationMs?: number;
}) {
  const { key, context, status, error, durationMs } = input;
  if ((!context && status !== 401 && status !== 404) || status === 400) return;
  const found = error instanceof Error && 'code' in error ? error.code : null;
  const code =
    status === 401
      ? 'AUTHENTICATION_REQUIRED'
      : status === 403 || status === 410
        ? 'AUTHORIZATION_DENIED'
        : typeof found === 'string'
          ? found
          : 'ENTRY_FAILED';
  recordThreadDiagnostic({
    key,
    scope: context
      ? threadDiagnosticScope(context, input.threadId, input.vmId)
      : { organizationId: null },
    source: 'entry',
    status: 'failed',
    code,
    durationMs,
  });
}
