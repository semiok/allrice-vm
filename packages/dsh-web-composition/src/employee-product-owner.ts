import type { Context } from '@deepseek-ai/cordis';
import { createElement } from 'react';
import { ChatSessionSchema } from '@allrice/contracts';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-theme/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client';
import type { Workspace } from '../../../apps/web/app/chatflow/chatflow-types';
import { employeeSkillHostCopy } from '../../../apps/web/app/chatflow/employee-skill-host-copy';
import { readDEntryEmployeeSkills } from '../../../apps/web/app/chatflow/employee-skills-api';
import type { EmployeeSkillWriteStore } from '../../../apps/web/app/chatflow/employee-skills-host';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import { unreadKeys } from '../../../apps/web/app/chatflow/workbench-modules';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import {
  beginEmployeePageWrite,
  bindPageSessionIdle,
  queuePageNavigation,
  recordEmployeePageWrite,
} from '../../../apps/web/lib/d-entry/page-write-safety';
import {
  pageDirectoryChanged,
  pageDirectoryLoginChanged,
  pageDirectoryRefresh,
  pageNavigate,
  type ActiveSessionArchiveHost,
  pageEmployeeArchived,
  pageInitialRootOpened,
  pageNativeThreadRegistered,
  pageNativeThreadSelected,
  type PageNativeThreadRegistration,
  pageSwitchReady,
  pageThreadScope,
  pageSkillsRefreshed,
  pageThreadSelected,
  pageWorkbenchCommand,
  pageWorkbenchState,
  type PageThreadScope,
  readCreationSelection,
  readPageMessage,
  readWorkbenchAppearance,
  sendPageMessage,
  setCreationSelection,
} from '../../../apps/web/lib/d-entry/page-messages';
import { readEmployeeDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import { readEmployeeMemoryPageWrites } from '../../../apps/web/lib/memory/employee-memory-page-writes';
import {
  employeeMemoryClient,
  personalEmployeeMemorySourceReader,
  type MemoryWriteStore,
} from '../../../apps/web/lib/memory/employee-memory-client';
import {
  createEmployeeMemoryList,
  trackEmployeeMemoryTurn,
} from '../../../apps/web/lib/memory/employee-memory-list';
import {
  bindEmployeeSidebar,
  type EmployeeSidebarSnapshot,
} from './employee-sidebar';
import {
  bindEmployeePanelsHttp,
  type EmployeePanelsSnapshot,
} from './employee-panels';
import { bindEmployeeSettings } from './employee-settings-port';
import { bindEmployeeAutomations } from './employee-automations';
import {
  bindEmployeePluginCarrier,
  type EmployeePluginCarrierOwner,
} from './employee-plugin-carrier';
import { readEmployeePluginGrant } from './employee-plugin-carrier-http';
import {
  bindEmployeeBrandMedia,
  EmployeeBrandMediaLauncher,
} from './employee-brand-media';

import {
  rememberNativeTitle,
  retainNativeTitle,
  type PendingNativeTitle,
} from './employee-directory-title';

export { bindEmployeePluginCarrier };
export { EmployeePluginUnavailableError } from './employee-plugin-carrier-authority';

function position<T>() {
  let snapshot: T | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(value: T | null) {
      snapshot = value;
      listeners.forEach((notify) => notify());
    },
  };
}

export function installEmployeeProductOwner(ctx: Context) {
  const scope = globalThis as typeof globalThis & {
    __ALLRICE_D_ENTRY_LIFETIME__?: AbortSignal;
    __ALLRICE_EMPLOYEE_PLUGIN_SELECTION__?: EmployeePluginCarrierOwner['resolveScope'];
  };
  const signal = scope.__ALLRICE_D_ENTRY_LIFETIME__;
  const resolvePluginSelection = scope.__ALLRICE_EMPLOYEE_PLUGIN_SELECTION__;
  if (!signal) return false;
  const data = document.getElementById('app')?.dataset;
  if (!data || signal.aborted) return true;
  const { scopeId, selection, viewerId, organizationId, nativeSessionId } =
    readEmployeeDocument(data);
  const outerSidebar = document.documentElement.hasAttribute(
    'data-allrice-outer-sidebar',
  );
  if (!nativeSessionId || !selection.threadId)
    throw Error('Employee session unavailable');
  const threadId = selection.threadId;
  const pageWrites = readEmployeeMemoryPageWrites(
    parent,
    scopeId,
    {
      organizationId,
      personId: viewerId,
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
    },
    window,
  );
  let activeThreadId = threadId;

  const registered = new Map([[nativeSessionId, { threadId, scopeId }]]);
  let openRegisteredSession: ((thread: string) => boolean) | undefined;
  let startNativeSession:
    | ((
        onError: () => void,
        onRegistered?: (id: string) => void,
        stillRequested?: () => boolean,
      ) => boolean)
    | undefined;
  let cancelCreationSelection: (() => void) | undefined;
  let requestedCreation:
    | { requestId?: string; nativeId: string; selectionToken: string }
    | undefined;
  let receivedCreationSelection: string | undefined;
  let reflectNativeTitle: (() => void) | undefined;
  let observeMemoryTurn: (() => void) | undefined;
  let beginNativeNavigation: (() => AbortSignal) | undefined;
  let activeNativeSession: string | undefined;
  let resourceScopeId = scopeId;
  let switchingScope = false;
  const sidebar = position<EmployeeSidebarSnapshot>();
  const pendingNativeTitles = new Map<string, PendingNativeTitle>();
  const panels = position<EmployeePanelsSnapshot>();
  const registeredSelection = (nativeId: string) => {
    if (signal.aborted || switchingScope) return null;
    const root = registered.get(nativeId);
    return root?.scopeId === resourceScopeId && root.threadId === activeThreadId
      ? { selection: { ...selection, threadId: root.threadId }, viewerId }
      : null;
  };
  const panelSelection = (nativeId: string) =>
    nativeId === activeNativeSession ? registeredSelection(nativeId) : null;
  if (data.loginSessionId)
    bindEmployeeSettings(ctx, {
      signal,
      loginSessionId: data.loginSessionId,
      isCurrentRoot: (id) => panelSelection(id) !== null,
      subscribe: panels.subscribe,
      ...(outerSidebar && {
        outer: { scopeId, resourceScopeId: () => resourceScopeId },
      }),
    });
  const loginSessionId = data.loginSessionId;
  const ownerKey = [
    organizationId,
    viewerId,
    selection.workspaceId,
    scopeId,
  ].join('/');
  const requestHeaders = {
    'x-allrice-workspace-id': selection.workspaceId,
    'x-allrice-organization-id': organizationId,
    'x-allrice-expected-viewer-id': viewerId,
  };
  const directoryLifetime = new AbortController();
  const directorySignal = AbortSignal.any([signal, directoryLifetime.signal]);
  let directoryRead:
    { controller: AbortController; replacement: boolean } | undefined;
  let directoryDirty = false;
  let employeeToRestore: string | undefined;
  let nativeTitleRecheck: number | undefined;
  directorySignal.addEventListener(
    'abort',
    () => window.clearTimeout(nativeTitleRecheck),
    { once: true },
  );

  function notice(error: string) {
    const current = sidebar.getSnapshot();
    if (!signal!.aborted && current) sidebar.update({ ...current, error });
  }

  function directoryChanged() {
    if (directorySignal.aborted || !loginSessionId) return;
    // Do not let a snapshot from before this local write overwrite its receipt.
    directoryRead?.controller.abort();
    // Keep a successful restore visible even when a previous-version shell
    // ignores the notice and another local mutation supersedes the read.
    if (employeeToRestore || window === parent) void refreshDirectory();
    if (window === parent) return;
    sendPageMessage(parent, {
      type: pageDirectoryChanged,
      scopeId,
      resourceScopeId,
    });
  }

  async function refreshDirectory() {
    if (
      outerSidebar ||
      directorySignal.aborted ||
      !loginSessionId ||
      switchingScope
    )
      return;
    const previous = directoryRead;
    if (previous?.replacement && !previous.controller.signal.aborted) {
      // One replacement per in-flight round. Later notices still get a
      // fresh read, while a busy set of slots cannot cancel every response.
      directoryDirty = true;
      return;
    }
    previous?.controller.abort();
    const read = new AbortController();
    directoryRead = { controller: read, replacement: !!previous };
    directoryDirty = false;
    const active = AbortSignal.any([directorySignal, read.signal]);
    const restoring = employeeToRestore;
    const nativeTitlesAtRequest = new Map(pendingNativeTitles);
    let restored = false;
    const query = new URLSearchParams({
      ...selection,
      threadId: activeThreadId,
      entry: '4.0',
    });
    try {
      const response = await fetch('/api/v1/workspace?' + query, {
        headers: {
          ...requestHeaders,
          'x-allrice-expected-session-id': loginSessionId,
        },
        signal: active,
        cache: 'no-store',
      });
      if (active.aborted) return;
      if (response.status === 401)
        sendPageMessage(parent, { type: pageDirectoryLoginChanged, scopeId });
      if (!response.ok) return;
      const fresh = (await response.json()) as Pick<
        Workspace,
        'viewerId' | 'workspaceId' | 'organizationId' | 'employees' | 'sessions'
      >;
      const current = sidebar.getSnapshot();
      if (
        active.aborted ||
        !current ||
        fresh.viewerId !== viewerId ||
        fresh.organizationId !== organizationId ||
        fresh.workspaceId !== selection.workspaceId
      )
        return;
      const now = performance.now();
      let retryAt = Infinity;
      const sessions = fresh.sessions
        .filter(
          (session) => session.ownerId === viewerId && !session.archivedAt,
        )
        .map((session) => {
          const pending = pendingNativeTitles.get(session.id);
          if (!pending) return session;
          if (
            !retainNativeTitle(
              pending,
              nativeTitlesAtRequest.get(session.id),
              session.title,
              now,
            )
          ) {
            pendingNativeTitles.delete(session.id);
            return session;
          }
          if (session.title === pending.title) return session;
          retryAt = Math.min(retryAt, pending.until);
          return { ...session, title: pending.title };
        });
      window.clearTimeout(nativeTitleRecheck);
      nativeTitleRecheck = Number.isFinite(retryAt)
        ? window.setTimeout(() => void refreshDirectory(), retryAt - now)
        : undefined;
      const workspace = {
        ...current.tree.workspace,
        employees: fresh.employees,
        sessions,
      };
      restored = !!restoring && !!employeeChoice(workspace, restoring);
      sidebar.update({
        ...current,
        tree: { ...current.tree, sessions, workspace },
      });
    } catch {
      // Keep the last authorized directory on a failed background read.
    } finally {
      const currentRead = directoryRead?.controller === read;
      if (currentRead) directoryRead = undefined;
      if (!active.aborted && restoring && employeeToRestore === restoring) {
        employeeToRestore = undefined;
        if (!restored) notice('员工已恢复，暂时无法刷新员工列表。');
      }
      if (currentRead && directoryDirty) {
        directoryDirty = false;
        void refreshDirectory();
      }
    }
  }

  const memoryTarget = {
    scopeId: ownerKey,
    workspaceId: selection.workspaceId,
    instanceId: selection.employeeInstanceId,
    headers: requestHeaders,
  };
  const memoryWrites: MemoryWriteStore = new Map();
  const memory =
    pageWrites || parent === window
      ? createEmployeeMemoryList(
          employeeMemoryClient(memoryTarget, memoryWrites).list,
          signal,
        )
      : undefined;
  if (memory)
    ctx.effect(() => {
      if (pageWrites)
        return pageWrites.subscribe(() =>
          memory.refresh(undefined, { silent: false }),
        );
      const onChanged = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail?.scopeId === ownerKey)
          void memory.refresh(undefined, { silent: false });
      };
      window.addEventListener('allrice:memory-changed', onChanged, { signal });
      return () =>
        window.removeEventListener('allrice:memory-changed', onChanged);
    });
  function navigate(
    employeeInstanceId: string,
    target?: string,
    reopen = false,
    resumeEmployee = false,
    workspaceId = selection.workspaceId,
  ) {
    signal!.throwIfAborted();
    beginNativeNavigation?.();
    sendPageMessage(parent, {
      type: pageNavigate,
      scopeId,
      resourceScopeId,
      navigationId: queuePageNavigation(document),
      ...(reopen && { reopen }),
      ...(resumeEmployee && { resumeEmployee }),
      selection: {
        workspaceId,
        employeeInstanceId,
        threadId: target,
      },
    });
  }
  function selectThread(thread: string) {
    activeThreadId = thread;
    const previous = sidebar.getSnapshot();
    if (previous?.tree && previous.tree.activeId !== thread)
      sidebar.update({
        ...previous,
        tree: { ...previous.tree, activeId: thread },
      });
    reflectNativeTitle?.();
    const panel = panels.getSnapshot();
    const panelKey = resourceScopeId + '/' + thread;
    if (!panel || panel.scopeKey === panelKey) return;
    panels.update({
      ...panel,
      scopeKey: panelKey,
      publicationManagement: {
        organizationId,
        employeeInstanceId: selection.employeeInstanceId,
        threadId: thread,
      },
      materials: {
        ...panel.materials,
        ownerKey: panelKey,
        sessionId: thread,
      },
      files: {
        ...panel.files,
        ownerKey: panelKey,
        sessionId: thread,
        refreshKey: panelKey,
      },
      filePreview: undefined,
    });
  }

  function followSelection() {
    if (signal!.aborted || switchingScope || !activeNativeSession) return;
    const current = sidebar.getSnapshot();
    const root = registered.get(activeNativeSession);
    const thread = root?.threadId;
    if (
      root?.scopeId !== resourceScopeId ||
      !thread ||
      thread === activeThreadId ||
      (!outerSidebar &&
        !current?.tree.sessions.some((row) => row.id === thread))
    )
      return;
    selectThread(thread);
    const creation =
      requestedCreation?.nativeId === activeNativeSession
        ? requestedCreation
        : undefined;
    if (creation) requestedCreation = undefined;
    sendPageMessage(parent, {
      type: pageNativeThreadSelected,
      scopeId,
      navigationId: queuePageNavigation(document),
      resourceScopeId,
      selection: { ...selection, threadId: thread },
      ...(creation && {
        creationRequestId: creation.requestId,
        creationSelectionToken: creation.selectionToken,
      }),
    });
  }

  // rc.2 publishes the Session displayed by the Conversation through its
  // native sidebar controller. A registered fork may never become selected.
  ctx.inject(['sidebarRight'], (native) => {
    native.effect(() => {
      const update = () => {
        activeNativeSession = native.sidebarRight.mounted.getSnapshot();
        followSelection();
        reflectNativeTitle?.();
        observeMemoryTurn?.();
      };
      const unsubscribe = native.sidebarRight.mounted.subscribe(update);
      update();
      return unsubscribe;
    }, 'AllRice selected native conversation');
    if (resolvePluginSelection) {
      bindEmployeePluginCarrier(native, {
        signal: signal!,
        resolveScope(nativeId) {
          const current = registeredSelection(nativeId);
          const confirmed = resolvePluginSelection(nativeId);
          return current &&
            confirmed?.scope.threadId === current.selection.threadId
            ? confirmed
            : null;
        },
        readGrant: readEmployeePluginGrant,
        subscribe: panels.subscribe,
      });
      bindEmployeeBrandMedia(native);
    }
  });

  const clear = () => {
    sidebar.update(null);
    panels.update(null);
  };
  signal.addEventListener('abort', clear, { once: true });
  ctx.effect(() => () => {
    directoryLifetime.abort();
    signal.removeEventListener('abort', clear);
    document.removeEventListener(pageNativeThreadRegistered, registerThread);
    clear();
  });
  ctx.inject(['uiWorkspace', 'sessions', 'workspaces', 'layout'], (native) => {
    native.effect(() => {
      const list = native.sessions.list;
      const unbindIdle = bindPageSessionIdle(document, () => {
        if (signal.aborted || switchingScope || !activeNativeSession)
          return false;
        const catalog = list.getSnapshot();
        return (
          catalog.ids.some((id) => id === activeNativeSession) &&
          catalog.ids.every((id) => catalog.byId[id]?.running === false)
        );
      });
      const seenTitles = new Map<string, string>();
      const observe = trackEmployeeMemoryTurn(() => void memory?.refresh());
      function observeTurn() {
        const id = activeNativeSession;
        const root = id && panelSelection(id);
        const catalog = list.getSnapshot();
        const row = root && catalog.ids.find((candidate) => candidate === id);
        const running = row && catalog.byId[row]?.running;
        observe(
          typeof running === 'boolean' && id
            ? { root: `${resourceScopeId}/${id}`, running }
            : undefined,
        );
      }
      const unsubscribeMemoryTurn = memory
        ? list.subscribe(observeTurn)
        : undefined;
      if (memory) {
        observeMemoryTurn = observeTurn;
        observeTurn();
      }
      const beginNavigation = () => native.layout.beginNavigation();
      beginNativeNavigation = beginNavigation;
      const reflect = () => {
        if (outerSidebar || signal.aborted || switchingScope) return;
        const current = sidebar.getSnapshot();
        if (!current?.tree) return;
        const catalog = list.getSnapshot();
        const titles = new Map<string, string>();
        for (const nativeId of catalog.ids) {
          const root = registered.get(nativeId);
          const title = catalog.byId[nativeId]?.title;
          if (root && title) titles.set(root.threadId, title);
        }
        if (!titles.size) return;
        let changed = false;
        const sessions = current.tree.sessions.map((session) => {
          const title = titles.get(session.id);
          const previousNative = seenTitles.get(session.id);
          if (
            !title ||
            previousNative === title ||
            sessionEmployeeKey(session) !== selection.employeeInstanceId ||
            session.ownerId !== viewerId
          )
            return session;
          seenTitles.set(session.id, title);
          if (previousNative || title !== session.title)
            pendingNativeTitles.set(
              session.id,
              rememberNativeTitle(
                title,
                session.title,
                pendingNativeTitles.get(session.id),
                performance.now(),
                previousNative,
              ),
            );
          if (title === session.title) return session;
          changed = true;
          return { ...session, title };
        });
        if (!changed) return;
        sidebar.update({
          ...current,
          tree: {
            ...current.tree,
            sessions,
            workspace: { ...current.tree.workspace, sessions },
          },
        });
      };
      reflectNativeTitle = reflect;
      const unsubscribeTitle = list.subscribe(reflect);
      reflect();
      const select = (thread: string) => {
        if (signal.aborted || switchingScope) return false;
        const session = list.getSnapshot().ids.find((candidate) => {
          const root = registered.get(candidate);
          return root?.scopeId === resourceScopeId && root.threadId === thread;
        });
        if (session === undefined) return false;
        beginNavigation();
        native.uiWorkspace.openSession(session);
        return true;
      };
      let disposed = false;
      type Creation = {
        scopeId: string;
        intent?: { open(id: string): void; fail(): void };
      };
      let creation: Creation | undefined;
      const cancelCreation = () => {
        if (creation) creation.intent = undefined;
        requestedCreation = undefined;
      };
      cancelCreationSelection = cancelCreation;
      const start = (
        onError: () => void,
        onRegistered?: (id: string) => void,
        stillRequested = () => true,
      ) => {
        const sourceScope = resourceScopeId;
        const source =
          activeNativeSession ??
          list.getSnapshot().ids.find((id) => {
            const root = registered.get(id);
            return (
              root?.scopeId === sourceScope && root.threadId === activeThreadId
            );
          });
        if (signal.aborted || switchingScope || !source || !stillRequested())
          return false;
        const sourceRoot = registered.get(source);
        if (
          sourceRoot?.scopeId !== sourceScope ||
          sourceRoot.threadId !== activeThreadId
        )
          return false;
        const workspace = native.workspaces.list
          .getSnapshot()
          .items.find((item) => item.sessionIds.some((id) => id === source));
        if (!workspace || (creation && creation.scopeId !== sourceScope))
          return false;
        if (
          requestedCreation &&
          requestedCreation.selectionToken === readCreationSelection(document)
        )
          return !onRegistered;
        const sourceThread = activeThreadId;
        native.layout.selectPanel(null);
        const navigation = beginNavigation();
        const current = () =>
          !disposed &&
          !signal.aborted &&
          stillRequested() &&
          !navigation.aborted &&
          !switchingScope &&
          activeThreadId === sourceThread &&
          resourceScopeId === sourceScope;
        const intent = {
          open(id: string) {
            if (!current()) {
              if (onRegistered) onError();
              return;
            }
            const root = registered.get(id);
            if (root?.scopeId !== sourceScope) return onError();
            onRegistered?.(id);
            if (!select(root.threadId)) {
              if (onRegistered) onError();
              else navigate(selection.employeeInstanceId, root.threadId);
            }
          },
          fail() {
            if (onRegistered || current()) onError();
          },
        };
        // A selection can be superseded after the native write has started.
        // A renewed request on this scope selects the result of that write.
        if (creation) {
          creation.intent = intent;
          return true;
        }
        const pending: Creation = { scopeId: sourceScope, intent };
        creation = pending;
        // rc.2 makes the created session addressable before resolving.
        // Its business registration arrived on this same authenticated scope.
        void native.sessions
          .create({ workspaceId: workspace.workspaceId })
          .then((id) => pending.intent?.open(id))
          .catch(() => pending.intent?.fail())
          .finally(() => {
            if (creation === pending) creation = undefined;
          });
        return true;
      };
      openRegisteredSession = select;
      startNativeSession = start;
      const open = () => {
        if (signal.aborted) return;
        // rc.2 cannot retain a Session until its native summary has arrived.
        const root = list
          .getSnapshot()
          .ids.find((id) => id === nativeSessionId);
        if (root === undefined) return;
        unsubscribe();
        if (disposed || signal.aborted || switchingScope) return;
        native.uiWorkspace.openSession(root);
        // The managed transport may now let the Workspace catalog become
        // ready. The native restoration already has an exact main Session.
        document.dispatchEvent(
          new CustomEvent(pageInitialRootOpened, {
            detail: { scopeId, nativeSessionId: root },
          }),
        );
      };
      const unsubscribe = list.subscribe(open);
      open();
      return () => {
        disposed = true;
        unbindIdle();
        if (cancelCreationSelection === cancelCreation) {
          cancelCreation();
          cancelCreationSelection = undefined;
        }
        if (openRegisteredSession === select) openRegisteredSession = undefined;
        if (startNativeSession === start) startNativeSession = undefined;
        if (reflectNativeTitle === reflect) reflectNativeTitle = undefined;
        if (beginNativeNavigation === beginNavigation)
          beginNativeNavigation = undefined;
        unsubscribeTitle();
        unsubscribeMemoryTurn?.();
        if (observeMemoryTurn === observeTurn) observeMemoryTurn = undefined;
        unsubscribe();
      };
    }, 'AllRice employee native root');
  });
  ctx.inject(
    ['uiWorkspace', 'sessions', 'connection', 'sidebarRight'],
    (native) => {
      native.effect(() => {
        let pending:
          | {
              scope: PageThreadScope;
              opened: boolean;
            }
          | undefined;
        const update = () => {
          if (!pending || signal.aborted) return;
          const request = pending;
          const root = native.sessions.list
            .getSnapshot()
            .ids.find((id) => id === pending?.scope.nativeSessionId);
          if (!root) return;
          if (!pending.opened) {
            pending.opened = true;
            native.uiWorkspace.openSession(root);
          }
          if (pending !== request) return;
          if (native.sidebarRight.mounted.getSnapshot() !== root) return;
          const next = pending.scope;
          pending = undefined;
          switchingScope = false;
          activeNativeSession = next.nativeSessionId;
          selectThread(next.threadId);
          void refreshDirectory();
          observeMemoryTurn?.();
          sendPageMessage(parent, {
            type: pageThreadSelected,
            scopeId,
            resourceScopeId: next.scopeId,
          });
        };
        const onScope = (event: Event) => {
          if (signal.aborted) return;
          setCreationSelection(document, undefined);
          cancelCreationSelection?.();
          const next = (event as CustomEvent<PageThreadScope>).detail;
          beginNativeNavigation?.();
          resourceScopeId = next.scopeId;
          registered.set(next.nativeSessionId, {
            threadId: next.threadId,
            scopeId: next.scopeId,
          });
          switchingScope = true;
          directoryRead?.controller.abort();
          observeMemoryTurn?.();
          pending = {
            scope: next,
            opened: false,
          };
          update();
        };
        // rc.2 exports the browser handle without augmenting Cordis Context.
        const { connection } = native as Context & {
          connection: ConnectionHandle;
        };
        const onSkills = () => {
          if (!signal.aborted) connection.reconnect();
        };
        document.addEventListener(pageThreadScope, onScope);
        document.addEventListener(pageSkillsRefreshed, onSkills);
        const cleanup = [
          native.sessions.list.subscribe(update),
          native.sidebarRight.mounted.subscribe(update),
        ];
        sendPageMessage(parent, { type: pageSwitchReady, scopeId });
        return () => {
          document.removeEventListener(pageThreadScope, onScope);
          document.removeEventListener(pageSkillsRefreshed, onSkills);
          cleanup.forEach((unsubscribe) => unsubscribe());
        };
      }, 'AllRice authorized thread selection');
    },
  );

  const workspaceTask = Promise.resolve().then(() => {
    const embedded = document.getElementById(
      'allrice-employee-directory',
    )?.textContent;
    if (!embedded) throw Error('Employee catalog unavailable');
    const directory = JSON.parse(embedded) as Pick<
      Workspace,
      'organizationId' | 'workspaceId' | 'viewerId' | 'employees' | 'sessions'
    >;
    const workspace: Workspace = {
      ...directory,
      employeeProfiles: [],
      sessionModels: [],
      canAdminister: false,
    };
    signal.throwIfAborted();
    if (
      workspace.viewerId !== viewerId ||
      workspace.organizationId !== organizationId ||
      workspace.workspaceId !== selection.workspaceId ||
      !employeeChoice(workspace, selection.employeeInstanceId) ||
      !workspace.sessions.some(
        (thread) =>
          thread.id === threadId &&
          sessionEmployeeKey(thread) === selection.employeeInstanceId,
      )
    )
      throw Error('Employee catalog changed');
    return workspace;
  });
  ctx.inject(['layout'], (native) =>
    bindEmployeeAutomations(native, {
      create(employee) {
        if (signal.aborted || switchingScope) return;
        if (
          employee.id === selection.employeeInstanceId &&
          startNativeSession?.(() => {
            const current = sidebar.getSnapshot();
            if (!signal.aborted && current)
              sidebar.update({ ...current, error: '暂时无法新建会话。' });
          })
        )
          return;
        native.layout.selectPanel(null);
        navigate(employee.id, undefined, false, false, employee.workspaceId);
      },
      open(employee, target) {
        if (signal.aborted || switchingScope) return;
        native.layout.selectPanel(null);
        if (
          employee.id === selection.employeeInstanceId &&
          target === activeThreadId
        ) {
          return;
        }
        navigate(employee.id, target, false, false, employee.workspaceId);
      },
    }),
  );

  if (outerSidebar)
    ctx.inject(['layout', 'theme'], (native) => {
      const report = (state: object) => {
        if (!signal.aborted && !switchingScope)
          sendPageMessage(parent, {
            type: pageWorkbenchState,
            scopeId,
            resourceScopeId,
            ...state,
          });
      };
      const currentPanel = () =>
        native.layout.panelInfo.getSnapshot().activePanelId;
      let preference: string | undefined;
      native.on('theme/change', (state) => {
        if (preference === undefined || preference === state.preference) return;
        preference = state.preference;
        const appearance = readWorkbenchAppearance(preference);
        if (appearance && !document.documentElement.inert)
          report({ appearance });
      });
      native.effect(() => {
        const receive = (event: MessageEvent) => {
          const message = readPageMessage(event, parent, scopeId);
          if (
            signal.aborted ||
            switchingScope ||
            message?.type !== pageWorkbenchCommand ||
            message.resourceScopeId !== resourceScopeId
          )
            return;
          if (message.action === 'appearance') {
            const appearance = readWorkbenchAppearance(message.preference);
            if (appearance) {
              preference = appearance;
              native.theme.setTheme(appearance);
              report({ automationsOpen: currentPanel() === 'schedules' });
            }
          } else if (
            message.action === 'select-session' &&
            typeof message.threadId === 'string' &&
            typeof message.requestId === 'string'
          ) {
            const id = message.threadId;
            if (!openRegisteredSession?.(id))
              report({ nativeSelectionFallback: message.requestId });
            else if (id === activeThreadId)
              report({ nativeSelectionSettled: message.requestId });
          } else if (
            message.action === 'new-session' &&
            (typeof message.requestId === 'string' ||
              !document.documentElement.inert)
          ) {
            const requestId =
              typeof message.requestId === 'string'
                ? message.requestId
                : undefined;
            const selectionToken = message.creationSelectionToken;
            if (typeof selectionToken !== 'string') return;
            const stillRequested = () =>
              readCreationSelection(document) === selectionToken;
            if (
              !stillRequested() ||
              receivedCreationSelection === selectionToken
            )
              return;
            receivedCreationSelection = selectionToken;
            const failed = () => {
              if (!stillRequested()) return;
              if (requestedCreation?.selectionToken === selectionToken)
                requestedCreation = undefined;
              report({
                sessionCreateFailed: true,
                creationRequestId: requestId,
                creationSelectionToken: selectionToken,
              });
            };
            const onRegistered = (nativeId: string) => {
              requestedCreation = { requestId, nativeId, selectionToken };
            };
            if (!startNativeSession?.(failed, onRegistered, stillRequested))
              failed();
          } else if (message.action === 'conversation') {
            native.layout.selectPanel(null);
          } else if (
            message.action === 'automations' &&
            !document.documentElement.inert
          ) {
            native.layout.selectPanel('schedules' as MainPanelId);
          }
        };
        window.addEventListener('message', receive, { signal });
        const off = native.layout.panelInfo.subscribe(() =>
          report({ automationsOpen: currentPanel() === 'schedules' }),
        );
        return () => {
          off();
          window.removeEventListener('message', receive);
        };
      });
    });

  function registerThread(event: Event) {
    if (signal!.aborted) return;
    const receipt = (event as CustomEvent<PageNativeThreadRegistration>).detail;
    if (
      !receipt ||
      receipt.scopeId !== scopeId ||
      receipt.resourceScopeId !== resourceScopeId ||
      typeof receipt.nativeSessionId !== 'string' ||
      !receipt.nativeSessionId
    )
      return;
    if (registered.get(receipt.nativeSessionId)?.scopeId === resourceScopeId)
      return;
    const parsed = ChatSessionSchema.safeParse(receipt.thread);
    if (!parsed.success) return;
    const session = parsed.data;
    if (
      session.ownerId !== viewerId ||
      session.organizationId !== organizationId ||
      session.workspaceId !== selection.workspaceId ||
      sessionEmployeeKey(session) !== selection.employeeInstanceId ||
      session.visibility !== 'private' ||
      session.archivedAt !== null
    )
      return;
    directoryChanged();
    registered.set(receipt.nativeSessionId, {
      threadId: session.id,
      scopeId: receipt.resourceScopeId,
    });
    if (outerSidebar)
      sendPageMessage(parent, {
        type: pageNativeThreadRegistered,
        scopeId,
        resourceScopeId,
        threadId: session.id,
      });
    void workspaceTask
      .then(() => {
        if (signal!.aborted) return;
        const current = sidebar.getSnapshot();
        if (!current?.tree) return;
        const sessions = [
          session,
          ...current.tree.sessions.filter(({ id }) => id !== session.id),
        ];
        sidebar.update({
          ...current,
          tree: {
            ...current.tree,
            sessions,
            workspace: { ...current.tree.workspace, sessions },
          },
        });
        followSelection();
        reflectNativeTitle?.();
      })
      .catch(() => {});
  }
  document.addEventListener(pageNativeThreadRegistered, registerThread);

  void workspaceTask
    .then((workspace) => {
      const sessions = workspace.sessions.filter(
        (session) => session.ownerId === viewerId && !session.archivedAt,
      );
      const initial: EmployeeSidebarSnapshot = {
        settingsOpen: false,
        tree: {
          workspace,
          sessions,
          activeId: activeThreadId,
          onSelectSession(id) {
            if (switchingScope) return;
            const tree = sidebar.getSnapshot()?.tree;
            if (!tree || id === tree.activeId) return;
            const selected = tree.sessions.find((session) => session.id === id);
            if (!selected) return;
            if (!openRegisteredSession?.(id))
              navigate(sessionEmployeeKey(selected), selected.id);
          },
          onEmployeeNavigate(id) {
            const tree = sidebar.getSnapshot()?.tree;
            if (!tree || !employeeChoice(tree.workspace, id)) return;
            if (id === selection.employeeInstanceId) {
              navigate(id, activeThreadId, false, true);
              return;
            }
            const session = tree.sessions.find(
              (row) => sessionEmployeeKey(row) === id,
            );
            navigate(id, session?.id, !session, true);
          },
          onNewSession(id) {
            const tree = sidebar.getSnapshot()?.tree;
            if (!tree || !employeeChoice(tree.workspace, id) || switchingScope)
              return;
            if (
              id === selection.employeeInstanceId &&
              startNativeSession?.(() => notice('暂时无法新建会话。'))
            )
              return;
            navigate(id);
          },
        },
      };
      sidebar.update(initial);
      window.addEventListener(
        'message',
        (event) => {
          const message = readPageMessage(event, parent, scopeId);
          if (message?.type === pageDirectoryRefresh) void refreshDirectory();
        },
        { signal: directorySignal },
      );
      followSelection();
      reflectNativeTitle?.();
      bindEmployeeSidebar(ctx, {
        getSnapshot: sidebar.getSnapshot,
        subscribe: sidebar.subscribe,
        createEmployee: {
          workspace: {
            organizationId,
            workspaceId: selection.workspaceId,
            viewerId,
          },
          headers: requestHeaders,
          onCreated(instance) {
            directoryChanged();
            navigate(instance.id, undefined, true);
          },
        },
        management: {
          scopeId: ownerKey,
          headers: requestHeaders,
          lifetime: signal,
          archiveActiveSession(id, stopActivity) {
            if (id !== activeThreadId) return;
            signal.throwIfAborted();
            return (
              parent as ActiveSessionArchiveHost
            ).__ALLRICE_ARCHIVE_ACTIVE_SESSIONS__?.get(scopeId)?.(
              window,
              scopeId,
              resourceScopeId,
              id,
              stopActivity,
            );
          },
          onSessionChanged(receipt) {
            const current = sidebar.getSnapshot();
            const parsed = ChatSessionSchema.safeParse(receipt);
            if (!current || signal.aborted || !parsed.success) return;
            const session = parsed.data;
            if (
              session.ownerId !== viewerId ||
              session.organizationId !== organizationId ||
              session.workspaceId !== selection.workspaceId
            )
              return;
            pendingNativeTitles.delete(session.id);
            directoryChanged();
            const sessions = current.tree.sessions.filter(
              (row) => row.id !== session.id,
            );
            if (
              !session.archivedAt &&
              employeeChoice(
                current.tree.workspace,
                sessionEmployeeKey(session),
              )
            ) {
              const previous = current.tree.sessions.find(
                (row) => row.id === session.id,
              );
              sessions.push({ ...previous, ...session });
              sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            }
            sidebar.update({
              ...current,
              tree: {
                ...current.tree,
                sessions,
                workspace: { ...current.tree.workspace, sessions },
              },
            });
            if (session.archivedAt && session.id === activeThreadId)
              navigate(selection.employeeInstanceId, undefined, true);
          },
          onEmployeeChanged(instance) {
            const current = sidebar.getSnapshot();
            if (
              !current ||
              signal.aborted ||
              instance.ownerId !== viewerId ||
              instance.workspaceId !== selection.workspaceId ||
              instance.organizationId !== organizationId
            )
              return;
            const workspace = current.tree.workspace;
            const restoring =
              !instance.archivedAt && !employeeChoice(workspace, instance.id);
            if (restoring) employeeToRestore = instance.id;
            directoryChanged();
            if (
              instance.archivedAt &&
              instance.id === selection.employeeInstanceId
            ) {
              sendPageMessage(parent, {
                type: pageEmployeeArchived,
                scopeId,
                navigationId: queuePageNavigation(document),
              });
              return;
            }
            const employees = workspace.employees.flatMap((employee) => {
              if (employee.instanceId !== instance.id) return [employee];
              if (instance.archivedAt) return [];
              const currentVersion = {
                ...employee.currentVersion,
                manifest: {
                  ...employee.currentVersion.manifest,
                  name:
                    instance.profile.name ??
                    employee.currentVersion.manifest.name,
                  appearance: instance.profile.appearance,
                },
              };
              return [
                {
                  ...employee,
                  instances: [instance],
                  currentVersion,
                  versions: [currentVersion],
                },
              ];
            });
            const sessions = instance.archivedAt
              ? current.tree.sessions.filter(
                  (row) => sessionEmployeeKey(row) !== instance.id,
                )
              : current.tree.sessions;
            sidebar.update({
              ...current,
              tree: {
                ...current.tree,
                sessions,
                workspace: { ...workspace, employees, sessions },
              },
            });
          },
        },
        openEmployeeSettings: () => notice('当前入口暂无法打开员工设置。'),
      });
    })
    .catch(() => {});

  const filesClient = createEmployeePanelsHttpClient(selection, {
    expectedViewerId: viewerId,
    lifetimeSignal: signal,
  });
  const storageKey =
    'allrice:workbench-read:v1:' +
    [organizationId, selection.workspaceId, viewerId].join('/') +
    '/files';
  void workspaceTask
    .then(async (workspace) => {
      signal.throwIfAborted();
      const employee = employeeChoice(workspace, selection.employeeInstanceId);
      if (!employee) return;
      const unread = position<number>();
      let keys: string[] | undefined;
      let firstRead = false;
      let unreadRequest: Promise<void> | undefined;
      function remember(seen: string[]) {
        try {
          localStorage.setItem(storageKey, JSON.stringify(seen.slice(-2000)));
        } catch {
          // The active page can still clear its unread count.
        }
      }
      function refreshUnread() {
        if (signal!.aborted || keys || unreadRequest) return;
        unreadRequest = filesClient
          .listDeliverables({ workspaceId: selection.workspaceId }, signal!)
          .then((catalog) => {
            if (signal!.aborted) return;
            keys = catalog.files.map((file) => file.objectId);
            let previous: Set<string> | null = null;
            try {
              previous = unreadKeys(localStorage.getItem(storageKey));
            } catch {
              // Browser storage can be unavailable. The file list still opens.
            }
            if (firstRead || !previous) remember(keys);
            unread.update(
              !firstRead && previous
                ? keys.filter((key) => !previous.has(key)).length
                : 0,
            );
          })
          .catch(() => {
            // The optional unread preflight does not own either panel.
            // The deliverables panel presents its own live result and retry.
          })
          .finally(() => {
            unreadRequest = undefined;
          });
      }
      const common = {
        ownerKey,
        viewerId,
        workspaceId: selection.workspaceId,
        sessionId: activeThreadId,
        headers: requestHeaders,
      };
      const skillWrites: EmployeeSkillWriteStore = new Map();
      const employeeName = employee.currentVersion.manifest.name;
      const workflow: EmployeePanelsSnapshot['workflow'] = ({
        signal: tabSignal,
      }) => {
        const scopeKey = panels.getSnapshot()?.scopeKey ?? ownerKey;
        const root = activeNativeSession;
        const selectedThread = activeThreadId;
        const brandMedia =
          root &&
          registeredSelection(root) &&
          resolvePluginSelection?.(
            root as Parameters<EmployeePluginCarrierOwner['resolveScope']>[0],
          );
        const skillScope = {
          scopeId: scopeKey,
          workspaceId: selection.workspaceId,
          instanceId: selection.employeeInstanceId,
          headers: requestHeaders,
        };
        return {
          employeeName,
          scopeKey,
          onRead() {},
          showSkills: true,
          children: null,
          pluginAction:
            brandMedia && brandMedia.scope.threadId === selectedThread
              ? createElement(EmployeeBrandMediaLauncher, {
                  key: scopeKey,
                  selection: brandMedia,
                  active: tabSignal,
                  carrier: () => ctx.get('allriceEmployeePluginCarrier'),
                })
              : undefined,
          skillsHost: {
            scope: skillScope,
            ownerView: true,
            employeeName,
            writes: skillWrites,
            copy: employeeSkillHostCopy,
            backLabel: '返回能力列表',
            // Configuration is available independently of the Guest registry.
            readOnlyCatalog: async (caller) => {
              const active = AbortSignal.any([signal, tabSignal, caller]);
              const assertCurrent = () => {
                active.throwIfAborted();
                if (
                  !root ||
                  panelSelection(root)?.selection.threadId !== selectedThread ||
                  panels.getSnapshot()?.scopeKey !== scopeKey
                )
                  throw new DOMException(
                    'Employee panel retired',
                    'AbortError',
                  );
              };
              assertCurrent();
              const skills = await readDEntryEmployeeSkills(
                skillScope,
                { threadId: selectedThread, expectedViewerId: viewerId },
                active,
              );
              assertCurrent();
              return skills;
            },
            scopeSignal: signal,
            lifetimeSignal: tabSignal,
          },
        };
      };
      const initial: EmployeePanelsSnapshot = {
        scopeKey: ownerKey,
        publicationManagement: {
          organizationId,
          employeeInstanceId: selection.employeeInstanceId,
          threadId: activeThreadId,
        },
        filesUnread: null,
        filesUnreadSource: unread,
        workflow,
        materials: { ...common, readOnly: true },
        files: {
          ...common,
          readOnly: true,
          refreshKey: ownerKey,
          currentEmployee: {
            id: selection.employeeInstanceId,
            name: employeeName,
          },
          onRead() {
            if (signal!.aborted) return;
            firstRead = true;
            if (keys) {
              remember(keys);
              if (unread.getSnapshot() !== 0) unread.update(0);
            } else if (unreadRequest) void unreadRequest.then(refreshUnread);
            else refreshUnread();
          },
          onOpen(file) {
            const current = panels.getSnapshot();
            if (signal!.aborted || !current) return;
            panels.update({
              ...current,
              filePreview: {
                objectId: file.objectId,
                close() {
                  const current = panels.getSnapshot();
                  if (current)
                    panels.update({ ...current, filePreview: undefined });
                },
              },
            });
          },
        },
        experience: memory
          ? {
              management: {
                ...memoryTarget,
                employeeName,
                ownerSignal: signal,
                pageWrites,
                writes: memoryWrites,
                listSource: memory,
                readSource: personalEmployeeMemorySourceReader(requestHeaders),
              },
            }
          : undefined,
      };
      panels.update(initial);
      await bindEmployeePanelsHttp(
        ctx,
        {
          getSnapshot: (id) =>
            panelSelection(id) ? panels.getSnapshot() : null,
          subscribe: (_id, listener) => panels.subscribe(listener),
        },
        panelSelection,
        {
          beginWrite: (key) => beginEmployeePageWrite(document, key),
          recordWrite: (key) => recordEmployeePageWrite(document, key),
        },
      );
      refreshUnread();
      void memory?.refresh(undefined, { joinInitial: true });
    })
    .catch(() => {});
  return true;
}
