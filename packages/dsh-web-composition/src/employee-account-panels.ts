import { createElement } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import { employeeSkillHostCopy } from '../../../apps/web/app/chatflow/employee-skill-host-copy';
import { readDEntryEmployeeSkills } from '../../../apps/web/app/chatflow/employee-skills-api';
import type { EmployeeSkillWriteStore } from '../../../apps/web/app/chatflow/employee-skills-host';
import { unreadKeys } from '../../../apps/web/app/chatflow/workbench-modules';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import {
  employeeMemoryClient,
  personalEmployeeMemorySourceReader,
  type MemoryWriteStore,
} from '../../../apps/web/lib/memory/employee-memory-client';
import {
  createEmployeeMemoryList,
  trackEmployeeMemoryTurn,
} from '../../../apps/web/lib/memory/employee-memory-list';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import { EmployeeBrandMediaLauncher } from './employee-brand-media';
import {
  bindEmployeePanelsHttp,
  type EmployeePanelsSnapshot,
} from './employee-panels';
import { bindEmployeeSettings } from './employee-settings-port';

export function bindEmployeeAccountPanels(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const { signal, loginSessionId } = workbench;
  const listeners = new Set<() => void>();
  let selected: EmployeeAccountActiveRoot | null = null;
  let snapshot: EmployeePanelsSnapshot | null = null;
  let focus = 0;
  const memoryWrites = new Map<string, MemoryWriteStore>();
  const skillWrites = new Map<string, EmployeeSkillWriteStore>();
  let fileKeys: string[] | undefined;
  let fileUnread: number | null = null;
  let fileRead = false;
  let fileRequest: Promise<void> | undefined;

  const notify = () => listeners.forEach((listener) => listener());
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const fileUnreadSource = { getSnapshot: () => fileUnread, subscribe };

  function readFileCatalog(
    target: EmployeeAccountActiveRoot['root']['target'],
  ) {
    const {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      threadId,
    } = target;
    const client = createEmployeePanelsHttpClient(
      { workspaceId, employeeInstanceId, threadId },
      { expectedViewerId: personId, lifetimeSignal: signal },
    );
    const storageKey = [
      'allrice:workbench-read:v1:',
      organizationId,
      workspaceId,
      personId,
      'files',
    ];
    const key = storageKey[0] + storageKey.slice(1).join('/');
    const remember = (ids: string[]) => {
      try {
        localStorage.setItem(key, JSON.stringify(ids.slice(-2000)));
      } catch {
        // The account can still acknowledge its catalog for this document.
      }
    };
    function refresh() {
      if (signal.aborted || fileKeys || fileRequest) return;
      fileRequest = client
        .listDeliverables({ workspaceId }, signal)
        .then((catalog) => {
          if (signal.aborted) return;
          fileKeys = catalog.files.map((file) => file.objectId);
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
        .catch(() => {})
        .finally(() => {
          fileRequest = undefined;
        });
    }
    refresh();
    return () => {
      if (signal.aborted) return;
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

  function employeeLabel(view: EmployeeAccountActiveRoot) {
    const workspace = workbench.getDirectory()?.workspace;
    const employee =
      workspace &&
      employeeChoice(workspace, view.root.target.employeeInstanceId);
    return employee?.currentVersion.manifest.name;
  }

  function update() {
    const view = selection.getSnapshot();
    if (view === selected) {
      if (!view || !snapshot?.files.currentEmployee) return;
      const name = employeeLabel(view);
      if (!name || name === snapshot.files.currentEmployee.name) return;
      const memory = snapshot.experience;
      snapshot = {
        ...snapshot,
        files: {
          ...snapshot.files,
          currentEmployee: { ...snapshot.files.currentEmployee, name },
        },
        experience:
          memory && 'management' in memory
            ? { management: { ...memory.management, employeeName: name } }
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
    const employeeName = employeeLabel(view);
    if (!employeeName) return null;
    const ownerKey = JSON.stringify([
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
    ]);
    const scopeKey = JSON.stringify([ownerKey, threadId, ++focus]);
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
    };
    const memoryTarget = {
      scopeId: ownerKey,
      workspaceId,
      instanceId: employeeInstanceId,
      headers,
    };
    let writes = memoryWrites.get(ownerKey);
    if (!writes) {
      writes = new Map();
      memoryWrites.set(ownerKey, writes);
    }
    const memory = createEmployeeMemoryList(
      employeeMemoryClient(memoryTarget, writes).list,
      active,
    );
    window.addEventListener(
      'allrice:memory-changed',
      (event) => {
        if ((event as CustomEvent).detail?.scopeId === ownerKey)
          void memory.refresh(undefined, { silent: false });
      },
      { signal: active },
    );
    void memory.refresh(undefined, { joinInitial: true });
    const observeMemory = trackEmployeeMemoryTurn(() => void memory.refresh());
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

    const skillScope = {
      scopeId: ownerKey,
      workspaceId,
      instanceId: employeeInstanceId,
      headers,
    };
    let skills = skillWrites.get(ownerKey);
    if (!skills) {
      skills = new Map();
      skillWrites.set(ownerKey, skills);
    }
    const employeeSkillWrites = skills;
    return {
      scopeKey,
      publicationManagement: { organizationId, employeeInstanceId, threadId },
      filesUnread: null,
      filesUnreadSource: fileUnreadSource,
      materials: common,
      files: {
        ...common,
        refreshKey: scopeKey,
        currentEmployee: { id: employeeInstanceId, name: employeeName },
        onRead: readFileCatalog(view.root.target),
        onOpen(file) {
          if (active.aborted || snapshot?.scopeKey !== scopeKey) return;
          snapshot = {
            ...snapshot,
            filePreview: {
              objectId: file.objectId,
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
          ownerSignal: active,
          writes,
          listSource: memory,
          readSource: personalEmployeeMemorySourceReader(headers),
        },
      },
      workflow: ({ signal: tabSignal }) => ({
        employeeName: employeeLabel(view) ?? employeeName,
        scopeKey,
        onRead() {},
        showSkills: true,
        children: null,
        pluginAction: createElement(EmployeeBrandMediaLauncher, {
          key: scopeKey,
          employeeName: employeeLabel(view) ?? employeeName,
          selection: { scope: view.root.target, signal: view.signal },
          active: tabSignal,
          carrier: () => ctx.get('allriceEmployeePluginCarrier'),
        }),
        skillsHost: {
          scope: skillScope,
          ownerView: true,
          employeeName: employeeLabel(view) ?? employeeName,
          writes: employeeSkillWrites,
          copy: employeeSkillHostCopy,
          backLabel: '返回能力列表',
          readOnlyCatalog: async (caller) => {
            const request = AbortSignal.any([active, tabSignal, caller]);
            request.throwIfAborted();
            const result = await readDEntryEmployeeSkills(
              skillScope,
              { threadId, expectedViewerId: personId },
              request,
            );
            request.throwIfAborted();
            return result;
          },
          scopeSignal: active,
          lifetimeSignal: tabSignal,
        },
      }),
    };
  }

  ctx.effect(() => {
    const off = selection.subscribe(update);
    update();
    return () => {
      off();
      listeners.clear();
      memoryWrites.clear();
      skillWrites.clear();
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
      if (!view) return null;
      const { workspaceId, employeeInstanceId, threadId, personId } =
        view.root.target;
      return {
        selection: { workspaceId, employeeInstanceId, threadId },
        viewerId: personId,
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
