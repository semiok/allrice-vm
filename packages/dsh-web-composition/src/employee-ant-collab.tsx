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
  type ComposerIntent = {
    employeeInstanceId: string;
    grantEpoch: string;
    enabled: boolean;
    stop: AbortController;
  };
  const employeeViews = new Map<string, Verified>();
  let workspace: string | undefined;
  let preferenceEvents: BroadcastChannel | undefined;
  let preferenceInvalidated = false;
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let composerPreview: Verified | undefined;
  let composerIntent: ComposerIntent | undefined;
  let composerWriting = false;
  let composerFailure: { enabled: boolean } | undefined;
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
    busy: busy || composerWriting || !!composerIntent,
    granted,
    retryable,
  });
  let snapshot = snapshotOf();
  const composerSnapshotOf = () => ({
    ...snapshot,
    enabled:
      composerIntent?.enabled ?? state?.enabled ?? composerPreview?.enabled,
    canToggle: granted && !!state && (!!composerIntent || !snapshot.busy),
    preview: composerPreview,
    failure: composerFailure,
  });
  let composerSnapshot = composerSnapshotOf();
  function publish() {
    snapshot = snapshotOf();
    composerSnapshot = composerSnapshotOf();
    listeners.forEach((listener) => listener());
  }

  function clearComposerIntent() {
    composerIntent?.stop.abort();
    composerIntent = undefined;
  }

  function remember(owns: EmployeeAccountActiveRoot) {
    employeeViews.set(owns.root.target.employeeInstanceId, {
      installed,
      granted,
      enabled: state?.enabled,
    });
  }

  async function load(enabled?: boolean, caller?: AbortSignal) {
    if (!current || busy || composerWriting || !read || caller?.aborted) return;
    const owns = current;
    const signal = AbortSignal.any([owns.signal, read.signal]);
    const target = owns.root.target;
    const channel = preferenceEvents;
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
      if (!hasGrant(plugin, owns)) {
        clearComposerIntent();
        granted = false;
        retryable = false;
        state = undefined;
        composerPreview = undefined;
        remember(owns);
        return;
      }
      checkedGrant = true;
      // A dismissed guide can cancel an unissued write. Once sent, still
      // reconcile with the server and publish the authoritative employee state.
      if (wanted && caller?.aborted) return;
      const response = await readOrWrite(target, wanted, request, caller);
      if (!signal.aborted) {
        granted = true;
        retryable = false;
        state = response;
        if (composerIntent && composerIntent.grantEpoch !== state.grantEpoch)
          clearComposerIntent();
        composerPreview = undefined;
        remember(owns);
        if (wanted) channel?.postMessage(target.employeeInstanceId);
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
      if (composerIntent) {
        composerFailure = { enabled: composerIntent.enabled };
        clearComposerIntent();
      }
      retryable =
        checkedGrant &&
        !(error instanceof DOMException && error.name === 'NotAllowedError');
      // Keep a previously verified preference for presentation while retrying
      // a failed read. It cannot authorize either entry until revalidated.
      composerPreview = retryable
        ? employeeViews.get(target.employeeInstanceId)
        : undefined;
      if (!composerPreview) employeeViews.delete(target.employeeInstanceId);
      state = undefined;
      granted = false;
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
        void writeComposerIntent();
        if (preferenceInvalidated) void renewGrant();
      }
    }
  }

  function reloadEntitlement(cached?: Verified, preserveIntent = false) {
    if (!preserveIntent) clearComposerIntent();
    composerFailure = undefined;
    retryEntitlement = false;
    read?.abort();
    read = new AbortController();
    state = undefined;
    granted = false;
    installed = false;
    retryable = false;
    composerPreview = cached;
    busy = false;
    // Only the composer renders the preview. The dock's grant stays closed
    // until this root has completed its own authority check.
    if (current && !composerWriting) void load();
    else publish();
  }

  async function renewGrant() {
    if (
      !current ||
      !read ||
      busy ||
      composerWriting ||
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
      if (signal.aborted || snapshot.busy || state !== previous) return;
      const changed =
        previous?.enabled !== next.enabled ||
        previous.revision !== next.revision ||
        previous.grantEpoch !== next.grantEpoch;
      state = next;
      remember(owns);
      if (changed) publish();
    } catch (error) {
      if (signal.aborted || snapshot.busy || state !== previous) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        // While the old root waits for a new selection, read the employee's
        // directory independently. Its actions stay closed until root RPCs resume.
        if (composerIntent?.employeeInstanceId !== target.employeeInstanceId)
          clearComposerIntent();
        reloadEntitlement(employeeViews.get(target.employeeInstanceId), true);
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
    if (current?.root.signal.aborted) clearComposerIntent();
    preferenceInvalidated = false;
    nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
    current = next?.signal.aborted ? null : next;
    current?.signal.addEventListener('abort', refresh, { once: true });
    const target = current?.root.target;
    if (!target) {
      // Selection can briefly be null while the native composer moves.
      reloadEntitlement(undefined, true);
      return;
    }
    const scope = JSON.stringify([
      target.organizationId,
      target.personId,
      target.workspaceId,
    ]);
    if (workspace !== scope) {
      clearComposerIntent();
      employeeViews.clear();
      workspace = scope;
      stopPluginChanges?.();
      stopPluginChanges = watchTeamTaskPluginChanges(
        target,
        (_affectsEmployee, employees) => {
          if (employees) {
            for (const id of employees) employeeViews.delete(id);
          } else employeeViews.clear();
          if (
            composerIntent &&
            (!employees ||
              employees.includes(composerIntent.employeeInstanceId))
          )
            clearComposerIntent();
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
    if (composerIntent?.employeeInstanceId !== target.employeeInstanceId)
      clearComposerIntent();
    reloadEntitlement(employeeViews.get(target.employeeInstanceId), true);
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
      snapshot.busy ||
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
    if (!ownsCurrent(owns) || !composerSnapshot.canToggle) return;
    composerFailure = undefined;
    if (composerIntent) composerIntent.enabled = !composerIntent.enabled;
    else if (state)
      composerIntent = {
        employeeInstanceId: owns.root.target.employeeInstanceId,
        grantEpoch: state.grantEpoch,
        enabled: !state.enabled,
        stop: new AbortController(),
      };
    publish();
    void writeComposerIntent();
  }

  async function writeComposerIntent() {
    const intent = composerIntent;
    const owns = current;
    if (
      !intent ||
      !owns ||
      !read ||
      !granted ||
      !state ||
      busy ||
      composerWriting
    )
      return;
    if (
      state.grantEpoch !== intent.grantEpoch ||
      state.enabled === intent.enabled
    ) {
      clearComposerIntent();
      publish();
      return;
    }

    const target = owns.root.target;
    const wanted = { ...state, enabled: intent.enabled };
    const selected = AbortSignal.any([owns.signal, read.signal]);
    const lifetime = AbortSignal.any([intent.stop.signal, owns.root.signal]);
    const acceptsReply = () =>
      composerIntent === intent && !selected.aborted && !lifetime.aborted;
    composerWriting = true;
    publish();
    try {
      // A committed view has an epoch from a live read. The set RPC rechecks
      // it on both sides of the Guest call. Let an issued write settle when
      // moving to another root of the same employee, without issuing on it
      // until the new root has revalidated.
      const request = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      let denied = false;
      const reply = await readOrWrite(target, wanted, request, selected).catch(
        async (error: unknown) => {
          if (!acceptsReply()) return;
          if (
            error instanceof DOMException &&
            error.name === 'NotAllowedError'
          ) {
            denied = true;
            return;
          }
          // The durable write can succeed even when its reply is lost.
          // Keep accepting clicks and use the recovered revision for the next.
          const recovery = AbortSignal.any([
            lifetime,
            selected,
            AbortSignal.timeout(teamGrantResponseMs),
          ]);
          return readOrWrite(target, undefined, recovery).catch(
            (error: unknown) => {
              denied =
                error instanceof DOMException &&
                error.name === 'NotAllowedError';
              return undefined;
            },
          );
        },
      );
      if (!acceptsReply()) {
        if (
          composerIntent === intent &&
          !lifetime.aborted &&
          reply?.grantEpoch === intent.grantEpoch
        )
          preferenceEvents?.postMessage(target.employeeInstanceId);
        return;
      }
      if (!reply) {
        const cached = denied
          ? undefined
          : employeeViews.get(target.employeeInstanceId);
        if (denied) employeeViews.delete(target.employeeInstanceId);
        const hasLaterIntent = !denied && intent.enabled !== wanted.enabled;
        reloadEntitlement(cached, hasLaterIntent);
        if (!hasLaterIntent) composerFailure = { enabled: intent.enabled };
        return;
      }
      state = reply;
      remember(owns);
      if (
        reply.grantEpoch === intent.grantEpoch &&
        reply.enabled === wanted.enabled
      ) {
        preferenceEvents?.postMessage(target.employeeInstanceId);
      } else {
        if (
          reply.grantEpoch === intent.grantEpoch &&
          reply.enabled !== intent.enabled
        )
          composerFailure = { enabled: intent.enabled };
        clearComposerIntent();
      }
    } finally {
      if (composerIntent === intent && lifetime.aborted) clearComposerIntent();
      composerWriting = false;
      if (current && !granted && !busy) void load();
      else {
        publish();
        void writeComposerIntent();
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
                aria-busy={
                  !active.canToggle && (active.busy || !!active.preview)
                }
              >
                <span>团队任务</span>
                <Switch
                  label="当前员工的团队任务"
                  className={styles.switch}
                  checked={active.enabled === true}
                  disabled={!active.canToggle}
                  onChange={() => toggleComposer(owns)}
                />
              </label>
            )}
            {active.failure && (
              <Toast
                text={
                  active.failure.enabled
                    ? '暂时无法确认团队任务已开启，请重试。'
                    : '暂时无法确认团队任务已关闭，请重试。'
                }
                onDone={() => {
                  if (composerFailure === active.failure) {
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
    clearComposerIntent();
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
