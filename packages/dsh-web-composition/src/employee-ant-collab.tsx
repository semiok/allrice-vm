import { useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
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

export interface EmployeeTeamTaskDock {
  getSnapshot(): {
    root: EmployeeAccountActiveRoot | null;
    installed: boolean;
    granted: boolean;
    retryable: boolean;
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

export function bindEmployeeAntCollab(
  ctx: Context,
  readOrWrite: NonNullable<EmployeeAccountWorkbenchPort['antCollab']>,
  selection: EmployeeAccountSelection,
): EmployeeTeamTaskDock & NonNullable<NewSessionGuideSources['teamTasks']> {
  type Preference = Awaited<ReturnType<typeof readOrWrite>>;
  type Verified = {
    installed: boolean;
    granted: boolean;
    enabled: boolean | undefined;
  };
  const employeeViews = new Map<string, Verified>();
  let workspace: string | undefined;
  let preferenceEvents: BroadcastChannel | undefined;
  let preferenceInvalidated = false;
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let composerPreview: Verified | undefined;
  let composerIntent: { enabled: boolean } | undefined;
  let composerFailure: boolean | undefined;
  let state: Preference | undefined;
  let busy = false;
  let granted = false;
  let installed = false;
  let retryable = false;
  let nextAvailabilityRead = 0;
  let renewing = false;
  let retryEntitlement = false;
  let read: AbortController | undefined;
  let stopPluginChanges: (() => void) | undefined;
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
    retryable,
  });
  let snapshot = snapshotOf();
  const composerSnapshotOf = () => ({
    ...snapshot,
    enabled:
      composerIntent?.enabled ?? state?.enabled ?? composerPreview?.enabled,
    busy: busy && !composerIntent,
    preview: composerPreview,
    failure: composerFailure,
  });
  let composerSnapshot = composerSnapshotOf();
  function publish() {
    snapshot = snapshotOf();
    composerSnapshot = composerSnapshotOf();
    listeners.forEach((listener) => listener());
  }

  function remember(owns: EmployeeAccountActiveRoot) {
    employeeViews.set(owns.root.target.employeeInstanceId, {
      installed,
      granted,
      enabled: state?.enabled,
    });
  }

  async function load(
    enabled?: boolean,
    caller?: AbortSignal,
    verifiedComposerWrite = false,
  ) {
    if (!current || busy || !read || caller?.aborted) return;
    const owns = current;
    const signal = AbortSignal.any([owns.signal, read.signal]);
    const target = owns.root.target;
    const channel = preferenceEvents;
    const wanted =
      enabled !== undefined && state ? { ...state, enabled } : undefined;
    busy = true;
    publish();
    // Composer writes carry the selected root's verified epoch. The
    // authenticated set RPC checks the live grant again at the Worker and
    // Guest. The directory check still gates reads and guide actions.
    let checkedGrant = verifiedComposerWrite;
    try {
      const request = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      if (!checkedGrant) {
        const plugin = await requestTeamTaskPlugin(target, request);
        if (signal.aborted) return;
        retryEntitlement = false;
        installed = plugin.installed;
        if (!hasGrant(plugin, owns)) {
          granted = false;
          retryable = false;
          state = undefined;
          composerPreview = undefined;
          remember(owns);
          return;
        }
        checkedGrant = true;
      }
      // A dismissed guide can cancel an unissued write. Once sent, still
      // reconcile with the server and publish the authoritative employee state.
      if (wanted && caller?.aborted) return;
      const response = await readOrWrite(target, wanted, request, caller);
      if (!signal.aborted) {
        granted = true;
        retryable = false;
        state = response;
        composerPreview = undefined;
        remember(owns);
        if (wanted) channel?.postMessage(target.employeeInstanceId);
        return true;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (
        !wanted &&
        error instanceof DOMException &&
        error.name === 'AbortError'
      ) {
        // Navigation retires the read before publishing the next root.
        // A cancelled read says nothing about this employee's last proof.
        composerPreview = employeeViews.get(target.employeeInstanceId);
        state = undefined;
        granted = false;
        retryable = false;
        retryEntitlement = true;
        return;
      }
      employeeViews.delete(target.employeeInstanceId);
      composerPreview = undefined;
      state = undefined;
      granted = false;
      retryable =
        checkedGrant &&
        !(error instanceof DOMException && error.name === 'NotAllowedError');
      if (!checkedGrant) installed = false;
      retryEntitlement = true;
      if (wanted && retryable) {
        const recovery = AbortSignal.any([
          signal,
          AbortSignal.timeout(teamGrantResponseMs),
        ]);
        const restored = await readOrWrite(target, undefined, recovery).catch(
          () => undefined,
        );
        if (!signal.aborted && restored) {
          granted = true;
          retryable = false;
          state = restored;
          remember(owns);
          channel?.postMessage(target.employeeInstanceId);
        }
      }
    } finally {
      if (!signal.aborted) {
        busy = false;
        publish();
        if (preferenceInvalidated) void renewGrant();
      }
    }
  }

  function reloadEntitlement(cached?: Verified) {
    retryEntitlement = false;
    read?.abort();
    read = new AbortController();
    state = undefined;
    granted = false;
    installed = false;
    retryable = false;
    composerPreview = cached;
    composerIntent = undefined;
    composerFailure = undefined;
    busy = false;
    // Only the composer renders the preview. The dock's grant stays closed
    // until this root has completed its own authority check.
    if (current) void load();
    else publish();
  }

  async function renewGrant() {
    if (
      !current ||
      !read ||
      busy ||
      composerIntent ||
      renewing ||
      document.hidden
    )
      return;
    const invalidated = preferenceInvalidated;
    preferenceInvalidated = false;
    if (!granted) {
      if (
        invalidated ||
        retryEntitlement ||
        Date.now() >= nextAvailabilityRead
      ) {
        nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
        void load();
      }
      return;
    }
    const owns = current;
    const target = owns.root.target;
    const signal = AbortSignal.any([owns.signal, read.signal]);
    const previous = state;
    renewing = true;
    try {
      const lease = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      const next = await readOrWrite(target, undefined, lease);
      if (signal.aborted || busy || state !== previous) return;
      const changed =
        previous?.enabled !== next.enabled ||
        previous.revision !== next.revision ||
        previous.grantEpoch !== next.grantEpoch;
      state = next;
      remember(owns);
      if (changed) publish();
    } catch (error) {
      if (signal.aborted || busy || state !== previous) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        // While the old root waits for a new selection, read the employee's
        // directory independently. Its actions stay closed until root RPCs resume.
        reloadEntitlement(employeeViews.get(target.employeeInstanceId));
        return;
      }
      employeeViews.delete(target.employeeInstanceId);
      reloadEntitlement();
    } finally {
      renewing = false;
      if (preferenceInvalidated) void renewGrant();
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
    preferenceInvalidated = false;
    nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
    current = next?.signal.aborted ? null : next;
    current?.signal.addEventListener('abort', refresh, { once: true });
    const target = current?.root.target;
    if (!target) {
      reloadEntitlement();
      return;
    }
    const scope = JSON.stringify([
      target.organizationId,
      target.personId,
      target.workspaceId,
    ]);
    if (workspace !== scope) {
      employeeViews.clear();
      workspace = scope;
      stopPluginChanges?.();
      stopPluginChanges = watchTeamTaskPluginChanges(
        target,
        (_affectsEmployee, employees) => {
          if (employees) {
            for (const id of employees) employeeViews.delete(id);
          } else employeeViews.clear();
          const employee = current?.root.target.employeeInstanceId;
          if (employee && (!employees || employees.includes(employee)))
            reloadEntitlement();
        },
        true,
      );
      preferenceEvents?.close();
      // Other open tabs receive an invalidation, then read their own authorized
      // root. No preference values, session identifiers or credentials are sent.
      preferenceEvents = new BroadcastChannel(
        `allrice.team-task-preference:${scope}`,
      );
      preferenceEvents.onmessage = ({ data }) => {
        if (typeof data !== 'string') return;
        employeeViews.delete(data);
        if (data !== current?.root.target.employeeInstanceId) return;
        preferenceInvalidated = true;
        void renewGrant();
      };
    }
    reloadEntitlement(employeeViews.get(target.employeeInstanceId));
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
    if (
      !ownsCurrent(owns) ||
      !granted ||
      busy ||
      composerIntent ||
      !state ||
      caller?.aborted
    )
      return false;
    if (state.enabled !== enabled) await load(enabled, caller);
    return (
      !caller?.aborted &&
      ownsCurrent(owns) &&
      granted &&
      state?.enabled === enabled
    );
  }
  function toggleComposer(owns: EmployeeAccountActiveRoot) {
    if (!ownsCurrent(owns) || !granted || !state || (busy && !composerIntent))
      return;
    composerFailure = undefined;
    if (composerIntent) {
      composerIntent.enabled = !composerIntent.enabled;
      publish();
      return;
    }
    const intent = { enabled: !state.enabled };
    composerIntent = intent;
    void commitComposerIntent(owns, intent);
  }

  async function commitComposerIntent(
    owns: EmployeeAccountActiveRoot,
    intent: { enabled: boolean },
  ) {
    try {
      while (
        composerIntent === intent &&
        ownsCurrent(owns) &&
        granted &&
        state &&
        state.enabled !== intent.enabled
      ) {
        const enabled = intent.enabled;
        const committed = await load(enabled, undefined, true);
        if (composerIntent !== intent || !ownsCurrent(owns)) return;
        if (!committed || state?.enabled !== enabled) {
          if (state?.enabled !== intent.enabled)
            composerFailure = intent.enabled;
          return;
        }
      }
    } finally {
      if (composerIntent === intent) {
        composerIntent = undefined;
        publish();
        if (preferenceInvalidated) void renewGrant();
      }
    }
  }

  // The stock team action only represents same-persona children. Delegated
  // colleagues report through their native tool result cards.
  const stopHeader = ctx.slots.inject(header, () =>
    ctx.slots.register(
      { name: header, id: 'agent-team', priority: -100 },
      () => null,
    ),
  );
  const stopInput = ctx.slots.inject(composer, () =>
    ctx.slots.register(
      { name: composer, id: 'allrice-ant-collab' },
      function TeamStatus({ sessionId }) {
        const active = useSyncExternalStore(subscribe, () => composerSnapshot);
        const owns = active.root;
        if (
          !owns ||
          owns.signal.aborted ||
          owns.root.target.nativeSessionId !== sessionId
        )
          return null;
        return (
          <>
            {(active.granted ||
              active.retryable ||
              (active.preview?.installed && active.preview.granted)) && (
              <label
                className={styles.toggle}
                aria-busy={active.busy || !!active.preview}
              >
                <span>团队任务</span>
                <Switch
                  label="当前员工的团队任务"
                  className={styles.switch}
                  checked={active.enabled === true}
                  disabled={
                    !active.granted ||
                    active.busy ||
                    active.enabled === undefined
                  }
                  onChange={() => toggleComposer(owns)}
                />
              </label>
            )}
            {active.failure !== undefined && (
              <Toast
                text={
                  active.failure
                    ? '暂时无法确认团队任务已开启，请重试。'
                    : '暂时无法确认团队任务已关闭，请重试。'
                }
                onDone={() => {
                  if (ownsCurrent(owns) && composerFailure === active.failure) {
                    composerFailure = undefined;
                    publish();
                  }
                }}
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
    preferenceEvents?.close();
    read?.abort();
    current?.signal.removeEventListener('abort', refresh);
    current = null;
    stopInput();
    stopHeader();
    employeeViews.clear();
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
      if (!snapshot.granted || !grantEpoch) return false;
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
