import type { Context } from '@deepseek-ai/cordis';
import type { WorkbenchQueryDocument } from '@allrice/ui/workbench';
import type {
  DEntrySelectionInput,
  EmployeeAccentColor,
} from '@allrice/contracts';
import {
  employeeChoice,
  employeeChoiceId,
  employeeChoices,
} from '../../../../apps/web/app/chatflow/employee-instances';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from '../employee-account-workbench';

type EmployeeLocator = Pick<
  DEntrySelectionInput,
  'workspaceId' | 'employeeInstanceId'
>;
export type WorkbenchView =
  'conversation' | 'draft' | 'automation' | 'employee-detail' | 'plugin';

type FeatureView = Readonly<{
  kind: WorkbenchView;
  loginSessionId: string;
  accountId: string;
  organizationId: string;
  personId: string;
  workspaceId: string;
  employeeInstanceId?: string;
  employeeVersionId?: string;
  threadId?: string;
  nativeSessionId?: string;
  hostGeneration?: string;
  signal: AbortSignal;
}>;

type EmployeeDirectoryEntry = Readonly<{
  workspaceId: string;
  instanceId: string;
  versionId: string;
  name: string;
  accentColor?: EmployeeAccentColor;
}>;

export interface ReadonlyEmployeeDirectory {
  get(instanceId: string): EmployeeDirectoryEntry | undefined;
  snapshot(): readonly EmployeeDirectoryEntry[];
  /** A directory change invalidates a projection. This subscription makes no request. */
  subscribe(listener: () => void): () => void;
}

type Dispose = () => void;
export type FeatureScope<Ports> = Readonly<{
  native: Context;
  signal: AbortSignal;
  current(): FeatureView | undefined;
  isVisible(): boolean;
  subscribe(listener: () => void): Dispose;
  selection: EmployeeAccountSelection;
  /** Rendering may retain the authorized panel underneath an employee dialog. */
  retainedSelection: EmployeeAccountSelection;
  queryReadAuthority(): AbortSignal;
  isDenied(target: EmployeeLocator): boolean;
  employees: ReadonlyEmployeeDirectory;
  workspace: () =>
    | NonNullable<ReturnType<FeatureHostPort['getDirectory']>>['workspace']
    | undefined;
  ports: Readonly<Ports>;
}>;

export interface WorkbenchFeature<Ports> {
  readonly id: string;
  readonly activeViews: readonly WorkbenchView[];
  mount(scope: FeatureScope<Ports>): Dispose;
}

type FeatureHostPort = Pick<
  EmployeeAccountWorkbenchPort,
  | 'principal'
  | 'getDirectory'
  | 'subscribeDirectory'
  | 'loginSessionId'
  | 'accountId'
  | 'queryReadAuthority'
  | 'subscribeQueryReadAuthority'
  | 'sessionDisplayAuthority'
>;

export function createWorkbenchFeatureHost({
  native,
  port,
  signal,
  selection,
  queryDocument,
  draft,
}: {
  native: Context;
  port: FeatureHostPort;
  signal: AbortSignal;
  selection: EmployeeAccountSelection;
  queryDocument: WorkbenchQueryDocument;
  draft(): EmployeeLocator | undefined;
}) {
  const listeners = new Set<() => void>();
  let readAuthorities = new Set<AbortSignal>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let inspection: EmployeeLocator | undefined;
  let boundary:
    | {
        key: string;
        owner: AbortSignal;
        authority: AbortSignal;
        host: AbortSignal | undefined;
        stop: AbortController;
        snapshot: FeatureView;
      }
    | undefined;

  function workspace() {
    if (signal.aborted || port.queryReadAuthority?.().aborted) return;
    const view = port.getDirectory()?.workspace;
    if (
      view?.organizationId === port.principal.organizationId &&
      view.viewerId === port.principal.personId &&
      !queryDocument.isDenied({ workspaceId: view.workspaceId })
    )
      return view;
  }

  function projectEmployee(
    workspaceId: string,
    employee: NonNullable<ReturnType<typeof employeeChoice>>,
  ) {
    const instanceId = employeeChoiceId(employee);
    if (queryDocument.isDenied({ workspaceId, employeeInstanceId: instanceId }))
      return;
    const { id: versionId, manifest } = employee.currentVersion;
    return Object.freeze({
      workspaceId,
      instanceId,
      versionId,
      name: manifest.name,
      accentColor: manifest.appearance?.accentColor,
    });
  }

  const employees: ReadonlyEmployeeDirectory =
    Object.freeze<ReadonlyEmployeeDirectory>({
      get(instanceId) {
        const view = workspace();
        const employee = view && employeeChoice(view, instanceId);
        return view && employee
          ? projectEmployee(view.workspaceId, employee)
          : undefined;
      },
      snapshot() {
        const view = workspace();
        return view
          ? employeeChoices(view).flatMap((employee) => {
              const entry = projectEmployee(view.workspaceId, employee);
              return entry ? [entry] : [];
            })
          : [];
      },
      subscribe,
    });

  function panelKind(): Exclude<WorkbenchView, 'employee-detail'> {
    const panel = native.layout.panelInfo.getSnapshot().activePanelId;
    return panel === 'allrice-new-session-draft'
      ? 'draft'
      : panel === 'schedules'
        ? 'automation'
        : panel === null
          ? 'conversation'
          : 'plugin';
  }

  function viewKind(): WorkbenchView {
    return inspection ? 'employee-detail' : panelKind();
  }

  function selectionFor(isAvailable: () => boolean): EmployeeAccountSelection {
    return {
      getSnapshot() {
        if (!isAvailable() || !workspace()) return null;
        const host = port.sessionDisplayAuthority?.();
        const view = selection.getSnapshot();
        return view &&
          !view.signal.aborted &&
          !view.root.signal.aborted &&
          !queryDocument.isDenied(view.root.target) &&
          (!host ||
            (host.login === port.loginSessionId && !host.signal.aborted))
          ? view
          : null;
      },
      subscribe,
    };
  }

  function readView() {
    const view = workspace();
    const authority = port.queryReadAuthority?.() ?? signal;
    const host = port.sessionDisplayAuthority?.();
    if (
      !view ||
      !port.loginSessionId ||
      !port.accountId ||
      authority.aborted ||
      (host && (host.login !== port.loginSessionId || host.signal.aborted))
    )
      return;
    const kind = viewKind();
    const selected = selection.getSnapshot();
    const root = selected?.root.target;
    const employee =
      kind === 'employee-detail'
        ? inspection
        : kind === 'draft'
          ? draft()
          : kind === 'automation'
            ? undefined
            : root;
    if (employee && employee.workspaceId !== view.workspaceId) return;
    const record = employee && employees.get(employee.employeeInstanceId);
    if (employee && !record) return;
    const focusedRoot = employee === root ? selected : null;
    if (
      focusedRoot &&
      (focusedRoot.signal.aborted ||
        focusedRoot.root.signal.aborted ||
        queryDocument.isDenied(focusedRoot.root.target))
    )
      return;
    const owner = focusedRoot?.signal ?? signal;
    return {
      facts: {
        kind,
        loginSessionId: port.loginSessionId,
        accountId: port.accountId,
        personId: port.principal.personId,
        organizationId: view.organizationId,
        workspaceId: view.workspaceId,
        employeeInstanceId: record?.instanceId,
        employeeVersionId: record?.versionId,
        threadId: focusedRoot?.root.target.threadId,
        nativeSessionId: focusedRoot?.root.target.nativeSessionId,
        hostGeneration: host?.hostGeneration,
      },
      authority,
      host: host?.signal,
      owner,
      rootLifetime: focusedRoot?.root.signal,
    };
  }

  function current() {
    const next = readView();
    const key = next && JSON.stringify(next.facts);
    if (
      boundary &&
      key === boundary.key &&
      next?.authority === boundary.authority &&
      next?.owner === boundary.owner &&
      next?.host === boundary.host &&
      !boundary.snapshot.signal.aborted
    )
      return boundary.snapshot;
    const previous = boundary;
    if (!next || !key) {
      boundary = undefined;
      previous?.stop.abort();
      return;
    }
    const stop = new AbortController();
    const snapshot = Object.freeze({
      ...next.facts,
      signal: AbortSignal.any([
        signal,
        stop.signal,
        next.authority,
        next.owner,
        ...(next.host ? [next.host] : []),
        ...(next.rootLifetime ? [next.rootLifetime] : []),
      ]),
    });
    boundary = {
      key,
      owner: next.owner,
      authority: next.authority,
      host: next.host,
      stop,
      snapshot,
    };
    previous?.stop.abort();
    return snapshot;
  }

  function watchReadAuthorities() {
    const next = new Set(
      [
        port.queryReadAuthority?.(),
        port.sessionDisplayAuthority?.()?.signal,
      ].filter(
        (authority): authority is AbortSignal =>
          !!authority && authority !== signal && !authority.aborted,
      ),
    );
    for (const authority of readAuthorities)
      if (!next.has(authority)) authority.removeEventListener('abort', notify);
    for (const authority of next)
      if (!readAuthorities.has(authority))
        authority.addEventListener('abort', notify, { once: true });
    readAuthorities = next;
  }

  function notify() {
    watchReadAuthorities();
    current();
    for (const listener of listeners) listener();
  }

  const off = [
    selection.subscribe(notify),
    port.subscribeDirectory(notify),
    native.layout.panelInfo.subscribe(notify),
    queryDocument.subscribeAccess(notify),
    port.subscribeQueryReadAuthority?.(notify),
  ];
  if (!signal.aborted) watchReadAuthorities();
  const dispose: Dispose[] = [];
  signal.addEventListener(
    'abort',
    () => {
      for (const authority of readAuthorities)
        authority.removeEventListener('abort', notify);
      readAuthorities.clear();
      for (const close of dispose.reverse()) close();
      for (const stop of off) stop?.();
      listeners.clear();
    },
    { once: true },
  );

  return {
    inspectEmployee(target: EmployeeLocator) {
      inspection = target;
      notify();
      return () => {
        if (inspection !== target) return;
        inspection = undefined;
        notify();
      };
    },
    mount<Ports>(feature: WorkbenchFeature<Ports>, ports: Ports) {
      const isVisible = () =>
        !signal.aborted && feature.activeViews.includes(viewKind());
      const visible = () => (isVisible() ? current() : undefined);
      if (!signal.aborted)
        dispose.push(
          feature.mount({
            native,
            signal,
            current: visible,
            isVisible,
            subscribe,
            selection: selectionFor(isVisible),
            retainedSelection: selectionFor(
              () =>
                !signal.aborted && feature.activeViews.includes(panelKind()),
            ),
            queryReadAuthority: () => port.queryReadAuthority?.() ?? signal,
            isDenied: (target) => queryDocument.isDenied(target),
            employees,
            workspace,
            ports,
          }),
        );
    },
  };
}
