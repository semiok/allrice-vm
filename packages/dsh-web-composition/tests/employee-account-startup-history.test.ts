import type { Context } from '@deepseek-ai/cordis';
import type {
  SessionBinding,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { describe, expect, it } from 'vitest';
import { waitForStartupHistory } from '../src/employee-account-workbench';

type HistoryState = Pick<
  ReturnType<SessionBinding['session']['getSnapshot']>,
  'openState' | 'openError' | 'removed'
>;
type RetainInfo = ReturnType<
  ReturnType<Context['sessions']['retainInfo']>['getSnapshot']
>;

function observable<T>(value: T) {
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(next: T) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function startup() {
  const history = observable<HistoryState>({
    openState: 'loading',
    openError: null,
    removed: false,
  });
  const retained = observable<RetainInfo>({
    referenceCount: 1,
    retainedBy: { mainView: 1 },
    connectionCount: 1,
  });
  const binding = { session: history } as unknown as SessionBinding;
  let current: SessionBinding | undefined = binding;
  const controller = new AbortController();

  return {
    binding,
    controller,
    history,
    retained,
    replaceBinding(next: SessionBinding | undefined) {
      current = next;
    },
    wait() {
      return waitForStartupHistory(
        { binding: () => current, retainInfo: () => retained },
        'startup-session' as SessionReference['sessionId'],
        binding,
        controller.signal,
      );
    },
    expectUnsubscribed() {
      expect(history.listenerCount()).toBe(0);
      expect(retained.listenerCount()).toBe(0);
    },
  };
}

describe('waiting for the stock startup history', () => {
  it('returns immediately when its only native binding is released', async () => {
    const state = startup();
    const waiting = state.wait();
    state.replaceBinding(undefined);
    state.retained.publish({ referenceCount: 0, retainedBy: {} });

    await expect(waiting).resolves.toBeUndefined();
    state.expectUnsubscribed();
  });

  it.each(['recentViews', 'gateway'] as const)(
    'returns when %s alone keeps the binding alive without a connection',
    async (source) => {
      const state = startup();
      const waiting = state.wait();
      state.retained.publish({
        referenceCount: 1,
        retainedBy: { [source]: 1 },
      });
      state.history.publish({
        openState: 'cold',
        openError: null,
        removed: false,
      });

      await expect(waiting).resolves.toBeUndefined();
      state.expectUnsubscribed();
    },
  );

  it('abandons a replaced binding even when another main view is connected', async () => {
    const state = startup();
    const waiting = state.wait();
    state.replaceBinding(startup().binding);
    state.retained.publish({
      referenceCount: 1,
      retainedBy: { mainView: 1 },
      connectionCount: 1,
    });

    await expect(waiting).resolves.toBeUndefined();
    state.expectUnsubscribed();
  });

  it.each([
    { owner: 'retained', detach: false },
    { owner: 'released before the caller resumes', detach: true },
  ])(
    'reports the terminal error with the main view $owner',
    async ({ detach }) => {
      const state = startup();
      const waiting = state.wait();
      const openError = Object.assign(Error('History follow failed'), {
        code: 'gateway/internal' as const,
        details: {},
        isDSHRemoteError: true as const,
      });
      state.history.publish({ openState: 'error', openError, removed: false });
      if (detach) {
        state.retained.publish({
          referenceCount: 1,
          retainedBy: { recentViews: 1 },
        });
        state.history.publish({
          openState: 'cold',
          openError: null,
          removed: false,
        });
      }

      await expect(waiting).rejects.toBe(openError);
      state.expectUnsubscribed();
    },
  );

  it('leaves the caller the current state if the open disconnects before it resumes', async () => {
    const state = startup();
    const waiting = state.wait();
    state.history.publish({
      openState: 'open',
      openError: null,
      removed: false,
    });
    state.retained.publish({
      referenceCount: 1,
      retainedBy: { recentViews: 1 },
    });
    state.history.publish({
      openState: 'cold',
      openError: null,
      removed: false,
    });

    const binding = await waiting;
    expect(binding).toBe(state.binding);
    expect(binding?.session.getSnapshot().openState).toBe('cold');
    state.expectUnsubscribed();
  });

  it('propagates the exact preparation deadline and drops both subscriptions', async () => {
    const state = startup();
    const waiting = state.wait();
    const expired = new DOMException(
      'Session preparation timed out',
      'TimeoutError',
    );
    state.controller.abort(expired);

    await expect(waiting).rejects.toBe(expired);
    state.expectUnsubscribed();
  });
});
