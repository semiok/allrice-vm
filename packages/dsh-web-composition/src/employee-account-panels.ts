import type { Context } from '@deepseek-ai/cordis';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import {
  createDeniedWorkbenchQueryScope,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  employeeChoice,
  employeeChoiceId,
  employeeChoices,
} from '../../../apps/web/app/chatflow/employee-instances';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import { unreadKeys } from '../../../apps/web/app/chatflow/workbench-modules';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  bindEmployeePanelsHttp,
  type EmployeePanelsSnapshot,
} from './employee-panels';
import { sharedScienceReviewBoardCache } from './employee-science-review-board-client';
import { bindEmployeeSettings } from './employee-settings-port';

export function bindEmployeeAccountPanels(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const { signal, loginSessionId } = workbench;
  let signedOut = false;
  const requireSignIn = () => {
    if (signedOut || signal.aborted) return;
    signedOut = true;
    ctx.get?.('allriceWorkbenchQueries')?.document.denyScope('login');
    if (loginSessionId && !signal.aborted)
      workbench.confirmLogout?.(loginSessionId);
  };
  const onAuthStatus = (status: number) => {
    if (status === 401) requireSignIn();
  };
  const listeners = new Set<() => void>();
  let selected: EmployeeAccountActiveRoot | null = null;
  let selectedReadAuthority: AbortSignal | undefined;
  let selectedDenied = false;
  let deniedWithoutQueryDocument: EmployeeAccountActiveRoot | undefined;
  let panelLifetime: AbortController | undefined;
  let snapshot: EmployeePanelsSnapshot | null = null;
  let fileCatalogOwner: string | undefined;
  let fileKeys: string[] | undefined;
  let fileUnread: number | null = null;
  let fileRead = false;
  let fileReading: AbortSignal | undefined;
  let colorRoster: Workspace['employees'] | undefined;
  let employeeColors: EmployeePanelsSnapshot['employeeColors'];

  const notify = () => listeners.forEach((listener) => listener());
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const fileUnreadSource = { getSnapshot: () => fileUnread, subscribe };

  function accessLost(
    view: EmployeeAccountActiveRoot,
    level: 'login' | 'workspace' | 'employee' | 'item',
  ) {
    if (signal.aborted || view.signal.aborted) return;
    if (level === 'login') {
      requireSignIn();
      return;
    }
    const { organizationId, workspaceId, employeeInstanceId, personId } =
      view.root.target;
    if (level === 'item') {
      // Item-level replies do not identify which projections used the resource.
      if (selected === view)
        sharedScienceReviewBoardCache.evictDeniedResource({
          organizationId,
          workspaceId,
          employeeInstanceId,
          viewerId: personId,
          loginSessionId,
        });
      return;
    }
    const prior = selected === view ? snapshot : null;
    const document = ctx.get?.('allriceWorkbenchQueries')?.document;
    if (document)
      document.denyScope(level, { workspaceId, employeeInstanceId });
    else deniedWithoutQueryDocument = view;
    update();
    // Workspace loss already aborted both scopes. Employee loss must purge
    // projections while keeping the workspace available to other employees.
    if (level === 'employee') {
      prior?.files.queryScope?.evictAll();
      prior?.materials.queryScope?.evictAll();
    }
  }

  function readFileCatalog(
    view: EmployeeAccountActiveRoot,
    active: AbortSignal,
  ) {
    const {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      threadId,
    } = view.root.target;
    const client = createEmployeePanelsHttpClient(
      { workspaceId, employeeInstanceId, threadId },
      {
        expectedViewerId: personId,
        expectedLoginSessionId: loginSessionId,
        lifetimeSignal: active,
        onAccessLoss: (level) => accessLost(view, level),
      },
    );
    const storageKey = [
      'allrice:workbench-read:v1:',
      organizationId,
      workspaceId,
      personId,
      'files',
    ];
    const key = storageKey[0] + storageKey.slice(1).join('/');
    if (fileCatalogOwner !== key) {
      fileCatalogOwner = key;
      fileKeys = undefined;
      fileUnread = null;
      fileRead = false;
      fileReading = undefined;
    }
    const remember = (ids: string[]) => {
      try {
        localStorage.setItem(key, JSON.stringify(ids.slice(-2000)));
      } catch {
        // The account can still acknowledge its catalog for this document.
      }
    };
    function refresh(force = false) {
      if (
        active.aborted ||
        ctx
          .get?.('allriceWorkbenchQueries')
          ?.document.isDenied({ workspaceId, employeeInstanceId })
      )
        return;
      if (!force && (fileKeys || (fileReading && !fileReading.aborted))) return;
      const attempt = new AbortController();
      const attemptSignal = AbortSignal.any([active, attempt.signal]);
      fileReading = attemptSignal;
      void client
        .listDeliverableIds({ workspaceId }, attemptSignal)
        .then((ids) => {
          if (attemptSignal.aborted || fileReading !== attemptSignal) return;
          fileKeys = ids;
          let previous: Set<string> | null = null;
          try {
            previous = unreadKeys(localStorage.getItem(key));
          } catch {
            // No persisted unread state for this account.
          }
          if (fileRead || !previous) remember(fileKeys);
          fileUnread =
            !fileRead && previous
              ? fileKeys.filter((id) => !previous.has(id)).length
              : 0;
          notify();
        })
        .catch((cause) => {
          if (
            !attemptSignal.aborted &&
            (cause as { status?: unknown } | null | undefined)?.status === 401
          ) {
            onAuthStatus(401);
          }
        })
        .finally(() => {
          if (fileReading === attemptSignal) fileReading = undefined;
        });
    }
    refresh();
    if (typeof window !== 'undefined') {
      window.addEventListener(
        'allrice:workbench-files-changed',
        (event) => {
          if (active.aborted) return;
          if (
            (event as CustomEvent<{ kind?: string }>).detail?.kind ===
            'favorite'
          )
            return;
          fileKeys = undefined;
          fileRead = false;
          refresh(true);
        },
        { signal: active },
      );
    }
    return () => {
      if (active.aborted) return;
      fileRead = true;
      if (!fileKeys) {
        refresh();
        return;
      }
      remember(fileKeys);
      fileUnread = 0;
      notify();
    };
  }
  function current(nativeId: string) {
    const view = selection.getSnapshot();
    return view &&
      view === selected &&
      !view.signal.aborted &&
      view.root.target.nativeSessionId === nativeId
      ? view
      : null;
  }

  function update() {
    const view = selection.getSnapshot();
    const authority = workbench.queryReadAuthority?.() ?? signal;
    const denied = Boolean(
      view &&
      (signal.aborted ||
        signedOut ||
        authority.aborted ||
        deniedWithoutQueryDocument === view ||
        ctx
          .get?.('allriceWorkbenchQueries')
          ?.document.isDenied(view.root.target)),
    );
    const workspace = workbench.getDirectory()?.workspace;
    const roster =
      !denied && view && workspace?.workspaceId === view.root.target.workspaceId
        ? workspace
        : undefined;
    if (roster?.employees !== colorRoster) {
      colorRoster = roster?.employees;
      employeeColors = roster
        ? Object.fromEntries(
            employeeChoices(roster).map((employee) => [
              employeeChoiceId(employee),
              employee.currentVersion.manifest.appearance?.accentColor,
            ]),
          )
        : undefined;
    }
    const name =
      view &&
      workspace &&
      employeeChoice(workspace, view.root.target.employeeInstanceId)
        ?.currentVersion.manifest.name;
    if (
      view === selected &&
      authority === selectedReadAuthority &&
      denied === selectedDenied &&
      snapshot?.files.currentEmployee
    ) {
      if (
        (!name || name === snapshot.files.currentEmployee.name) &&
        employeeColors === snapshot.employeeColors
      )
        return;
      snapshot = {
        ...snapshot,
        employeeColors,
        files: {
          ...snapshot.files,
          currentEmployee: {
            ...snapshot.files.currentEmployee,
            name: name || snapshot.files.currentEmployee.name,
          },
        },
      };
      notify();
      return;
    }
    const previewId =
      view === selected && !denied
        ? snapshot?.filePreview?.objectId
        : undefined;
    panelLifetime?.abort();
    panelLifetime = undefined;
    if (
      denied ||
      (selectedReadAuthority && authority !== selectedReadAuthority)
    ) {
      fileReading = undefined;
      fileKeys = undefined;
      fileUnread = null;
    }
    selected = view;
    selectedReadAuthority = authority;
    selectedDenied = denied;
    snapshot =
      view && name
        ? makeSnapshot(view, name, authority, denied, previewId)
        : null;
    notify();
  }

  function makeSnapshot(
    view: EmployeeAccountActiveRoot,
    employeeName: string,
    authority: AbortSignal,
    denied: boolean,
    previewId?: string,
  ): EmployeePanelsSnapshot {
    const {
      threadId,
      employeeInstanceId,
      workspaceId,
      personId,
      organizationId,
    } = view.root.target;
    const ownerKey = JSON.stringify([
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
    ]);
    const scopeKey = JSON.stringify([ownerKey, threadId]);
    panelLifetime = new AbortController();
    const active = AbortSignal.any([
      signal,
      view.signal,
      authority,
      panelLifetime.signal,
    ]);
    const headers = {
      'x-allrice-organization-id': organizationId,
      'x-allrice-workspace-id': workspaceId,
      'x-allrice-expected-viewer-id': personId,
    };
    const common = {
      ownerKey: scopeKey,
      workspaceId,
      viewerId: personId,
      sessionId: threadId,
      headers,
      readOnly: true as const,
      onAuthStatus,
    };
    const workbenchQueries = ctx.get?.('allriceWorkbenchQueries');

    let filesQueryScope: WorkbenchQueryScope | undefined;
    let materialsQueryScope: WorkbenchQueryScope | undefined;
    if (denied) {
      filesQueryScope = createDeniedWorkbenchQueryScope();
      materialsQueryScope = createDeniedWorkbenchQueryScope();
    } else if (workbenchQueries) {
      try {
        filesQueryScope = workbenchQueries.openWorkspaceScope(
          workspaceId,
          'workbench-files',
        );
      } catch {
        filesQueryScope = createDeniedWorkbenchQueryScope();
      }
      try {
        materialsQueryScope = workbenchQueries.openWorkspaceScope(
          workspaceId,
          'enterprise-materials',
        );
      } catch {
        materialsQueryScope = createDeniedWorkbenchQueryScope();
      }
    }

    function filePreview(
      objectId: string,
      initialDeliverable?: WorkbenchDeliverable,
    ) {
      const preview = {
        objectId,
        initialDeliverable,
        initialDeliverableDenialRevision: filesQueryScope?.denialRevision,
        close() {
          if (active.aborted || snapshot?.filePreview !== preview) return;
          snapshot = { ...snapshot, filePreview: undefined };
          notify();
        },
      };
      return preview;
    }

    return {
      scopeKey,
      dataAuthority: denied ? undefined : active,
      filePreview:
        previewId && !filesQueryScope?.signal.aborted
          ? filePreview(previewId)
          : undefined,
      loginSessionId,
      publicationManagement: { organizationId, employeeInstanceId, threadId },
      filesUnread: null,
      filesUnreadSource: fileUnreadSource,
      employeeColors,
      materials: {
        ...common,
        queryScope: materialsQueryScope,
      },
      files: {
        ...common,
        queryScope: filesQueryScope,
        refreshKey: scopeKey,
        currentEmployee: { id: employeeInstanceId, name: employeeName },
        onRead: denied
          ? undefined
          : readFileCatalog(
              view,
              filesQueryScope
                ? AbortSignal.any([active, filesQueryScope.signal])
                : active,
            ),
        onOpen(file) {
          if (
            active.aborted ||
            filesQueryScope?.signal.aborted ||
            snapshot?.files.queryScope !== filesQueryScope ||
            snapshot?.scopeKey !== scopeKey
          )
            return;
          const initialDeliverable =
            'origin' in file && 'sources' in file
              ? (file as WorkbenchDeliverable)
              : undefined;
          snapshot = {
            ...snapshot,
            filePreview: filePreview(file.objectId, initialDeliverable),
          };
          notify();
        },
      },
    };
  }

  ctx.effect(() => {
    const off = selection.subscribe(update);
    const offDirectory = workbench.subscribeDirectory?.(update);
    const offReadAuthority = workbench.subscribeQueryReadAuthority?.(update);
    const offAccess = ctx
      .get?.('allriceWorkbenchQueries')
      ?.document.subscribeAccess(update);
    update();
    return () => {
      off();
      offDirectory?.();
      offReadAuthority?.();
      offAccess?.();
      panelLifetime?.abort();
      listeners.clear();
    };
  });

  bindEmployeePanelsHttp(
    ctx,
    {
      getSnapshot: (nativeId) => (current(nativeId) ? snapshot : null),
      subscribe: (_nativeId, listener) => subscribe(listener),
    },
    (nativeId) => {
      const view = current(nativeId);
      const active = snapshot?.dataAuthority;
      if (
        !view ||
        !active ||
        active.aborted ||
        ctx
          .get?.('allriceWorkbenchQueries')
          ?.document.isDenied(view.root.target)
      )
        return null;
      const { workspaceId, employeeInstanceId, threadId, personId } =
        view.root.target;
      return {
        selection: { workspaceId, employeeInstanceId, threadId },
        viewerId: personId,
        loginSessionId,
        onAccessLoss: (level) => accessLost(view, level),
        signal: active,
      };
    },
    { sidebarBrowserEnabled: workbench.sidebarBrowserEnabled },
  );

  if (loginSessionId)
    bindEmployeeSettings(ctx, {
      loginSessionId,
      signal,
      isCurrentRoot: (id) => !!current(id),
      subscribe,
    });
}
