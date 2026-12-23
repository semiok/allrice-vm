import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import {
  bindEmployeeDetailPlugins,
  type EmployeePluginSelectionAdmission,
} from './employee-detail-plugins';
import {
  createElement,
  type ComponentProps,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  Button,
  ComposerFrame,
  StatusNotice,
  UserMessageBubble,
  type WorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConversationController } from '@deepseek-ai/dsh-client-ui-conversation/client';
import {
  DEntrySelectionInputSchema,
  accountStartupSelectionSchema,
  type AccountStartupSelection,
  type DEntrySelectionInput,
  type DEntryDelegationTeam,
  type DEntryAccountWorkbenchRoot,
  type AccountTeamAccess,
  type AccountDraftModelCatalog,
  type AccountDraftModelCatalogInput,
  type DEntryDraftModel,
  type DEntryDraftSkill,
} from '@allrice/contracts';
import type { DelegationReader } from './employee-delegation-card';
import {
  employeeChoice,
  employeeChoices,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import {
  AccountThreadDataUnavailable,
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
import { createEmployeeSidebarStatus } from './employee-sidebar-status';
import {
  draftReplayCookie,
  isEmployeeSessionVisible,
} from '../../../apps/web/app/chatflow/employee-navigation';
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots';
import type {
  BrandMediaCalendar,
  BrandMediaOpeningSeed,
} from './employee-brand-media-reads';
import {
  bindEmployeeSessionKeepalive,
  type EmployeeSessionMuxBudget,
} from './employee-session-keepalive';
import { bindEmployeeSessionDisplay } from './employee-session-display';
import { sessionHistoryDenied } from './employee-sidebar-history';
import {
  beginAccountViewTiming,
  markAccountRootTiming,
} from '../../../apps/web/lib/d-entry/account-workbench-timing';
import type { AccountFirstPromptTracker } from '../../../apps/web/lib/d-entry/account-first-prompt';
import {
  draftSkills,
  serializeDraftReferences,
  validateDraftReferences,
} from './employee-draft-references';
import { trackEmployeePluginSelection } from './employee-plugin-carrier-selection';
import { bindEmployeeAccountPanels } from './employee-account-panels';
import {
  PendingNewSession,
  UnavailableSavedSession,
} from './employee-account-navigation-panels';
import {
  bindEmployeeAutomationNavigation,
  bindEmployeeAutomations,
} from './employee-automations';
import {
  getSchedulePresentation,
  getScheduleSnapshot,
  hasAccountScheduleDirectory,
  subscribeScheduleDirectory,
} from '../../../apps/web/lib/d-entry/schedule-directory';
import { bindEmployeeNewSessionGuide } from './employee-new-session-guide';
import {
  EmployeeSessionDraft,
  type EmployeeDraftHandoff,
  type EmployeeDraftHandoffSnapshot,
  type EmployeeDraftHandoffScope,
  EmployeeSessionDraftView,
  FirstPromptComposerGeometry,
  type DraftComposerGeometry,
  waitForDraftSnapshot,
} from './employee-session-draft.js';
import {
  AccountDraftModelPicker,
  authorizedDraftModel,
  sameDraftModel,
  sameDraftRoute,
  type DraftModel,
} from './employee-draft-model-picker';
import { watchGuideIndustry } from './employee-new-session-guide-catalog';
import { bindEmployeeAccountTaskQueue } from './employee-account-task-queue';
import { bindEmployeeMemoryToolViews } from './employee-memory-tool-view';
import { checkEmployeeMemoryReceipt } from '../../../apps/web/lib/memory/employee-memory-client';
import {
  bindEmployeeChildHistory,
  type bindEmployeeDelegationSidebar,
} from './employee-delegation-sidebar';
import {
  bindEmployeeVocationalSkills,
  vocationalSkillsPanel,
} from './employee-vocational-skills';

import {
  createPluginNavigation,
  type WorkbenchThreadOpening,
} from './workbench-features/plugin-navigation';
import {
  createAccountWorkbenchQueries,
  employeeControllerKey,
} from './workbench-features/queries';
import { createWorkbenchFeatureHost } from './workbench-features/scope';
import { mountWorkbenchFeatures } from './workbench-features/registry';

function AccountDraftView(
  props: Omit<
    ComponentProps<typeof EmployeeSessionDraftView>,
    'Frame' | 'ModelPicker' | 'Notice' | 'PendingMessage'
  >,
) {
  return createElement(EmployeeSessionDraftView, {
    ...props,
    Frame: ComposerFrame,
    ModelPicker: AccountDraftModelPicker,
    Notice: StatusNotice,
    PendingMessage: UserMessageBubble,
  });
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceAccountOpening: unknown;
  }
}

export interface EmployeeAccountActiveRoot {
  readonly root: AccountWorkbenchRoot;
  /** The focused view lifetime. Retiring it never cancels the native Run. */
  readonly signal: AbortSignal;
}

export interface EmployeeAccountSelection {
  getSnapshot(): EmployeeAccountActiveRoot | null;
  subscribe(listener: () => void): () => void;
}

export interface EmployeeAccountQueryBinding {
  readonly scope: WorkbenchQueryScope;
  render(children: ReactNode): ReactNode;
}

export interface EmployeeWorkbenchQueryHub {
  readonly document: WorkbenchQueryDocument;
  openDocumentScope(
    moduleId: string,
    moduleRevision?: number,
  ): WorkbenchQueryScope;
  openOrgScope(moduleId: string, moduleRevision?: number): WorkbenchQueryScope;
  openWorkspaceScope(
    workspaceId: string,
    moduleId: string,
    moduleRevision?: number,
  ): WorkbenchQueryScope;
  openEmployeeScope(
    workspaceId: string,
    employeeInstanceId: string,
    moduleId: string,
    moduleRevision?: number,
  ): WorkbenchQueryScope;
  /** Retrieve an already-open employee scope without opening a new one. */
  peekEmployeeScope(
    workspaceId: string,
    employeeInstanceId: string,
    moduleId: string,
  ): WorkbenchQueryScope | undefined;
}

type BlankCreationPhase =
  'empty' | 'draft' | 'sending' | 'accepted' | 'retired';

export interface EmployeeAccountWorkbenchPort {
  readonly principal: AccountWorkbenchPrincipal;
  readonly signal: AbortSignal;
  readonly initial: AccountStartupSelection;
  readonly restoringOpenedThread?: boolean;
  markSessionOpened?(root: AccountWorkbenchRoot): void;
  stopOpeningHistory?(root: AccountWorkbenchRoot): boolean;
  readonly sessionMuxBudget?: EmployeeSessionMuxBudget;
  readonly loginSessionId?: string;
  readonly firstPrompt?: AccountFirstPromptTracker;
  bindDraftHandoff?(
    read: (
      pending?: DEntrySelectionInput,
    ) => EmployeeDraftHandoffSnapshot | undefined,
  ): () => void;
  consumeDraftHandoff?(
    selection: EmployeeDraftHandoffScope,
    signal: AbortSignal,
  ): Promise<EmployeeDraftHandoff | undefined> | undefined;
  readDraftModelCatalog?(
    input: AccountDraftModelCatalogInput,
    signal: AbortSignal,
  ): Promise<AccountDraftModelCatalog | undefined>;
  selectDraftModel?(
    root: AccountWorkbenchRoot,
    model: DraftModel,
    signal: AbortSignal,
  ): Promise<DEntryDraftModel | undefined>;
  prepareDraftPrompt?(
    root: AccountWorkbenchRoot,
    requestId: string,
    model?: DEntryDraftModel,
    skills?: readonly DEntryDraftSkill[],
  ): void;
  subscribeDraftModelCatalog?(listener: () => void): () => void;
  bindScheduleAccess?(
    access: Pick<WorkbenchQueryDocument, 'isDenied' | 'subscribeAccess'>,
  ): () => void;
  bindNativeScheduleGrant?(authority: AbortSignal): void;
  readDraftReceipt?(
    selection: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    signal: AbortSignal,
    threadId?: string,
    retireUnrecorded?: boolean,
    requestId?: string,
  ): Promise<
    | {
        threadId: string;
        requestId: string;
        state: 'checking' | 'accepted' | 'rejected' | 'withdrawn';
      }
    | undefined
  >;
  blankCreationIntent?(
    root: AccountWorkbenchRoot,
  ): Promise<BlankCreationPhase | undefined>;
  protectBlankDraft?(root: AccountWorkbenchRoot, occupied: boolean): void;
  retainBlankView?(
    root: AccountWorkbenchRoot,
    signal: AbortSignal,
    confirmBlank: () => boolean,
  ): void;
  confirmedSidebarTitle?(
    root: AccountWorkbenchRoot,
    directoryTitle: string,
    liveTitle?: string,
  ): string | undefined;
  retireBlankCreation?(root: AccountWorkbenchRoot): void;
  retireSessionAuthority?(root: AccountWorkbenchRoot): void;
  replaceNativeDocument?(target?: DEntrySelectionInput): void;
  readonly accountId?: string;
  /** Retire this document on a successful logout of its exact login session. */
  confirmLogout?(expectedSessionId: string): boolean;
  bindStopBoundary?(
    read: (nativeSessionId: string) => number | null | undefined,
  ): () => void;
  /** Read generation of the currently admitted account document. */
  queryReadAuthority?(): AbortSignal;
  sessionDisplayAuthority?():
    | {
        login: string;
        hostGeneration: string;
        signal: AbortSignal;
      }
    | undefined;
  subscribeQueryReadAuthority?(listener: () => void): () => void;
  brandMediaReadAuthority?(): AbortSignal;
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
    options: {
      readonly create: boolean;
      readonly independent?: boolean;
      readonly draft?: true;
      readonly historicalThreadId?: string;
      readonly reusableBlank?: (root: AccountWorkbenchRoot) => boolean;
      readonly onCreationClaimed?: (threadId: string) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<string>;
  archiveUnavailableThread?(
    selection: DEntrySelectionInput & { threadId: string },
    signal: AbortSignal,
  ): Promise<void>;
  openBrandMedia?(
    selection: DEntrySelectionInput,
    options: {
      calendar: BrandMediaCalendar;
      signal: AbortSignal;
      focused?: true;
    },
  ): Promise<BrandMediaOpeningSeed>;
  readDelegation?: DelegationReader;
  retainTeamHistory?(
    source: DEntryAccountWorkbenchRoot,
    nativeSessionId: string,
    signal: AbortSignal,
  ): void;
  readDelegationTeam?(
    root: DEntryAccountWorkbenchRoot,
    signal: AbortSignal,
  ): Promise<DEntryDelegationTeam>;
  readTeamAccess?(
    root: DEntryAccountWorkbenchRoot,
    signal: AbortSignal,
  ): Promise<AccountTeamAccess>;
  /** Right-panel/settings owners use the current committed grant. */
  bindWorkspaceContributions?(
    ctx: Context,
    selection: EmployeeAccountSelection,
  ): void;
  /** The navigation signal ends on commit or on abandonment. */
  onSelectionStarted?(signal: AbortSignal): void;
  onDraftOpened?(
    selection: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    replace: boolean,
  ): void;
  /** Synchronize a plugin selection or cancellation without writing history. */
  onSelectionFocused?(
    selection: DEntrySelectionInput,
    options?: { retainViewOnTemporaryFailure?: true },
  ): Promise<void> | undefined;
  /** Restore a retained focus and repair only the address seen at plugin entry. */
  onSelectionRestored?(
    selection: DEntrySelectionInput,
    expectedHref: string,
  ): Promise<void> | undefined;
  /** Reconcile the already displayed root without starting a selection. */
  onSelectionRetained?(
    selection: DEntrySelectionInput,
    expectedHref: string,
    previousAuthority?: AbortSignal,
  ): void;
  subscribeFocusFailure?(
    listener: (root: AccountWorkbenchRoot) => void,
  ): () => void;
  isHostSelectionCurrent?(root: AccountWorkbenchRoot['target']): boolean;
  onSelectionCommitted?(
    selection: DEntrySelectionInput,
    replace: boolean,
    options?: { retainViewOnTemporaryFailure?: true },
  ): Promise<void> | undefined;
}

declare global {
  interface Window {
    __ALLRICE_ACCOUNT_WORKBENCH__?: EmployeeAccountWorkbenchPort;
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeeAccountSelection: EmployeeAccountSelection;
    allriceWorkbenchQueries?: EmployeeWorkbenchQueryHub;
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
      'uiSession',
      'uiSession.sessionStatus',
      'conversation',
      'remote',
      'remote.session',
      'remote.models',
      'sidebarRight',
      'sidebarRightTabs',
      'layout',
      'slots',
    ],
    apply(native: Context) {
      const lifetime = new AbortController();
      const active = AbortSignal.any([lifetime.signal, port.signal]);
      if (active.aborted) return;
      const listeners = new Set<() => void>();
      let sidebarSnapshot: EmployeeSidebarSnapshot | null = null;
      let selected: EmployeeAccountActiveRoot | null = null;
      const reauthorize = new Set<string>();
      const revokedBindings = new WeakSet<
        NonNullable<ReturnType<Context['sessions']['binding']>>
      >();
      const watchedRoots = new WeakSet<AccountWorkbenchRoot>();
      type DraftOwner = {
        view: EmployeeSessionDraft;
        stop: AbortController;
        authority: AbortSignal;
        preparation?: AbortController;
        recovery?: Promise<void>;
        retirement?: Promise<void>;
        modelRead?: number;
        modelAccount?: string;
        threadId?: string;
        requestId?: string;
        receivedCreation?: true;
        opening?: AccountWorkbenchRoot;
        revealing?: boolean;
        releasePending?: () => void;
      };
      let draft: DraftOwner | undefined;
      let draftClosingForSelection: DraftOwner | undefined;
      const retainedDrafts = new Map<string, DraftOwner>();
      const draftKey = (owner: DraftOwner) => {
        const { workspaceId, employeeInstanceId } = owner.view.scope;
        return employeeControllerKey(workspaceId, employeeInstanceId);
      };
      const offDraftHandoff = port.bindDraftHandoff?.((pending) => {
        // A main panel can cover a draft without changing its owner.
        let owner = draft;
        if (!owner && pending?.threadId) {
          const retained = retainedDrafts.get(
            employeeControllerKey(
              pending.workspaceId,
              pending.employeeInstanceId,
            ),
          );
          if (retained?.threadId === pending.threadId) owner = retained;
        }
        if (!owner || owner.view.signal.aborted) return;
        const { workspaceId, employeeInstanceId } = owner.view.scope;
        const scope = { workspaceId, employeeInstanceId };
        const {
          text,
          references,
          skills,
          files,
          model,
          busy,
          failure,
          checkingReceipt,
        } = owner.view.snapshot();
        if (!text && !files.length && !model && !owner.threadId)
          return { scope };
        return {
          scope,
          draft: {
            text,
            references,
            skills,
            files,
            model,
            failure,
            operationId: owner.threadId,
            requestId: owner.requestId,
            receivedCreation: owner.receivedCreation,
            ...(owner.requestId &&
              (busy || checkingReceipt) && { checkingReceipt: true }),
          },
        };
      });
      if (offDraftHandoff)
        active.addEventListener('abort', offDraftHandoff, { once: true });
      let draftGeneration = 0;
      let taskQueue:
        ReturnType<typeof bindEmployeeAccountTaskQueue> | undefined;
      const stagingThreads = new Set<string>();
      const firstMessageTitles = new WeakMap<AccountWorkbenchRoot, string>();
      let request:
        | {
            controller: AbortController;
            signal: AbortSignal;
            startupRestore?: true;
            preview?: DEntrySelectionInput;
            creating?: DEntrySelectionInput;
            creatingThreadId?: string;
            creationReceipt?: Promise<string | undefined>;
            localDraft?: DraftOwner;
            draft: string;
            measure: ReturnType<typeof beginAccountViewTiming>;
          }
        | undefined;
      let error: string | undefined;
      let retryView: {
        root: AccountWorkbenchRoot;
        draft?: string;
        resume(draft?: string): void;
      } | null = null;
      let catalogRefresh: Promise<void> | undefined;
      let withdrawn = false;
      let expired: (DEntrySelectionInput & { threadId: string }) | null = null;
      let pendingFallbackPanel: MainPanelId | null = null;
      let guideCatalog:
        ReturnType<typeof bindEmployeeNewSessionGuide> | undefined;
      const guideCatalogListeners = new Set<() => void>();
      const subscribeGuideCatalog = (listener: () => void) => {
        guideCatalogListeners.add(listener);
        return () => guideCatalogListeners.delete(listener);
      };
      const readGuideCatalog = () => guideCatalog;
      const notifyGuideCatalog = () =>
        guideCatalogListeners.forEach((listener) => listener());
      let clearSelected: (() => void) | undefined;
      let committingSelection = false;
      let selectionOrder = 0;
      const rootFor = (selection: DEntrySelectionInput) =>
        findAccountWorkbenchRoot(
          port.principal,
          port.getDirectory(),
          selection,
        );
      const nativeSelection = trackEmployeePluginSelection(native);
      const observedDrafts = new WeakMap<AccountWorkbenchRoot, boolean>();
      type ScheduleSource = HostObservable<{
        settled: boolean;
        status: 'loading' | 'ready' | 'error';
        readRequest: number;
        records: readonly {
          status: string;
          target:
            | { kind: 'new' }
            | {
                kind: 'session' | 'new_once';
                sessionId: string;
              };
        }[];
      }>;
      let scheduleSource: ScheduleSource | undefined;
      let retrySchedule: ((since: number) => Promise<void>) | undefined;
      let hadAuthorizedSchedule = false;
      let scheduleReady = !hasAccountScheduleDirectory();
      let sidebarScheduleKnown = scheduleReady;
      let scheduled = new Set<string>();
      const sidebarStatus = createEmployeeSidebarStatus(
        {
          list: native.sessions.list,
          activity: native.uiSession.sessionStatus,
        },
        port.principal,
        port.getDirectory,
        port.firstPrompt,
        () => (active.aborted ? Promise.resolve() : native.sessions.refresh()),
        (root) =>
          !sidebarScheduleKnown ||
          scheduled.has(root.target.nativeSessionId) ||
          observedDrafts.get(root),
        port.confirmedSidebarTitle,
        (root) => {
          const original = firstMessageTitles.get(root);
          const current = port.firstPrompt?.read(root);
          if (original === undefined || current?.phase === 'rejected') return;
          return current ? firstMessageTitle(current.text) : original;
        },
      );
      const keepalive = bindEmployeeSessionKeepalive(
        native,
        port,
        active,
        (root, binding, signal) =>
          sidebarStatus.observeOutcome(root, binding, signal, publish),
      );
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

      const {
        queryDocument,
        queryHub,
        queries,
        effectiveReadAuthority,
        employeeLifetimeSignal,
        combinedLifetimeAuthority,
        reconcileDirectoryQueryScopes,
        watchFileChanges,
        dispose: closeQueries,
      } = createAccountWorkbenchQueries(port, active, getSelected);
      function cancelStartupRestore() {
        if (request?.startupRestore) request.controller.abort();
      }
      const automations = port.bindScheduleAccess
        ? bindEmployeeAutomationNavigation(native, active, {
            current() {
              const workspace = port.getDirectory()?.workspace;
              if (
                workspace?.organizationId === port.principal.organizationId &&
                workspace.viewerId === port.principal.personId &&
                !queryDocument.isDenied({ workspaceId: workspace.workspaceId })
              )
                return {
                  workspaceId: workspace.workspaceId,
                  accountId: port.accountId,
                };
            },
            subscribe(listener) {
              const offDirectory = port.subscribeDirectory(listener);
              const offAccess = queryDocument.subscribeAccess(listener);
              return () => {
                offDirectory();
                offAccess();
              };
            },
            cancelStartupRestore,
            bindGrant(authority) {
              port.bindNativeScheduleGrant?.(authority);
              queueMicrotask(syncScheduleSource);
            },
          })
        : undefined;
      const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      function notify() {
        if (!committingSelection || active.aborted)
          listeners.forEach((listener) => listener());
      }

      function publish() {
        if (
          document.documentElement.hasAttribute(
            'data-allrice-opening-initial-thread',
          )
        ) {
          const view = getSelected();
          const root = view?.root;
          const binding =
            root &&
            native.sessions.binding(
              root.target.nativeSessionId as SessionReference['sessionId'],
            );
          const promptAuthority = root && port.firstPrompt?.readAuthority(root);
          if (
            root &&
            binding?.session.getSnapshot().openState === 'open' &&
            native.uiSession.adapter.current.getSnapshot().key ===
              root.target.nativeSessionId &&
            port.isHostSelectionCurrent?.(root.target) !== false &&
            (!port.firstPrompt || (promptAuthority && !promptAuthority.aborted))
          )
            document.documentElement.removeAttribute(
              'data-allrice-opening-initial-thread',
            );
        }
        const workspace = port.getDirectory()?.workspace;
        const sidebar = sidebarStatus.getSnapshot();
        const { nativeSessionIds } = sidebar;
        const sessions = sidebar.sessions.filter(
          (row) => !row.awaitingFirstPrompt && !stagingThreads.has(row.id),
        );
        const creating =
          request?.signal.aborted || request?.localDraft
            ? undefined
            : request?.creating;
        const creatingThreadId = creating && request?.creatingThreadId;
        const activeId = draft
          ? ''
          : creating
            ? (sessions.find(({ id }) => id === creatingThreadId)?.id ?? '')
            : expired?.threadId || getSelected()?.root.target.threadId || '';
        sidebarSnapshot =
          active.aborted ||
          !workspace ||
          workspace.organizationId !== port.principal.organizationId ||
          workspace.viewerId !== port.principal.personId
            ? null
            : {
                settingsOpen: false,
                error,
                nativeSessionIds,
                tree: {
                  workspace,
                  sessions,
                  activeId,
                  draftEmployeeInstanceId: draft?.view.scope.employeeInstanceId,
                  pendingEmployeeAssignmentId: creating?.employeeInstanceId,
                  ...(creatingThreadId && {
                    pendingThreadId: creatingThreadId,
                  }),
                  onSelectSession(threadId, keepMobileSidebarOpen) {
                    automations?.cancel();
                    if (threadId === creatingThreadId)
                      return Promise.resolve(false);
                    const thread = sessions.find(
                      (thread) => thread.id === threadId,
                    );
                    if (thread)
                      return choose(
                        sessionEmployeeKey(thread),
                        threadId,
                        false,
                        keepMobileSidebarOpen,
                      )?.then(Boolean);
                  },
                  onEmployeeNavigate(employeeInstanceId) {
                    automations?.cancel();
                    const candidates = sessions.filter(
                      (thread) =>
                        sessionEmployeeKey(thread) === employeeInstanceId &&
                        isEmployeeSessionVisible(thread, activeId),
                    );
                    const thread =
                      candidates.find(
                        ({ id }) => id === selected?.root.target.threadId,
                      ) ?? candidates[0];
                    if (thread) choose(employeeInstanceId, thread.id, false);
                  },
                  onNewSession(employeeInstanceId) {
                    automations?.cancel();
                    startDraft(employeeInstanceId);
                  },
                },
              };
        notify();

        function choose(
          employeeInstanceId: string,
          threadId: string | undefined,
          create: boolean,
          keepMobileSidebarOpen?: () => boolean,
        ) {
          if (!workspace || port.getDirectory()?.workspace !== workspace)
            return;
          if (!employeeChoice(workspace, employeeInstanceId)) return;
          return select(
            {
              workspaceId: workspace.workspaceId,
              employeeInstanceId,
              threadId,
            },
            create,
            'user',
            undefined,
            { keepMobileSidebarOpen },
          );
        }
      }

      const unavailable = 'allrice-account-thread-unavailable' as MainPanelId;
      const pendingWelcome = 'allrice-new-session-pending' as MainPanelId;
      const draftPanel = 'allrice-new-session-draft' as MainPanelId;
      const retryPanel = 'allrice-session-history-retry' as MainPanelId;
      function reconcileDraft(owner: DraftOwner, retireUnrecorded = false) {
        if (!owner.view.snapshot().checkingReceipt || owner.view.signal.aborted)
          return;
        const root = owner.opening;
        const tracker = port.firstPrompt;
        if (root && !root.signal.aborted && tracker) {
          if (tracker.readAuthority(root).aborted) return;
          if (
            tracker.read(root)?.requestId === owner.requestId &&
            owner.requestId
          )
            return tracker.reconcile(root, owner.view.signal, retireUnrecorded);
        }
        return recoverDraftReceipt(owner, retireUnrecorded);
      }
      const draftWorkspace = () => port.getDirectory()?.workspace;
      function DraftPanel() {
        const owner = useSyncExternalStore(subscribe, () => draft);
        const binding = useSyncExternalStore(
          subscribeGuideCatalog,
          readGuideCatalog,
        );
        useEffect(() => {
          if (owner) void reconcileDraft(owner);
        }, [owner]);
        if (!owner || owner.view.signal.aborted) return null;
        return createElement(AccountDraftView, {
          key: owner.view.key,
          draft: owner.view,
          workspace: draftWorkspace,
          renderGuide: (input) => binding?.renderDraft(input),
          send: (geometry) => void sendDraft(owner, geometry),
          checkReceipt: () => reconcileDraft(owner),
          retireUnrecorded: () => reconcileDraft(owner, true),
        });
      }
      native.slots.inject('main', () =>
        native.slots.register({ name: 'main', key: draftPanel }, DraftPanel),
      );
      let coverDraft:
        | ((owner: DraftOwner, root: AccountWorkbenchRoot) => () => void)
        | undefined;
      native.slots.inject('conversation.composer', () => {
        coverDraft = (owner, root) =>
          native.slots.register(
            {
              name: 'conversation.composer',
              priority: -200,
              select: ({ sessionId }) =>
                sessionId === root.target.nativeSessionId ? {} : null,
            },
            () =>
              createElement(AccountDraftView, {
                draft: owner.view,
                workspace: draftWorkspace,
                renderGuide: () => null,
                send: () => {},
                checkReceipt: () => reconcileDraft(owner),
                retireUnrecorded: () => reconcileDraft(owner, true),
                overlay: true,
              }),
          );
        return () => {
          coverDraft = undefined;
        };
      });

      let retainComposerGeometry:
        | ((
            sessionId: string,
            geometry: DraftComposerGeometry,
            signal: AbortSignal,
          ) => void)
        | undefined;
      const composerOverlay = 'conversation.input.overlay';
      native.slots.inject(composerOverlay, () => {
        let dispose: (() => void) | undefined;
        retainComposerGeometry = (sessionId, geometry, signal) => {
          dispose?.();
          if (signal.aborted) return;
          const release = () => {
            if (dispose === release) dispose = undefined;
            signal.removeEventListener('abort', release);
            unregister();
          };
          const unregister = native.slots.register(
            {
              name: composerOverlay,
              id: 'allrice-first-prompt-composer-height',
            },
            () =>
              createElement(FirstPromptComposerGeometry, {
                sessionId,
                geometry,
                release,
              }),
          );
          signal.addEventListener('abort', release, { once: true });
          dispose = release;
        };
        return () => {
          dispose?.();
          retainComposerGeometry = undefined;
        };
      });

      function closeDraft(owner: DraftOwner) {
        const visible = draft === owner;
        if (visible) draft = undefined;
        if (retainedDrafts.get(draftKey(owner)) === owner)
          retainedDrafts.delete(draftKey(owner));
        if (owner.threadId) stagingThreads.delete(owner.threadId);
        owner.stop.abort();
        owner.releasePending?.();
        owner.releasePending = undefined;
        if (
          visible &&
          !active.aborted &&
          native.layout.panelInfo.getSnapshot().activePanelId === draftPanel
        )
          native.layout.selectPanel(null);
        publish();
      }

      function suspendDraft() {
        const owner = draft;
        if (!owner) return;
        if (retainedDrafts.get(draftKey(owner)) !== owner) {
          closeDraft(owner);
          return;
        }
        // An attempted draft owns its text and files after leaving the panel.
        // Only pre-submission work follows the selected view.
        draft = undefined;
        owner.preparation?.abort();
        if (
          !active.aborted &&
          native.layout.panelInfo.getSnapshot().activePanelId === draftPanel
        )
          native.layout.selectPanel(null);
        publish();
      }

      function startDraft(
        employeeInstanceId: string,
        prompt?: string,
        replace = false,
      ) {
        const workspace = port.getDirectory()?.workspace;
        const { organizationId, personId } = port.principal;
        if (
          !workspace ||
          workspace.organizationId !== organizationId ||
          workspace.viewerId !== personId ||
          active.aborted
        )
          return;
        const { workspaceId } = workspace;
        const employee = employeeChoice(workspace, employeeInstanceId);
        if (!employee) return;
        const key = employeeControllerKey(workspaceId, employeeInstanceId);
        const owner =
          draft && draftKey(draft) === key ? draft : retainedDrafts.get(key);
        if (owner && !owner.view.signal.aborted) {
          const input = owner.view.snapshot();
          if (prompt && !input.busy && !owner.receivedCreation) {
            const text = [input.text, prompt].filter(Boolean).join('\n\n');
            owner.view.patch({ text });
            owner.view.selection = {
              start: text.length,
              end: text.length,
              direction: 'none',
            };
          }
          if (draft !== owner) {
            suspendDraft();
            draft = owner;
            void loadDraftModels(owner);
          }
          if (
            !owner.view.snapshot().busy ||
            !owner.releasePending ||
            getSelected()?.root !== owner.opening
          ) {
            port.onDraftOpened?.(owner.view.scope, replace);
            native.layout.selectPanel(draftPanel);
            owner.view.focus();
          }
          publish();
          void reconcileDraft(owner);
          return owner;
        }
        suspendDraft();
        request?.controller.abort();
        expired = retryView = null;
        error = undefined;
        const stop = new AbortController();
        const authority = combinedLifetimeAuthority(
          employeeLifetimeSignal(workspaceId, employeeInstanceId),
          effectiveReadAuthority(),
        );
        const signal = AbortSignal.any([stop.signal, authority]);
        if (signal.aborted) return;
        const view = new EmployeeSessionDraft(
          ++draftGeneration,
          {
            organizationId,
            personId,
            workspaceId,
            employeeInstanceId,
            loginSessionId: port.loginSessionId,
          },
          employee.currentVersion.manifest.name,
          signal,
        );
        const next: DraftOwner = { view, stop, authority };
        if (prompt) view.patch({ text: prompt });
        draft = next;
        authority.addEventListener('abort', () => closeDraft(next), {
          once: true,
          signal: stop.signal,
        });
        port.onDraftOpened?.(view.scope, replace);
        native.layout.selectPanel(draftPanel);
        publish();
        void loadDraftModels(next);
        const handoff = port.consumeDraftHandoff?.(view.scope, signal);
        if (!handoff) {
          void recoverDraftReceipt(next);
          return next;
        }
        view.patch({ restoring: true });
        void handoff
          .then((saved) => {
            if (!saved || signal.aborted) return;
            next.threadId = saved.operationId;
            next.requestId = saved.requestId;
            next.receivedCreation = saved.receivedCreation;
            const checking = saved.checkingReceipt === true;
            view.patch({
              text: saved.text,
              references: saved.references,
              skills: saved.skills,
              files: saved.files,
              model: saved.model,
              busy: checking,
              checkingReceipt: checking,
              failure:
                saved.failure ??
                (next.threadId && !next.receivedCreation ? 'check' : undefined),
            });
            if (checking || next.threadId)
              retainedDrafts.set(draftKey(next), next);
          })
          .catch(() => {
            // Browser storage failures never turn into a first-prompt dispatch.
          })
          .finally(() => {
            if (signal.aborted) return;
            view.patch({ restoring: false });
            void recoverDraftReceipt(next);
          });
        return next;
      }

      function isVisibleDraft(owner: DraftOwner) {
        const panel = native.layout.panelInfo.getSnapshot().activePanelId;
        return (
          draft === owner &&
          (panel === draftPanel ||
            (panel === null &&
              owner.releasePending !== undefined &&
              owner.opening !== undefined &&
              getSelected()?.root === owner.opening))
        );
      }

      function revealAcceptedDraft(owner: DraftOwner, threadId: string) {
        const visible = isVisibleDraft(owner);
        const { workspaceId, employeeInstanceId } = owner.view.scope;
        const current = getSelected();
        const geometry = owner.view.snapshot().submittedGeometry;
        if (visible && current?.root.target.threadId === threadId && geometry)
          retainComposerGeometry?.(
            current.root.target.nativeSessionId,
            geometry,
            current.signal,
          );
        closeDraft(owner);
        if (!visible || active.aborted) return;
        if (!current || current.root.target.threadId !== threadId) {
          void select(
            { workspaceId, employeeInstanceId, threadId },
            false,
            'history',
          );
          return;
        }
        requestAnimationFrame(() => {
          if (draft || getSelected() !== current || current.signal.aborted)
            return;
          const binding = native.sessions.binding(
            current.root.target
              .nativeSessionId as SessionReference['sessionId'],
          );
          if (binding) native.conversation.input.for(binding.ctx).focus();
        });
      }

      function recoverDraftReceipt(
        owner: DraftOwner,
        retireUnrecorded = false,
      ): Promise<void> | undefined {
        if (
          !port.readDraftReceipt ||
          owner.view.signal.aborted ||
          owner.view.snapshot().restoring
        )
          return;
        if (owner.retirement)
          return retireUnrecorded
            ? owner.retirement
            : owner.retirement.catch(() => {});
        if (owner.recovery && !retireUnrecorded) return owner.recovery;
        const pendingRead = retireUnrecorded ? owner.recovery : undefined;
        const field = retireUnrecorded ? 'retirement' : 'recovery';
        const read = port.readDraftReceipt;
        const { view } = owner;
        owner[field] = (async () => {
          if (pendingRead) await pendingRead;
          if (
            view.signal.aborted ||
            (retireUnrecorded && !view.snapshot().checkingReceipt)
          )
            return;
          return read(
            view.scope,
            view.signal,
            owner.threadId,
            retireUnrecorded,
            owner.requestId,
          );
        })()
          .then((receipt) => {
            if (
              view.signal.aborted ||
              !receipt ||
              (owner.requestId && owner.requestId !== receipt.requestId)
            )
              return;
            owner.requestId = receipt.requestId;
            if (receipt.state === 'withdrawn') {
              const visible = draft === owner;
              closeDraft(owner);
              if (visible) startDraft(view.scope.employeeInstanceId);
              return;
            }
            owner.threadId = receipt.threadId;
            owner.receivedCreation = true;
            if (receipt.state === 'accepted') {
              revealAcceptedDraft(owner, receipt.threadId);
              return;
            }
            const checking = receipt.state === 'checking';
            if (checking) retainedDrafts.set(draftKey(owner), owner);
            view.patch({
              busy: checking,
              checkingReceipt: checking,
              failure: checking ? undefined : 'prepare',
            });
          })
          .catch((error) => {
            if (retireUnrecorded && !view.signal.aborted) throw error;
          })
          .finally(() => {
            owner[field] = undefined;
          });
        return owner[field];
      }

      async function loadDraftModels(owner: DraftOwner, fresh = false) {
        const lookup = port.readDraftModelCatalog;
        const { view } = owner;
        const { workspaceId, employeeInstanceId } = view.scope;
        const workspace = port.getDirectory()?.workspace;
        const version =
          workspace &&
          employeeChoice(workspace, employeeInstanceId)?.currentVersion.id;
        if (!lookup || !version || view.signal.aborted) return;
        const target = {
          workspaceId,
          employeeInstanceId,
          employeeVersionId: version,
        };
        const accountId = port.accountId;
        const changedAccount = owner.modelAccount !== accountId;
        owner.modelAccount = accountId;
        const read = (owner.modelRead ?? 0) + 1;
        owner.modelRead = read;
        const current = () =>
          !view.signal.aborted &&
          owner.modelRead === read &&
          port.accountId === accountId;
        const catalog = queryHub.openEmployeeScope(
          workspaceId,
          employeeInstanceId,
          'draft-model-catalog',
        );
        // Clearing data leaves the in-flight query attached to its old key.
        // Rotate the key so a refresh cannot join a read that may no longer commit.
        if (fresh) catalog.evictResource('models');
        view.patch({
          modelsLoading: true,
          ...(changedAccount && {
            models: [],
            modelsVerified: false,
            currentModel: undefined,
          }),
        });
        try {
          const result = await catalog.fetch({
            resource: 'models',
            params: [port.loginSessionId ?? null, accountId ?? null, version],
            staleTime: 1_500,
            async read(active) {
              const value = await lookup(target, active);
              active.throwIfAborted();
              if (!value) catalog.clearResourceData('models');
              return value ?? { options: [], current: null };
            },
          });
          if (!current()) return;
          const models = result?.options ?? [];
          const saved = view.snapshot().model;
          view.patch({
            models,
            modelsVerified: true,
            currentModel: result?.current ?? undefined,
            ...(saved && {
              model: authorizedDraftModel(saved, models) ?? saved,
            }),
          });
        } catch {
          // A sleeping carrier or a temporary read failure gives no new
          // authorization information. An explicit send rechecks the route.
        } finally {
          if (current()) view.patch({ modelsLoading: false });
        }
      }

      function firstMessageTitle(text: string) {
        const characters = Array.from(text.trim().replace(/\s+/g, ' '));
        return characters.length > 36
          ? characters.slice(0, 36).join('') + '…'
          : characters.join('') || '含附件的消息';
      }

      let draftSkillRemote: Context['remote']['skills'] | undefined;

      async function sendDraft(
        owner: DraftOwner,
        submittedGeometry: DraftComposerGeometry | undefined,
      ) {
        if (owner.recovery) await owner.recovery;
        const { view } = owner;
        const input = view.snapshot();
        const displayText = input.text.trim() ? input.text : '';
        if (
          draft !== owner ||
          view.signal.aborted ||
          input.busy ||
          input.restoring ||
          (!displayText && !input.files.length)
        )
          return;
        const intendedModel =
          input.model && input.modelsVerified
            ? authorizedDraftModel(input.model, input.models)
            : input.model;
        if (input.model && !intendedModel) return;
        let selectedSkills;
        try {
          validateDraftReferences(input);
          selectedSkills = draftSkills(input);
        } catch (error) {
          view.patch({
            validationError: (error as Error).message,
            ...(input.failure === 'prepare' && { failure: undefined }),
          });
          return;
        }
        retainedDrafts.set(draftKey(owner), owner);
        view.patch({
          busy: true,
          validationError: undefined,
          submittedGeometry,
          checkingReceipt: false,
          failure: undefined,
        });
        const conversation = native.get(
          'conversation',
        ) as ConversationController;
        const attempt = new AbortController();
        owner.preparation = new AbortController();
        const preparing = AbortSignal.any([
          view.signal,
          owner.preparation.signal,
        ]);
        let submission:
          ReturnType<ConversationController['sendSession']> | undefined;
        let submittedRoot: AccountWorkbenchRoot | undefined;
        let submittedId: string | undefined;
        let promptSettled: Promise<unknown> | undefined;
        let nativeOwnsAttachments = false;
        let attachments: ReturnType<ConversationController['createDrafts']> =
          [];
        const create = !owner.threadId;
        const replaying = !create && input.failure === 'retry-create';
        try {
          const { workspaceId, employeeInstanceId } = view.scope;
          const marker =
            replaying && owner.threadId && port.accountId
              ? draftReplayCookie(
                  port.accountId,
                  workspaceId,
                  employeeInstanceId,
                  owner.threadId,
                )
              : undefined;
          if (replaying && !marker) throw Error('Draft replay unavailable');
          const cookieScope =
            'Path=/api/v1/d-entry/account/select; SameSite=Strict' +
            (location.protocol === 'https:' ? '; Secure' : '');
          let rootView: EmployeeAccountActiveRoot | null | undefined;
          try {
            if (marker)
              document.cookie = `${marker.name}=${marker.value}; ${cookieScope}; Max-Age=30`;
            rootView = await select(
              { workspaceId, employeeInstanceId, threadId: owner.threadId },
              create,
              'user',
              preparing,
              { localDraft: owner },
            );
          } finally {
            if (marker)
              document.cookie = `${marker.name}=; ${cookieScope}; Max-Age=0`;
          }
          preparing.throwIfAborted();
          if (!rootView || getSelected() !== rootView)
            throw Error('Draft root unavailable');
          const { root } = rootView;
          submittedRoot = root;
          owner.receivedCreation = true;
          const authority = port.firstPrompt?.readAuthority(root);
          const submitting = AbortSignal.any([
            owner.authority,
            root.signal,
            attempt.signal,
            ...(authority ? [authority] : []),
          ]);
          const signal = AbortSignal.any([
            preparing,
            rootView.signal,
            submitting,
          ]);
          signal.throwIfAborted();
          const wireText = displayText
            ? serializeDraftReferences(input, root.target.threadId)
            : '';
          if (selectedSkills.length) {
            const catalog = await draftSkillRemote?.list(
              {
                sessionId: root.target
                  .nativeSessionId as SessionReference['sessionId'],
              },
              signal,
            );
            signal.throwIfAborted();
            if (!catalog?.ok) throw Error('Draft skill catalog unavailable');
            if (
              !selectedSkills.every(({ name }) =>
                catalog.value.skills.some((entry) => entry.name === name),
              )
            ) {
              view.patch({ validationError: '所选技能已不可用，请重新选择。' });
              throw Error('Draft skill unavailable');
            }
          }
          const id = root.target
            .nativeSessionId as SessionReference['sessionId'];
          const binding = native.sessions.binding(id);
          if (
            !binding ||
            !binding.session.getSnapshot().blank ||
            !owner.releasePending
          )
            throw Error('Draft binding unavailable');
          const readySignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(8_000),
          ]);
          const queue = taskQueue;
          if (!queue) throw Error('Draft queue unavailable');
          attachments = conversation.createDrafts(id, input.files, true);
          const files = attachments;
          await Promise.all([
            waitForDraftSnapshot(
              () => (queue.ready(root) ? true : undefined),
              queue.subscribe,
              readySignal,
            ),
            files.length &&
              waitForDraftSnapshot(
                () => {
                  const uploads = conversation.fileUploads.getSnapshot();
                  if (files.some(({ id }) => uploads[id]?.status === 'error'))
                    return false;
                  if (files.every(({ id }) => uploads[id]?.status === 'ready'))
                    return true;
                },
                conversation.fileUploads.subscribe,
                signal,
              ).then((ok) => {
                if (!ok) throw Error('Draft attachment upload failed');
              }),
          ]);
          let draftModel: DEntryDraftModel | undefined;
          if (intendedModel) {
            if (port.isHostSelectionCurrent?.(root.target) === false)
              throw Error('Draft model unavailable');
            signal.throwIfAborted();
            try {
              // The root-scoped write rechecks the current provider grant and
              // returns the revision required by admission of the first prompt.
              draftModel = await port.selectDraftModel?.(
                root,
                intendedModel,
                signal,
              );
              if (
                !draftModel ||
                !sameDraftRoute(draftModel, intendedModel) ||
                (intendedModel.reasoningEffort !== undefined &&
                  !sameDraftModel(draftModel, intendedModel))
              )
                throw Error('Draft model unavailable');
              view.patch({
                currentModel: {
                  ...intendedModel,
                  reasoningEffort: draftModel.reasoningEffort,
                },
              });
            } catch (error) {
              if (!signal.aborted) void loadDraftModels(owner, true);
              throw error;
            }
          }
          signal.throwIfAborted();
          authority?.throwIfAborted();
          if (
            getSelected() !== rootView ||
            rootFor(root.target) !== root ||
            port.isHostSelectionCurrent?.(root.target) === false ||
            native.sessions.binding(id) !== binding ||
            !binding.session.getSnapshot().blank
          )
            throw Error('Draft root changed');
          const ids = attachments.map(({ id }) => id);
          const tracker = port.firstPrompt;
          if (tracker?.wasAccepted(root))
            throw Error('Draft root already used');
          type Receipt = 'accepted' | 'rejected' | 'cancelled';
          let receiptArrived!: (result: Receipt) => void;
          let receiptUnavailable!: (reason: unknown) => void;
          const receipt = new Promise<Receipt>((resolve, reject) => {
            receiptArrived = resolve;
            receiptUnavailable = reject;
          });
          queue.observeSubmission(
            submitting,
            (requestId) => {
              submittedId = requestId;
              owner.requestId = requestId;
              port.prepareDraftPrompt?.(
                root,
                requestId,
                draftModel,
                selectedSkills.length ? selectedSkills : undefined,
              );
              firstMessageTitles.set(root, firstMessageTitle(displayText));
              stagingThreads.delete(root.target.threadId);
              publish();
              if (tracker)
                void waitForDraftSnapshot(
                  () => {
                    const result = tracker.draftReceipt(root, requestId);
                    if (result) return result;
                    if (
                      tracker.read(root)?.phase === 'checking' &&
                      !view.snapshot().checkingReceipt
                    )
                      view.patch({ checkingReceipt: true });
                  },
                  tracker.subscribe,
                  submitting,
                ).then(receiptArrived, receiptUnavailable);
            },
            (settled) => {
              promptSettled = settled;
            },
          );
          owner.preparation = undefined;
          // The RPC and its attachment leases can outlive the visible draft.
          // Only evidence for this request decides when to reveal the session.
          submission = conversation.sendSession(
            binding.session,
            wireText,
            ids,
            'queue',
            submitting,
            () => {
              nativeOwnsAttachments = true;
            },
          );
          const onReturned = (accepted: boolean) => {
            if (!submittedId) throw Error('Draft prompt unavailable');
            if (tracker) {
              void tracker.reconcileAfterTransport(root, submittedId);
              return receipt;
            }
            return accepted ? ('accepted' as const) : ('rejected' as const);
          };
          const result = await Promise.race([
            receipt,
            submission.then(
              (outcome) => onReturned(outcome.kind !== 'error'),
              () => onReturned(false),
            ),
          ]);
          if (result !== 'accepted') throw Error('Draft prompt not accepted');
          nativeOwnsAttachments = true;
          revealAcceptedDraft(owner, root.target.threadId);
        } catch {
          if (view.signal.aborted) return;
          if (
            submittedRoot?.signal.aborted ||
            (submittedRoot &&
              port.firstPrompt?.readAuthority(submittedRoot).aborted)
          ) {
            if (
              owner.authority.aborted ||
              !submittedRoot?.signal.aborted ||
              !port.readDraftReceipt
            ) {
              closeDraft(owner);
              return;
            }
            // The selected native root can retire while its A4 request is
            // still executing. Retain the employee's draft and check that
            // exact request under the current login.
            owner.opening = undefined;
            view.patch({
              busy: Boolean(submittedId),
              checkingReceipt: Boolean(submittedId),
              validationError: undefined,
              failure: submittedId ? undefined : 'prepare',
            });
            void recoverDraftReceipt(owner);
            return;
          }
          if (submittedRoot && firstMessageTitles.delete(submittedRoot)) {
            stagingThreads.add(submittedRoot.target.threadId);
            publish();
          }
          view.patch({
            busy: false,
            checkingReceipt: false,
            failure: view.snapshot().validationError
              ? undefined
              : owner.receivedCreation
                ? 'prepare'
                : owner.threadId
                  ? create || replaying
                    ? 'check'
                    : 'retry-create'
                  : 'create',
          });
          if (
            draft === owner &&
            (native.layout.panelInfo.getSnapshot().activePanelId === null ||
              native.layout.panelInfo.getSnapshot().activePanelId ===
                draftPanel)
          ) {
            owner.revealing = true;
            try {
              native.layout.selectPanel(draftPanel);
            } finally {
              owner.revealing = false;
            }
            view.focus();
          }
        } finally {
          owner.preparation = undefined;
          owner.releasePending?.();
          owner.releasePending = undefined;
          const release = () => {
            attempt.abort();
            if (!nativeOwnsAttachments && attachments.length)
              conversation.releaseDraftAttachments(attachments);
          };
          if (submission)
            void submission
              .then(
                () => promptSettled,
                () => promptSettled,
              )
              .then(release, release)
              .catch(() => {});
          else release();
        }
      }

      function RetrySessionPanel() {
        const retry = useSyncExternalStore(subscribe, () => retryView);
        if (!retry || retry.root.signal.aborted)
          return createElement(StatusNotice, null, '当前会话不可用');
        return createElement(
          'div',
          null,
          createElement(
            StatusNotice,
            null,
            error ?? '暂时无法打开会话',
            ' ',
            createElement(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                onClick: () => {
                  if (retryView === retry) retry.resume(retry.draft);
                },
              },
              '重试',
            ),
          ),
        );
      }
      native.slots.inject('main', () =>
        native.slots.register(
          { name: 'main', key: retryPanel },
          RetrySessionPanel,
        ),
      );
      const isPendingPanel = (panel: MainPanelId | null) =>
        panel === pendingWelcome;
      function PendingWelcomePanel() {
        return createElement(PendingNewSession);
      }
      function SavedConversationPanel() {
        const target = useSyncExternalStore(subscribe, () => expired);
        if (!target) return createElement(StatusNotice, null, '当前会话不可用');
        return createElement(UnavailableSavedSession, {
          key: target.threadId,
          archive:
            port.archiveUnavailableThread &&
            (async () => {
              if (expired !== target || active.aborted)
                throw new DOMException('Session unavailable', 'AbortError');
              return port.archiveUnavailableThread!(target, active);
            }),
        });
      }
      native.slots.inject('main', () =>
        native.slots.register(
          { name: 'main', key: unavailable },
          SavedConversationPanel,
        ),
      );
      native.slots.inject('main', () =>
        native.slots.register(
          { name: 'main', key: pendingWelcome },
          PendingWelcomePanel,
        ),
      );
      type NativeId = SessionReference['sessionId'];
      const withdrawnRoots = new Map<NativeId, AccountWorkbenchRoot>();
      const nativeReferences = new Map<NativeId, Set<SessionReference>>();
      function belongsTo(id: NativeId, root: NativeId) {
        const visited = new Set<NativeId>();
        let current: NativeId | undefined = id;
        while (current && !visited.has(current)) {
          if (current === root) return true;
          visited.add(current);
          current = native.sessions.subagentAddress(current)?.parentSessionId;
        }
        return false;
      }

      // Native main and recent views share the same authorization boundary.
      // Keep withdrawn trees closed until the Host confirms a new root grant.
      const sessions = native.sessions;
      const originalRetain = Object.getOwnPropertyDescriptor(
        sessions,
        'retain',
      );
      const retain = sessions.retain;
      function assertRetainAuthority(id: NativeId) {
        for (const root of withdrawnRoots.keys())
          if (belongsTo(id, root))
            throw new DOMException(
              'Session history withdrawn',
              'NotAllowedError',
            );
      }
      const guardedRetain: typeof retain = (target, options) => {
        assertRetainAuthority(
          typeof target === 'string' ? target : target.parentSessionId,
        );
        // Account keepalive owns the background mux budget. RC.4's recent
        // view hold may keep the binding, but does not open another stream.
        const reference = retain.call(
          sessions,
          target,
          options?.source === 'recentViews'
            ? { ...options, connection: false }
            : options,
        );
        const id = reference.sessionId;
        try {
          // Native retain publishes the catalog synchronously. A withdrawal
          // raised by one of those subscribers also closes this reference.
          assertRetainAuthority(id);
        } catch (reason) {
          reference.release();
          throw reason;
        }
        const held = nativeReferences.get(id) ?? new Set<SessionReference>();
        nativeReferences.set(id, held);
        held.add(reference);
        const release = reference.release.bind(reference);
        reference.release = () => {
          held.delete(reference);
          if (!held.size && nativeReferences.get(id) === held)
            nativeReferences.delete(id);
          release();
        };
        return reference;
      };
      Object.defineProperty(sessions, 'retain', {
        configurable: true,
        writable: true,
        value: guardedRetain,
      });
      native.effect(() => () => {
        if (
          Object.getOwnPropertyDescriptor(sessions, 'retain')?.value !==
          guardedRetain
        )
          return;
        if (originalRetain)
          Object.defineProperty(sessions, 'retain', originalRetain);
        else Reflect.deleteProperty(sessions, 'retain');
      });
      function retireNativeTree(id: NativeId, root: AccountWorkbenchRoot) {
        // A background withdrawal also requires a fresh Host selection
        // receipt. A later directory publication alone cannot reopen it.
        reauthorize.add(root.target.threadId);
        withdrawnRoots.set(id, root);
        const retained = new Set([
          ...nativeReferences.keys(),
          ...(Object.keys(sessions.list.getSnapshot().byId) as NativeId[]),
        ]);
        for (const child of retained)
          if (child !== id && belongsTo(child, id)) retireNativeBinding(child);
        retireNativeBinding(id);
      }

      function admitNativeTree(id: NativeId, root: AccountWorkbenchRoot) {
        const withdrawn = withdrawnRoots.get(id);
        if (!withdrawn) return true;
        if (
          withdrawn === root ||
          root.signal.aborted ||
          port.isHostSelectionCurrent?.(root.target) !== true
        )
          return false;
        withdrawnRoots.delete(id);
        return true;
      }

      function retireNativeBinding(id: SessionReference['sessionId']) {
        const binding = native.sessions.binding(id);
        if (!binding || revokedBindings.has(binding)) return;
        revokedBindings.add(binding);
        // Hide the old view and withdraw its Host scope before disposing its
        // RC.4 Session scope. Native tabs may still hold the old reference.
        void Promise.resolve().then(async () => {
          if (active.aborted || native.sessions.binding(id) !== binding) return;
          try {
            // Release the real native references first. The Session Controller
            // detaches the binding before disposing its Cordis context.
            for (const reference of [...(nativeReferences.get(id) ?? [])])
              reference.release();
            if (native.sessions.binding(id) === binding)
              await binding.ctx.fiber.dispose();
          } catch {
            // If Cordis could not retire the generation, recycle the document.
          }
          if (!active.aborted && native.sessions.binding(id) === binding)
            port.replaceNativeDocument?.(getSelected()?.root.target);
        });
      }

      function watchNativeAuthority(
        root: AccountWorkbenchRoot,
        id: SessionReference['sessionId'],
      ) {
        if (watchedRoots.has(root)) return;
        watchedRoots.add(root);
        const info = native.sessions.retainInfo(id);
        const retired = () => {
          if (active.aborted) return;
          const mounted = nativeSelection.selected();
          // A failed navigation may already have hidden this native main
          // view while leaving its scoped authorization intact.
          if (
            !selected &&
            mounted &&
            (mounted === id ||
              native.sessions.subagentAddress(mounted)?.parentSessionId === id)
          )
            withdrawCurrent(true, false, root);
          else retireNativeTree(id, root);
        };
        const done = () => {
          off();
          watchedRoots.delete(root);
          root.signal.removeEventListener('abort', retired);
          active.removeEventListener('abort', done);
        };
        const off = info.subscribe(() => {
          if (!info.getSnapshot().referenceCount) done();
        });
        root.signal.addEventListener('abort', retired, { once: true });
        active.addEventListener('abort', done, { once: true });
        if (root.signal.aborted) retired();
      }

      function withdrawCurrent(
        preservePanel = false,
        releaseKeepalive = true,
        revoked = selected?.root.signal.aborted ? selected.root : undefined,
      ) {
        const withdraw = () => {
          const id = revoked?.target.nativeSessionId as
            SessionReference['sessionId'] | undefined;
          if (revoked && id) {
            keepalive.withdraw(revoked);
            retireNativeTree(id, revoked);
          } else if (releaseKeepalive) keepalive.clear();
          clearSelected?.();
          selected = null;
          withdrawn = true;
          if (revoked) {
            port.firstPrompt?.withdraw(revoked);
            port.retireSessionAuthority?.(revoked);
          }
          publish();
          if (active.aborted) return;
          if (
            !preservePanel ||
            native.layout.panelInfo.getSnapshot().activePanelId === null
          )
            native.layout.selectPanel(unavailable);
          const mounted = nativeSelection.selected();
          if (
            id &&
            mounted &&
            (mounted === id ||
              native.sessions.subagentAddress(mounted)?.parentSessionId === id)
          )
            retireNativeBinding(mounted);
        };

        pluginNavigation.preserveDuringWithdrawal(
          selected?.root.target.employeeInstanceId,
          withdraw,
        );
      }

      function observeFocus(
        root: AccountWorkbenchRoot,
        acknowledgement: Promise<void> | undefined,
      ) {
        const navigation = request?.controller;
        void acknowledgement?.catch((reason: unknown) => {
          if (
            !active.aborted &&
            request?.controller === navigation &&
            activeRoot() === root &&
            !(reason instanceof DOMException && reason.name === 'AbortError')
          )
            withdrawCurrent(true);
        });
      }

      function restoreFocus(target: DEntrySelectionInput, address?: string) {
        return address !== undefined && port.onSelectionRestored
          ? port.onSelectionRestored(target, address)
          : port.onSelectionFocused?.(target);
      }

      function retainAddress(
        target: DEntrySelectionInput,
        address?: string,
        previousAuthority?: AbortSignal,
      ) {
        if (address !== undefined)
          port.onSelectionRetained?.(target, address, previousAuthority);
      }

      type InputState = ReturnType<
        ReturnType<
          Context['conversation']['input']['for']
        >['state']['getSnapshot']
      >;
      function submittingInput(input?: InputState) {
        const phase = input?.phase;
        return (
          phase === 'sending' ||
          phase === 'submitting' ||
          phase === 'adjudicating'
        );
      }

      function occupiedInput(input?: InputState) {
        return Boolean(
          input &&
          (submittingInput(input) ||
            input.draft ||
            input.attachmentIds.length ||
            input.occurrences.length ||
            input.queue.length),
        );
      }

      function watchBlankDraft(
        root: AccountWorkbenchRoot,
        binding: NonNullable<ReturnType<typeof native.sessions.binding>>,
        signal: AbortSignal,
      ) {
        const input = native.conversation.input.for(binding.ctx).state;
        const protect = () => {
          if (signal.aborted) return;
          const dirty = occupiedInput(input.getSnapshot());
          if (dirty !== observedDrafts.get(root)) {
            observedDrafts.set(root, dirty);
            port.protectBlankDraft?.(root, dirty);
            publish();
          }
        };
        const off = input.subscribe(protect);
        signal.addEventListener('abort', off, { once: true });
        protect();
      }

      function reusableBlank(root: AccountWorkbenchRoot) {
        if (
          !scheduleReady ||
          rootFor(root.target) !== root ||
          observedDrafts.get(root) !== false
        )
          return false;
        const binding = native.sessions.binding(
          root.target.nativeSessionId as SessionReference['sessionId'],
        );
        if (binding) {
          const state = binding.session.getSnapshot();
          if (
            !state.blank ||
            state.running ||
            state.awaitingFirstTurn ||
            state.promptAttempted ||
            state.openState !== 'open' ||
            occupiedInput(
              native.conversation.input.for(binding.ctx).state.getSnapshot(),
            )
          )
            return false;
        }
        const catalog = catalogTarget(root);
        return (
          catalog !== 'pending' &&
          catalog !== 'unavailable' &&
          sidebarStatus
            .getSnapshot()
            .sessions.some(
              (row) => row.id === root.target.threadId && row.blank === true,
            )
        );
      }

      function observeNativeOpen(
        root: AccountWorkbenchRoot,
        signal: AbortSignal,
        preparedRestore: boolean,
      ) {
        const id = root.target.nativeSessionId as Parameters<
          typeof native.sessions.binding
        >[0];
        const measure = request?.measure;
        const binding = native.sessions.binding(id);
        if (!binding) return;
        watchNativeAuthority(root, id);
        void port.blankCreationIntent?.(root);
        sidebarStatus.observeOutcome(root, binding, signal, publish);
        watchBlankDraft(root, binding, signal);
        let retried = false;
        let ready = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const update = () => {
          if (
            signal.aborted ||
            getSelected()?.root !== root ||
            binding !== native.sessions.binding(id)
          )
            return;
          const current = binding.session.getSnapshot();
          if (current.removed || sessionHistoryDenied(current.openError)) {
            withdrawCurrent(false, false, root);
            return;
          }
          if (current.openState === 'open' && !ready) {
            keepalive.authorize(root);
            ready = true;
            if (current.blank)
              port.retainBlankView?.(root, signal, () => reusableBlank(root));
            measure?.('native-open');
            markAccountRootTiming(root.signal, 'historyOpen');
            port.markSessionOpened?.(root);
            publish();
          }
          if (current.openState !== 'error' || retried) return;
          // The bounded pre-mount read already owns cold restore retries.
          if (!ready && preparedRestore) return;
          if (!ready) port.retireBlankCreation?.(root);
          retried = true;
          timer = setTimeout(() => {
            if (
              getSelected()?.signal !== signal ||
              request?.signal.aborted === false ||
              binding.session.getSnapshot().openState !== 'error' ||
              port.isHostSelectionCurrent?.(root.target) === false ||
              native.layout.panelInfo.getSnapshot().activePanelId !== null
            )
              return;
            try {
              native.uiWorkspace.openSession(id);
            } catch {
              // A later explicit selection can obtain a fresh generation.
            }
          }, 400);
        };
        const off = binding.session.subscribe(update);
        signal.addEventListener(
          'abort',
          () => {
            off();
            clearTimeout(timer);
            if (!ready) measure?.('cancelled');
          },
          { once: true },
        );
        queueMicrotask(update);
      }

      function catalogTarget(root: AccountWorkbenchRoot) {
        const { nativeSessionId, nativeWorkspaceId } = root.target;
        const workspaces = native.workspaces.list.getSnapshot();
        if (workspaces.archivedSessionIds.some((id) => id === nativeSessionId))
          return 'unavailable';
        if (
          !workspaces.items.some(
            (row) =>
              row.workspaceId === nativeWorkspaceId &&
              row.sessionIds.some((id) => id === nativeSessionId),
          )
        )
          return 'pending';
        return (
          native.sessions.list
            .getSnapshot()
            .ids.find((id) => id === nativeSessionId) ?? 'pending'
        );
      }

      function commit(
        root: AccountWorkbenchRoot,
        id: SessionReference['sessionId'],
        source: 'initial' | 'history' | 'user' | 'plugin' | 'restore',
        current: () => boolean,
        deferNavigation: boolean,
        preparedRestore: boolean,
        authorized?: () => boolean,
        restoreAddress?: string,
        continuation?: {
          navigation: AbortSignal;
          accept(navigation: AbortSignal): void;
        },
        keepMobileSidebarOpen?: () => boolean,
      ) {
        if (
          (source === 'plugin' || source === 'restore') &&
          port.isHostSelectionCurrent?.(root.target) === false
        )
          return 'unavailable';
        const nativeSessionId = id;
        if (authorized && !authorized()) return 'recheck';
        if (!admitNativeTree(id, root)) return 'unavailable';
        const confirmSelection = (
          signal: AbortSignal,
          retainViewOnTemporaryFailure?: true,
        ) => {
          if (!current() || signal.aborted || activeRoot() !== root) return;
          const { workspaceId, employeeInstanceId, threadId } = root.target;
          const target = { workspaceId, employeeInstanceId, threadId };
          const options = retainViewOnTemporaryFailure && {
            retainViewOnTemporaryFailure,
          };
          const acknowledgement =
            source === 'restore'
              ? restoreFocus(target, restoreAddress)
              : source === 'plugin'
                ? port.onSelectionFocused?.(target, options)
                : port.onSelectionCommitted?.(
                    target,
                    source !== 'user',
                    options,
                  );
          observeFocus(root, acknowledgement);
        };
        const previousId = selected?.root.target.nativeSessionId;
        const reveal = (open: () => void) => {
          // rc.2 consumes the current layout signal before notifying its
          // panel subscribers. A subscriber's newer navigation can then
          // supersede the continuation shared with BrandMedia.
          const transfer = () => {
            if (
              current() &&
              activeRoot() === root &&
              native.uiSession.adapter.current.getSnapshot().key === id &&
              (!previousId ||
                previousId === id ||
                !native.sessions
                  .retainInfo(previousId as typeof id)
                  .getSnapshot().retainedBy.mainView)
            )
              continuation?.accept(native.layout.beginNavigation());
          };
          continuation?.navigation.addEventListener('abort', transfer, {
            once: true,
          });
          try {
            const reopenSidebar = keepMobileSidebarOpen?.();
            open();
            // The layout closes the drawer on reveal. Honor an intervening
            // open gesture while the admitted selection was still pending.
            if (
              reopenSidebar &&
              current() &&
              activeRoot() === root &&
              native.layout.panelInfo.getSnapshot().activePanelId === null
            )
              native.layout.toggleSidebar();
          } finally {
            continuation?.navigation.removeEventListener('abort', transfer);
          }
        };
        if (
          selected?.root.signal === root.signal &&
          selected.root.target.nativeSessionId === nativeSessionId &&
          !selected.signal.aborted &&
          nativeSelection.selected() === id
        ) {
          if (continuation) confirmSelection(selected.signal, true);
          const binding = native.sessions.binding(id);
          reveal(() => {
            if (!binding || binding.session.getSnapshot().openState === 'error')
              native.uiWorkspace.openSession(id);
            else native.layout.selectPanel(null);
          });
          // A cancelled navigation may already have changed the Host selection.
          if (!continuation) confirmSelection(selected.signal, true);
          return 'committed';
        }
        const previous = { selected, clearSelected, withdrawn };
        const draft = request?.draft;
        const controller = new AbortController();
        const signal = AbortSignal.any([
          active,
          root.signal,
          controller.signal,
        ]);
        const cleared = () => {
          if (selected?.root !== root || selected.signal !== signal) return;
          withdrawCurrent(true);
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
            if (deferNavigation) native.layout.beginNavigation();
            keepalive.beginHandoff(root, previous.selected?.root);
            {
              // Release the previous team's retain before rc.2 reuses this
              // Session for the primary workspace.
              if (previous.selected)
                teamNavigation?.releaseForMain(
                  previous.selected,
                  nativeSessionId,
                );
              // Native panel subscribers can open a different plugin during
              // reveal. The admitted browser root is already current then.
              if (continuation) confirmSelection(signal);
              reveal(() => {
                continuation?.navigation.throwIfAborted();
                if (!current() || activeRoot() !== root)
                  throw new DOMException('Session unavailable', 'AbortError');
                native.uiWorkspace.openSession(id);
                const binding = native.sessions.binding(id);
                if (draft && binding && current() && activeRoot() === root)
                  native.conversation.input.requestDraftInitialization(
                    binding,
                    { prompt: draft },
                  );
              });
            }
          } catch (reason) {
            clearNext();
            if (selected?.signal === signal) {
              ({ selected, clearSelected, withdrawn } = previous);
            } else if (selected !== previous.selected)
              previous.clearSelected?.();
            throw reason;
          }
          try {
            if (!continuation) confirmSelection(signal);
          } finally {
            previous.clearSelected?.();
          }
        } finally {
          keepalive.finishHandoff(root, previous.selected?.root);
          committingSelection = false;
        }
        publish();
        observeNativeOpen(root, signal, preparedRestore);
        return 'committed';
      }

      function select(
        selection: DEntrySelectionInput,
        create: boolean,
        source: 'initial' | 'history' | 'user' | 'plugin' | 'restore' = 'user',
        caller?: AbortSignal,
        options: {
          admission?: EmployeePluginSelectionAdmission;
          expectedRoot?: AccountWorkbenchRoot;
          restoreAddress?: string;
          draft?: string;
          created?: boolean;
          localDraft?: DraftOwner;
          blank?: { phase: BlankCreationPhase | undefined };
          opening?: WorkbenchThreadOpening;
          keepMobileSidebarOpen?: () => boolean;
        } = {},
      ): Promise<EmployeeAccountActiveRoot | null> | undefined {
        if (active.aborted || caller?.aborted) return;
        const localDraft = options.localDraft;
        if (localDraft && draft !== localDraft) return;
        if (!localDraft && draft) {
          const closing = draft;
          draftClosingForSelection = closing;
          // Closing the draft publishes synchronously. Keep its retained root
          // out of Team until the selection has installed its read fence.
          queueMicrotask(() => {
            if (draftClosingForSelection !== closing) return;
            draftClosingForSelection = undefined;
            notify();
          });
          suspendDraft();
        }
        if (
          create &&
          !options.draft &&
          request?.creating?.workspaceId === selection.workspaceId &&
          request.creating.employeeInstanceId ===
            selection.employeeInstanceId &&
          !request.signal.aborted
        )
          return;
        const independent = Boolean(options.draft || localDraft);
        let historicalThreadId: string | undefined;
        if (create && source === 'user' && !independent) {
          const view = getSelected();
          const root = view?.root;
          const prompt = root && port.firstPrompt?.read(root);
          if (
            root &&
            root.target.workspaceId === selection.workspaceId &&
            root.target.employeeInstanceId === selection.employeeInstanceId
          ) {
            const id = root.target
              .nativeSessionId as SessionReference['sessionId'];
            const readInput = () => {
              const binding = native.sessions.binding(id);
              return (
                binding &&
                native.conversation.input.for(binding.ctx).state.getSnapshot()
              );
            };
            const input = readInput();
            const session = native.sessions.binding(id)?.session.getSnapshot();
            const task = port
              .getDirectory()
              ?.workspace.sessions.find(
                ({ id }) => id === root.target.threadId,
              )?.nativeTask;
            if (
              prompt ||
              port.firstPrompt?.wasAccepted(root) ||
              task ||
              session?.running ||
              session?.awaitingFirstTurn ||
              session?.openState === 'error' ||
              (session?.openState === 'open' && !session.blank) ||
              submittingInput(input) ||
              options.blank?.phase === 'sending' ||
              options.blank?.phase === 'accepted' ||
              options.blank?.phase === 'retired'
            )
              historicalThreadId = root.target.threadId;
            const reusable =
              !historicalThreadId &&
              session?.openState === 'open' &&
              session.blank &&
              port.isHostSelectionCurrent?.(root.target) !== false &&
              !occupiedInput(input);
            if (
              port.blankCreationIntent &&
              !options.blank &&
              !historicalThreadId
            ) {
              const order = selectionOrder;
              const panel = native.layout.panelInfo.getSnapshot().activePanelId;
              const navigation = native.layout.beginNavigation();
              return port.blankCreationIntent(root).then((phase) => {
                const latest = getSelected();
                if (
                  order !== selectionOrder ||
                  navigation.aborted ||
                  latest?.root !== root ||
                  native.layout.panelInfo.getSnapshot().activePanelId !== panel
                )
                  return null;
                // Input that arrived while checking the prior click owns this view.
                if (
                  reusable &&
                  native.sessions.binding(id)?.session.getSnapshot().blank &&
                  occupiedInput(readInput())
                )
                  return latest;
                return (
                  select(selection, create, source, caller, {
                    ...options,
                    blank: { phase },
                  }) ?? null
                );
              });
            }
            if (
              reusable &&
              options.blank?.phase !== 'draft' &&
              native.layout.panelInfo.getSnapshot().activePanelId === null
            )
              return Promise.resolve(view);
          }
        }
        const {
          admission,
          expectedRoot,
          restoreAddress,
          opening: featureOpening,
        } = options;
        const initial = source === 'initial';
        const openingInitial =
          initial && !create ? rootFor(selection) : undefined;
        const awaitingFirstPrompt = () =>
          port
            .getDirectory()
            ?.workspace.sessions.some(
              (row) => row.id === selection.threadId && row.awaitingFirstPrompt,
            );
        const startupRoot =
          openingInitial &&
          !port.firstPrompt?.read(openingInitial) &&
          !awaitingFirstPrompt()
            ? openingInitial
            : undefined;
        if (startupRoot && pluginNavigation.hasPreflight()) return;
        const preparingNew = create || options.created === true || !!localDraft;
        const order = ++selectionOrder;
        const replacedPreview = request?.preview && !request.signal.aborted;
        request?.controller.abort();
        if (order !== selectionOrder || active.aborted || caller?.aborted)
          return;
        expired = null;
        retryView = null;
        const preview =
          !preparingNew &&
          (source === 'user' || source === 'history') &&
          selection.threadId
            ? selection
            : undefined;
        const panel =
          preparingNew && source === 'user' && !localDraft
            ? pendingWelcome
            : null;
        const shown = native.layout.panelInfo.getSnapshot().activePanelId;
        if (panel) {
          if (!isPendingPanel(shown)) pendingFallbackPanel = shown;
          if (panel !== shown) native.layout.selectPanel(panel);
        } else if (isPendingPanel(shown))
          native.layout.selectPanel(pendingFallbackPanel);
        const current = new AbortController();
        // The shared native catalog becomes ready on the first draft
        // selection. Its automatic restore must yield to the admitted root.
        const deferNavigation =
          initial ||
          ('mode' in port.initial &&
            !selected &&
            (source === 'user' || source === 'history'));
        const navigation = deferNavigation
          ? undefined
          : native.layout.beginNavigation();
        const signal = AbortSignal.any([
          active,
          current.signal,
          ...(caller ? [caller] : []),
          ...(navigation ? [navigation] : []),
        ]);
        if (order !== selectionOrder || signal.aborted) return;
        let finish!: (view: EmployeeAccountActiveRoot | null) => void;
        const completion = new Promise<EmployeeAccountActiveRoot | null>(
          (resolve) => {
            finish = resolve;
          },
        );
        let resolveCreation: ((threadId?: string) => void) | undefined;
        const creationReceipt = create
          ? new Promise<string | undefined>((resolve) => {
              resolveCreation = resolve;
            })
          : undefined;
        request = {
          controller: current,
          signal,
          ...(startupRoot && { startupRestore: true }),
          draft: options.draft ?? '',
          localDraft,
          measure: beginAccountViewTiming(
            create ? 'create' : initial ? 'initial' : 'switch',
          ),
          ...(preview && { preview }),
          ...(preparingNew && {
            creating: selection,
            creationReceipt,
          }),
        };
        let committing = false;
        let rechecking = false;
        let refreshed = false;
        const authorized =
          admission && (() => refreshed && admission.current());
        const retained =
          admission || source === 'restore' ? activeRoot() : null;
        const retainedAuthority = featureOpening?.authority;
        let dispatched = false;
        let openingSeed: BrandMediaOpeningSeed | undefined;
        const currentIntent = () =>
          order === selectionOrder &&
          request?.controller === current &&
          !active.aborted &&
          !caller?.aborted;
        const currentStartup = (root: AccountWorkbenchRoot) =>
          root === startupRoot &&
          !signal.aborted &&
          currentIntent() &&
          rootFor(root.target) === root &&
          port.isHostSelectionCurrent?.(root.target) === true &&
          !port.firstPrompt?.read(root) &&
          !awaitingFirstPrompt();
        const recheckMissingStartup = (root: AccountWorkbenchRoot) => {
          if (!currentStartup(root) || !port.replaceNativeDocument)
            return false;
          // The document endpoint checks the exact thread before handing off
          // to the entry's independently authorized draft fallback.
          port.replaceNativeDocument(root.target);
          return true;
        };
        const cancel = () => {
          resolveCreation?.();
          if (committing) return;
          finish(null);
          if (
            !active.aborted &&
            order === selectionOrder &&
            request?.controller === current &&
            (request.preview || request.creating)
          ) {
            publish();
            queueMicrotask(() => {
              if (
                !active.aborted &&
                order === selectionOrder &&
                request?.controller === current &&
                isPendingPanel(
                  native.layout.panelInfo.getSnapshot().activePanelId,
                )
              )
                native.layout.selectPanel(pendingFallbackPanel);
            });
          }
          if (!dispatched || !retained) return;
          dispatched = false;
          // The Host may have acknowledged the target in its own scope.
          // Restore the retained root only if a newer navigation hasn't won.
          const stillRetained = () =>
            !active.aborted &&
            request?.controller === current &&
            activeRoot() === retained;
          queueMicrotask(() => {
            if (!stillRetained()) return;
            if (
              retainedAuthority?.aborted ||
              (source === 'restore' && restoreAddress !== undefined)
            ) {
              retainAddress(
                retained.target,
                restoreAddress,
                retainedAuthority ?? caller,
              );
              return;
            }
            observeFocus(
              retained,
              restoreFocus(retained.target, restoreAddress),
            );
          });
        };
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
        let preparation:
          | {
              root: AccountWorkbenchRoot;
              opened: boolean;
              navigation?: AbortSignal;
            }
          | undefined;
        let catalogTimer: ReturnType<typeof setTimeout> | undefined;
        let stopCatalogWait: (() => void) | undefined;
        let admittedRoot: AccountWorkbenchRoot | undefined;
        let resumeOpen: (() => void) | undefined;

        async function openBeforeMount(
          opening: NonNullable<typeof preparation>,
          id: SessionReference['sessionId'],
        ) {
          const { root } = opening;
          const stop = new AbortController();
          const scope = AbortSignal.any([
            active,
            current.signal,
            root.signal,
            stop.signal,
            ...(caller ? [caller] : []),
          ]);
          const abandon = () => {
            if (!committing) stop.abort();
          };
          navigation?.addEventListener('abort', abandon, {
            once: true,
            signal: scope,
          });
          const superseded = () => {
            if (!committing) current.abort();
          };
          opening.navigation?.addEventListener('abort', superseded, {
            once: true,
            signal: scope,
          });
          if (opening.navigation?.aborted) superseded();
          if (scope.aborted) return;
          for (let attempt = 0; ; attempt++) {
            const deadline = new AbortController();
            const expired = new DOMException(
              'Session preparation timed out',
              'TimeoutError',
            );
            let closing: ReturnType<typeof setTimeout> | undefined;
            let stopped = false;
            const timeout = setTimeout(() => {
              // A stock mainView can own the same rc.2 openPromise. End its
              // pending history stream before asking the controller to reopen.
              stopped =
                currentStartup(root) &&
                port.stopOpeningHistory?.(root) === true;
              if (stopped)
                closing = setTimeout(() => deadline.abort(expired), 250);
              else deadline.abort(expired);
            }, 6000);
            const preparing = AbortSignal.any([scope, deadline.signal]);
            let reference: SessionReference | undefined;
            const release = () => {
              const held = reference;
              reference = undefined;
              held?.release();
            };
            let reason: unknown;
            try {
              const startupState =
                attempt === 0 && currentStartup(root)
                  ? native.sessions.binding(id)?.session.getSnapshot()
                  : undefined;
              if (startupState?.openState === 'error' && startupState.openError)
                throw startupState.openError;
              markAccountRootTiming(root.signal, 'retainStart');
              reference = native.sessions.retain(id, {
                source: 'allriceAccountOpening',
                signal: preparing,
              });
              scope.addEventListener('abort', release, { once: true });
              scope.throwIfAborted();
              // Guide readiness is independent of native history.
              if (attempt === 0 && preparingNew)
                void guideCatalog?.prepare(root, scope)?.catch(() => {});
              const binding = await reference.ready;
              preparing.throwIfAborted();
              const state = binding.session.getSnapshot();
              if (state.removed)
                throw new DOMException(
                  'Session history withdrawn',
                  'NotAllowedError',
                );
              if (
                state.openState !== 'open' ||
                sessionHistoryDenied(state.openError)
              )
                throw state.openError ?? Error('Native history unavailable');
              if (!currentIntent() || rootFor(root.target) !== root) return;
              markAccountRootTiming(root.signal, 'historyOpen');
              opening.opened = true;
              resumeOpen?.();
              return;
            } catch (error) {
              reason = error;
            } finally {
              clearTimeout(timeout);
              clearTimeout(closing);
              if (!opening.opened || scope.aborted) {
                scope.removeEventListener('abort', release);
                release();
              }
            }
            if (scope.aborted) return;
            const stillOpening =
              native.sessions.binding(id)?.session.getSnapshot().openState ===
              'loading';
            if (
              attempt === 0 &&
              currentStartup(root) &&
              !stillOpening &&
              ((stopped &&
                reason &&
                typeof reason === 'object' &&
                'code' in reason &&
                reason.code === 'gateway/unavailable') ||
                (reason instanceof DOMException &&
                  reason.name === 'TimeoutError'))
            )
              continue;
            if (
              reason &&
              typeof reason === 'object' &&
              'code' in reason &&
              reason.code === 'session/not-found' &&
              recheckMissingStartup(root)
            )
              return;
            failed(reason);
            return;
          }
        }

        function tryCommit(root: AccountWorkbenchRoot) {
          if (expectedRoot && root !== expectedRoot) return 'unavailable';
          const { nativeSessionId, nativeWorkspaceId } = root.target;
          const workspaces = native.workspaces.list.getSnapshot();
          if (
            workspaces.archivedSessionIds.some((id) => id === nativeSessionId)
          ) {
            if (!recheckMissingStartup(root)) keepalive.withdraw(root);
            return 'unavailable';
          }
          const member = workspaces.items.some(
            (row) =>
              row.workspaceId === nativeWorkspaceId &&
              row.sessionIds.some((id) => id === nativeSessionId),
          );
          if (member) markAccountRootTiming(root.signal, 'workspaceMemberSeen');
          // The native startup restore waits for both catalogs. Join its
          // binding before a failed follow can leave it to reopen history.
          if (root === startupRoot && (!member || workspaces.phase !== 'ready'))
            return 'pending';
          const id = native.sessions.list
            .getSnapshot()
            .ids.find((id) => id === nativeSessionId);
          if (!id) return 'pending';
          markAccountRootTiming(root.signal, 'nativeSessionSeen');
          const binding = native.sessions.binding(id);
          if (binding && revokedBindings.has(binding)) return 'pending';
          const prepareNow =
            (preparingNew || root === startupRoot) &&
            (!authorized || authorized());
          if (prepareNow) {
            if (port.isHostSelectionCurrent?.(root.target) === false)
              return 'unavailable';
            if (!admitNativeTree(id, root)) return 'unavailable';
            if (!preparation) {
              const deferred = deferNavigation
                ? native.layout.beginNavigation()
                : undefined;
              const opening = {
                root,
                opened: false,
                navigation: root === startupRoot ? deferred : undefined,
              };
              preparation = opening;
              void openBeforeMount(opening, id);
            }
          }
          if (!member) return 'pending';
          stopCatalogWait?.();
          if (prepareNow) {
            if (preparation?.root !== root) return 'unavailable';
            if (!preparation.opened) return 'opening';
          }
          if (localDraft && !localDraft.releasePending) {
            if (
              !coverDraft ||
              native.conversation.blocks.storeFor(id).getSnapshot()
            )
              return 'unavailable';
            localDraft.releasePending = coverDraft(localDraft, root);
          }
          committing = true;
          if (localDraft) localDraft.revealing = true;
          try {
            const outcome = commit(
              root,
              id,
              source,
              currentIntent,
              deferNavigation,
              root === startupRoot,
              authorized,
              restoreAddress,
              navigation && featureOpening
                ? { navigation, accept: featureOpening.continueWith }
                : undefined,
              options.keepMobileSidebarOpen,
            );
            // Consume the grant even if the native catalog went back to pending.
            refreshed = false;
            if (outcome === 'recheck' && admission && !rechecking) {
              rechecking = true;
              void admission
                .refresh(signal, openingSeed)
                .then((allowed) => {
                  rechecking = false;
                  if (signal.aborted) return;
                  if (!allowed) return failed();
                  refreshed = true;
                  open(root, true);
                })
                .catch(failed);
            }
            if (outcome === 'committed') {
              dispatched = false;
              // Opening the native session consumes the layout navigation.
              // A newer selection, closing the caller or revocation still wins.
              const currentView =
                currentIntent() && request?.controller === current
                  ? getSelected()
                  : null;
              if (localDraft && currentView) localDraft.opening = root;
              finish(currentView);
              current.abort();
            }
            return outcome;
          } finally {
            if (localDraft) localDraft.revealing = false;
            committing = false;
            if (signal.aborted) cancel();
          }
        }
        if (!initial) port.onSelectionStarted?.(signal);
        if (deferNavigation) {
          const expectedPanel = initial
            ? null
            : native.layout.panelInfo.getSnapshot().activePanelId;
          const openedPanel = () => {
            if (
              native.layout.panelInfo.getSnapshot().activePanelId !==
              expectedPanel
            )
              current.abort();
          };
          const off = native.layout.panelInfo.subscribe(openedPanel);
          signal.addEventListener('abort', off, { once: true });
          openedPanel();
          if (signal.aborted) return completion;
        }
        if (signal.aborted) return completion;
        error = undefined;
        const previous = activeRoot();
        const previousId = nativeSelection.selected();
        const reselectingUnconfirmed =
          previous?.target.threadId === selection.threadId &&
          previous !== null &&
          port.isHostSelectionCurrent?.(previous.target) === false;
        let releaseComposer = () => {};
        let restoringComposer = false;
        if (
          previousId &&
          previous?.target.nativeSessionId === previousId &&
          (create ||
            reselectingUnconfirmed ||
            previous.target.threadId !== selection.threadId)
        ) {
          const { blocks } = native.conversation;
          const store = blocks.storeFor(previousId);
          const notice = { reason: '正在打开会话…' };
          const block = () => {
            if (!store.getSnapshot()) blocks.set(previousId, notice);
          };
          const off = store.subscribe(block);
          releaseComposer = () => {
            off();
            if (store.getSnapshot() === notice)
              blocks.set(previousId, undefined);
          };
          signal.addEventListener(
            'abort',
            () => {
              if (!restoringComposer) releaseComposer();
            },
            { once: true },
          );
          // Block the gesture before native attachment encoding can detach it
          // from this navigation. The transport still checks the Host root.
          block();
        }
        const failed = (reason?: unknown) => {
          if (signal.aborted || !currentIntent()) return;
          if (reason instanceof DOMException && reason.name === 'AbortError') {
            request?.measure('cancelled');
            current.abort(reason);
            return;
          }
          const root = admittedRoot;
          // A failed receipt can hide a committed create. Keep its operation
          // ID for readback. A failed native open has an admitted exact root.
          const denied = sessionHistoryDenied(reason);
          const recover =
            root &&
            !denied &&
            (preparation?.root === root ||
              (reason instanceof DOMException &&
                reason.name === 'TimeoutError')) &&
            source !== 'plugin' &&
            rootFor(root.target) === root;
          if (!localDraft && !recover && (create || options.created) && root)
            port.retireBlankCreation?.(root);
          if (denied && root) {
            keepalive.withdraw(root);
            if (activeRoot() === root || root === startupRoot) {
              dispatched = false;
              current.abort();
              withdrawCurrent(false, false, root);
              return;
            }
          }
          if (
            !localDraft &&
            reason instanceof AccountThreadDataUnavailable &&
            !create &&
            currentIntent() &&
            selection.threadId === reason.threadId
          ) {
            expired = { ...selection, threadId: reason.threadId };
            dispatched = false;
            current.abort();
            withdrawCurrent(false, false);
            return;
          }
          if (source === 'restore') {
            dispatched = false;
            current.abort();
            withdrawCurrent();
            return;
          }
          if (!localDraft)
            error = denied ? '当前会话不可用' : '暂时无法打开会话';
          if (recover && !localDraft) {
            const created = create || options.created;
            const next = {
              root,
              draft: created ? (request?.draft ?? '') : undefined,
              resume(draft?: string) {
                if (rootFor(root.target) === root)
                  void select(root.target, false, 'user', undefined, {
                    draft,
                    created,
                  });
              },
            };
            retryView = next;
            root.signal.addEventListener(
              'abort',
              () => {
                if (retryView === next) {
                  retryView = null;
                  publish();
                }
              },
              { once: true },
            );
          }
          request?.measure('failed');
          const retained =
            (source === 'history' || (source === 'user' && dispatched)) &&
            currentIntent() &&
            activeRoot();
          restoringComposer = Boolean(retained);
          current.abort();
          if (retained) {
            const { workspaceId, employeeInstanceId, threadId } =
              retained.target;
            const confirmation =
              source === 'history'
                ? port.onSelectionCommitted?.(
                    { workspaceId, employeeInstanceId, threadId },
                    true,
                    { retainViewOnTemporaryFailure: true },
                  )
                : port.onSelectionFocused?.(retained.target, {
                    retainViewOnTemporaryFailure: true,
                  });
            observeFocus(retained, confirmation);
            if (confirmation) {
              const release = () => {
                retained.signal.removeEventListener('abort', release);
                releaseComposer();
              };
              retained.signal.addEventListener('abort', release, {
                once: true,
              });
              void confirmation.then(release, release);
            } else releaseComposer();
          }
          if (recover && !localDraft && currentIntent())
            native.layout.selectPanel(retryPanel);
          publish();
        };
        function waitForCatalog() {
          if (catalogTimer !== undefined || signal.aborted) return;
          let nextRead: ReturnType<typeof setTimeout> | undefined;
          const refresh = () => {
            if (
              catalogTimer === undefined ||
              signal.aborted ||
              !currentIntent()
            )
              return;
            // An earlier catalog refresh can finish without the admitted root.
            // Keep reading while this selection is waiting for both catalogs.
            nextRead = setTimeout(refresh, 800);
            if (catalogRefresh) return;
            catalogRefresh = native.sessions
              .refresh()
              .catch(() => {})
              .finally(() => {
                catalogRefresh = undefined;
              });
          };
          catalogTimer = setTimeout(() => {
            failed(
              new DOMException('Native catalog timed out', 'TimeoutError'),
            );
          }, 6000);
          function stopWait() {
            clearTimeout(nextRead);
            clearTimeout(catalogTimer);
            catalogTimer = undefined;
            stopCatalogWait = undefined;
            signal.removeEventListener('abort', stopWait);
          }
          stopCatalogWait = stopWait;
          signal.addEventListener('abort', stopWait, { once: true });
          queueMicrotask(refresh);
        }
        let unsubscribeOpen: (() => void) | undefined;
        function open(admitted: AccountWorkbenchRoot, checkHost = false) {
          unsubscribeOpen?.();
          admittedRoot = admitted;
          const revoked = () => {
            if (signal.aborted || !currentIntent()) return;
            keepalive.withdraw(admitted);
            if (localDraft)
              return failed(
                new DOMException('Session unavailable', 'NotAllowedError'),
              );
            // A replacement grant invalidates this acknowledgement. The
            // previous authorized view still owns the focus and URL.
            const replacement = rootFor(admitted.target);
            if (replacement && replacement !== admitted) {
              failed();
              return;
            }
            dispatched = false;
            current.abort();
            withdrawCurrent(false, false);
          };
          admitted.signal.addEventListener('abort', revoked, {
            once: true,
            signal,
          });
          if (admitted.signal.aborted) {
            revoked();
            return;
          }
          const tryOpen = () => {
            if (signal.aborted || committing || rechecking) return;
            const root = rootFor(admitted.target);
            if (
              root !== admitted ||
              (checkHost &&
                port.isHostSelectionCurrent?.(root.target) === false)
            )
              return failed();
            // Retaining a native root can synchronously publish the catalog.
            // The same listener must never retain again during that call.
            try {
              const outcome = tryCommit(root);
              if (outcome === 'pending') waitForCatalog();
              else if (outcome === 'unavailable')
                failed(
                  new DOMException('Session unavailable', 'NotAllowedError'),
                );
            } catch (reason) {
              failed(reason);
            }
          };
          resumeOpen = tryOpen;
          const off = [
            native.workspaces.list.subscribe(tryOpen),
            native.sessions.list.subscribe(tryOpen),
            port.subscribeDirectory(tryOpen),
          ];
          const unsubscribe = () => {
            signal.removeEventListener('abort', unsubscribe);
            off.forEach((stop) => stop());
          };
          unsubscribeOpen = unsubscribe;
          signal.addEventListener('abort', unsubscribe, { once: true });
          tryOpen();
        }
        try {
          const root = rootFor(selection);
          // Plugin entry and recovery both need the current Host receipt.
          if (
            !create &&
            !reselectingUnconfirmed &&
            root &&
            (!preparingNew ||
              port.isHostSelectionCurrent?.(root.target) !== false) &&
            !reauthorize.has(root.target.threadId) &&
            source !== 'plugin' &&
            source !== 'restore'
          ) {
            if (root === startupRoot) {
              open(root);
              return completion;
            }
            const outcome = tryCommit(root);
            if (outcome !== 'pending') {
              if (outcome === 'unavailable') failed();
              if (outcome === 'opening') {
                publish();
                open(root);
              }
              return completion;
            }
            // Bootstrap already authorized the initial root.
            if (initial) {
              open(root);
              return completion;
            }
            // Select on the Host so it republishes this root's catalog entries.
          }
          if (request?.preview || request?.creating || replacedPreview)
            publish();
          if (signal.aborted || !currentIntent()) return completion;
          dispatched = true;
          const selectedThread = featureOpening?.open
            ? featureOpening.open(selection, signal)
            : port.openThread(selection, {
                create,
                signal,
                ...(independent && { independent }),
                ...(localDraft && { draft: true as const }),
                ...(historicalThreadId && { historicalThreadId }),
                ...(create && {
                  reusableBlank,
                  onCreationClaimed(threadId) {
                    if (request?.controller !== current || signal.aborted)
                      return;
                    if (localDraft) {
                      localDraft.threadId = threadId;
                      stagingThreads.add(threadId);
                    }
                    request.creatingThreadId = threadId;
                    publish();
                  },
                }),
              });
          void selectedThread
            .then((receipt) => {
              const threadId =
                typeof receipt === 'string' ? receipt : receipt.root.threadId;
              resolveCreation?.(threadId);
              if (signal.aborted) return;
              if (localDraft) {
                if (localDraft.threadId && localDraft.threadId !== threadId)
                  return failed();
                localDraft.threadId = threadId;
                localDraft.receivedCreation = true;
                stagingThreads.add(threadId);
              }
              if (
                create &&
                request?.controller === current &&
                !request.creatingThreadId
              ) {
                request.creatingThreadId = threadId;
                publish();
              }
              const target = { ...selection, threadId };
              const root = rootFor(target);
              if (
                (selection.threadId && threadId !== selection.threadId) ||
                !root
              )
                return failed();
              if (typeof receipt !== 'string') {
                receipt.signal.throwIfAborted();
                if (root.target !== receipt.root) return failed();
                receipt.signal.addEventListener(
                  'abort',
                  () => current.abort(),
                  {
                    once: true,
                    signal,
                  },
                );
                openingSeed = receipt;
                featureOpening?.accept(receipt);
              }
              // Carry the admitted root through waits for both native lists.
              reauthorize.delete(root.target.threadId);
              open(root, true);
            })
            .catch(failed);
        } catch (reason) {
          failed(reason);
        }
        return completion;
      }

      const pluginNavigation = createPluginNavigation({
        native,
        port,
        active,
        getSelected,
        cancelStartupRestore,
        suspendDraft,
        retirePendingPanel() {
          if (
            isPendingPanel(native.layout.panelInfo.getSnapshot().activePanelId)
          )
            native.layout.selectPanel(pendingFallbackPanel);
        },
        selectionOrder: () => selectionOrder,
        navigationPending: () => Boolean(request && !request.signal.aborted),
        requestController: () => request?.controller,
        getSidebar: () => sidebarSnapshot,
        select,
        observeFocus,
        restoreFocus,
        retainAddress,
      });

      const refreshSidebarCatalog = sidebarStatus.refreshOnDirectoryChange(
        () => native.sessions.refresh(),
        active,
      );
      const offDirectory = port.subscribeDirectory(() => {
        reconcileDirectoryQueryScopes();
        const sessions = port.getDirectory()?.workspace.sessions;
        for (const owner of retainedDrafts.values()) {
          if (
            owner.threadId &&
            owner.view.snapshot().checkingReceipt &&
            sessions?.some(
              (row) => row.id === owner.threadId && !row.awaitingFirstPrompt,
            )
          )
            void reconcileDraft(owner);
        }
        refreshSidebarCatalog(
          request?.signal.aborted ? undefined : request?.creationReceipt,
        );
        if (selected && !activeRoot())
          withdrawCurrent(true, false, selected.root);
        else publish();
      });
      const offStatus = sidebarStatus.subscribe(publish);
      let offSchedule: (() => void) | undefined;
      function updateSchedule() {
        const observation = scheduleSource?.getSnapshot();
        const account = hasAccountScheduleDirectory();
        const catalog = getScheduleSnapshot()?.catalog;
        const withdrawn = hadAuthorizedSchedule && !catalog;
        hadAuthorizedSchedule = !!catalog;
        const retry = retrySchedule;
        // A directory change can withdraw the authorized pair without a Host
        // schedule event. Ask the passive native catalog to read it again.
        if (
          account &&
          withdrawn &&
          observation?.status === 'ready' &&
          !getSchedulePresentation().refreshing &&
          retry
        ) {
          queueMicrotask(() => {
            if (
              !active.aborted &&
              automations?.isAuthorized() !== false &&
              retrySchedule === retry &&
              !getScheduleSnapshot()?.catalog
            )
              void retry(observation.readRequest).catch(() => {});
          });
        }
        scheduleReady =
          (!account && !observation) ||
          (observation?.status === 'ready' &&
            observation.settled &&
            (!account || !!catalog));
        // An authorized pair still describes the sidebar during revalidation.
        // Reuse additionally requires the current native read to have settled.
        sidebarScheduleKnown =
          scheduleReady || (observation?.status === 'loading' && !!catalog);
        const records =
          catalog?.records ?? (account ? [] : observation?.records);
        scheduled = new Set(
          records?.flatMap(({ status, target }) =>
            status === 'active' && target.kind !== 'new'
              ? [target.sessionId]
              : [],
          ),
        );
        publish();
      }
      const offScheduleDirectory = subscribeScheduleDirectory(updateSchedule);
      function syncScheduleSource() {
        if (active.aborted) return;
        // The native slot can register before the carrier receives its grant.
        const entry =
          automations?.isAuthorized() === false
            ? undefined
            : native.slots
                .entriesOfSlot('main')
                .find(({ options }) => options.key === 'schedules');
        const props = entry?.inject?.() as
          | {
              readonly hooks: { readonly catalog: ScheduleSource };
              readonly onRetry: (since: number) => Promise<void>;
            }
          | undefined;
        const next = props?.hooks.catalog;
        if (next === scheduleSource && props?.onRetry === retrySchedule) return;
        offSchedule?.();
        scheduleSource = next;
        retrySchedule = props?.onRetry;
        offSchedule = next?.subscribe(updateSchedule);
        updateSchedule();
      }
      const offScheduleSlot = native.on('slots/changed', (name) => {
        if (name === 'main') syncScheduleSource();
      });
      active.addEventListener(
        'abort',
        () => {
          offScheduleSlot();
          offSchedule?.();
          offScheduleDirectory();
        },
        { once: true },
      );
      syncScheduleSource();
      const offPrompt = port.firstPrompt?.subscribe(publish);
      const offDraftModels = port.subscribeDraftModelCatalog?.(() => {
        if (draft) void loadDraftModels(draft, true);
      });
      let mountedSession = nativeSelection.selected();
      const offMounted = nativeSelection.subscribe(() => {
        const next = nativeSelection.selected();
        const changed = next !== mountedSession;
        mountedSession = next;
        if (
          changed &&
          !committingSelection &&
          draft?.opening &&
          next !== draft.opening.target.nativeSessionId
        )
          suspendDraft();
        else notify();
      });
      const offFailedFocus = port.subscribeFocusFailure?.((root) => {
        if (activeRoot() === root) withdrawCurrent(true, false);
      });
      const offPanel = native.layout.panelInfo.subscribe(() => {
        const panel = native.layout.panelInfo.getSnapshot().activePanelId;
        const owner = draft;
        if (
          owner &&
          panel === null &&
          !owner.revealing &&
          !isVisibleDraft(owner)
        ) {
          // A panel's return action selects the chat surface. Explicit thread
          // navigation retires the draft before selecting its native Session.
          queueMicrotask(() => {
            if (
              draft === owner &&
              !owner.view.signal.aborted &&
              !owner.revealing &&
              !isVisibleDraft(owner) &&
              native.layout.panelInfo.getSnapshot().activePanelId === null
            )
              native.layout.selectPanel(draftPanel);
          });
        }
        if (
          !active.aborted &&
          withdrawn &&
          native.layout.panelInfo.getSnapshot().activePanelId === null
        )
          native.layout.selectPanel(unavailable);
      });
      const selection = { getSnapshot: getSelected, subscribe };
      native.provide('allriceEmployeeAccountSelection', selection);
      bindEmployeeSessionDisplay(native, port, selection, (root) => {
        if (getSelected()?.root === root) void select(root.target, false);
      });
      bindEmployeeChildHistory(native, selection);
      native.provide('allriceWorkbenchQueries', queryHub);
      const employeeFor = (id: string) => {
        const workspace = port.getDirectory()?.workspace;
        return workspace ? employeeChoice(workspace, id) : undefined;
      };

      const employeeName = (id: string) =>
        employeeFor(id)?.currentVersion.manifest.name;
      let teamNavigation:
        | Pick<
            ReturnType<typeof bindEmployeeDelegationSidebar>,
            'releaseForMain' | 'canStop'
          >
        | undefined;
      const features = createWorkbenchFeatureHost({
        native,
        port,
        signal: active,
        selection,
        queryDocument,
        draft: () => draft?.view.scope,
      });
      mountWorkbenchFeatures(features, {
        employeePlugins: {
          loginSessionId: port.loginSessionId,
          revealingSession: () => committingSelection,
          queries,
        },
        ...(port.brandMediaReadAuthority && {
          brandMedia: {
            openBrandMedia: port.openBrandMedia,
            brandMediaReadAuthority: port.brandMediaReadAuthority,
            onSelectionStarted: port.onSelectionStarted,
          },
        }),
        team: {
          getDirectory: port.getDirectory,
          principal: port.principal,
          holdDirectoryRoot: port.holdDirectoryRoot,
          isDirectoryRootUncovered: port.isDirectoryRootUncovered,
          subscribeDirectory: port.subscribeDirectory,
          loginSessionId: port.loginSessionId,
          accountId: port.accountId,
          queryReadAuthority: port.queryReadAuthority,
          readDelegation: port.readDelegation,
          retainTeamHistory: port.retainTeamHistory,
          readDelegationTeam: port.readDelegationTeam,
          readTeamAccess: port.readTeamAccess,
          getFocusedRoot: () =>
            !draft && !draftClosingForSelection && activeRoot()
              ? selected
              : null,
          getNativeSessionId: nativeSelection.selected,
          bindNavigation(team) {
            teamNavigation = team;
          },
        },
        queries: { watchFileChanges },
        ...(port.loginSessionId && {
          science: { queryHub, loginSessionId: port.loginSessionId },
        }),
      });
      let prefetchVocationalSkillsRef: (() => void) | undefined;
      bindEmployeeSidebar(native, {
        ...port.sidebar,
        inspectEmployee: features.inspectEmployee,
        getSnapshot: () => sidebarSnapshot,
        subscribe,
        openAutomations: automations?.open,
        cancelAutomationsNavigation: automations?.cancel,
        ...(port.loginSessionId && {
          vocationalSkillsPanel,
          prefetchVocationalSkills: () => prefetchVocationalSkillsRef?.(),
          EmployeePlugins: bindEmployeeDetailPlugins(
            native,
            port.principal,
            port.loginSessionId,
            selection,
            pluginNavigation.selectPluginEmployee,
            active,
            Boolean(port.brandMediaReadAuthority),
            ({ workspaceId, employeeInstanceId }) => {
              const sidebar = sidebarSnapshot?.tree;
              if (
                sidebar?.workspace.workspaceId !== workspaceId ||
                sidebar.sessions.some(
                  (thread) => sessionEmployeeKey(thread) === employeeInstanceId,
                )
              )
                return;
              const owner = startDraft(employeeInstanceId);
              if (!owner) return;
              return {
                signal: owner.view.signal,
                insert(text) {
                  if (
                    draft !== owner ||
                    owner.view.signal.aborted ||
                    owner.view.snapshot().busy ||
                    owner.view.snapshot().restoring ||
                    owner.receivedCreation
                  )
                    return false;
                  startDraft(employeeInstanceId, text);
                  return true;
                },
              };
            },
          ),
        }),
      });
      const loginSessionId = port.loginSessionId;
      if (loginSessionId) {
        native.inject(['conversation', 'remote', 'remote.skills'], (ctx) =>
          ctx.effect(() => {
            const skills = ctx.remote.skills;
            draftSkillRemote = skills;
            const off = bindEmployeeVocationalSkills(ctx, port, selection, {
              onPrefetchReady(prefetch) {
                prefetchVocationalSkillsRef = prefetch;
              },
            });
            return () => {
              if (draftSkillRemote === skills) draftSkillRemote = undefined;
              off();
            };
          }),
        );
        native.inject(['conversation', 'allriceEmployeePluginCarrier'], (ctx) =>
          ctx.effect(() => {
            const binding = bindEmployeeNewSessionGuide(
              ctx,
              selection,
              employeeName,
              {
                loginSessionId,
                catalogScope({ workspaceId, employeeInstanceId }, signal) {
                  const { organizationId, personId } = port.principal;
                  const workspace = port.getDirectory()?.workspace;
                  const version =
                    workspace?.workspaceId === workspaceId &&
                    workspace.organizationId === organizationId &&
                    workspace.viewerId === personId
                      ? employeeChoice(workspace, employeeInstanceId)
                          ?.currentVersion.id
                      : undefined;
                  const authority = effectiveReadAuthority();
                  if (!version || signal.aborted || authority.aborted) return;
                  return {
                    key: JSON.stringify([
                      loginSessionId,
                      organizationId,
                      personId,
                      port.accountId,
                      workspaceId,
                      employeeInstanceId,
                      version,
                    ]),
                    signal: combinedLifetimeAuthority(
                      employeeLifetimeSignal(workspaceId, employeeInstanceId),
                      authority,
                    ),
                  };
                },
                ...(port.brandMediaReadAuthority && {
                  brandEmployees: {
                    getIds(scope) {
                      const workspace = port.getDirectory()?.workspace;
                      if (
                        workspace?.workspaceId !== scope.workspaceId ||
                        workspace.organizationId !== scope.organizationId ||
                        workspace.viewerId !== scope.personId
                      )
                        return [];
                      return employeeChoices(workspace).flatMap(
                        ({ instanceId }) => (instanceId ? [instanceId] : []),
                      );
                    },
                    subscribe: (listener) => port.subscribeDirectory(listener),
                  },
                }),
                watchIndustry(scope, signal, publish, visibility) {
                  watchGuideIndustry(
                    { ...scope, loginSessionId },
                    signal,
                    publish,
                    visibility,
                  );
                },
              },
            );
            guideCatalog = binding;
            notifyGuideCatalog();
            return () => {
              if (guideCatalog === binding) {
                guideCatalog = undefined;
                notifyGuideCatalog();
              }
              binding.dispose();
            };
          }),
        );
        bindEmployeeAccountPanels(native, port, selection);
        bindEmployeeMemoryToolViews(
          native,
          async (sessionId, reference, signal) => {
            const view = selection.getSnapshot();
            if (!view || view.root.target.nativeSessionId !== sessionId)
              return 'unknown';
            const { workspaceId, employeeInstanceId } = view.root.target;
            return checkEmployeeMemoryReceipt(
              {
                workspaceId,
                instanceId: employeeInstanceId,
                headers: {
                  'x-allrice-organization-id': port.principal.organizationId,
                  'x-allrice-workspace-id': workspaceId,
                  'x-allrice-expected-viewer-id': port.principal.personId,
                  'x-allrice-expected-session-id': loginSessionId,
                },
              },
              reference,
              AbortSignal.any([signal, view.root.signal, view.signal, active]),
            );
          },
        );
        const bindStopBoundary = port.bindStopBoundary;
        if (bindStopBoundary)
          native.effect(() =>
            bindStopBoundary((id) => {
              const view = selection.getSnapshot();
              if (
                !view ||
                view.signal.aborted ||
                (view.root.target.nativeSessionId !== id &&
                  !teamNavigation?.canStop(id))
              )
                return;
              const binding = native.sessions.binding(
                id as Parameters<typeof native.sessions.binding>[0],
              );
              const boundary = binding?.eventSource
                .getSnapshot()
                .entries.findLast(
                  ({ event, type }) =>
                    type === 'event' &&
                    (event.type === 'turn/start' || event.type === 'turn/end'),
                )?.event;
              if (boundary?.type === 'turn/start') {
                if (
                  boundary.data.turn === 1 &&
                  view.root.target.nativeSessionId === id
                )
                  taskQueue?.observeFirstTurnStop(view);
                return boundary.seq;
              }
              if (view.root.target.nativeSessionId !== id) return null;
            }),
          );
        taskQueue = bindEmployeeAccountTaskQueue(
          native,
          port.loginSessionId,
          selection,
          () => port.accountId,
          port.firstPrompt,
          (root) =>
            retainedDrafts.get(
              employeeControllerKey(
                root.target.workspaceId,
                root.target.employeeInstanceId,
              ),
            )?.opening === root,
        );
        bindEmployeeAutomations(native, {
          recommendations: true,
          canReadSession: (sessionId) =>
            getSelected()?.root.target.nativeSessionId === sessionId,
          subscribe,
          create: (employee, prompt) => {
            if (
              port.getDirectory()?.workspace.workspaceId ===
                employee.workspaceId &&
              !queryDocument.isDenied({
                workspaceId: employee.workspaceId,
                employeeInstanceId: employee.id,
              })
            )
              startDraft(employee.id, prompt);
          },
          open: (employee, threadId) => {
            const target = {
              workspaceId: employee.workspaceId,
              employeeInstanceId: employee.id,
              threadId,
            };
            if (!queryDocument.isDenied(target)) select(target, false);
          },
        });
        window.addEventListener(
          'allrice-account-navigate',
          (event) => {
            const result = DEntrySelectionInputSchema.safeParse(
              (event as CustomEvent).detail,
            );
            if (result.success) {
              if (result.data.threadId) select(result.data, false);
              else startDraft(result.data.employeeInstanceId);
            }
          },
          { signal: active },
        );
        window.addEventListener(
          'popstate',
          () => {
            const query = new URLSearchParams(location.search);
            if (query.size !== new Set(query.keys()).size) return;
            const result = accountStartupSelectionSchema.safeParse(
              Object.fromEntries(query),
            );
            if (!result.success) return;
            if ('threadId' in result.data)
              select(result.data, false, 'history');
            else startDraft(result.data.employeeInstanceId, undefined, true);
          },
          { signal: active },
        );
      }
      port.bindWorkspaceContributions?.(native, selection);
      publish();
      // The first catalog may already be loaded. Keep it ahead of the native
      // fallback navigation once the A1 guarded Session becomes visible.
      queueMicrotask(() => {
        if (request || draft) return;
        if ('threadId' in port.initial) select(port.initial, false, 'initial');
        else startDraft(port.initial.employeeInstanceId, undefined, true);
      });
      const clear = () => {
        offDirectory();
        offStatus();
        offMounted();
        offFailedFocus?.();
        offPanel();
        closeQueries();
        clearSelected?.();
        offPrompt?.();
        offDraftModels?.();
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
