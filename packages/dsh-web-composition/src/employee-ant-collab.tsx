import {
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ConversationHeaderActionOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots';
import type { TeamProjection } from '@deepseek-ai/dsh-experimental-agent-team/client';
import type {
  TeamActionProps,
  TeamActionInjected,
} from '@deepseek-ai/dsh-experimental-client-ui-agent-team/client';
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import styles from './employee-ant-collab.module.css';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench.js';

const composer = 'conversation.input.left';
const header = 'conversation.session.header.actions';
const teamTaskLabel = '团队任务';

type NativeSessionId = TeamActionProps['sessionId'];

export const antHeaderSlot = 'allrice.ant-collab.header';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [antHeaderSlot]: {
      kind: 'single';
      scope: 'session';
      owner: ConversationHeaderActionOwnerProps;
    };
  }
}

export function bindEmployeeAntCollab(
  ctx: Context,
  readOrWrite: NonNullable<EmployeeAccountWorkbenchPort['antCollab']>,
  selection: EmployeeAccountSelection,
  employeeName: (employeeId: string) => string | undefined,
) {
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let state: Awaited<ReturnType<typeof readOrWrite>> | undefined;
  let busy = false;
  let updateTeam: (() => void) | undefined;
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
    updateTeam?.();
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
    // Own the placement of the native Team contribution. The actions row
    // mounts beside the native subagent action, and blank sessions use the corner.
    const unmask = ctx.slots.register(
      { name: header, id: 'agent-team', priority: -100 },
      () => null,
    );
    const stopTeam = ctx.slots.inject(antHeaderSlot, () => {
      let original: StoredEntry | undefined;
      let remove: (() => void) | undefined;
      function synchronize() {
        const entry =
          state?.enabled && !current?.signal.aborted
            ? ctx.slots
                .entries(header)
                .find(
                  (item) =>
                    item.options.id === 'agent-team' &&
                    item.locale === 'agent-team',
                )
            : undefined;
        if (entry === original) return;
        original = entry;
        remove?.();
        remove = undefined;
        if (!entry?.inject) return;
        const Native = entry.component as (props: TeamActionProps) => ReactNode;
        const mounted = new Map<NativeSessionId, number>();
        const placementListeners = new Set<() => void>();
        const subscribePlacement = (listener: () => void) => {
          placementListeners.add(listener);
          return () => placementListeners.delete(listener);
        };
        const notifyPlacement = () =>
          placementListeners.forEach((listener) => listener());
        const common = {
          locale: 'agent-team' as const,
          inject: entry.inject as unknown as () => TeamActionInjected,
        };
        function EmployeeTeam(props: TeamActionProps) {
          const lead = useSyncExternalStore(
            selection.subscribe,
            selection.getSnapshot,
          );
          const name = useSyncExternalStore(selection.subscribe, () =>
            lead
              ? employeeName(lead.root.target.employeeInstanceId)
              : undefined,
          );
          const projections = useMemo(
            () => new WeakMap<TeamProjection, TeamProjection>(),
            [lead, name],
          );
          const leadId = lead?.root.target.nativeSessionId as
            NativeSessionId | undefined;
          const useSessions: TeamActionProps['useSessions'] = (
            select,
            equals,
          ) =>
            props.useSessions((directory) => {
              if (!leadId || !name) return select(directory);
              const projection = directory.projectionsBySession[leadId];
              const team = projection?.values.agentTeam;
              const leadMember = team?.members.find(
                (member) => member.id === leadId && member.role === 'lead',
              );
              if (!team || !leadMember || leadMember.name === name)
                return select(directory);
              let named = projections.get(team);
              if (!named) {
                named = {
                  ...team,
                  members: team.members.map((member) =>
                    member === leadMember ? { ...member, name } : member,
                  ),
                  tasks: team.tasks.map((task) =>
                    task.ownerName === leadMember.name
                      ? { ...task, ownerName: name }
                      : task,
                  ),
                };
                projections.set(team, named);
              }
              return select({
                ...directory,
                projectionsBySession: {
                  ...directory.projectionsBySession,
                  [leadId]: {
                    ...projection,
                    values: { ...projection.values, agentTeam: named },
                  },
                },
              });
            }, equals);
          return <Native {...props} useSessions={useSessions} />;
        }
        const removeAction = ctx.slots.register(
          {
            ...common,
            name: header,
            id: 'allrice-team-tasks',
            order: entry.options.order,
          },
          function TeamAction(props: TeamActionProps) {
            const id = props.sessionId;
            useLayoutEffect(() => {
              mounted.set(id, (mounted.get(id) ?? 0) + 1);
              notifyPlacement();
              return () => {
                const count = mounted.get(id) ?? 0;
                if (count > 1) mounted.set(id, count - 1);
                else mounted.delete(id);
                notifyPlacement();
              };
            }, [id]);
            return <EmployeeTeam {...props} />;
          },
        );
        const removeCorner = ctx.slots.register(
          { ...common, name: antHeaderSlot },
          function TeamCorner(props: TeamActionProps) {
            const hasAction = useSyncExternalStore(subscribePlacement, () =>
              mounted.has(props.sessionId),
            );
            return hasAction ? null : <EmployeeTeam {...props} />;
          },
        );
        remove = () => {
          removeCorner();
          removeAction();
        };
      }
      updateTeam = synchronize;
      const off = ctx.on('slots/changed', (key) => {
        if (key === header) synchronize();
      });
      synchronize();
      return () => {
        updateTeam = undefined;
        off();
        remove?.();
      };
    });
    return () => {
      stopTeam();
      unmask();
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
        if (!active.state && !active.busy)
          return (
            <Button
              variant="ghost"
              size="sm"
              aria-label="重新读取团队任务"
              onClick={() => void load(false)}
            >
              团队任务 · 重试
            </Button>
          );
        return (
          <label className={styles.toggle} aria-busy={active.busy}>
            <span>{teamTaskLabel}</span>
            <Switch
              label={teamTaskLabel}
              checked={active.state?.enabled ?? false}
              disabled={active.busy}
              onChange={() => void load(Boolean(active.state))}
            />
          </label>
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
