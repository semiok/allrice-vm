import { useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { Switch, Toast } from '@deepseek-ai/dsh-client-ui-primitives';
import type { AccountAntCollabViewState } from '@allrice/contracts';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import styles from './employee-ant-collab.module.css';
import {
  requestTeamTaskPlugin,
  watchTeamTaskPluginChanges,
} from './employee-team-task-plugin-http';
import { VocationalSkillRequestError } from './employee-vocational-skills-http';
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
const maxReceiptReadFailures = 3;

function teamTaskDenied(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'NotAllowedError') ||
    (error instanceof VocationalSkillRequestError &&
      [401, 403, 404].includes(error.status))
  );
}

export interface EmployeeTeamTaskDock {
  getSnapshot(): {
    root: EmployeeAccountActiveRoot | null;
    installed: boolean;
    granted: boolean;
    historyGrant: boolean | undefined;
    showPendingTrigger: boolean;
    retryable: boolean;
    enabled: boolean | undefined;
    busy: boolean;
    preferenceVersion: number;
    preference?: AccountAntCollabViewState;
  };
  subscribe(listener: () => void): () => void;
  setDraftPreference(
    owns: EmployeeAccountActiveRoot,
    enabled: boolean,
    expected: AccountAntCollabViewState,
    caller: AbortSignal,
  ): Promise<AccountAntCollabViewState | undefined>;
  setEnabled(
    owns: EmployeeAccountActiveRoot,
    enabled: boolean,
    caller?: AbortSignal,
    expected?: Pick<AccountAntCollabViewState, 'grantEpoch' | 'revision'>,
  ): Promise<boolean>;
  retry(owns: EmployeeAccountActiveRoot): void;
  invalidateTriggerAppearance(owns: EmployeeAccountActiveRoot): void;
}

export function bindEmployeeAntCollab(
  ctx: Context,
  readOrWrite: NonNullable<EmployeeAccountWorkbenchPort['antCollab']>,
  selection: EmployeeAccountSelection,
): EmployeeTeamTaskDock & NonNullable<NewSessionGuideSources['teamTasks']> {
  type Preference = Awaited<ReturnType<typeof readOrWrite>>;
  type Verified = {
    employeeId: string;
    installed: boolean;
    granted: boolean;
    enabled: boolean | undefined;
  };
  type ComposerIntent = {
    root: EmployeeAccountActiveRoot['root'];
    preference: Preference;
    enabled: boolean;
    stop: AbortController;
    signal: AbortSignal;
    writing: boolean;
    unconfirmed?: boolean;
    receiptReadFailures: number;
    previewInvalidated: boolean;
  };
  const rootViews = new Map<string, Verified>();
  const grantedEmployees = new Set<string>();
  const invalidatedViews = new Set<string>();
  const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__;
  const documentAuthority =
    workbench &&
    AbortSignal.any([
      workbench.signal,
      workbench.queryReadAuthority?.() ?? workbench.signal,
    ]);
  let triggerAppearance:
    | {
        scope: { account: string; login: string; key: string };
        root: EmployeeAccountActiveRoot['root'];
        authority: AbortSignal;
      }
    | undefined;
  const composerIntents = new Map<string, ComposerIntent>();
  const composerFailures = new Map<
    string,
    Pick<ComposerIntent, 'root' | 'enabled'>
  >();
  let workspace: string | undefined;
  let preferenceEvents: BroadcastChannel | undefined;
  let preferenceInvalidated = false;
  let preferenceVersion = 0;
  let current: ReturnType<typeof selection.getSnapshot> = null;
  let deniedView: EmployeeAccountActiveRoot | undefined;
  let composerPreview: Verified | undefined;
  let state: Preference | undefined;
  let busy = false;
  let granted = false;
  // Preference writes require a current root proof. History has its own
  // server-side admission and can remain visible through a failed preference read.
  let historyGrant: boolean | undefined;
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
  const selectedRoot = () => current?.root.target.nativeSessionId;
  const selectedIntent = () => {
    const id = selectedRoot();
    return id ? composerIntents.get(id) : undefined;
  };
  const snapshotOf = () => ({
    root: current,
    installed,
    enabled: state?.enabled,
    preference: state,
    busy: busy || !!selectedIntent(),
    granted,
    historyGrant,
    showPendingTrigger: historyGrant === undefined && !!triggerAppearance,
    retryable,
    preferenceVersion,
  });
  let snapshot = snapshotOf();
  const composerSnapshotOf = () => {
    const intent = selectedIntent();
    const rootId = selectedRoot();
    const viewDenied = current === deniedView;
    return {
      ...snapshot,
      enabled: intent?.enabled ?? state?.enabled ?? composerPreview?.enabled,
      canToggle:
        !viewDenied && (!!intent || (granted && !!state && !snapshot.busy)),
      pending: !!intent,
      viewDenied,
      preview: composerPreview,
      failure: rootId ? composerFailures.get(rootId) : undefined,
    };
  };
  let composerSnapshot = composerSnapshotOf();
  function publish() {
    snapshot = snapshotOf();
    composerSnapshot = composerSnapshotOf();
    listeners.forEach((listener) => listener());
  }

  function triggerScope(root: EmployeeAccountActiveRoot['root']) {
    const login = workbench?.loginSessionId;
    const account = workbench?.accountId;
    const workspace = workbench?.getDirectory()?.workspace;
    if (
      !login ||
      !account ||
      !workspace ||
      root.signal.aborted ||
      !documentAuthority ||
      documentAuthority.aborted ||
      ctx.layout.panelInfo.getSnapshot().activePanelId !== null
    )
      return;
    const target = root.target;
    const version = employeeChoice(workspace, target.employeeInstanceId)
      ?.currentVersion.id;
    const sessionVersion = workspace.sessions.find(
      ({ id }) => id === target.threadId,
    )?.employeeVersionId;
    if (!version || !sessionVersion) return;
    return {
      account,
      login,
      key: JSON.stringify([
        target.organizationId,
        target.personId,
        target.workspaceId,
        target.employeeInstanceId,
        version,
        sessionVersion,
      ]),
    };
  }

  function sameTriggerDocument(
    scope: NonNullable<typeof triggerAppearance>['scope'],
  ) {
    return (
      scope.account === workbench?.accountId &&
      scope.login === workbench?.loginSessionId
    );
  }

  function clearTriggerAppearance() {
    triggerAppearance?.authority.removeEventListener('abort', withdrawTrigger);
    triggerAppearance = undefined;
  }

  function withdrawTrigger() {
    clearTriggerAppearance();
    publish();
  }

  // This remembers only whether the generic header appearance can be reused.
  // Every root's action still depends on its own grant (or receiving status).
  function rememberTrigger(
    root: EmployeeAccountActiveRoot['root'],
    scope: NonNullable<typeof triggerAppearance>['scope'],
  ) {
    if (!documentAuthority) return;
    clearTriggerAppearance();
    const authority = AbortSignal.any([documentAuthority, root.signal]);
    triggerAppearance = { scope, root, authority };
    authority.addEventListener('abort', withdrawTrigger, { once: true });
  }

  function clearComposerIntent(intent: ComposerIntent) {
    const id = intent.root.target.nativeSessionId;
    if (composerIntents.get(id) !== intent) return;
    composerIntents.delete(id);
    intent.stop.abort();
  }

  function composerIntentFinished(intent: ComposerIntent) {
    return (
      !intent.writing &&
      intent.unconfirmed === undefined &&
      intent.preference.enabled === intent.enabled
    );
  }

  function failComposerIntent(intent: ComposerIntent) {
    composerFailures.set(intent.root.target.nativeSessionId, {
      root: intent.root,
      enabled: intent.enabled,
    });
    clearComposerIntent(intent);
  }

  function forgetRoot(id: string) {
    const intent = composerIntents.get(id);
    if (intent) clearComposerIntent(intent);
    rootViews.delete(id);
    composerFailures.delete(id);
    invalidatedViews.delete(id);
  }

  function forgetRoots() {
    clearTriggerAppearance();
    for (const intent of composerIntents.values()) clearComposerIntent(intent);
    rootViews.clear();
    composerFailures.clear();
    grantedEmployees.clear();
    invalidatedViews.clear();
  }

  function remember(owns: EmployeeAccountActiveRoot) {
    const id = owns.root.target.nativeSessionId;
    invalidatedViews.delete(id);
    rootViews.set(id, {
      employeeId: owns.root.target.employeeInstanceId,
      installed,
      granted,
      enabled: state?.enabled,
    });
  }

  async function load(
    enabled?: boolean,
    caller?: AbortSignal,
    admitted?: Preference,
  ) {
    if (
      !current ||
      busy ||
      selectedIntent()?.writing ||
      !read ||
      caller?.aborted
    )
      return;
    const owns = current;
    const signal = AbortSignal.any([owns.signal, read.signal]);
    const target = owns.root.target;
    const channel = preferenceEvents;
    const wanted =
      enabled !== undefined && state ? { ...state, enabled } : undefined;
    const appearanceScope =
      !admitted && !wanted ? triggerScope(owns.root) : undefined;
    busy = true;
    publish();
    let checkedGrant = !!admitted;
    const preferenceReadback = admitted && {
      readbackGrantEpoch: admitted.grantEpoch,
      rootProof: admitted.rootProof,
    };
    try {
      const request = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      if (!admitted) {
        const plugin = await requestTeamTaskPlugin(target, request);
        if (signal.aborted) return;
        retryEntitlement = false;
        installed = plugin.installed;
        if (!hasGrant(plugin, owns)) {
          clearTriggerAppearance();
          grantedEmployees.delete(target.employeeInstanceId);
          forgetRoot(target.nativeSessionId);
          granted = false;
          historyGrant = false;
          retryable = false;
          state = undefined;
          composerPreview = undefined;
          remember(owns);
          return;
        }
        grantedEmployees.add(target.employeeInstanceId);
        checkedGrant = true;
      }
      // A dismissed guide can cancel an unissued write. Once sent, still
      // reconcile with the server and publish the authoritative root state.
      if (wanted && caller?.aborted) return;
      const observed = preferenceVersion;
      const response = await readOrWrite(target, wanted, request, caller);
      if (!wanted && observed !== preferenceVersion) return;
      if (!signal.aborted) {
        deniedView = undefined;
        granted = true;
        historyGrant = true;
        retryable = false;
        state = response;
        if (
          appearanceScope &&
          !request.aborted &&
          sameTriggerDocument(appearanceScope) &&
          appearanceScope.key === triggerScope(owns.root)?.key
        )
          rememberTrigger(owns.root, appearanceScope);
        const intent = selectedIntent();
        if (intent) {
          if (intent.preference.grantEpoch !== response.grantEpoch) {
            clearComposerIntent(intent);
          } else {
            if (intent.preference.revision > response.revision)
              state = { ...intent.preference, rootProof: response.rootProof };
            if (composerIntentFinished(intent)) {
              // Retire a finished intent once this view has its own grant.
              clearComposerIntent(intent);
            }
          }
        }
        composerPreview = undefined;
        remember(owns);
        if (wanted) channel?.postMessage(target.nativeSessionId);
        if (observed === preferenceVersion) return response;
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
        composerPreview = rootViews.get(target.nativeSessionId);
        state = undefined;
        granted = false;
        retryable = false;
        retryEntitlement = true;
        return;
      }
      clearTriggerAppearance();
      const denied = teamTaskDenied(error);
      if (denied) {
        deniedView = owns;
        historyGrant = false;
      }
      retryable = checkedGrant && !denied;
      const origin =
        selectedIntent()?.root ??
        composerFailures.get(target.nativeSessionId)?.root;
      // A navigation can replace the active proof while a write is pending.
      if (denied && (!checkedGrant || !origin || origin === owns.root))
        forgetRoot(target.nativeSessionId);
      // Keep a previously verified preference for presentation while retrying
      // a failed read. It cannot authorize either entry until revalidated.
      composerPreview = retryable
        ? rootViews.get(target.nativeSessionId)
        : undefined;
      if (!composerPreview) rootViews.delete(target.nativeSessionId);
      state = undefined;
      granted = false;
      if (!checkedGrant) installed = false;
      retryEntitlement = true;
      if (wanted && retryable) {
        const observed = preferenceVersion;
        const recovery = AbortSignal.any([
          signal,
          AbortSignal.timeout(teamGrantResponseMs),
        ]);
        const restored = await readOrWrite(
          target,
          preferenceReadback,
          recovery,
        ).catch(() => undefined);
        if (!signal.aborted && restored && observed === preferenceVersion) {
          granted = true;
          historyGrant = true;
          retryable = false;
          state = restored;
          remember(owns);
          channel?.postMessage(target.nativeSessionId);
          return restored;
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

  function reloadEntitlement(cached?: Verified, keepHistory = false) {
    retryEntitlement = false;
    read?.abort();
    read = new AbortController();
    state = undefined;
    granted = false;
    if (!keepHistory) historyGrant = undefined;
    installed = false;
    retryable = false;
    composerPreview = cached;
    busy = false;
    // The composer may preview a preference. The header appearance carries
    // no preference, roster, or authority for this root.
    if (current && !selectedIntent()?.writing) void load();
    else publish();
  }

  async function renewGrant() {
    if (
      !current ||
      !read ||
      busy ||
      selectedIntent()?.writing ||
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
    const observed = preferenceVersion;
    renewing = true;
    try {
      const lease = AbortSignal.any([
        signal,
        AbortSignal.timeout(teamGrantResponseMs),
      ]);
      const next = await readOrWrite(target, undefined, lease);
      if (
        signal.aborted ||
        snapshot.busy ||
        state !== previous ||
        observed !== preferenceVersion
      )
        return;
      const changed =
        previous?.enabled !== next.enabled ||
        previous.revision !== next.revision ||
        previous.grantEpoch !== next.grantEpoch;
      if (previous?.grantEpoch !== next.grantEpoch) clearTriggerAppearance();
      state = next;
      remember(owns);
      if (changed) publish();
    } catch (error) {
      if (signal.aborted || snapshot.busy || state !== previous) return;
      if (!(error instanceof DOMException && error.name === 'AbortError'))
        clearTriggerAppearance();
      if (teamTaskDenied(error)) {
        historyGrant = false;
        deniedView = owns;
        forgetRoot(target.nativeSessionId);
      }
      reloadEntitlement(rootViews.get(target.nativeSessionId), true);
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
  const renewTimer = window.setInterval(() => {
    void renewGrant();
    for (const intent of composerIntents.values())
      if (intent.unconfirmed !== undefined) void writeComposerIntent(intent);
  }, teamGrantRefreshMs);
  window.addEventListener('focus', onForeground);
  document.addEventListener('visibilitychange', onForeground);

  function refresh() {
    const next = selection.getSnapshot();
    const appearanceChanged =
      triggerAppearance &&
      (!sameTriggerDocument(triggerAppearance.scope) ||
        (next &&
          next.root !== current?.root &&
          triggerAppearance.scope.key !== triggerScope(next.root)?.key));
    if (appearanceChanged) clearTriggerAppearance();
    if (current === next && !current?.signal.aborted) {
      if (appearanceChanged) publish();
      return;
    }
    const intent = selectedIntent();
    if (intent && composerIntentFinished(intent)) clearComposerIntent(intent);
    current?.signal.removeEventListener('abort', refresh);
    preferenceInvalidated = false;
    nextAvailabilityRead = Date.now() + teamAvailabilityRefreshMs;
    current = next?.signal.aborted ? null : next;
    current?.signal.addEventListener('abort', refresh, { once: true });
    const target = current?.root.target;
    if (!target) {
      // Selection can briefly be null while the native composer moves.
      reloadEntitlement();
      return;
    }
    const scope = JSON.stringify([
      target.organizationId,
      target.personId,
      target.workspaceId,
    ]);
    if (workspace !== scope) {
      forgetRoots();
      workspace = scope;
      stopPluginChanges?.();
      stopPluginChanges = watchTeamTaskPluginChanges(
        target,
        (_affectsEmployee, employees) => {
          if (employees) {
            const affected = new Set(employees);
            if (
              triggerAppearance &&
              affected.has(triggerAppearance.root.target.employeeInstanceId)
            )
              clearTriggerAppearance();
            for (const employee of affected) grantedEmployees.delete(employee);
            for (const [id, view] of rootViews)
              if (affected.has(view.employeeId)) forgetRoot(id);
            for (const collection of [composerIntents, composerFailures]) {
              for (const [id, { root }] of collection)
                if (affected.has(root.target.employeeInstanceId))
                  forgetRoot(id);
            }
          } else forgetRoots();
          const employee = current?.root.target.employeeInstanceId;
          if (employee && (!employees || employees.includes(employee)))
            reloadEntitlement();
        },
        true,
      );
      preferenceEvents?.close();
      // Other open tabs receive an invalidation, then read their own authorized
      // root. The broadcast carries only the root ID inside the account scope.
      preferenceEvents = new BroadcastChannel(
        `allrice.team-task-preference:${scope}`,
      );
      preferenceEvents.onmessage = ({ data }) => {
        if (typeof data !== 'string') return;
        if (rootViews.delete(data) || data === selectedRoot())
          invalidatedViews.add(data);
        const intent = composerIntents.get(data);
        if (intent) {
          if (composerIntentFinished(intent)) clearComposerIntent(intent);
          else intent.previewInvalidated = true;
        }
        if (data !== selectedRoot()) {
          if (data === triggerAppearance?.root.target.nativeSessionId)
            withdrawTrigger();
          return;
        }
        clearTriggerAppearance();
        composerPreview = undefined;
        preferenceVersion++;
        preferenceInvalidated = true;
        publish();
        void renewGrant();
      };
    }
    const cached = rootViews.get(target.nativeSessionId);
    reloadEntitlement(
      cached ??
        (!invalidatedViews.has(target.nativeSessionId) &&
        grantedEmployees.has(target.employeeInstanceId)
          ? {
              employeeId: target.employeeInstanceId,
              installed: true,
              granted: true,
              enabled: undefined,
            }
          : undefined),
    );
  }

  const stop = selection.subscribe(refresh);
  const stopPanel = ctx.layout.panelInfo.subscribe(() => {
    // Leaving the conversation can select another employee's draft before
    // there is a root to compare against the previous conversation.
    if (
      triggerAppearance &&
      ctx.layout.panelInfo.getSnapshot().activePanelId !== null
    )
      withdrawTrigger();
  });
  function ownsCurrent(owns: EmployeeAccountActiveRoot) {
    return current === owns && !owns.signal.aborted;
  }
  async function setEnabled(
    owns: EmployeeAccountActiveRoot,
    enabled: boolean,
    caller?: AbortSignal,
    expected?: Pick<Preference, 'grantEpoch' | 'revision'>,
  ) {
    if (
      !ownsCurrent(owns) ||
      !granted ||
      snapshot.busy ||
      !state ||
      caller?.aborted ||
      (expected &&
        (state.grantEpoch !== expected.grantEpoch ||
          state.revision !== expected.revision))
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
    const id = owns.root.target.nativeSessionId;
    composerFailures.delete(id);
    let intent = composerIntents.get(id);
    if (intent) intent.enabled = !intent.enabled;
    else if (state) {
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, owns.root.signal]);
      const pending = {
        root: owns.root,
        preference: state,
        enabled: !state.enabled,
        stop,
        signal,
        writing: false,
        receiptReadFailures: 0,
        previewInvalidated: false,
      };
      composerIntents.set(id, pending);
      signal.addEventListener(
        'abort',
        () => {
          if (composerIntents.get(id) === pending) {
            forgetRoot(id);
            if (selectedRoot() === id) reloadEntitlement();
          }
        },
        { once: true },
      );
      intent = pending;
    }
    publish();
    if (intent) void writeComposerIntent(intent);
  }

  async function writeComposerIntent(intent: ComposerIntent) {
    const target = intent.root.target;
    const id = target.nativeSessionId;
    const { signal } = intent;
    if (intent.writing || signal.aborted) return;
    let reload = false;
    intent.writing = true;
    try {
      while (
        !signal.aborted &&
        (intent.unconfirmed !== undefined ||
          intent.preference.enabled !== intent.enabled)
      ) {
        const previous = intent.preference;
        const unresolved = intent.unconfirmed;
        const attempted = unresolved ?? intent.enabled;
        // Recover the durable revision against the original authorized root.
        // A receipt read does not restore tools or authorize a selected view.
        const wanted =
          unresolved === undefined
            ? { ...previous, enabled: attempted }
            : {
                readbackGrantEpoch: previous.grantEpoch,
                rootProof: previous.rootProof,
              };
        const request = AbortSignal.any([
          signal,
          AbortSignal.timeout(teamGrantResponseMs),
        ]);
        let denied = false;
        const reply = await readOrWrite(target, wanted, request).catch(
          (error: unknown) => {
            denied = teamTaskDenied(error);
            return undefined;
          },
        );
        if (signal.aborted) return;
        if (denied || (reply && reply.grantEpoch !== previous.grantEpoch)) {
          if (
            target.employeeInstanceId ===
            triggerAppearance?.root.target.employeeInstanceId
          )
            withdrawTrigger();
          forgetRoot(id);
          reload = true;
          return;
        }
        if (!reply) {
          if (unresolved !== undefined) {
            intent.receiptReadFailures++;
            if (intent.receiptReadFailures >= maxReceiptReadFailures) {
              failComposerIntent(intent);
              reload = true;
            }
            return;
          }
          intent.unconfirmed = attempted;
          continue;
        }
        intent.unconfirmed = undefined;
        intent.receiptReadFailures = 0;
        intent.preference = reply;
        const verified = {
          employeeId: target.employeeInstanceId,
          installed: true,
          granted: true,
          enabled: reply.enabled,
        };
        if (!intent.previewInvalidated) rootViews.set(id, verified);
        if (selectedRoot() === id && !intent.previewInvalidated) {
          if (granted && state?.grantEpoch === reply.grantEpoch) {
            if (state.revision <= reply.revision)
              state = { ...reply, rootProof: state.rootProof };
            composerPreview = undefined;
            if (current) remember(current);
          } else composerPreview = verified;
        }
        preferenceEvents?.postMessage(id);
        if (reply.enabled !== attempted && intent.enabled === attempted) {
          failComposerIntent(intent);
        }
      }
      if (selectedRoot() !== id || granted) clearComposerIntent(intent);
    } finally {
      intent.writing = false;
      if (selectedRoot() === id) {
        if (reload) reloadEntitlement(rootViews.get(id));
        else if (!granted && !busy && !retryEntitlement) void load();
        else {
          publish();
          if (preferenceInvalidated) void renewGrant();
        }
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
          active.viewDenied ||
          owns.signal.aborted ||
          owns.root.target.nativeSessionId !== sessionId
        )
          return null;
        return (
          <>
            {(active.pending ||
              active.granted ||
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
                  label="当前会话的团队任务"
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
                  const id = owns.root.target.nativeSessionId;
                  if (composerFailures.get(id) === active.failure) {
                    composerFailures.delete(id);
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
    stopPanel();
    window.clearInterval(renewTimer);
    window.removeEventListener('focus', onForeground);
    document.removeEventListener('visibilitychange', onForeground);
    stopPluginChanges?.();
    preferenceEvents?.close();
    forgetRoots();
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
    async setDraftPreference(owns, enabled, expected, caller) {
      if (
        !ownsCurrent(owns) ||
        !granted ||
        !read ||
        caller.aborted ||
        snapshot.busy ||
        preferenceInvalidated ||
        state?.grantEpoch !== expected.grantEpoch ||
        state.revision !== expected.revision ||
        state.enabled !== expected.enabled
      )
        return;
      if (state.enabled === enabled) return state;
      return load(enabled, caller, state);
    },
    setEnabled,
    retry(owns) {
      if (ownsCurrent(owns)) void load();
    },
    invalidateTriggerAppearance(owns) {
      if (triggerAppearance && ownsCurrent(owns)) withdrawTrigger();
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
      if (!snapshot.granted) return false;
      if (!request.aborted && plugin && hasGrant(plugin, root)) return true;
      withdrawTrigger();
      if (request.aborted || !plugin) return false;
      forgetRoot(root.root.target.nativeSessionId);
      reloadEntitlement();
      return false;
    },
  };
}
