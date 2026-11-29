import {
  sameDEntryIdentity,
  type DEntryPageReconnect,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { EmployeeEntryError, readEmployeeEntryIdentity } from './entry-client';

const retryDelays = [0, 1_000, 4_000, 15_000, 35_000] as const;

export async function checkPageReconnect(
  proof: DEntryPageReconnect,
  selection: DEntrySelectionInput,
  signal: AbortSignal,
) {
  const session = await fetch('/api/v1/auth/session', {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  });
  if (!session.ok) throw new EmployeeEntryError(session.status);
  const result: { context?: { sessionId?: unknown } } = await session.json();
  if (result?.context?.sessionId !== proof.sessionId)
    throw new EmployeeEntryError(401);
  const identity = await readEmployeeEntryIdentity(
    selection,
    signal,
    'execute',
  );
  if (!sameDEntryIdentity(proof.identity, identity))
    throw new EmployeeEntryError(403);
}

export function pageReconnectDenial(error: unknown) {
  if (error instanceof EmployeeEntryError) {
    if (error.status === 401) return 'sign-in';
    if (
      [403, 404].includes(error.status) ||
      error.reason === 'EMPLOYEE_INSTANCE_ARCHIVED'
    )
      return 'forbidden';
  }
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'gateway/forbidden'
  )
    return 'message' in error && error.message === 'ENTRY_LOGIN_REQUIRED'
      ? 'sign-in'
      : 'forbidden';
}

export function reconnectDocumentError(doc: Document) {
  const timing = doc.defaultView?.performance.getEntriesByType(
    'navigation',
  )[0] as PerformanceNavigationTiming | undefined;
  const status = timing?.responseStatus;
  if (status && status >= 400 && status !== 409)
    return new EmployeeEntryError(status);
  if (doc.contentType === 'application/json') {
    try {
      const problem: { error?: { code?: unknown } } = JSON.parse(
        doc.body.textContent ?? '',
      );
      if (problem.error?.code === 'AUTHENTICATION_REQUIRED')
        return new EmployeeEntryError(401);
      if (problem.error?.code === 'EMPLOYEE_INSTANCE_ARCHIVED')
        return new EmployeeEntryError(409, 'EMPLOYEE_INSTANCE_ARCHIVED');
      if (problem.error?.code === 'AUTHORIZATION_DENIED')
        return new EmployeeEntryError(403);
      if (problem.error?.code === 'RESOURCE_NOT_FOUND')
        return new EmployeeEntryError(404);
    } catch {
      // An unverifiable response is never mounted.
    }
  }
  return new EmployeeEntryError(503);
}

/** One recovery request at a time. Foreground/online wakes the current budget,
 * it does not grant a new one. Only the explicit retry button can do that. */
export function startPageReconnect(
  signal: AbortSignal,
  attempt: (signal: AbortSignal) => Promise<void>,
  done: (outcome: 'ready' | 'failed' | 'sign-in' | 'forbidden') => void,
) {
  let timer: number | undefined;
  let count = 0;
  let running = false;
  let stopped = false;
  let retryable = false;
  const available = () => !document.hidden && navigator.onLine;
  const clear = () => window.clearTimeout(timer);
  function schedule() {
    clear();
    if (!stopped && !running && !signal.aborted && available())
      timer = window.setTimeout(() => run(), retryDelays[count]);
  }
  function settle(outcome: Parameters<typeof done>[0]) {
    stopped = true;
    retryable = outcome === 'failed';
    clear();
    done(outcome);
  }
  function run(online = false) {
    clear();
    if (
      stopped ||
      running ||
      signal.aborted ||
      !navigator.onLine ||
      (!online && document.hidden)
    )
      return;
    running = true;
    count++;
    const active = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    void attempt(active).then(
      () => {
        running = false;
        if (!signal.aborted) settle('ready');
      },
      (error: unknown) => {
        running = false;
        if (signal.aborted) return;
        const denial = pageReconnectDenial(error);
        if (denial) settle(denial);
        else if (count === retryDelays.length) settle('failed');
        else schedule();
      },
    );
  }
  document.addEventListener('visibilitychange', () => run(), { signal });
  window.addEventListener('online', () => run(true), { signal });
  signal.addEventListener('abort', clear, { once: true });
  schedule();
  return () => {
    if (!retryable || signal.aborted) return;
    stopped = false;
    retryable = false;
    count = 0;
    schedule();
  };
}
