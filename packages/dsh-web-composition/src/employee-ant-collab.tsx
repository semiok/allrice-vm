import {
  useLayoutEffect,
  useMemo,
  useState,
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
import { Switch, Toast } from '@deepseek-ai/dsh-client-ui-primitives';
import styles from './employee-ant-collab.module.css';
import {
  requestTeamTaskPlugin,
  watchTeamTaskPluginChanges,
} from './employee-team-task-plugin-http';
import type { NewSessionGuideSources } from './employee-new-session-guide-catalog';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench.js';

const composer = 'conversation.input.left';
const header = 'conversation.session.header.actions';
const teamGrantRefreshMs = 2_000;
const teamGrantResponseMs = 8_000;
const teamAvailabilityRefreshMs = 10_000;

type NativeSessionId = TeamActionProps['sessionId'];

export const antHeaderSlot = 'allrice.ant-collab.header';

export interface EmployeeTeamTaskDock {
  getSnapshot(): {
    root: EmployeeAccountActiveRoot | null;
    installed: boolean;
    granted: boolean;
    enabled: boolean | undefined;
    busy: boolean;
  };
  subscribe(listener: () => void): () => void;
  setEnabled(
    owns: EmployeeAccountActiveRoot,
    enabled: boolean,
    caller?: AbortSignal,
  ): Promise<boolean>;
  retry(owns: EmployeeAccountActiveRoot): void;
}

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
): EmployeeTeamTaskDock & NonNullable<NewSessionGuideSources['teamTasks']> {
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let state: Awaited<ReturnType<typeof readOrWrite>> | undefined;
  let busy = false;
  let granted = false;
  let installed = false;
  let nextAvailabilityRead = 0;
  let renewing = false;
  let retryEntitlement = false;
  let read: AbortController | undefined;
  let stopPluginChanges: (() => void) | undefined;
  let updateTeam: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const snapshotOf = () => ({
    root: current,
    installed,
    enabled: state?.enabled,
    busy,
    granted,
  });
  let snapshot = snapshotOf();
  function publish() {
    updateTeam?.();
    snapshot = snapshotOf();
    listeners.forEach((listener) => listener());
  }

  async function load(enabled?: boolean, caller?: AbortSignal) {
    if (!current || busy || !read || caller?.aborted) return;
    const owns = current;
    const signal = AbortSignal.any([owns.signal, read.signal]);
    const target = owns.root.target;
    const wanted =
      enabled !== undefined && state ? { ...state, enabled } : undefined;
    busy = true;
    publish();
    let checkedGrant = false;
    try {
      const request = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      const plugin = await requestTeamTaskPlugin(target, request);
      if (signal.aborted) return;
      retryEntitlement = false;
      installed = plugin.installed;
      granted = hasGrant(plugin, owns);
      if (!granted) {
        state = undefined;
        return;
      }
      checkedGrant = true;
      // A dismissed guide can cancel an unissued write. Once sent, still
      // reconcile with the server and publish the authoritative session state.
      if (wanted && caller?.aborted) return;
      const response = await readOrWrite(target, wanted, request, caller);
      if (!signal.aborted) state = response;
    } catch {
      if (signal.aborted) return;
      state = undefined;
      granted = checkedGrant;
      if (!checkedGrant) installed = false;
      retryEntitlement = true;
      if (wanted && granted) {
        const recovery = AbortSignal.any([
          signal,
          AbortSignal.timeout(teamGrantResponseMs),
        ]);
        const restored = await readOrWrite(target, undefined, recovery).catch(
          () => undefined,
        );
        if (!signal.aborted) state = restored;
      }
    } finally {
      if (!signal.aborted) {
        busy = false;
        publish();
      }
    }
  }

  function reloadEntitlement() {
    retryEntitlement = false;
    read?.abort();
    read = new AbortController();
    state = undefined;
    granted = false;
    installed = false;
    busy = false;
    publish();
    void load();
  }

  async function renewGrant() {
    if (!current || !read || busy || renewing || document.hidden) return;
    if (!granted) {
      if (retryEntitlement || Date.now() >= nextAvailabilityRead) {
        nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
        void load();
      }
      return;
    }
    const target = current.root.target;
    const signal = AbortSignal.any([current.signal, read.signal]);
    const previous = state;
    renewing = true;
    try {
      const lease = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      const next = await readOrWrite(target, undefined, lease).catch(
        () => null,
      );
      if (signal.aborted || busy || state !== previous) return;
      if (!next) {
        reloadEntitlement();
      } else if (
        previous?.enabled !== next.enabled ||
        previous.revision !== next.revision ||
        previous.grantEpoch !== next.grantEpoch
      ) {
        state = next;
        publish();
      }
    } finally {
      renewing = false;
    }
  }
  function onForeground() {
    if (document.hidden) return;
    if (granted) void renewGrant();
    else void load();
  }
  // Local changes already invalidate synchronously. Renew a visible grant
  // for changes made on another device, without another WebSocket.
  const renewTimer = window.setInterval(
    () => void renewGrant(),
    teamGrantRefreshMs,
  );
  window.addEventListener('focus', onForeground);
  document.addEventListener('visibilitychange', onForeground);

  function refresh() {
    const next = selection.getSnapshot();
    if (current === next && !current?.signal.aborted) return;
    current?.signal.removeEventListener('abort', refresh);
    stopPluginChanges?.();
    nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
    current = next?.signal.aborted ? null : next;
    current?.signal.addEventListener('abort', refresh, { once: true });
    stopPluginChanges = current
      ? watchTeamTaskPluginChanges(current.root.target, reloadEntitlement)
      : undefined;
    reloadEntitlement();
  }

  const stop = selection.subscribe(refresh);
  function ownsCurrent(owns: EmployeeAccountActiveRoot) {
    return current === owns && !owns.signal.aborted;
  }
  async function setEnabled(
    owns: EmployeeAccountActiveRoot,
    enabled: boolean,
    caller?: AbortSignal,
  ) {
    if (!ownsCurrent(owns) || !granted || busy || !state || caller?.aborted)
      return false;
    if (state.enabled !== enabled) await load(enabled, caller);
    return (
      !caller?.aborted &&
      ownsCurrent(owns) &&
      granted &&
      state?.enabled === enabled
    );
  }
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
          granted && state?.enabled && !current?.signal.aborted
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
      function TeamStatus({ sessionId }) {
        const active = useSyncExternalStore(subscribe, () => snapshot);
        const [failed, setFailed] = useState<EmployeeAccountActiveRoot>();
        const owns = active.root;
        if (
          !owns ||
          owns.signal.aborted ||
          owns.root.target.nativeSessionId !== sessionId
        )
          return null;
        async function dismiss() {
          if (!owns) return;
          setFailed(undefined);
          if (!(await setEnabled(owns, false)) && ownsCurrent(owns))
            setFailed(owns);
        }
        return (
          <>
            {active.granted && active.enabled && (
              <label className={styles.toggle} aria-busy={active.busy}>
                <span>团队任务</span>
                <Switch
                  label="当前对话的团队任务"
                  checked
                  disabled={active.busy}
                  onChange={() => void dismiss()}
                />
              </label>
            )}
            {failed === owns && (
              <Toast
                text="暂时无法确认团队任务已关闭，请重试。"
                onDone={() => setFailed(undefined)}
              />
            )}
          </>
        );
      },
    ),
  );
  refresh();
  ctx.effect(() => () => {
    stop();
    window.clearInterval(renewTimer);
    window.removeEventListener('focus', onForeground);
    document.removeEventListener('visibilitychange', onForeground);
    stopPluginChanges?.();
    read?.abort();
    current?.signal.removeEventListener('abort', refresh);
    current = null;
    stopInput();
    stopHeader();
    listeners.clear();
  });
  // Reuse the composer toggle's authenticated read and renewal. Only the
  // exact selected root can observe its grant in another UI contribution.
  function hasGrant(
    plugin: Awaited<ReturnType<typeof requestTeamTaskPlugin>>,
    root: EmployeeAccountActiveRoot,
  ) {
    return (
      plugin.installed &&
      plugin.enabledEmployeeIds.includes(root.root.target.employeeInstanceId)
    );
  }

  return {
    subscribe,
    getSnapshot: () => snapshot,
    setEnabled,
    retry(owns) {
      if (ownsCurrent(owns)) void load();
    },
    watch(root, signal, report) {
      if (signal.aborted) return;
      const update = () => {
        if (!signal.aborted)
          report(
            snapshot.root === root && !root.signal.aborted && snapshot.granted,
          );
      };
      const remove = subscribe(update);
      signal.addEventListener('abort', remove, { once: true });
      update();
    },
    async verify(root, signal) {
      const owner = read;
      const grantEpoch = state?.grantEpoch;
      if (
        !owner ||
        signal.aborted ||
        root.signal.aborted ||
        snapshot.root !== root
      )
        return;
      if (!snapshot.granted) return false;
      const lifetime = AbortSignal.any([signal, root.signal, owner.signal]);
      const request = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      const plugin = await requestTeamTaskPlugin(
        root.root.target,
        request,
      ).catch(() => null);
      if (
        lifetime.aborted ||
        snapshot.root !== root ||
        state?.grantEpoch !== grantEpoch
      )
        return;
      if (request.aborted || !snapshot.granted || !plugin) return false;
      if (hasGrant(plugin, root)) return true;
      reloadEntitlement();
      return false;
    },
  };
}
