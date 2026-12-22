import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  SessionBinding,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { beginAccountViewTiming } from '../../../apps/web/lib/d-entry/account-workbench-timing';

export function sessionHistoryDenied(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const { code, name } = error as { code?: string; name?: string };
  return (
    name === 'DelegationStatusUnavailable' ||
    name === 'NotAllowedError' ||
    code === 'remote-access/denied' ||
    code === 'gateway/unauthorized' ||
    code === 'gateway/forbidden' ||
    code === 'session/not-found'
  );
}

export const sidebarRetryDelay = [400, 1000, 2000] as const;
export const noProgressStopText =
  '同一步骤连续 12 次没有进展，已停止本次任务。请检查工具权限或调整任务。';

export function latestSessionTurn(binding: SessionBinding | undefined) {
  return binding?.eventSource
    .getSnapshot()
    .entries.findLast(
      ({ type, event }) =>
        type === 'event' &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    )?.event;
}

export function runningSessionTurn(binding: SessionBinding | undefined) {
  if (!binding) return;
  const session = binding.session.getSnapshot();
  const turn = latestSessionTurn(binding);
  if (
    session.openState === 'open' &&
    !session.removed &&
    turn?.type === 'turn/start'
  )
    return turn;
}

export function useNoProgressStop(binding: SessionBinding | undefined) {
  return useSyncExternalStore(
    useCallback(
      (listener) => binding?.eventSource.subscribe(listener) ?? (() => {}),
      [binding],
    ),
    () => {
      const turn = latestSessionTurn(binding);
      const reason = turn?.type === 'turn/end' ? turn.data.reason : undefined;
      return reason?.kind === 'aborted' &&
        reason.reason?.kind === 'hook' &&
        reason.reason.reason === 'ACCOUNT_STEP_NO_PROGRESS'
        ? turn?.seq
        : undefined;
    },
  );
}

export function waitForSidebarRead<T>(read: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void read.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

type History<T> = {
  target: T;
  authority: AbortSignal;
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
  ) => Promise<SessionReference | undefined>,
  {
    onDenied,
    watchAuthority,
    retryDelays = sidebarRetryDelay,
  }: {
    onDenied?: (target: T) => void;
    watchAuthority?: (
      target: T,
      signal: AbortSignal,
      withdraw: () => void,
    ) => void;
    retryDelays?: readonly number[];
  },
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
        setHistory({ target: target!, authority, signal, phase: 'denied' });
        onDenied?.(target!);
        measure('failed');
        return;
      }
      setHistory({ target: target!, authority, signal, phase: 'recovering' });
      const delay = retryDelays[attempt++];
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
        joined.throwIfAborted();
        if (!reference) {
          // The refresh settled without this target. A new attempt belongs to
          // the retry action, rather than another wait on the same catalog.
          setHistory({
            target: target!,
            authority,
            signal,
            phase: 'recovering',
          });
          measure('failed');
          return;
        }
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
        setHistory({
          target: target!,
          authority,
          signal,
          phase: 'open',
          reference,
        });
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
  }, [
    target,
    authority,
    open,
    onDenied,
    watchAuthority,
    retryDelays,
    revision,
  ]);

  return {
    history:
      history?.target === target &&
      history?.authority === authority &&
      !history.signal.aborted
        ? history
        : undefined,
    retry: () => setRevision((value) => value + 1),
  };
}
