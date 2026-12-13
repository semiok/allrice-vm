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
import { createEmployeeMemoryDrafts } from '../../../apps/web/app/chatflow/employee-memory-sidebar';
import { unreadKeys } from '../../../apps/web/app/chatflow/workbench-modules';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import {
  employeeMemoryClient,
  MemoryAccessLost,
  personalEmployeeMemorySourceReader,
  type MemoryWriteStore,
} from '../../../apps/web/lib/memory/employee-memory-client';
import {
  createEmployeeMemoryList,
  trackEmployeeMemoryTurn,
  type EmployeeMemoryListSource,
} from '../../../apps/web/lib/memory/employee-memory-list';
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
  let snapshot: EmployeePanelsSnapshot | null = null;
  const memoryState = new Map<
    string,
    {
      target: Pick<
        EmployeeAccountActiveRoot['root']['target'],
        'organizationId' | 'personId' | 'workspaceId' | 'employeeInstanceId'
      >;
      lifetime: AbortController;
      queryScope?: WorkbenchQueryScope;
      drafts: ReturnType<typeof createEmployeeMemoryDrafts>;
      writes: MemoryWriteStore;
      list: EmployeeMemoryListSource;
    }
  >();
  let fileCatalogOwner: string | undefined;
  let fileKeys: string[] | undefined;
  let fileUnread: number | null = null;
  let fileRead = false;
  let fileReading: AbortSignal | undefined;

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
    if (signal.aborted || view.signal.aborted || level === 'item') return;
    if (level === 'login') {
      requireSignIn();
      return;
    }
    const { workspaceId, employeeInstanceId } = view.root.target;
    const document = ctx.get?.('allriceWorkbenchQueries')?.document;
    document?.denyScope(level, { workspaceId, employeeInstanceId });
    if (!snapshot || selected !== view) return;
    fileReading = undefined;
    fileKeys = undefined;
    fileUnread = null;
    // A new snapshot retires the bound HTTP port, including non-query writes.
    const prior = snapshot;
    snapshot = {
      ...prior,
      dataAuthority: undefined,
      filePreview: undefined,
      files: {
        ...prior.files,
        queryScope: createDeniedWorkbenchQueryScope(),
      },
      materials: {
        ...prior.materials,
        queryScope: createDeniedWorkbenchQueryScope(),
      },
    };
    // Workspace loss already aborted both scopes. Employee loss must purge
    // projections while keeping the workspace available to other employees.
    if (level === 'employee') {
      prior.files.queryScope?.evictAll();
      prior.materials.queryScope?.evictAll();
    }
    notify();
  }

  function readFileCatalog(
    view: EmployeeAccountActiveRoot,
    scopeSignal?: AbortSignal,
  ) {
    const active = scopeSignal
      ? AbortSignal.any([signal, view.signal, scopeSignal])
      : AbortSignal.any([signal, view.signal]);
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

  function employeeManifest(view: EmployeeAccountActiveRoot) {
    const workspace = workbench.getDirectory()?.workspace;
    const employee =
      workspace &&
      employeeChoice(workspace, view.root.target.employeeInstanceId);
    return employee?.currentVersion.manifest;
  }

  function releaseMemory(key: string) {
    const state = memoryState.get(key);
    if (!state) return;
    memoryState.delete(key);
    state.lifetime.abort();
    state.list.clear();
    state.drafts.clear();
    state.writes.clear();
  }

  function clearMemoryState() {
    for (const key of memoryState.keys()) releaseMemory(key);
  }

  function pruneMemoryState() {
    if (!memoryState.size) return;
    const workspace = signal.aborted
      ? undefined
      : workbench.getDirectory()?.workspace;
    const activeIds = new Set(
      workspace && employeeChoices(workspace).map(employeeChoiceId),
    );
    for (const [key, state] of memoryState) {
      const target = state.target;
      if (
        workspace &&
        workspace.organizationId === target.organizationId &&
        workspace.viewerId === target.personId &&
        workspace.workspaceId === target.workspaceId &&
        activeIds.has(target.employeeInstanceId)
      )
        continue;
      releaseMemory(key);
    }
  }

  function update() {
    const view = selection.getSnapshot();
    if (view === selected) {
      if (!view || !snapshot?.files.currentEmployee) return;
      const manifest = employeeManifest(view);
      if (!manifest) return;
      const name = manifest.name;
      const employeeColor = manifest.appearance?.accentColor;
      const memory = snapshot.experience;
      if (
        name === snapshot.files.currentEmployee.name &&
        (!memory ||
          !('management' in memory) ||
          employeeColor === memory.management.employeeColor)
      )
        return;
      snapshot = {
        ...snapshot,
        files: {
          ...snapshot.files,
          currentEmployee: { ...snapshot.files.currentEmployee, name },
        },
        experience:
          memory && 'management' in memory
            ? {
                management: {
                  ...memory.management,
                  employeeName: name,
                  employeeColor,
                },
              }
            : memory,
      };
      notify();
      return;
    }
    selected = view;
    snapshot = view && makeSnapshot(view);
    notify();
  }

  function makeSnapshot(
    view: EmployeeAccountActiveRoot,
  ): EmployeePanelsSnapshot | null {
    const {
      threadId,
      employeeInstanceId,
      workspaceId,
      personId,
      organizationId,
    } = view.root.target;
    const manifest = employeeManifest(view);
    if (!manifest) return null;
    const employeeName = manifest.name;
    const ownerKey = JSON.stringify([
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
    ]);
    const scopeKey = JSON.stringify([ownerKey, threadId]);
    const active = view.signal;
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
    const memoryTarget = {
      scopeId: ownerKey,
      workspaceId,
      instanceId: employeeInstanceId,
      headers: {
        ...headers,
        ...(loginSessionId && {
          'x-allrice-expected-session-id': loginSessionId,
        }),
      },
    };
    const workbenchQueries = ctx.get?.('allriceWorkbenchQueries');
    const employeeScopeTarget = {
      workspaceId,
      employeeInstanceId,
      moduleId: 'employee',
    };
    let employee = memoryState.get(ownerKey);
    if (
      employee &&
      employee.lifetime.signal.aborted &&
      workbenchQueries &&
      !workbenchQueries.document.isDenied(employeeScopeTarget)
    ) {
      memoryState.delete(ownerKey);
      employee = undefined;
    }
    if (!employee) {
      const lifetime = new AbortController();
      let queryScope: WorkbenchQueryScope | undefined;
      if (!signal.aborted && workbenchQueries) {
        if (workbenchQueries.document.isDenied(employeeScopeTarget)) {
          lifetime.abort();
        } else {
          try {
            queryScope = workbenchQueries.openEmployeeScope(
              workspaceId,
              employeeInstanceId,
              'employee',
            );
          } catch {
            queryScope = undefined;
            if (workbenchQueries.document.isDenied(employeeScopeTarget)) {
              lifetime.abort();
            }
          }
        }
      }
      const memorySignal = AbortSignal.any([
        signal,
        lifetime.signal,
        ...(queryScope ? [queryScope.signal] : []),
      ]);
      const drafts = createEmployeeMemoryDrafts();
      const writes: MemoryWriteStore = new Map();
      const client = employeeMemoryClient(memoryTarget, writes);
      const list = createEmployeeMemoryList(
        async (reader, cursor) => {
          try {
            return await client.list(reader, cursor);
          } catch (cause) {
            if (!reader?.aborted && cause instanceof MemoryAccessLost) {
              if (cause.status === 401) {
                clearMemoryState();
                requireSignIn();
              } else {
                drafts.clear();
                // Keep unknown write identities for an authorized retry in
                // this login. They carry no memory text or credential.
              }
            }
            throw cause;
          }
        },
        memorySignal,
        { queryScope },
      );
      const stopMemoryAccess = drafts.subscribeDrafts((change) => {
        if (change.type === 'revoked') list.clear();
        if (change.type === 'recheck-access')
          void list.refresh(undefined, { recheckAccess: true });
        if (change.type === 'refresh')
          void list.refresh(undefined, { silent: false });
      });
      memorySignal.addEventListener(
        'abort',
        () => {
          stopMemoryAccess();
          drafts.clear();
          list.clear();
          lifetime.abort();
        },
        { once: true },
      );
      window.addEventListener(
        'allrice:memory-changed',
        (event) => {
          if ((event as CustomEvent).detail?.scopeId === ownerKey)
            void list.refresh(undefined, { silent: false });
        },
        { signal: memorySignal },
      );
      employee = {
        target: { organizationId, personId, workspaceId, employeeInstanceId },
        lifetime,
        queryScope,
        drafts,
        writes,
        list,
      };
      memoryState.set(ownerKey, employee);
    }
    const { drafts, writes, list: memory, queryScope } = employee;
    if (loginSessionId) void memory.ensure();
    else void memory.refresh(active, { recheckAccess: true });
    const observeMemory = trackEmployeeMemoryTurn(memory.afterTurn);
    const observeTurn = () => {
      if (active.aborted) return;
      const catalog = ctx.sessions.list.getSnapshot();
      const nativeId = catalog.ids.find(
        (id) => id === view.root.target.nativeSessionId,
      );
      const running = nativeId && catalog.byId[nativeId]?.running;
      observeMemory(
        typeof running === 'boolean' ? { root: threadId, running } : undefined,
      );
    };
    const stopObserving = ctx.sessions.list.subscribe(observeTurn);
    active.addEventListener('abort', stopObserving, { once: true });
    observeTurn();

    let filesQueryScope: WorkbenchQueryScope | undefined;
    let materialsQueryScope: WorkbenchQueryScope | undefined;
    if (signal.aborted) {
      filesQueryScope = createDeniedWorkbenchQueryScope();
      materialsQueryScope = createDeniedWorkbenchQueryScope();
    } else if (workbenchQueries) {
      if (
        workbenchQueries.document.isDenied({ workspaceId, employeeInstanceId })
      ) {
        filesQueryScope = createDeniedWorkbenchQueryScope();
        materialsQueryScope = createDeniedWorkbenchQueryScope();
      } else {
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
    }

    return {
      scopeKey,
      dataAuthority: active,
      loginSessionId,
      publicationManagement: { organizationId, employeeInstanceId, threadId },
      filesUnread: null,
      filesUnreadSource: fileUnreadSource,
      materials: {
        ...common,
        queryScope: materialsQueryScope,
      },
      files: {
        ...common,
        queryScope: filesQueryScope,
        refreshKey: scopeKey,
        currentEmployee: { id: employeeInstanceId, name: employeeName },
        onRead: readFileCatalog(view, filesQueryScope?.signal),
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
            filePreview: {
              objectId: file.objectId,
              initialDeliverable,
              initialDeliverableDenialRevision: filesQueryScope?.denialRevision,
              close() {
                if (active.aborted || snapshot?.scopeKey !== scopeKey) return;
                snapshot = { ...snapshot, filePreview: undefined };
                notify();
              },
            },
          };
          notify();
        },
      },
      experience: {
        management: {
          ...memoryTarget,
          employeeName,
          employeeColor: manifest.appearance?.accentColor,
          ownerSignal: signal,
          onSignInRequired: requireSignIn,
          drafts,
          writes,
          listSource: memory,
          queryScope,
          readSource: personalEmployeeMemorySourceReader(headers),
        },
      },
    };
  }

  ctx.effect(() => {
    const off = selection.subscribe(update);
    const offDirectory = workbench.subscribeDirectory(pruneMemoryState);
    signal.addEventListener('abort', pruneMemoryState, { once: true });
    update();
    return () => {
      off();
      offDirectory();
      signal.removeEventListener('abort', pruneMemoryState);
      listeners.clear();
      clearMemoryState();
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
      if (
        !view ||
        !snapshot?.dataAuthority ||
        ctx
          .get?.('allriceWorkbenchQueries')
          ?.document.isDenied(view.root.target)
      )
        return null;
      const {
        organizationId,
        workspaceId,
        employeeInstanceId,
        threadId,
        personId,
      } = view.root.target;
      return {
        selection: { workspaceId, employeeInstanceId, threadId },
        viewerId: personId,
        loginSessionId,
        onAccessLoss: (level) => accessLost(view, level),
        onDeliverableAccessLoss: () => {
          if (selected !== view || view.signal.aborted || signal.aborted)
            return;
          sharedScienceReviewBoardCache.evictDeniedFile({
            organizationId,
            workspaceId,
            employeeInstanceId,
            viewerId: personId,
            loginSessionId,
          });
        },
        signal: view.signal,
      };
    },
  );

  if (loginSessionId)
    bindEmployeeSettings(ctx, {
      loginSessionId,
      signal,
      isCurrentRoot: (id) => !!current(id),
      subscribe,
    });
}
