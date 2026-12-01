import { useSyncExternalStore, type ComponentType } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {
  ConversationSessionHeaderInjected,
  ConversationSessionHeaderSlotProps,
  ConversationStore,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench.js';

const composer = 'conversation.input.left';
const header = 'conversation.session.header.actions';

const sessionHeader = 'conversation.session.header';
const corner = 'conversation.session.header.corner';
const headerChildren = {
  'conversation.session.header.lineage': { kind: 'single', scope: 'session' },
  [header]: { kind: 'list', scope: 'session' },
  'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
  [corner]: { kind: 'single', scope: 'session' },
} as const;

function installBlankTeamAction(ctx: Context) {
  return ctx.slots.inject(sessionHeader, () => {
    let original: StoredEntry | undefined;
    let replacement: StoredEntry | undefined;
    let remove: (() => void) | undefined;
    let stopped = false;
    function attach() {
      if (stopped) return;
      const entry = ctx.slots
        .entries(sessionHeader)
        .find((item) => item !== replacement);
      if (entry === original) return;
      original = entry;
      remove?.();
      remove = undefined;
      replacement = undefined;
      if (!entry?.store || !entry.inject || entry.locale !== 'conversation')
        return;
      const Native =
        entry.component as ComponentType<ConversationSessionHeaderSlotProps>;
      remove = ctx.slots.register(
        {
          name: sessionHeader,
          priority: -100,
          children: headerChildren,
          locale: entry.locale,
          store: entry.store as ConversationStore,
          inject:
            entry.inject as unknown as () => ConversationSessionHeaderInjected,
        },
        (props) => (
          <Native
            {...props}
            renderSlot={(key, owner, opts) => {
              const content = props.renderSlot(key, owner, opts);
              // Stock rc.2 hides the title/actions row in empty conversations,
              // while keeping the corner. Render only its own Team contribution.
              if (!props.hideChrome || key !== corner) return content;
              return (
                <>
                  {props.renderSlot(header, {}, { only: 'agent-team' })}
                  {content}
                </>
              );
            }}
          />
        ),
      );
      replacement = ctx.slots.entriesOfSlot(sessionHeader)[0];
    }
    const off = ctx.on('slots/changed', (key) => {
      if (key === sessionHeader) queueMicrotask(attach);
    });
    queueMicrotask(attach);
    return () => {
      stopped = true;
      off();
      remove?.();
    };
  });
}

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
  const stopBlankAction = installBlankTeamAction(ctx);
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
    stopBlankAction();
    stopHeader();
    listeners.clear();
  });
}
