import { addAbortListener } from 'node:events';
import { createLinkedAbortSignal } from '@allrice/person-vm';

const readinessDeadlineMs = 2_000;

export function createWorkerDatabaseReadiness(
  probe: (signal: AbortSignal) => Promise<void>,
  onRecovery: () => void,
) {
  const closing = new AbortController();
  let pending: Promise<void> | undefined;
  let revision = 0;
  let ready = false;
  let lastError: string | undefined;

  function fail(error: unknown, fallback = 'Unknown database error') {
    revision++;
    ready = false;
    lastError = error instanceof Error ? error.message : fallback;
  }

  return {
    get ready() {
      return ready;
    },
    get lastError() {
      return lastError;
    },
    fail,
    refresh(wakeOnRecovery = false) {
      if (pending || closing.signal.aborted) return pending;
      const started = revision;
      pending = Promise.resolve()
        .then(async () => {
          if (closing.signal.aborted) return;
          using deadline = createLinkedAbortSignal([closing.signal], {
            timeoutMs: readinessDeadlineMs,
            timeoutReason: Error('WORKER_READINESS_DEADLINE'),
          });
          const report = (error: unknown) => {
            if (!closing.signal.aborted && revision === started) fail(error);
          };
          const expired = addAbortListener(deadline.signal, () => {
            report(deadline.signal.reason);
          });
          try {
            await probe(deadline.signal);
            deadline.signal.throwIfAborted();
            if (revision !== started) return;
            const recovered = !ready;
            ready = true;
            lastError = undefined;
            if (wakeOnRecovery && recovered) onRecovery();
          } catch (error) {
            report(error);
          } finally {
            expired[Symbol.dispose]();
          }
        })
        .finally(() => {
          // The deadline can mark not-ready while a maintenance drain joins.
          // Keep the slot until that whole probe has settled.
          pending = undefined;
        });
      return pending;
    },
    close() {
      closing.abort();
      return pending;
    },
  };
}
