import { useEffect, useState } from 'react';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import { beginAccountViewTiming } from '../../../apps/web/lib/d-entry/account-workbench-timing';

export function sessionHistoryDenied(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { code, name } = error as { code?: string; name?: string };
  return (
    name === 'DelegationStatusUnavailable' ||
    name === 'NotAllowedError' ||
    code === 'remote-access/denied' ||
    code === 'gateway/forbidden' ||
    code === 'session/not-found'
  );
}

export const sidebarRetryDelay = [400, 1000, 2000] as const;

type History<T> = {
  target: T;
  signal: AbortSignal;
} & (
  | { phase: 'recovering' | 'denied' }
  | { phase: 'open'; reference: SessionReference }
);

/** Scope each wait to the visible occurrence. A terminal native stream is
 * reacquired after admission. Carrier reconnects within a live stream stay
 * with DSH, which retains its committed cursor. */
export function useSidebarHistory<T>(
  target: T | undefined,
  authority: AbortSignal,
  open: (
    target: T,
    signal: AbortSignal,
    recovering: boolean,
  ) => Promise<SessionReference>,
  onDenied?: (target: T) => void,
  watchAuthority?: (
    target: T,
    signal: AbortSignal,
    withdraw: () => void,
  ) => void,
) {
  const [history, setHistory] = useState<History<T>>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!target || authority.aborted) return;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, authority]);
    const measure = beginAccountViewTiming('sidebar');
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attemptStop: AbortController | undefined;

    function failed(error: unknown) {
      if (signal.aborted) return;
      attemptStop?.abort();
      if (sessionHistoryDenied(error)) {
        setHistory({ target: target!, signal, phase: 'denied' });
        onDenied?.(target!);
        measure('failed');
        return;
      }
      setHistory({ target: target!, signal, phase: 'recovering' });
      const delay = sidebarRetryDelay[attempt++];
      if (delay !== undefined) timer = setTimeout(() => void read(), delay);
      else measure('failed');
    }

    async function read() {
      if (signal.aborted) return;
      const stop = new AbortController();
      attemptStop = stop;
      const joined = AbortSignal.any([signal, stop.signal]);
      const timeout = setTimeout(() => {
        if (!joined.aborted)
          failed(new DOMException('History read timed out', 'TimeoutError'));
      }, 6000);
      try {
        const reference = await open(
          target!,
          joined,
          attempt > 0 || revision > 0,
        );
        const binding = await reference.ready;
        joined.throwIfAborted();
        const { session } = binding;
        const update = () => {
          if (joined.aborted) return;
          const state = session.getSnapshot();
          if (state.removed)
            failed(new DOMException('History removed', 'NotAllowedError'));
          else if (state.openState === 'error') failed(state.openError);
        };
        const off = session.subscribe(update);
        joined.addEventListener('abort', off, { once: true });
        update();
        if (joined.aborted) return;
        watchAuthority?.(target!, joined, () =>
          failed(new DOMException('History withdrawn', 'NotAllowedError')),
        );
        if (joined.aborted) return;
        setHistory({ target: target!, signal, phase: 'open', reference });
        measure('native-open');
      } catch (error) {
        if (!joined.aborted) failed(error);
      } finally {
        clearTimeout(timeout);
      }
    }
    void read();
    const clear = () => clearTimeout(timer);
    signal.addEventListener('abort', clear, { once: true });
    return () => lifetime.abort();
  }, [target, authority, open, onDenied, watchAuthority, revision]);

  return {
    history:
      history?.target === target && !history?.signal.aborted
        ? history
        : undefined,
    retry: () => setRevision((value) => value + 1),
  };
}
