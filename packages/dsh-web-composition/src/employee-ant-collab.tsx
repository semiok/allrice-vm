import { useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench.js';

const composer = 'conversation.input.left';
const header = 'conversation.session.header.actions';

export function bindEmployeeAntCollab(
  ctx: Context,
  readOrWrite: NonNullable<EmployeeAccountWorkbenchPort['antCollab']>,
  selection: EmployeeAccountSelection,
) {
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let state: Awaited<ReturnType<typeof readOrWrite>> | undefined;
  let busy = false;
  let mask: (() => void) | undefined;
  let headerMounted = false;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let snapshot: {
    root: ReturnType<typeof selection.getSnapshot>;
    state: Awaited<ReturnType<typeof readOrWrite>> | undefined;
    busy: boolean;
  } = {
    root: current,
    state,
    busy,
  };
  function publish() {
    if (headerMounted) {
      if (state?.enabled && !current?.signal.aborted) {
        mask?.();
        mask = undefined;
      } else {
        // Shadow the native Team entry by its own ID. All other native
        // header actions, including the subagent counter, keep their slots.
        mask ??= ctx.slots.register(
          { name: header, id: 'agent-team', priority: -100 },
          () => null,
        );
      }
    }
    snapshot = { root: current, state, busy };
    listeners.forEach((listener) => listener());
  }

  async function load(write: boolean) {
    if (!current || busy) return;
    const owns = current;
    const wanted =
      write && state
        ? { enabled: !state.enabled, revision: state.revision }
        : undefined;
    busy = true;
    publish();
    try {
      const response = await readOrWrite(owns.root.target, wanted, owns.signal);
      if (owns !== current || owns.signal.aborted) return;
      state = response;
    } catch {
      if (owns !== current || owns.signal.aborted) return;
      state = undefined;
      publish();
      if (wanted && !owns.signal.aborted) {
        const restored = await readOrWrite(
          owns.root.target,
          undefined,
          owns.signal,
        ).catch(() => undefined);
        if (owns === current && !owns.signal.aborted) state = restored;
      }
    } finally {
      if (owns === current) {
        busy = false;
        publish();
      }
    }
  }
  function refresh() {
    const next = selection.getSnapshot();
    if (current === next && !current?.signal.aborted) return;
    current?.signal.removeEventListener('abort', refresh);
    current = next?.signal.aborted ? null : next;
    current?.signal.addEventListener('abort', refresh, { once: true });
    state = undefined;
    busy = false;
    publish();
    void load(false);
  }

  const stop = selection.subscribe(refresh);
  const stopHeader = ctx.slots.inject(header, () => {
    headerMounted = true;
    publish();
    return () => {
      headerMounted = false;
      mask?.();
      mask = undefined;
    };
  });
  const stopInput = ctx.slots.inject(composer, () =>
    ctx.slots.register(
      { name: composer, id: 'allrice-ant-collab' },
      ({ sessionId }) => {
        const active = useSyncExternalStore(subscribe, () => snapshot);
        if (
          active.root?.signal.aborted ||
          active.root?.root.target.nativeSessionId !== sessionId
        )
          return null;
        return (
          <Button
            aria-pressed={active.state?.enabled}
            disabled={active.busy}
            onClick={() => void load(Boolean(active.state))}
          >
            蚂蚁协作
          </Button>
        );
      },
    ),
  );
  refresh();
  ctx.effect(() => () => {
    stop();
    current?.signal.removeEventListener('abort', refresh);
    current = null;
    stopInput();
    stopHeader();
    listeners.clear();
  });
}
