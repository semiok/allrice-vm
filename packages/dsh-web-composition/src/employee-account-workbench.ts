import { bindEmployeePluginQuickDock } from './employee-plugin-quick-dock';
import { bindEmployeeAntCollab } from './employee-ant-collab.js';
import { createElement } from 'react';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import {
  DEntrySelectionInputSchema,
  type DEntrySelectionInput,
  type DEntryDelegationStatus,
  type DEntryDelegationTeam,
  type DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchDirectory,
  type AccountWorkbenchPrincipal,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import {
  bindEmployeeSidebar,
  type EmployeeSidebarPort,
  type EmployeeSidebarSnapshot,
} from './employee-sidebar';
import { bindEmployeeBrandMedia } from './employee-brand-media';
import { bindEmployeePluginCarrier } from './employee-plugin-carrier';
import { trackEmployeePluginSelection } from './employee-plugin-carrier-selection';
import { readEmployeePluginGrant } from './employee-plugin-carrier-http';
import { bindEmployeeAccountPanels } from './employee-account-panels';
import { bindEmployeeAutomations } from './employee-automations';
import { bindEmployeeNewSessionGuide } from './employee-new-session-guide';
import { bindEmployeeAccountTaskQueue } from './employee-account-task-queue';
import { bindEmployeeDelegationCard } from './employee-delegation-card';
import { bindEmployeeDelegationTeam } from './employee-delegation-team';
import {
  bindEmployeeVocationalSkills,
  vocationalSkillsPanel,
} from './employee-vocational-skills';

export interface EmployeeAccountActiveRoot {
  readonly root: AccountWorkbenchRoot;
  /** The focused view lifetime. Retiring it never cancels the native Run. */
  readonly signal: AbortSignal;
}

export interface EmployeeAccountSelection {
  getSnapshot(): EmployeeAccountActiveRoot | null;
  subscribe(listener: () => void): () => void;
}

export interface EmployeeAccountWorkbenchPort {
  readonly principal: AccountWorkbenchPrincipal;
  readonly signal: AbortSignal;
  readonly initial: DEntrySelectionInput;
  readonly loginSessionId?: string;
  readonly sidebar: Pick<
    EmployeeSidebarPort,
    'createEmployee' | 'management' | 'openArchive' | 'openEmployeeSettings'
  >;
  getDirectory(): AccountWorkbenchDirectory | null;
  subscribeDirectory(listener: () => void): () => void;
  /** Resolve via the account Host owner. Publish the authoritative directory
   * and root before returning. A cancelled client wait is not a create ACK. */
  openThread(
    selection: DEntrySelectionInput,
    options: { readonly create: boolean; readonly signal: AbortSignal },
  ): Promise<string>;
  readDelegation?(
    id: string,
    signal: AbortSignal,
  ): Promise<DEntryDelegationStatus>;
  readDelegationTeam?(
    root: DEntryAccountWorkbenchRoot,
    signal: AbortSignal,
  ): Promise<DEntryDelegationTeam>;
  antCollab?(
    root: DEntryAccountWorkbenchRoot,
    wanted:
      { enabled: boolean; revision: number; grantEpoch: string } | undefined,
    signal: AbortSignal,
    /** Stop waiting to send without cancelling a write already on the wire. */
    beforeDispatch?: AbortSignal,
  ): Promise<{ enabled: boolean; revision: number; grantEpoch: string }>;
  /** Right-panel/settings owners use the current committed grant. */
  bindWorkspaceContributions?(
    ctx: Context,
    selection: EmployeeAccountSelection,
  ): void;
  /** The navigation signal ends on commit or on abandonment. */
  onSelectionStarted?(signal: AbortSignal): void;
  onSelectionCommitted?(
    selection: DEntrySelectionInput,
    replace: boolean,
  ): void;
}

declare global {
  interface Window {
    __ALLRICE_ACCOUNT_WORKBENCH__?: EmployeeAccountWorkbenchPort;
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeAccountSelection: EmployeeAccountSelection;
  }
}

export function bindEmployeeAccountWorkbench(
  ctx: Context,
  port: EmployeeAccountWorkbenchPort,
) {
  return ctx.plugin({
    inject: [
      'sessions',
      'workspaces',
      'uiWorkspace',
      'sidebarRight',
      'layout',
      'slots',
    ],
    apply(native: Context) {
      const lifetime = new AbortController();
      const active = AbortSignal.any([lifetime.signal, port.signal]);
      const listeners = new Set<() => void>();
      let sidebarSnapshot: EmployeeSidebarSnapshot | null = null;
      let selected: EmployeeAccountActiveRoot | null = null;
      let request:
        | {
            controller: AbortController;
            signal: AbortSignal;
            creating?: DEntrySelectionInput;
          }
        | undefined;
      let error: string | undefined;
      let withdrawn = false;
      let clearSelected: (() => void) | undefined;
      let committingSelection = false;
      const rootFor = (selection: DEntrySelectionInput) =>
        findAccountWorkbenchRoot(
          port.principal,
          port.getDirectory(),
          selection,
        );
      const nativeSelection = trackEmployeePluginSelection(native);
      function activeRoot() {
        if (!selected || selected.signal.aborted) return null;
        const root = rootFor(selected.root.target);
        return root?.signal === selected.root.signal &&
          root.target.nativeSessionId ===
            selected.root.target.nativeSessionId &&
          root.target.nativeWorkspaceId ===
            selected.root.target.nativeWorkspaceId
          ? root
          : null;
      }
      const getSelected = () => {
        const root = activeRoot();
        return root &&
          nativeSelection.selected() === root.target.nativeSessionId
          ? selected
          : null;
      };
      const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      function notify() {
        if (!committingSelection || active.aborted)
          listeners.forEach((listener) => listener());
      }

      function publish() {
        const workspace = port.getDirectory()?.workspace;
        const sessions = (workspace?.sessions ?? []).filter(
          (thread) =>
            thread.ownerId === port.principal.personId &&
            thread.visibility === 'private' &&
            thread.archivedAt === null &&
            !thread.teamSession,
        );
        sidebarSnapshot =
          active.aborted ||
          !workspace ||
          workspace.organizationId !== port.principal.organizationId ||
          workspace.viewerId !== port.principal.personId
            ? null
            : {
                settingsOpen: false,
                error,
                tree: {
                  workspace,
                  sessions,
                  activeId:
                    selected && !selected.signal.aborted
                      ? selected.root.target.threadId
                      : '',
                  onSelectSession(threadId) {
                    const thread = sessions.find(
                      (thread) => thread.id === threadId,
                    );
                    if (thread)
                      choose(sessionEmployeeKey(thread), threadId, false);
                  },
                  onEmployeeNavigate(employeeInstanceId) {
                    const candidates = sessions.filter(
                      (thread) =>
                        sessionEmployeeKey(thread) === employeeInstanceId,
                    );
                    const thread =
                      candidates.find(
                        ({ id }) => id === selected?.root.target.threadId,
                      ) ?? candidates[0];
                    if (thread) choose(employeeInstanceId, thread.id, false);
                  },
                  onNewSession(employeeInstanceId) {
                    choose(employeeInstanceId, undefined, true);
                  },
                },
              };
        notify();

        function choose(
          employeeInstanceId: string,
          threadId: string | undefined,
          create: boolean,
        ) {
          if (!workspace || port.getDirectory()?.workspace !== workspace)
            return;
          if (!employeeChoice(workspace, employeeInstanceId)) return;
          select(
            {
              workspaceId: workspace.workspaceId,
              employeeInstanceId,
              threadId,
            },
            create,
          );
        }
      }

      const unavailable = 'allrice-account-thread-unavailable' as MainPanelId;
      native.slots.inject('main', () =>
        native.slots.register({ name: 'main', key: unavailable }, () =>
          createElement('p', { role: 'status' }, '当前会话不可用。'),
        ),
      );
      function withdrawCurrent() {
        clearSelected?.();
        selected = null;
        withdrawn = true;
        publish();
        if (active.aborted) return;
        native.layout.beginNavigation();
        native.layout.selectPanel(unavailable);
      }

      function commit(
        root: AccountWorkbenchRoot,
        source: 'initial' | 'history' | 'user',
      ) {
        const { nativeSessionId, nativeWorkspaceId } = root.target;
        const workspaces = native.workspaces.list.getSnapshot();
        if (
          !workspaces.items.some(
            (row) =>
              row.workspaceId === nativeWorkspaceId &&
              row.sessionIds.some((id) => id === nativeSessionId),
          )
        )
          return workspaces.state === 'error' ? 'unavailable' : 'pending';
        const id = native.sessions.list
          .getSnapshot()
          .ids.find((id) => id === nativeSessionId);
        if (!id) return 'pending';
        const confirmSelection = (signal: AbortSignal) => {
          if (!signal.aborted)
            port.onSelectionCommitted?.(
              {
                workspaceId: root.target.workspaceId,
                employeeInstanceId: root.target.employeeInstanceId,
                threadId: root.target.threadId,
              },
              source !== 'user',
            );
        };
        if (
          selected?.root.signal === root.signal &&
          selected.root.target.nativeSessionId === nativeSessionId &&
          !selected.signal.aborted &&
          nativeSelection.selected() === id
        ) {
          native.layout.selectPanel(null);
          // A cancelled navigation may already have changed the Host selection.
          confirmSelection(selected.signal);
          return 'committed';
        }
        const previous = { selected, clearSelected, withdrawn };
        const controller = new AbortController();
        const signal = AbortSignal.any([
          active,
          root.signal,
          controller.signal,
        ]);
        const cleared = () => {
          if (selected?.root !== root || selected.signal !== signal) return;
          withdrawCurrent();
        };
        signal.addEventListener('abort', cleared, { once: true });
        const clearNext = () => {
          signal.removeEventListener('abort', cleared);
          controller.abort();
        };
        clearSelected = clearNext;
        selected = { root, signal };
        withdrawn = false;
        // Native retain and mount can notify synchronously inside openSession.
        // Publish only after browser navigation knows the same root.
        committingSelection = true;
        try {
          try {
            if (source === 'initial') native.layout.beginNavigation();
            native.uiWorkspace.openSession(id);
          } catch (reason) {
            clearNext();
            ({ selected, clearSelected, withdrawn } = previous);
            throw reason;
          }
          try {
            confirmSelection(signal);
          } finally {
            previous.clearSelected?.();
          }
        } finally {
          committingSelection = false;
        }
        publish();
        return 'committed';
      }

      function select(
        selection: DEntrySelectionInput,
        create: boolean,
        source: 'initial' | 'history' | 'user' = 'user',
      ) {
        if (active.aborted) return;
        const initial = source === 'initial';
        // Repeating the same explicit New before native selection commits
        // must not send a second account create with a different operation ID.
        if (
          create &&
          request?.creating?.workspaceId === selection.workspaceId &&
          request.creating.employeeInstanceId ===
            selection.employeeInstanceId &&
          !request.signal.aborted
        )
          return;
        request?.controller.abort();
        const current = new AbortController();
        const signal = AbortSignal.any([
          active,
          current.signal,
          ...(initial ? [] : [native.layout.beginNavigation()]),
        ]);
        request = {
          controller: current,
          signal,
          ...(create && { creating: selection }),
        };
        if (!initial) port.onSelectionStarted?.(signal);
        if (initial) {
          const openedPanel = () => {
            if (native.layout.panelInfo.getSnapshot().activePanelId !== null)
              current.abort();
          };
          const off = native.layout.panelInfo.subscribe(openedPanel);
          signal.addEventListener('abort', off, { once: true });
          openedPanel();
          if (signal.aborted) return;
        }
        error = undefined;
        const failed = () => {
          if (signal.aborted) return;
          error = '暂时无法打开会话。';
          current.abort();
          const retained = source === 'history' && activeRoot();
          if (retained) {
            const { workspaceId, employeeInstanceId, threadId } =
              retained.target;
            port.onSelectionCommitted?.(
              { workspaceId, employeeInstanceId, threadId },
              true,
            );
          }
          publish();
        };
        function open(target: DEntrySelectionInput) {
          let committing = false;
          const tryOpen = () => {
            if (signal.aborted || committing) return;
            const root = rootFor(target);
            if (!root) return failed();
            // Retaining a native root can synchronously publish the catalog.
            // The same listener must never retain again during that call.
            committing = true;
            try {
              const outcome = commit(root, source);
              if (outcome === 'committed') current.abort();
              else if (outcome === 'unavailable') failed();
            } catch {
              failed();
            } finally {
              committing = false;
            }
          };
          const off = [
            native.workspaces.list.subscribe(tryOpen),
            native.sessions.list.subscribe(tryOpen),
            port.subscribeDirectory(tryOpen),
          ];
          signal.addEventListener(
            'abort',
            () => off.forEach((stop) => stop()),
            {
              once: true,
            },
          );
          tryOpen();
        }
        try {
          const root = rootFor(selection);
          if (!create && root) {
            const outcome = commit(root, source);
            if (outcome !== 'pending') {
              if (outcome === 'committed') current.abort();
              else failed();
              return;
            }
            // Bootstrap already authorized the initial root.
            if (initial) return open(selection);
            // Select on the Host so it republishes this root's catalog entries.
          }
          void port
            .openThread(selection, { create, signal })
            .then((threadId) => {
              if (signal.aborted) return;
              const target = { ...selection, threadId };
              if (
                (selection.threadId && threadId !== selection.threadId) ||
                !rootFor(target)
              )
                return failed();
              open(target);
            })
            .catch(failed);
        } catch {
          failed();
        }
      }

      const offDirectory = port.subscribeDirectory(() => {
        if (selected && !activeRoot()) withdrawCurrent();
        else publish();
      });
      const offMounted = nativeSelection.subscribe(notify);
      const offPanel = native.layout.panelInfo.subscribe(() => {
        if (
          !active.aborted &&
          withdrawn &&
          native.layout.panelInfo.getSnapshot().activePanelId === null
        )
          native.layout.selectPanel(unavailable);
      });
      bindEmployeePluginCarrier(native, {
        signal: active,
        subscribe,
        resolveScope(nativeId) {
          const view = getSelected();
          return view?.root.target.nativeSessionId === nativeId
            ? { scope: view.root.target, signal: view.signal }
            : null;
        },
        readGrant: readEmployeePluginGrant,
      });
      bindEmployeeBrandMedia(native);
      const selection = { getSnapshot: getSelected, subscribe };
      native.provide('allriceEmployeeAccountSelection', selection);
      function openDelegation({
        workspaceId,
        employeeInstanceId,
        threadId,
      }: DEntrySelectionInput & { threadId: string }) {
        const target = { workspaceId, employeeInstanceId, threadId };
        if (port.getDirectory()?.workspace.workspaceId === workspaceId)
          select(target, false);
        else location.assign('/chatflow/4.0?' + new URLSearchParams(target));
      }
      if (port.readDelegation) {
        const seenDelegationThreads = new Set<string>();
        bindEmployeeDelegationCard(
          native,
          port.readDelegation,
          openDelegation,
          active,
          {
            subscribe: port.subscribeDirectory,
            getSnapshot: port.getDirectory,
            canShow(target) {
              const workspace = port.getDirectory()?.workspace;
              if (workspace?.workspaceId !== target.workspaceId) return true;
              if (!employeeChoice(workspace, target.employeeInstanceId))
                return false;
              if (workspace.sessions.some(({ id }) => id === target.threadId)) {
                seenDelegationThreads.add(target.threadId);
                return true;
              }
              return !seenDelegationThreads.has(target.threadId);
            },
          },
        );
      }
      const employeeFor = (id: string) => {
        const workspace = port.getDirectory()?.workspace;
        return workspace ? employeeChoice(workspace, id) : undefined;
      };
      const employeeName = (id: string) =>
        employeeFor(id)?.currentVersion.manifest.name;
      const teamDock = port.antCollab
        ? bindEmployeeAntCollab(native, port.antCollab, {
            subscribe,
            getSnapshot() {
              const root = activeRoot();
              const id = nativeSelection.selected();
              if (!root || !id) return null;
              if (id === root.target.nativeSessionId) return selected;
              const child = native.sessions.binding(id)?.session.getSnapshot()
                .subagent?.address;
              return child?.parentSessionId === root.target.nativeSessionId &&
                child.childSessionId === id
                ? selected
                : null;
            },
          })
        : undefined;
      if (teamDock && port.readDelegationTeam)
        bindEmployeeDelegationTeam(
          native,
          teamDock,
          port.readDelegationTeam,
          (target) => {
            if (getSelected()?.root.target.threadId !== target.threadId)
              openDelegation(target);
          },
          (threadId) =>
            port
              .getDirectory()
              ?.workspace.sessions.some(
                (thread) => thread.id === threadId && thread.teamSession,
              ) ?? false,
        );
      bindEmployeeSidebar(native, {
        ...port.sidebar,
        getSnapshot: () => sidebarSnapshot,
        subscribe,
        ...(port.loginSessionId && {
          vocationalSkillsPanel,
          PluginShortcuts: bindEmployeePluginQuickDock(
            native,
            selection,
            employeeFor,
            teamDock,
          ),
        }),
      });
      if (port.loginSessionId) {
        native.inject(['conversation', 'remote', 'remote.skills'], (ctx) =>
          ctx.effect(() => bindEmployeeVocationalSkills(ctx, port, selection)),
        );
        native.inject(['conversation', 'allriceEmployeePluginCarrier'], (ctx) =>
          ctx.effect(() =>
            bindEmployeeNewSessionGuide(ctx, selection, employeeName, {
              teamTasks: teamDock,
            }),
          ),
        );
        bindEmployeeAccountPanels(native, port, selection);
        bindEmployeeAccountTaskQueue(native, port.loginSessionId, selection);
        bindEmployeeAutomations(native, {
          create: (employee) =>
            select(
              {
                workspaceId: employee.workspaceId,
                employeeInstanceId: employee.id,
              },
              true,
            ),
          open: (employee, threadId) =>
            select(
              {
                workspaceId: employee.workspaceId,
                employeeInstanceId: employee.id,
                threadId,
              },
              false,
            ),
        });
        window.addEventListener(
          'allrice-account-navigate',
          (event) => {
            const result = DEntrySelectionInputSchema.safeParse(
              (event as CustomEvent).detail,
            );
            if (result.success) select(result.data, false);
          },
          { signal: active },
        );
        window.addEventListener(
          'popstate',
          () => {
            const query = new URLSearchParams(location.search);
            const result = DEntrySelectionInputSchema.safeParse(
              Object.fromEntries(query),
            );
            if (
              result.success &&
              query.size === [...new Set(query.keys())].length
            )
              select(result.data, false, 'history');
          },
          { signal: active },
        );
      }
      port.bindWorkspaceContributions?.(native, selection);
      publish();
      // The first catalog may already be loaded. Keep it ahead of the native
      // fallback navigation once the A1 guarded Session becomes visible.
      queueMicrotask(() => {
        if (!request) select(port.initial, false, 'initial');
      });
      const clear = () => {
        offDirectory();
        offMounted();
        offPanel();
        clearSelected?.();
        selected = null;
        publish();
        listeners.clear();
      };
      active.addEventListener('abort', clear, { once: true });
      native.effect(() => () => lifetime.abort());
      if (active.aborted) clear();
    },
  });
}

export function installEmployeeAccountWorkbench(ctx: Context) {
  const { __ALLRICE_ACCOUNT_WORKBENCH__: port } = globalThis as {
    __ALLRICE_ACCOUNT_WORKBENCH__?: EmployeeAccountWorkbenchPort;
  };
  if (!port) return false;
  bindEmployeeAccountWorkbench(ctx, port);
  return true;
}
