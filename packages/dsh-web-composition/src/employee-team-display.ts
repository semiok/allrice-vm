import type { Context } from '@deepseek-ai/cordis';
import {
  employeeChoice,
  employeeChoices,
} from '../../../apps/web/app/chatflow/employee-instances';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';

const header = 'conversation.session.header.actions';

export interface EmployeeTeamTaskDock {
  getSnapshot(): {
    root: EmployeeAccountActiveRoot | null;
    historyGrant: boolean | undefined;
    showPendingTrigger: boolean;
    busy: boolean;
  };
  subscribe(listener: () => void): () => void;
  retry(root: EmployeeAccountActiveRoot): void;
  invalidateTriggerAppearance(root: EmployeeAccountActiveRoot): void;
}

export function bindEmployeeTeamDisplay(
  ctx: Context,
  port: Pick<
    EmployeeAccountWorkbenchPort,
    | 'getDirectory'
    | 'subscribeDirectory'
    | 'signal'
    | 'accountId'
    | 'loginSessionId'
    | 'queryReadAuthority'
  >,
  selection: EmployeeAccountSelection,
  read: (
    root: EmployeeAccountActiveRoot,
    signal: AbortSignal,
  ) => Promise<boolean>,
): EmployeeTeamTaskDock {
  // The native Team action describes same-persona children.
  const stopHeader = ctx.slots.inject(header, () =>
    ctx.slots.register(
      { name: header, id: 'agent-team', priority: -100 },
      () => null,
    ),
  );
  const listeners = new Set<() => void>();
  let authority: AbortSignal | undefined;
  let selected: EmployeeAccountActiveRoot | null = null;
  let reading: AbortController | undefined;
  let retryTimer: number | undefined;
  let scope: string | undefined;
  let roster: string | undefined;
  let appearance: { scope: string; signal: AbortSignal } | undefined;
  let historyGrant: boolean | undefined;
  function snapshotOf() {
    return {
      root: selected,
      historyGrant,
      busy: reading !== undefined,
      showPendingTrigger:
        historyGrant === undefined &&
        Boolean(
          scope && appearance?.scope === scope && !appearance.signal.aborted,
        ),
    };
  }
  let snapshot = snapshotOf();
  function publish() {
    snapshot = snapshotOf();
    listeners.forEach((listener) => listener());
  }
  function displayScope(owner: EmployeeAccountActiveRoot) {
    const { target } = owner.root;
    const workspace = port.getDirectory()?.workspace;
    if (
      !workspace ||
      workspace.workspaceId !== target.workspaceId ||
      !port.accountId ||
      !port.loginSessionId ||
      port.signal.aborted ||
      ctx.layout.panelInfo.getSnapshot().activePanelId !== null
    )
      return;
    const employee = employeeChoice(workspace, target.employeeInstanceId);
    const session = workspace.sessions.find(({ id }) => id === target.threadId);
    if (!employee || !session) return;
    return JSON.stringify([
      port.accountId,
      port.loginSessionId,
      target.organizationId,
      target.personId,
      target.workspaceId,
      target.employeeInstanceId,
      employee.currentVersion.id,
      session.employeeVersionId,
    ]);
  }
  function withdraw() {
    window.clearTimeout(retryTimer);
    reading?.abort();
    reading = undefined;
    appearance = undefined;
    historyGrant = false;
    publish();
  }
  function ownsDisplay(owner: EmployeeAccountActiveRoot) {
    return (
      selected === owner &&
      selection.getSnapshot() === owner &&
      !owner.signal.aborted &&
      !owner.root.signal.aborted
    );
  }
  async function load(owner: EmployeeAccountActiveRoot, retry = true) {
    if (reading || !ownsDisplay(owner)) return;
    window.clearTimeout(retryTimer);
    authority?.removeEventListener('abort', withdraw);
    authority = port.queryReadAuthority?.() ?? port.signal;
    if (authority?.aborted) {
      withdraw();
      return;
    }
    authority?.addEventListener('abort', withdraw, { once: true });
    const attempt = new AbortController();
    reading = attempt;
    publish();
    const signal = AbortSignal.any([
      attempt.signal,
      owner.signal,
      owner.root.signal,
      ...(authority ? [authority] : []),
    ]);
    try {
      const granted = await read(
        owner,
        AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      );
      if (signal.aborted || !ownsDisplay(owner)) return;
      historyGrant = granted;
      const confirmed = displayScope(owner);
      appearance =
        granted && confirmed && confirmed === scope
          ? { scope: confirmed, signal: owner.root.signal }
          : undefined;
    } catch (error) {
      if (signal.aborted || !ownsDisplay(owner)) return;
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        historyGrant = false;
        appearance = undefined;
      } else if (retry) {
        // Let one unconfirmed read recover without requiring a focus change.
        retryTimer = window.setTimeout(() => void load(owner, false), 350);
      } else {
        appearance = undefined;
      }
    } finally {
      if (reading === attempt) {
        reading = undefined;
        publish();
      }
    }
  }
  function refresh() {
    const next = selection.getSnapshot();
    const owner = next && !next.signal.aborted ? next : null;
    const key = owner ? displayScope(owner) : undefined;
    const workspace = port.getDirectory()?.workspace;
    const colleagues =
      workspace &&
      employeeChoices(workspace)
        .map(({ instanceId }) => instanceId)
        .sort()
        .join(',');
    if (selected === owner && scope === key && roster === colleagues) return;
    roster = colleagues;
    selected?.signal.removeEventListener('abort', refresh);
    window.clearTimeout(retryTimer);
    reading?.abort();
    reading = undefined;
    historyGrant = undefined;
    if (owner && appearance?.scope !== key) appearance = undefined;
    selected = owner;
    scope = key;
    selected?.signal.addEventListener('abort', refresh, { once: true });
    if (owner) void load(owner);
    else publish();
  }
  const stopSelection = selection.subscribe(refresh);
  const stopDirectory = port.subscribeDirectory(refresh);
  const stopPanel = ctx.layout.panelInfo.subscribe(() => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === null) return;
    appearance = undefined;
    publish();
  });
  function foreground() {
    if (selected) void load(selected);
  }
  window.addEventListener('focus', foreground);
  refresh();
  ctx.effect(() => () => {
    stopHeader();
    stopSelection();
    stopDirectory();
    stopPanel();
    window.clearTimeout(retryTimer);
    reading?.abort();
    selected?.signal.removeEventListener('abort', refresh);
    authority?.removeEventListener('abort', withdraw);
    window.removeEventListener('focus', foreground);
    listeners.clear();
  });
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry(root) {
      void load(root);
    },
    invalidateTriggerAppearance(root) {
      if (root !== selected || !appearance) return;
      appearance = undefined;
      publish();
    },
  };
}
