import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client';
import {
  bindEmployeeDetailPlugins,
  type EmployeePluginSelectionAdmission,
} from './employee-detail-plugins';
import { createElement, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import {
  Button,
  StatusNotice,
  type WorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { Context } from '@deepseek-ai/cordis';
import type {
  ConversationController,
  DraftInitializationResult,
  DraftInput,
  DraftSnapshot,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client';
import type {
  SessionBinding,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type {
  EmployeeDraftHandoff,
  EmployeeDraftHandoffScope,
  EmployeeDraftHandoffSnapshot,
} from '../../../apps/web/lib/d-entry/account-draft-handoff';
import {
  DEntrySelectionInputSchema,
  accountStartupSelectionSchema,
  type AccountNativeDraftCatalog,
  type AccountStartupSelection,
  type DEntrySelectionInput,
  type DEntryDelegationTeam,
  type DEntryAccountWorkbenchRoot,
  type AccountTeamAccess,
  type DEntryDraftSkill,
  DEntryDraftSkillSchema,
} from '@allrice/contracts';
import type { DelegationReader } from './employee-delegation-card';
import {
  employeeChoice,
  employeeChoiceId,
  employeeChoices,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import {
  findAccountWorkbenchRoot,
  isAccountDraftRestoreUnavailable,
  isAccountPreviousDraftPending,
  isAccountThreadDataUnavailable,
  type AccountWorkbenchDirectory,
  type AccountWorkbenchPrincipal,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import {
  bindEmployeeSidebar,
  MobileSidebarButton,
  employeeNewSessionPendingPanel,
  type EmployeeSidebarPort,
  type EmployeeSidebarSnapshot,
} from './employee-sidebar';
import {
  createEmployeeSidebarStatus,
  type SidebarNativeSessionId,
} from './employee-sidebar-status';
import { restoredEmployeeFileReference } from './employee-panel-references';
import {
  accountDraftSubmission,
  hasConflictingDraft,
  hasNewerNativeDraft,
  readDraftCheckpoint,
  readDraftMigration,
  readNativeDraftValue,
  readScopedNativeDraft,
  stageNativeDraftValue,
  writeDraftCheckpoint,
  writeDraftMigration,
} from './employee-draft-storage';
import { isEmployeeSessionVisible } from '../../../apps/web/app/chatflow/employee-navigation';
import type {
  HostObservable,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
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
import { trackEmployeePluginSelection } from './employee-plugin-carrier-selection';
import { bindEmployeeAccountPanels } from './employee-account-panels';
import { createEmployeeArchiveSettingsNavigation } from './employee-archive-settings-port';
import { UnavailableSavedSession } from './employee-account-navigation-panels';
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
import { subscribeIndustryPackChanges } from './employee-science-pack-http';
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
import { createAccountWorkbenchQueries } from './workbench-features/queries';
import { createWorkbenchFeatureHost } from './workbench-features/scope';
import { mountWorkbenchFeatures } from './workbench-features/registry';

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceAccountOpening: unknown;
  }
}

export interface EmployeeAccountActiveRoot {
  readonly root: AccountWorkbenchRoot;
  /** The focused view lifetime. Retiring it never cancels the native Run. */
  readonly signal: AbortSignal;
  captureFreshDraftHistory?():
    | {
        readonly binding: SessionBinding;
        confirmPublication(): Promise<boolean>;
        current(): boolean;
      }
    | undefined;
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

export type AccountNativeDraftView = {
  readonly workspace?: AccountNativeDraftCatalog['workspace'] & {
    readonly sessionIds: readonly string[];
  };
  readonly hasSession: boolean;
};

export type AdoptDraftView = (
  view: AbortSignal,
  canSend: () => boolean,
) => (() => Promise<boolean>) | undefined;

export interface EmployeeAccountWorkbenchPort {
  readonly principal: AccountWorkbenchPrincipal;
  readonly signal: AbortSignal;
  readonly initial: AccountStartupSelection;
  readonly restoringOpenedThread?: boolean;
  readonly restoringDraftHistory?: boolean;
  readonly initialPrefill?: string;
  consumeInitialPrefill?(
    root: AccountWorkbenchRoot,
    prompt: string,
    draft: string,
  ): void;
  readonly initialWorkspaceStartedAt?: number;
  markSessionOpened?(root: AccountWorkbenchRoot): void;
  stopOpeningHistory?(root: AccountWorkbenchRoot): boolean;
  readonly sessionMuxBudget?: EmployeeSessionMuxBudget;
  readonly loginSessionId?: string;
  readonly sidebarBrowserEnabled?: boolean;
  readonly firstPrompt?: AccountFirstPromptTracker;
  captureDraftSelection?(
    root: AccountWorkbenchRoot,
  ): (requestId: string, skills?: readonly DEntryDraftSkill[]) => void;
  readDraftSkillChoice?(
    root: AccountWorkbenchRoot,
    name: string,
  ): { revision?: string | null } | undefined;
  readNativeSkillChoice?(
    root: AccountWorkbenchRoot,
    name: string,
    signal: AbortSignal,
  ): Promise<{ revision?: string | null } | null | undefined>;
  verifyDraftSkillChoices?(
    root: AccountWorkbenchRoot,
    expected: readonly { name: string; revision?: string | null }[],
    signal: AbortSignal,
  ): Promise<boolean>;
  bindDraftHandoff?(
    read: () => readonly EmployeeDraftHandoffSnapshot[],
  ): () => void;
  hasDraftHandoff?(selection: EmployeeDraftHandoffScope): boolean;
  consumeDraftHandoff?(
    selection: EmployeeDraftHandoffScope,
    signal: AbortSignal,
    consume?: boolean,
    allow?: (handoff: EmployeeDraftHandoff) => boolean,
  ): Promise<EmployeeDraftHandoff | undefined> | undefined;
  bindScheduleAccess?(
    access: Pick<WorkbenchQueryDocument, 'isDenied' | 'subscribeAccess'>,
  ): () => void;
  bindNativeScheduleGrant?(authority: AbortSignal): void;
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
  confirmLogout?(expectedSessionId: string, explicitLogout?: boolean): boolean;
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
  selectionDiagnostics?(): {
    directoryRevision: number;
    navigationSequence: number;
    hostThreadId?: string;
  };
  subscribeDirectory(listener: () => void): () => void;
  /** Resolve via the account Host owner. Publish the authoritative directory
   * and root before returning. A cancelled client wait is not a create ACK. */
  openThread(
    selection: DEntrySelectionInput,
    options: {
      readonly create: boolean;
      readonly restoreOnly?: boolean;
      readonly draft?: true;
      readonly historicalThreadId?: string;
      readonly workspaceStartedAt?: number;
      readonly reusableBlank?: (root: AccountWorkbenchRoot) => boolean;
      readonly blankReuseReady?: () => boolean;
      readonly waitForBlankReuse?: (signal: AbortSignal) => Promise<void>;
      readonly onCreationClaimed?: (threadId: string) => void;
      readonly readNativeDraftCatalog?: (
        draft: AccountNativeDraftCatalog,
      ) => AccountNativeDraftView | undefined;
      readonly onDraftViewLease?: (
        root: AccountWorkbenchRoot,
        adopt: AdoptDraftView,
        kind: 'fresh' | 'restored',
      ) => void;
      readonly onBlankReuseClaimed?: (
        threadId: string,
        restoringOwnedDraft?: boolean,
      ) => void;
      readonly prefill?: () => string | undefined;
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
  onSelectionStarted?(signal: AbortSignal, target?: DEntrySelectionInput): void;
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

export async function waitForStartupHistory(
  sessions: Pick<Context['sessions'], 'binding' | 'retainInfo'>,
  id: SessionReference['sessionId'],
  binding: SessionBinding,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const retained = sessions.retainInfo(id);
  const cleanup: (() => void)[] = [];
  try {
    return await new Promise<SessionBinding | undefined>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      const update = () => {
        if (signal.aborted) return abort();
        if (
          sessions.binding(id) !== binding ||
          !retained.getSnapshot().retainedBy.mainView
        )
          return resolve(undefined);
        const state = binding.session.getSnapshot();
        if (state.removed || state.openState === 'open')
          return resolve(binding);
        if (state.openState === 'error') {
          // The native view can release and clear the error before the caller resumes.
          reject(state.openError ?? Error('Native history unavailable'));
        }
      };
      cleanup.push(binding.session.subscribe(update));
      cleanup.push(retained.subscribe(update));
      signal.addEventListener('abort', abort, { once: true });
      cleanup.push(() => signal.removeEventListener('abort', abort));
      update();
    });
  } finally {
    for (const off of cleanup) off();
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
      let deferredSidebarHighlight: { order: number } | undefined;
      let selected: EmployeeAccountActiveRoot | null = null;
      const reauthorize = new Set<string>();
      const revokedBindings = new WeakSet<
        NonNullable<ReturnType<Context['sessions']['binding']>>
      >();
      const watchedRoots = new WeakSet<AccountWorkbenchRoot>();
      const conversation = native.conversation as ConversationController;
      const parkedAttachments = new Map<string, EmployeeDraftHandoffSnapshot>();
      const parkedDraftKey = (scope: EmployeeDraftHandoffScope) =>
        scope.threadId + '/' + scope.employeeVersionId;
      const offDraftHandoff = port.bindDraftHandoff?.(() => {
        const drafts = new Map(parkedAttachments);
        const root = activeRoot();
        if (root) {
          const scope = draftScope(root);
          const key = parkedDraftKey(scope);
          if (
            draftScopeCurrent(scope) &&
            (scope.unpublished || drafts.has(key))
          ) {
            const parked = drafts.get(key);
            drafts.delete(key);
            const nativeDraft =
              parked?.editor &&
              readNativeDraftValue(scope.nativeSessionId, parked.editor.text);
            const pendingPrefill =
              request?.prefillThreadId === scope.threadId && request.prefill;
            drafts.set(key, {
              files: [],
              ...parked,
              scope,
              nativeDraft: nativeDraft ?? parked?.nativeDraft,
              ...(pendingPrefill && {
                pendingPrefill: {
                  prompt: pendingPrefill,
                  workspaceStartedAt: request?.workspaceStartedAt,
                },
              }),
            });
          }
        }
        return [...drafts.values()];
      });
      if (offDraftHandoff)
        active.addEventListener('abort', offDraftHandoff, { once: true });
      let taskQueue:
        ReturnType<typeof bindEmployeeAccountTaskQueue> | undefined;
      let request:
        | {
            order: number;
            controller: AbortController;
            signal: AbortSignal;
            startupRestore?: true;
            preview?: DEntrySelectionInput;
            creating?: DEntrySelectionInput;
            workspaceStartedAt: number;
            creationReceipt?: Promise<string | undefined>;
            mobileDirectoryNew?: true;
            completion: Promise<EmployeeAccountActiveRoot | null>;
            cancelAndRestore?: () => void;
            prefill?: string;
            prefillThreadId?: string;
            measure: ReturnType<typeof beginAccountViewTiming>;
          }
        | undefined;
      let error: string | undefined;
      let retryView: {
        root?: AccountWorkbenchRoot;
        draftScope?: EmployeeDraftHandoffScope;
        canRestore?(): boolean;
        resume(): void;
        withdraw?(): void;
        abandonUnconfirmed?: boolean;
      } | null = null;
      let catalogRefresh: Promise<void> | undefined;
      let withdrawn = false;
      let mobileDirectoryVisible = false;
      let expired: (DEntrySelectionInput & { threadId: string }) | null = null;
      let guideCatalog:
        ReturnType<typeof bindEmployeeNewSessionGuide> | undefined;
      let clearSelected: (() => void) | undefined;
      let committingSelection = false;
      let selectionOrder = 0;
      let releaseCancelledCreation: (() => void) | undefined;
      const rootFor = (selection: DEntrySelectionInput) =>
        findAccountWorkbenchRoot(
          port.principal,
          port.getDirectory(),
          selection,
        );
      const nativeSelection = trackEmployeePluginSelection(native, true);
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
          const receipt = port.firstPrompt?.read(root);
          if (!receipt || receipt.phase === 'rejected') return;
          const title = Array.from(receipt.text.trim().replace(/\s+/g, ' '));
          return title.length > 36
            ? title.slice(0, 36).join('') + '…'
            : title.join('') || '含附件的消息';
        },
        () => {
          if (
            active.aborted ||
            mobileDirectoryVisible ||
            native.layout.panelInfo.getSnapshot().activePanelId !== null ||
            document.visibilityState !== 'visible' ||
            !document.hasFocus()
          )
            return;
          const root = getSelected()?.root;
          const binding =
            root &&
            native.sessions.binding(
              root.target.nativeSessionId as SessionReference['sessionId'],
            );
          if (binding?.session.getSnapshot().openState === 'open') return root;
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
            cancelPendingSessionOpening() {
              if (request?.cancelAndRestore) request.cancelAndRestore();
              else request?.controller.abort();
            },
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

      // Conversation readiness can change without changing the sidebar.
      let publishedSidebar:
        ReturnType<typeof sidebarStatus.getSnapshot> | undefined;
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
        const creating = request?.signal.aborted
          ? undefined
          : request?.creating;
        const current = getSelected()?.root;
        const target = current?.target;
        const activeId = creating
          ? ''
          : expired?.threadId || target?.threadId || '';
        const activeEmployeeAssignmentId =
          !creating && current && isUnpublished(current)
            ? current.target.employeeInstanceId
            : undefined;
        const pendingEmployeeAssignmentId = creating?.employeeInstanceId;
        const activeNativeTarget =
          target?.threadId === activeId ? target : undefined;
        const previous = sidebarSnapshot;
        const sessions =
          publishedSidebar === sidebar && previous
            ? previous.tree.sessions
            : sidebar.sessions.filter((row) => !row.awaitingFirstPrompt);
        // A new native binding can change an empty draft that has no sidebar row.
        const sidebarRowsChanged =
          previous &&
          publishedSidebar !== sidebar &&
          (previous.tree.sessions.length !== sessions.length ||
            sessions.some(
              (row, index) =>
                previous.tree.sessions[index] !== row ||
                previous.nativeSessionIds?.get(row.id) !==
                  nativeSessionIds.get(row.id),
            ));
        publishedSidebar = sidebar;
        // Defer the warm selection highlight. Directory and authority changes
        // still publish any new sidebar data before the next paint.
        const deferHighlight =
          deferredSidebarHighlight?.order === selectionOrder &&
          current &&
          native.layout.panelInfo.getSnapshot().activePanelId === null;
        if (
          active.aborted ||
          !workspace ||
          workspace.organizationId !== port.principal.organizationId ||
          workspace.viewerId !== port.principal.personId
        ) {
          sidebarSnapshot = null;
          publishedSidebar = undefined;
        } else if (
          !previous ||
          sidebarRowsChanged ||
          previous.tree.workspace !== workspace ||
          previous.error !== error ||
          (!deferHighlight &&
            (previous.tree.activeId !== activeId ||
              previous.tree.activeEmployeeAssignmentId !==
                activeEmployeeAssignmentId ||
              previous.tree.pendingEmployeeAssignmentId !==
                pendingEmployeeAssignmentId ||
              previous.activeNativeEmployee?.sessionId !==
                activeNativeTarget?.nativeSessionId ||
              previous.activeNativeEmployee?.employeeInstanceId !==
                activeNativeTarget?.employeeInstanceId))
        ) {
          const visibleNativeIds = new Map<string, SidebarNativeSessionId>();
          for (const { id } of sessions) {
            const nativeId = nativeSessionIds.get(id);
            if (nativeId) visibleNativeIds.set(id, nativeId);
          }
          sidebarSnapshot = {
            settingsOpen: false,
            error,
            nativeSessionIds: visibleNativeIds,
            activeNativeEmployee: activeNativeTarget && {
              sessionId: activeNativeTarget.nativeSessionId,
              employeeInstanceId: activeNativeTarget.employeeInstanceId,
            },
            tree: {
              workspace,
              sessions,
              activeId,
              activeEmployeeAssignmentId,
              pendingEmployeeAssignmentId,
              onSelectSession(threadId, keepMobileSidebarOpen) {
                automations?.cancel();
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
              onNewSession(employeeInstanceId, keepMobileSidebarOpen) {
                automations?.cancel();
                startNewSession(employeeInstanceId, { keepMobileSidebarOpen });
              },
              onMarkSession(threadId, unread) {
                if (
                  !active.aborted &&
                  sidebarStatus.markReading(threadId, unread)
                )
                  publish();
              },
            },
          };
        }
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
      const retryPanel = 'allrice-session-history-retry' as MainPanelId;
      native.slots.inject('main', () =>
        native.slots.register(
          { name: 'main', key: employeeNewSessionPendingPanel },
          function PendingDraftPanel() {
            const opening = useSyncExternalStore(subscribe, () =>
              request?.mobileDirectoryNew && !request.signal.aborted
                ? request
                : undefined,
            );
            const Pending = guideCatalog?.Pending;
            const leading = createElement(MobileSidebarButton, {
              onOpen: () => native.layout.toggleSidebar(),
            });
            return opening?.creating && Pending
              ? createElement(Pending, {
                  target: opening.creating,
                  signal: opening.signal,
                  leading,
                })
              : createElement(
                  'section',
                  { 'data-allrice-pending-new-session': '' },
                  leading,
                  createElement(StatusNotice, null, '正在打开会话…'),
                );
          },
        ),
      );
      function RetrySessionPanel() {
        const retry = useSyncExternalStore(subscribe, () =>
          retryView?.canRestore?.() === false ||
          (retryView?.draftScope && !canRetryDraft(retryView.draftScope))
            ? null
            : retryView,
        );
        if (!retry || retry.root?.signal.aborted)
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
                  if (retryView === retry) retry.resume();
                },
              },
              '重试',
            ),
            retry.withdraw &&
              createElement(
                Button,
                {
                  variant: 'outline',
                  size: 'sm',
                  onClick: retry.withdraw,
                },
                retry.abandonUnconfirmed ? '放弃核对' : '撤销尚未受理的提交',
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
            (!request || request.signal.aborted) &&
            (!preservePanel ||
              native.layout.panelInfo.getSnapshot().activePanelId === null)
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
      type SubmittedDraft = {
        requestId: string;
        draftRev: number;
        editor: string;
        attachmentIds: readonly InputState['attachmentIds'][number][];
        preserveEditor?: true;
      };
      const restoredSubmissions = new WeakMap<AbortSignal, SubmittedDraft>();
      const nativeSkillName = DEntryDraftSkillSchema.pick({ name: true });
      const draftSkillInitializers = new WeakMap<
        AbortSignal,
        (
          prompt: string,
          skill: { name: string; revision?: string | null },
        ) => DraftInitializationResult
      >();
      type LegacySelection = {
        remaining: NonNullable<EmployeeDraftHandoff['legacySelection']>;
      };
      const legacySelections = new WeakMap<AbortSignal, LegacySelection>();
      const legacyModelNotice = '旧草稿所用的模型暂时不可用，请重新选择。';
      const legacySkillNotice = '所选技能已变更，请重新选择。';

      function draftMigrationValue(selection: LegacySelection) {
        return {
          ...selection.remaining,
          skills: selection.remaining.skills?.map((skill) => ({ ...skill })),
        };
      }

      function sameModel(
        current: ModelSelection | null,
        requested: ModelSelection,
      ) {
        return (
          current?.provider === requested.provider &&
          current.model === requested.model &&
          (!requested.reasoningEffort ||
            current.reasoningEffort === requested.reasoningEffort)
        );
      }

      function approveDraftModel(root: AccountWorkbenchRoot) {
        const migration = legacySelections.get(root.signal);
        const scope = draftScope(root);
        if (!migration?.remaining.model || !draftScopeCurrent(scope)) return;
        migration.remaining.model = undefined;
        writeDraftMigration(
          port.loginSessionId,
          { ...root.target, ...scope },
          draftMigrationValue(migration),
        );
        publish();
      }

      async function confirmCurrentModel(view: EmployeeAccountActiveRoot) {
        const id = view.root.target
          .nativeSessionId as SessionReference['sessionId'];
        const current = () => !view.signal.aborted && getSelected() === view;
        try {
          const models = native.get('modelDirectories')?.directoryFor(id);
          const choice = await models?.load();
          if (current() && choice?.routable && choice.current) {
            const result = await models?.select(choice.current);
            if (current() && result?.ok) {
              approveDraftModel(view.root);
              return;
            }
          }
        } catch {
          // The native model selection can lose its binding during navigation.
        }
        const binding = native.sessions.binding(id);
        if (binding && current())
          native.conversation.input
            .for(binding.ctx)
            .notify('error', legacyModelNotice);
      }

      function skillOffsets(text: string, name: string) {
        const token = '/' + name;
        const offsets: number[] = [];
        for (
          let start = text.indexOf(token);
          start >= 0;
          start = text.indexOf(token, start + token.length)
        ) {
          if (
            (start === 0 || text.charAt(start - 1).trim() === '') &&
            text.charAt(start + token.length).trim() === ''
          )
            offsets.push(start);
        }
        return offsets;
      }

      function expandedSkillStart(
        before: InputState,
        after: InputState,
        span: { start: number; end: number },
        text: string,
      ) {
        const removed = span.end - span.start;
        const matches = (start: number) =>
          before.draft.slice(0, start) +
            text +
            before.draft.slice(start + removed) ===
          after.draft;
        let start = span.start;
        for (const ref of before.occurrences) {
          if (ref.offset >= start) break;
          start += ref.length - 1;
        }
        if (matches(start)) return start;
        // Other atomic nodes may also expand in the clipboard projection.
        // Accept a fallback only when it explains the exact native edit.
        let found: number | undefined;
        for (
          let index = after.draft.indexOf(text, span.start);
          index >= 0;
          index = after.draft.indexOf(text, index + 1)
        ) {
          if (!matches(index)) continue;
          if (found !== undefined) return;
          found = index;
        }
        return found;
      }

      function verifyLegacySelection(
        view: EmployeeAccountActiveRoot,
        sending?: AbortSignal,
      ) {
        const pending = legacySelections.get(view.root.signal);
        const id = view.root.target
          .nativeSessionId as SessionReference['sessionId'];
        const binding = native.sessions.binding(id);
        if (!binding) return;
        const input = native.conversation.input.for(binding.ctx);
        const snapshot = input.state.getSnapshot();
        if (snapshot.occurrences.some(({ invalid }) => invalid))
          return '这条引用已失效，请重新选择。';
        if (!pending) return;
        for (const literal of pending.remaining.invalidReferences ?? []) {
          for (
            let offset = snapshot.draft.indexOf(literal);
            offset >= 0;
            offset = snapshot.draft.indexOf(literal, offset + literal.length)
          ) {
            if (
              !snapshot.occurrences.some(
                (ref) =>
                  ref.offset <= offset &&
                  offset + literal.length <= ref.offset + ref.length,
              )
            )
              return '这条引用已失效，请重新选择。';
          }
        }
        if (!draftScope(view.root).unpublished) return;
        if (pending.remaining.model) return legacyModelNotice;
        const selections = pending.remaining.skills;
        if (!selections?.length) return;
        const revisions = new Map<string, string | null | undefined>();
        for (const name of new Set(selections.map((skill) => skill.name))) {
          for (const start of skillOffsets(snapshot.draft, name)) {
            const match = selections.find(
              (skill) =>
                skill.name === name &&
                skill.start === start &&
                skill.end === start + name.length + 1,
            );
            if (!match) return legacySkillNotice;
            if (revisions.has(name) && revisions.get(name) !== match.revision)
              return legacySkillNotice;
            revisions.set(name, match.revision);
          }
        }
        if (!revisions.size) return;
        const signal = AbortSignal.any([
          view.signal,
          view.root.signal,
          ...(sending ? [sending] : []),
        ]);
        const expected = [...revisions].map(([name, revision]) => ({
          name,
          revision,
        }));
        return (
          port.verifyDraftSkillChoices?.(view.root, expected, signal).then(
            (verified) => {
              if (
                !verified ||
                signal.aborted ||
                snapshot.draftRev !== input.state.getSnapshot().draftRev
              )
                return legacySkillNotice;
              return expected.flatMap(({ name, revision }) =>
                typeof revision === 'string' ? [{ name, revision }] : [],
              );
            },
            () => legacySkillNotice,
          ) ?? legacySkillNotice
        );
      }

      function remapDraftSkills(
        skills: NonNullable<
          NonNullable<EmployeeDraftHandoff['legacySelection']>['skills']
        >,
        previous: string,
        next: string,
      ) {
        let start = 0;
        let end = previous.length;
        let nextEnd = next.length;
        if (previous !== next) {
          while (
            start < end &&
            start < nextEnd &&
            previous[start] === next[start]
          )
            start++;
          while (
            end > start &&
            nextEnd > start &&
            previous[end - 1] === next[nextEnd - 1]
          ) {
            end--;
            nextEnd--;
          }
        }
        let changed = false;
        for (const skill of skills) {
          if (
            skill.start === undefined ||
            skill.end === undefined ||
            skill.end <= start
          )
            continue;
          if (skill.start >= end) {
            const delta = nextEnd - end;
            if (delta === 0) continue;
            skill.start += delta;
            skill.end += delta;
          } else {
            skill.start = undefined;
            skill.end = undefined;
          }
          changed = true;
        }
        return changed;
      }

      function editorFingerprint(input: InputState) {
        return JSON.stringify([
          input.draft,
          input.claim?.token,
          input.occurrences.map(({ source, ref, offset, length }) => [
            source,
            ref,
            offset,
            length,
          ]),
        ]);
      }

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

      function draftScope(
        root: AccountWorkbenchRoot,
      ): EmployeeDraftHandoffScope {
        const { workspaceId, employeeInstanceId, threadId, nativeSessionId } =
          root.target;
        return {
          workspaceId,
          employeeInstanceId,
          threadId,
          nativeSessionId,
          employeeVersionId: employeeFor(employeeInstanceId)?.currentVersion.id,
          unpublished:
            isUnpublished(root) && !port.firstPrompt?.wasAccepted(root),
        };
      }

      function draftScopeCurrent(scope: EmployeeDraftHandoffScope) {
        return (
          !active.aborted &&
          port.getDirectory()?.workspace.workspaceId === scope.workspaceId &&
          !!scope.employeeVersionId &&
          employeeFor(scope.employeeInstanceId)?.currentVersion.id ===
            scope.employeeVersionId &&
          !queryDocument.isDenied(scope)
        );
      }

      function canRetryDraft({
        workspaceId,
        employeeInstanceId,
      }: DEntrySelectionInput) {
        return (
          !active.aborted &&
          port.getDirectory()?.workspace.workspaceId === workspaceId &&
          !!employeeFor(employeeInstanceId) &&
          !queryDocument.isDenied({ workspaceId, employeeInstanceId })
        );
      }

      function watchBlankDraft(
        root: AccountWorkbenchRoot,
        binding: NonNullable<ReturnType<typeof native.sessions.binding>>,
        signal: AbortSignal,
      ) {
        const input = native.conversation.input.for(binding.ctx);
        const tracker = port.firstPrompt;
        const storedScope = { ...root.target, ...draftScope(root) };
        const persistedSubmission = accountDraftSubmission(
          port.loginSessionId,
          storedScope,
        );
        const storedEditor = readDraftCheckpoint(
          port.loginSessionId,
          storedScope,
        );
        let checkpoint =
          storedEditor === undefined ? undefined : JSON.stringify(storedEditor);
        const previous = persistedSubmission.read();
        let legacySelection = legacySelections.get(root.signal);
        const models = legacySelection?.remaining.model
          ? native.get('modelDirectories')?.directoryFor(binding.sessionId)
          : undefined;
        let selectedModel: ModelSelection | undefined;
        const observeModel = () => {
          if (!models || signal.aborted || !legacySelection?.remaining.model)
            return;
          const state = models.store.getSnapshot();
          if (state.pending) selectedModel = state.pending;
          else if (state.status === 'error') selectedModel = undefined;
          else if (
            state.status === 'ready' &&
            state.routable &&
            selectedModel &&
            sameModel(state.current, selectedModel)
          )
            approveDraftModel(root);
        };
        let pendingSkill:
          | {
              before: InputState;
              span: { start: number; end: number; draftRev: number };
              text: string;
              name: string;
              revision?: string | null;
            }
          | undefined;
        function commitSkillChoice(
          snapshot: InputState,
          scope: EmployeeDraftHandoffScope,
        ) {
          const choice = pendingSkill;
          if (!choice || choice.span.draftRev === snapshot.draftRev)
            return false;
          pendingSkill = undefined;
          if (!scope.unpublished) return false;
          const start = expandedSkillStart(
            choice.before,
            snapshot,
            choice.span,
            choice.text,
          );
          if (start === undefined) return false;
          const selection: LegacySelection = (legacySelection ??= {
            remaining: {},
          });
          legacySelections.set(root.signal, selection);
          const skills = (selection.remaining.skills ??= []);
          const index = skills.findIndex(
            (item) => item.name === choice.name && item.start === start,
          );
          const skill = {
            name: choice.name,
            revision: choice.revision,
            start,
            end: start + choice.name.length + 1,
          };
          if (index < 0) skills.push(skill);
          else skills[index] = skill;
          return true;
        }
        const initialDraft = input.state.getSnapshot();
        let lastDraft = initialDraft;
        let observedEdit = Boolean(initialDraft.draft);
        let submitted = restoredSubmissions.get(root.signal);
        if (
          !submitted &&
          previous &&
          (previous.preserveEditor ||
            previous.editor === editorFingerprint(initialDraft))
        )
          submitted = {
            ...previous,
            draftRev: initialDraft.draftRev,
            attachmentIds: [],
          };
        restoredSubmissions.delete(root.signal);
        const protect = () => {
          if (signal.aborted) return;
          let snapshot = input.state.getSnapshot();
          const scope = draftScope(root);
          if (!draftScopeCurrent(scope)) return;
          const key = parkedDraftKey(scope);
          if (checkpoint !== undefined && tracker?.wasAccepted(root)) {
            checkpoint = undefined;
            writeDraftCheckpoint(port.loginSessionId, storedScope);
          }
          if (snapshot.draftRev !== lastDraft.draftRev) {
            observedEdit = true;
            const skills = legacySelection?.remaining.skills;
            const remapped =
              skills &&
              remapDraftSkills(skills, lastDraft.draft, snapshot.draft);
            // Lexical commits keyboard picks after the native slash event.
            // Store their version alongside the editor state that actually changed.
            const committed = commitSkillChoice(snapshot, scope);
            if (legacySelection && (remapped || committed))
              writeDraftMigration(
                port.loginSessionId,
                { ...root.target, ...scope },
                draftMigrationValue(legacySelection),
              );
            lastDraft = snapshot;
          }
          const prompt = tracker?.read(root);
          const requestId =
            scope.unpublished && prompt?.phase === 'sending'
              ? prompt.requestId
              : undefined;
          if (
            requestId &&
            requestId !== submitted?.requestId &&
            snapshot.phase === 'sending'
          ) {
            submitted = {
              requestId,
              draftRev: snapshot.draftRev,
              editor: editorFingerprint(snapshot),
              attachmentIds: snapshot.attachmentIds,
            };
            persistedSubmission.write({
              requestId: submitted.requestId,
              editor: submitted.editor,
            });
          }
          if (submitted && !submittingInput(snapshot)) {
            const outcome = tracker?.draftReceipt(root, submitted.requestId);
            if (outcome === 'accepted') {
              const accepted = submitted;
              submitted = undefined;
              persistedSubmission.write();
              if (legacySelection) {
                legacySelection.remaining = {};
                writeDraftMigration(port.loginSessionId, {
                  ...root.target,
                  ...scope,
                });
              }
              if (
                !accepted.preserveEditor &&
                snapshot.draftRev === accepted.draftRev &&
                editorFingerprint(snapshot) === accepted.editor
              )
                input.setDraft('');
              for (const id of accepted.attachmentIds)
                if (input.removeAttachment(id))
                  conversation.releaseDraftAttachments(
                    conversation.resolveDraftAttachments([id]),
                  );
              snapshot = input.state.getSnapshot();
            } else if (outcome) {
              submitted = undefined;
              persistedSubmission.write();
            }
          }
          if (
            submitted &&
            !submitted.preserveEditor &&
            snapshot.draftRev !== submitted.draftRev
          ) {
            submitted.preserveEditor = true;
            persistedSubmission.write({
              requestId: submitted.requestId,
              editor: submitted.editor,
              preserveEditor: true,
            });
          }
          const attachments = conversation.resolveDraftAttachments(
            snapshot.attachmentIds,
          );
          const files = attachments.map(({ file }) => file);
          const dirty = occupiedInput(snapshot);
          if (scope.unpublished || dirty || submitted) {
            const handoff: EmployeeDraftHandoffSnapshot = {
              scope,
              files,
              ...(legacySelection && {
                legacySelection: draftMigrationValue(legacySelection),
              }),
              editor: {
                text: snapshot.draft,
                references: snapshot.occurrences.map(
                  ({
                    source,
                    ref,
                    label,
                    clipboardText,
                    appearance,
                    invalid,
                    offset,
                    length,
                  }) => ({
                    source,
                    ref,
                    label,
                    clipboardText,
                    appearance,
                    ...(invalid && { invalid: true as const }),
                    offset,
                    length,
                  }),
                ),
              },
              ...(submitted && {
                submission: {
                  requestId: submitted.requestId,
                  editor: submitted.editor,
                  preserveEditor: submitted.preserveEditor,
                  attachments: attachments.flatMap(({ id }, index) =>
                    submitted?.attachmentIds.includes(id) ? [index] : [],
                  ),
                },
              }),
            };
            parkedAttachments.set(key, handoff);
            queueMicrotask(() => {
              if (!signal.aborted && parkedAttachments.get(key) === handoff) {
                handoff.nativeDraft = readNativeDraftValue(
                  scope.nativeSessionId,
                  snapshot.draft,
                );
                if (
                  scope.unpublished &&
                  handoff.editor &&
                  (observedEdit || checkpoint === undefined)
                ) {
                  // Preserve the native snapshot while the blank view owns it.
                  const value = JSON.stringify(handoff.editor);
                  if (checkpoint !== value) {
                    checkpoint = value;
                    writeDraftCheckpoint(
                      port.loginSessionId,
                      storedScope,
                      value,
                    );
                  }
                }
              }
            });
          } else parkedAttachments.delete(key);
          if (dirty !== observedDrafts.get(root)) {
            observedDrafts.set(root, dirty);
            port.protectBlankDraft?.(root, dirty);
            publish();
          }
        };
        const off = input.state.subscribe(protect);
        const offModel = models?.store.subscribe(observeModel);
        const initializeSkill = (
          prompt: string,
          skill: { name: string; revision?: string | null },
        ) => {
          const before = input.state.getSnapshot();
          const choice =
            draftScope(root).unpublished &&
            !before.draft &&
            !before.attachmentIds.length &&
            skillOffsets(prompt, skill.name)[0] === 0
              ? {
                  before,
                  span: { start: 0, end: 0, draftRev: before.draftRev },
                  text: prompt,
                  ...skill,
                }
              : undefined;
          if (choice) pendingSkill = choice;
          try {
            const written =
              native.conversation.input.requestDraftInitialization(binding, {
                prompt,
                whenDraftExists: 'keep',
              });
            if (written !== 'applied' && pendingSkill === choice)
              pendingSkill = undefined;
            return written;
          } catch (error) {
            if (pendingSkill === choice) pendingSkill = undefined;
            throw error;
          }
        };
        draftSkillInitializers.set(root.signal, initializeSkill);
        const offSkill = binding.ctx.on(
          'slash/input-insert-text',
          ({ text, span }): undefined => {
            if (
              !draftScope(root).unpublished ||
              !text.startsWith('/') ||
              !text.endsWith(' ')
            )
              return;
            const parsed = nativeSkillName.safeParse({
              name: text.slice(1, -1),
            });
            if (!parsed.success) return;
            const name = parsed.data.name;
            const choice = port.readDraftSkillChoice?.(root, name);
            const before = input.state.getSnapshot();
            if (choice && before.draftRev === span.draftRev)
              pendingSkill = {
                before,
                span,
                text,
                name,
                revision: choice.revision,
              };
          },
          true,
        );
        const offReceipt = tracker?.subscribe(protect);
        signal.addEventListener(
          'abort',
          () => {
            off();
            offModel?.();
            offSkill?.();
            offReceipt?.();
            if (draftSkillInitializers.get(root.signal) === initializeSkill)
              draftSkillInitializers.delete(root.signal);
          },
          { once: true },
        );
        protect();
      }

      function directoryRow(root: AccountWorkbenchRoot) {
        return port
          .getDirectory()
          ?.workspace.sessions.find(({ id }) => id === root.target.threadId);
      }

      const isUnpublished = (root: AccountWorkbenchRoot) =>
        directoryRow(root)?.awaitingFirstPrompt === true;

      function eligibleBlank(root: AccountWorkbenchRoot) {
        const row = directoryRow(root);
        return Boolean(
          rootFor(root.target) === root &&
          row &&
          !row.archivedAt &&
          !row.teamSession &&
          !row.running &&
          !row.activeRunIds?.length &&
          !row.pendingInteraction &&
          (!row.awaitingFirstPrompt ||
            row.employeeVersionId === draftScope(root).employeeVersionId) &&
          !scheduled.has(root.target.nativeSessionId) &&
          !port.firstPrompt?.wasAccepted(root) &&
          (row.awaitingFirstPrompt || !row.nativeTask),
        );
      }

      function reusableBlank(
        root: AccountWorkbenchRoot,
        retryNativeOpen = false,
      ) {
        if (!scheduleReady || !eligibleBlank(root)) return false;
        const id = root.target.nativeSessionId as SessionReference['sessionId'];
        const binding = native.sessions.binding(id);
        const state = binding?.session.getSnapshot();
        const target = catalogTarget(root);
        const unpublished = isUnpublished(root);
        const retryOpen =
          retryNativeOpen &&
          state?.openState === 'error' &&
          !sessionHistoryDenied(state.openError);
        if (
          (target !== id && !(unpublished && target === 'pending')) ||
          (state &&
            (state.removed ||
              state.running ||
              (unpublished
                ? state.openState === 'error' && !retryOpen
                : state.openState !== 'open')))
        )
          return false;
        // A draft with an unresolved or rejected first submission keeps its
        // exact root and receipt. Published history needs a clean blank.
        if (unpublished) return !state || state.blank || retryOpen;
        return (
          observedDrafts.get(root) === false &&
          (!binding ||
            (state?.blank === true &&
              !state.awaitingFirstTurn &&
              !state.promptAttempted &&
              !occupiedInput(
                native.conversation.input.for(binding.ctx).state.getSnapshot(),
              ))) &&
          sidebarStatus
            .getSnapshot()
            .sessions.some(
              (row) => row.id === root.target.threadId && row.blank === true,
            )
        );
      }

      function restoreAttachments(
        root: AccountWorkbenchRoot,
        binding: NonNullable<ReturnType<typeof native.sessions.binding>>,
        transferred?: EmployeeDraftHandoff,
        persisted?: DraftInput,
      ) {
        const scope = draftScope(root);
        if (!draftScopeCurrent(scope)) return;
        const key = parkedDraftKey(scope);
        const parked = parkedAttachments.get(key);
        parkedAttachments.delete(key);
        const input = native.conversation.input.for(binding.ctx);
        const saved: EmployeeDraftHandoff | undefined =
          transferred ??
          parked ??
          (persisted
            ? { files: [], nativeDraft: JSON.stringify(persisted) }
            : undefined);
        const storedScope = { ...root.target, ...scope };
        const remaining = {
          ...saved?.legacySelection,
          ...readDraftMigration(port.loginSessionId, storedScope),
        };
        if (
          saved &&
          (transferred || !occupiedInput(input.state.getSnapshot()))
        ) {
          const draft = transferredDraft(binding.sessionId, saved);
          const text = typeof draft === 'string' ? draft : draft?.text;
          // The native input hub imports the structured draft on retain.
          // Only use the public editing verbs if that import was unavailable.
          if (text !== undefined && input.state.getSnapshot().draft !== text)
            input.setDraft(text);
          if (draft && typeof draft !== 'string') {
            const unresolved = new Set(remaining.invalidReferences);
            for (const { offset, length, invalid, ...reference } of (
              draft.references ?? []
            ).toReversed()) {
              const snapshot = input.state.getSnapshot();
              if (
                snapshot.occurrences.some(
                  (item) =>
                    item.offset === offset &&
                    item.length === length &&
                    item.ref === reference.ref &&
                    item.source === reference.source &&
                    !!item.invalid === !!invalid,
                )
              )
                continue;
              if (
                (invalid ||
                  !input.insertReference(reference, {
                    start: offset,
                    end: offset + length,
                    draftRev: snapshot.draftRev,
                  })) &&
                reference.clipboardText
              )
                unresolved.add(reference.clipboardText);
            }
            if (unresolved.size) remaining.invalidReferences = [...unresolved];
          }
          if (
            transferred &&
            scope.unpublished &&
            draft !== undefined &&
            input.state.getSnapshot().draft === text
          )
            writeDraftCheckpoint(
              port.loginSessionId,
              storedScope,
              JSON.stringify(draft),
            );
        }
        if (
          remaining.model ||
          remaining.skills?.length ||
          remaining.invalidReferences?.length
        ) {
          legacySelections.set(root.signal, { remaining });
          writeDraftMigration(port.loginSessionId, storedScope, remaining);
        }
        if (!saved) return;
        const legacy = saved.legacy;
        let submission = saved.submission;
        if (legacy) {
          if (legacy.requestId)
            submission = {
              requestId: legacy.requestId,
              editor: editorFingerprint(input.state.getSnapshot()),
              attachments: saved.files.map((_, index) => index),
            };
        }
        const snapshot = input.state.getSnapshot();
        if (snapshot.attachmentIds.length) return;
        const accepted =
          submission &&
          port.firstPrompt?.draftReceipt(root, submission.requestId) ===
            'accepted';
        const sent = new Set(submission?.attachments);
        if (
          accepted &&
          !submission?.preserveEditor &&
          editorFingerprint(snapshot) === submission?.editor
        )
          input.setDraft('');
        const files = accepted
          ? saved.files.filter((_, index) => !sent.has(index))
          : saved.files;
        let drafts = files.length
          ? conversation.createDrafts(binding.sessionId, files, true)
          : [];
        if (
          drafts.length &&
          !input.addAttachments(drafts.map(({ id }) => id))
        ) {
          conversation.releaseDraftAttachments(drafts);
          drafts = [];
        }
        if (submission && !accepted)
          restoredSubmissions.set(root.signal, {
            requestId: submission.requestId,
            editor: submission.editor,
            preserveEditor: submission.preserveEditor,
            draftRev: snapshot.draftRev,
            attachmentIds: drafts.flatMap(({ id }, index) =>
              sent.has(index) ? [id] : [],
            ),
          });
      }

      function transferredDraft(
        sessionId: string,
        transferred: EmployeeDraftHandoff,
      ): DraftInput | undefined {
        if (transferred.nativeDraft) {
          try {
            return JSON.parse(transferred.nativeDraft) as DraftInput;
          } catch {
            // Fall back to the semantic input snapshot.
          }
        }
        const legacy = transferred.legacy;
        const draft: DraftSnapshot | undefined = legacy
          ? {
              text: legacy.text,
              references: (legacy.references ?? [])
                .toSorted((a, b) => a.start - b.start)
                .flatMap(({ start, end, target, invalid }) => {
                  const clipboardText = legacy.text.slice(start, end);
                  return clipboardText &&
                    (invalid || clipboardText === '@' + target.fileName)
                    ? [
                        {
                          ...restoredEmployeeFileReference(
                            sessionId,
                            target,
                            legacy.handoffId,
                          ),
                          clipboardText,
                          offset: start,
                          length: clipboardText.length,
                          invalid,
                        },
                      ]
                    : [];
                }),
            }
          : transferred.editor;
        return draft;
      }

      function matchesDeferredDraft(
        id: string,
        incoming: EmployeeDraftHandoff,
        current?: DraftInput,
      ) {
        if (!incoming.deferred) return true;
        const draft = transferredDraft(id, incoming);
        return Boolean(
          (typeof current === 'string' ? current : current?.text) &&
          draft !== undefined &&
          !hasConflictingDraft(current, draft),
        );
      }

      function restoreHandoff(
        root: AccountWorkbenchRoot,
        binding: NonNullable<ReturnType<typeof native.sessions.binding>>,
        saved: EmployeeDraftHandoff | undefined,
        view: EmployeeAccountActiveRoot,
        restoredModel: boolean,
        persisted?: DraftInput,
      ) {
        const { signal } = view;
        const scope = draftScope(root);
        const current = () =>
          !signal.aborted && getSelected() === view && draftScopeCurrent(scope);
        if (!current()) return;
        const legacy = saved?.legacy;
        const remaining = { ...saved?.legacySelection };
        if (legacy?.skills?.length)
          remaining.skills = legacy.skills.map(
            ({ name, revision, start, end }) => ({
              name,
              revision,
              start,
              end: Math.min(end, start + name.length + 1),
            }),
          );
        if (
          legacy?.model &&
          scope.unpublished &&
          !restoredModel &&
          !port.firstPrompt?.wasAccepted(root)
        )
          remaining.model = true;
        if (current())
          restoreAttachments(
            root,
            binding,
            saved && { ...saved, legacySelection: remaining },
            persisted,
          );
      }

      function prepareComposer(
        view: EmployeeAccountActiveRoot,
        prefill?: string,
        focus = true,
        afterWarmMount = false,
      ) {
        if (port.isHostSelectionCurrent?.(view.root.target) === false) return;
        const id = view.root.target
          .nativeSessionId as SessionReference['sessionId'];
        const binding = native.sessions.binding(id);
        if (!binding) return;
        const input = native.conversation.input.for(binding.ctx);
        if (prefill) {
          const result =
            scheduleReady &&
            eligibleBlank(view.root) &&
            native.conversation.input.requestDraftInitialization(binding, {
              prompt: prefill,
              whenDraftExists: 'append',
            });
          if (result === 'applied') {
            const text = input.state.getSnapshot().draft;
            queueMicrotask(() => {
              if (!view.signal.aborted)
                port.consumeInitialPrefill?.(view.root, prefill, text);
            });
          } else input.notify('info', '暂时无法填入推荐内容，请稍后重试。');
        }
        if (!focus) return;
        const order = selectionOrder;
        const canFocus = () =>
          order === selectionOrder &&
          !view.signal.aborted &&
          getSelected() === view &&
          native.layout.panelInfo.getSnapshot().activePanelId === null &&
          native.sessions.binding(id) === binding &&
          port.isHostSelectionCurrent?.(view.root.target) !== false;
        if (!afterWarmMount) {
          requestAnimationFrame(() => {
            if (canFocus()) input.focus();
          });
          return;
        }

        // DSH selects the layout before React attaches the native editor.
        const editorSelector =
          `[data-conversation-variant="main"][data-conversation-session="${CSS.escape(id)}"] ` +
          '[data-composer-input][contenteditable="true"]';
        let waiting = true;
        const observer = new MutationObserver(focusMountedEditor);
        const timeout = setTimeout(stop, 1_000);
        function stop() {
          waiting = false;
          observer.disconnect();
          clearTimeout(timeout);
          view.signal.removeEventListener('abort', stop);
        }
        function focusMountedEditor() {
          if (!waiting) return;
          if (!canFocus()) return stop();
          if (!document.querySelector(editorSelector)) return;
          stop();
          input.focus();
        }
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['contenteditable', 'data-conversation-session'],
        });
        view.signal.addEventListener('abort', stop, { once: true });
        queueMicrotask(focusMountedEditor);
        return focusMountedEditor;
      }

      function startNewSession(
        employeeInstanceId: string,
        {
          prefill,
          source = 'user',
          workspaceStartedAt,
          keepMobileSidebarOpen,
        }: {
          prefill?: string;
          source?: 'initial' | 'history' | 'user';
          workspaceStartedAt?: number;
          keepMobileSidebarOpen?: () => boolean;
        } = {},
      ) {
        const workspace = port.getDirectory()?.workspace;
        if (!workspace || !employeeChoice(workspace, employeeInstanceId))
          return;
        const target = {
          workspaceId: workspace.workspaceId,
          employeeInstanceId,
        };
        if (queryDocument.isDenied(target)) return;
        return select(target, true, source, undefined, {
          prefill,
          restoreOnly: source === 'history',
          workspaceStartedAt,
          keepMobileSidebarOpen,
          mobileDirectoryNew: keepMobileSidebarOpen ? true : undefined,
        });
      }

      function observeNativeOpen(
        root: AccountWorkbenchRoot,
        signal: AbortSignal,
        preparedRestore: boolean,
        freshDraft = false,
        adoptedLease = false,
      ) {
        const id = root.target.nativeSessionId as Parameters<
          typeof native.sessions.binding
        >[0];
        const measure = request?.measure;
        const binding = native.sessions.binding(id);
        if (!binding) return;
        if (!freshDraft) {
          const scope = draftScope(root);
          const currentInput = native.conversation.input
            .for(binding.ctx)
            .state.getSnapshot();
          if (scope.unpublished && !occupiedInput(currentInput)) {
            const restored = readDraftCheckpoint(port.loginSessionId, {
              ...root.target,
              ...scope,
            });
            if (restored)
              restoreAttachments(root, binding, undefined, restored);
          }
          void port.blankCreationIntent?.(root);
        }
        watchNativeAuthority(root, id);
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
            if (current.blank && !adoptedLease)
              port.retainBlankView?.(root, signal, () => reusableBlank(root));
            measure?.('native-open');
            markAccountRootTiming(root.signal, 'historyOpen');
            port.markSessionOpened?.(root);
            publish();
          }
          if (current.openState !== 'error' || retried) return;
          // The bounded pre-mount read already owns cold restore retries.
          if (!ready && preparedRestore) return;
          if (!ready && !freshDraft) port.retireBlankCreation?.(root);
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
        waitForDraft?: (ready: Promise<void>) => void,
        settleStagedDraft?: (claimed: boolean) => void,
        restoredModel = false,
        persisted?: DraftInput,
        adoptDraftLease?: AdoptDraftView,
        freshDraft = false,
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
        let freshBinding: SessionBinding | undefined;
        let confirmPublication: (() => Promise<boolean>) | undefined;
        const view: EmployeeAccountActiveRoot = {
          root,
          signal,
          ...(adoptDraftLease && {
            captureFreshDraftHistory() {
              const binding = freshBinding;
              if (!binding || !confirmPublication) return;
              const order = selectionOrder;
              return {
                binding,
                confirmPublication,
                current: () =>
                  order === selectionOrder &&
                  request?.signal.aborted !== false &&
                  !signal.aborted &&
                  getSelected() === view &&
                  activeRoot() === root &&
                  catalogTarget(root) === id &&
                  native.sessions.binding(id) === binding &&
                  native.layout.panelInfo.getSnapshot().activePanelId ===
                    null &&
                  port.isHostSelectionCurrent?.(root.target) === true &&
                  port.firstPrompt?.readAuthority(root).aborted === false,
              };
            },
          }),
        };
        if (adoptDraftLease) {
          confirmPublication = adoptDraftLease(signal, () => {
            const history = view.captureFreshDraftHistory?.();
            return (
              !!history?.current() &&
              history.binding.session.getSnapshot().openState === 'open' &&
              taskQueue?.isReady(view) === true
            );
          });
          if (!confirmPublication) {
            clearNext();
            return 'unavailable';
          }
        }
        clearSelected = clearNext;
        selected = view;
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
                if (freshDraft)
                  markAccountRootTiming(root.signal, 'nativeOpenStart');
                native.uiWorkspace.openSession(id);
                if (adoptDraftLease) freshBinding = native.sessions.binding(id);
                if (freshDraft)
                  markAccountRootTiming(root.signal, 'nativeOpenEnd');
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
        const binding = native.sessions.binding(id);
        if (!freshDraft && binding && current() && getSelected() === view) {
          const handoff = port.hasDraftHandoff?.(draftScope(root))
            ? port.consumeDraftHandoff?.(
                draftScope(root),
                signal,
                true,
                (payload) => {
                  if (signal.aborted || getSelected() !== view) return false;
                  const input = native.conversation.input
                    .for(binding.ctx)
                    .state.getSnapshot();
                  const draft = transferredDraft(id, payload);
                  return (
                    matchesDeferredDraft(id, payload, {
                      text: input.draft,
                      references: input.occurrences,
                    }) &&
                    !conversation.resolveDraftAttachments(input.attachmentIds)
                      .length &&
                    (draft === undefined ||
                      (!hasNewerNativeDraft(id, draft) &&
                        !hasConflictingDraft(persisted, draft) &&
                        (!input.draft ||
                          input.draft ===
                            (typeof draft === 'string' ? draft : draft.text))))
                  );
                },
              )
            : undefined;
          if (handoff) {
            const { blocks } = native.conversation;
            const store = blocks.storeFor(id);
            const reading = { reason: '正在打开会话…' };
            if (!store.getSnapshot()) blocks.set(id, reading);
            const ready = handoff
              .then((transferred) => {
                settleStagedDraft?.(!!transferred);
                restoreHandoff(
                  root,
                  binding,
                  transferred,
                  view,
                  restoredModel,
                  persisted,
                );
              })
              .catch(() => {
                settleStagedDraft?.(false);
                if (!signal.aborted)
                  native.conversation.input
                    .for(binding.ctx)
                    .notify('error', '暂时无法恢复草稿，请重新打开会话。');
              })
              .finally(() => {
                if (store.getSnapshot() === reading) blocks.set(id, undefined);
                if (!signal.aborted)
                  observeNativeOpen(
                    root,
                    signal,
                    preparedRestore,
                    false,
                    !!adoptDraftLease,
                  );
              });
            waitForDraft?.(ready);
            publish();
            return 'committed';
          }
          settleStagedDraft?.(false);
          restoreAttachments(root, binding, undefined, persisted);
        }
        publish();
        observeNativeOpen(
          root,
          signal,
          preparedRestore,
          freshDraft,
          !!adoptDraftLease,
        );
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
          prefill?: string;
          restoreOnly?: boolean;
          opening?: WorkbenchThreadOpening;
          keepMobileSidebarOpen?: () => boolean;
          mobileDirectoryNew?: true;
          focusComposer?: false;
          workspaceStartedAt?: number;
        } = {},
      ): Promise<EmployeeAccountActiveRoot | null> | undefined {
        if (active.aborted || caller?.aborted) return;
        if (
          create &&
          !options.restoreOnly &&
          request?.creating?.workspaceId === selection.workspaceId &&
          request.creating.employeeInstanceId ===
            selection.employeeInstanceId &&
          request.creating.threadId === selection.threadId &&
          !request.signal.aborted &&
          (source !== 'plugin' || !options.admission)
        ) {
          request.prefill ??= options.prefill;
          if (options.mobileDirectoryNew && request.mobileDirectoryNew)
            native.layout.selectPanel(employeeNewSessionPendingPanel);
          return request.completion;
        }
        const view = getSelected();
        const root = view?.root;
        const focusedEmployee =
          root?.target.workspaceId === selection.workspaceId &&
          root.target.employeeInstanceId === selection.employeeInstanceId;
        let historicalThreadId: string | undefined;
        if (create && !options.restoreOnly && view && root && focusedEmployee) {
          if (
            !options.admission &&
            !selection.threadId &&
            (!request?.creating || request.signal.aborted) &&
            port.isHostSelectionCurrent?.(root.target) !== false &&
            catalogTarget(root) === root.target.nativeSessionId &&
            reusableBlank(root)
          ) {
            native.layout.selectPanel(null);
            prepareComposer(view, options.prefill);
            return Promise.resolve(view);
          }
          if (!isUnpublished(root) || !eligibleBlank(root))
            historicalThreadId = root.target.threadId;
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
        const preparingNew = create;
        const restorationVersion = options.restoreOnly
          ? employeeFor(selection.employeeInstanceId)?.currentVersion.id
          : undefined;
        let restoredThreadId = selection.threadId;
        const order = ++selectionOrder;
        releaseCancelledCreation?.();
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
        const current = new AbortController();
        // The shared native catalog becomes ready on the first draft
        // selection. Its automatic restore must yield to the admitted root.
        const previousView = activeRoot();
        const deferNavigation =
          initial ||
          preparingNew ||
          (previousView !== null && isUnpublished(previousView)) ||
          ('mode' in port.initial && !selected && source === 'user');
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
          order,
          controller: current,
          signal,
          ...(startupRoot && { startupRestore: true }),
          completion,
          prefill: options.prefill,
          workspaceStartedAt: options.workspaceStartedAt ?? Date.now(),
          measure: beginAccountViewTiming(
            create ? 'create' : initial ? 'initial' : 'switch',
          ),
          ...(preview && { preview }),
          ...(preparingNew && {
            creating: selection,
            creationReceipt,
            mobileDirectoryNew: options.mobileDirectoryNew,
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
            options.mobileDirectoryNew &&
            currentIntent() &&
            native.layout.panelInfo.getSnapshot().activePanelId ===
              employeeNewSessionPendingPanel
          ) {
            const reopenSidebar = options.keepMobileSidebarOpen?.();
            native.layout.selectPanel(null);
            if (reopenSidebar) native.layout.toggleSidebar();
          }
          if (
            !active.aborted &&
            order === selectionOrder &&
            request?.controller === current &&
            (request.preview || request.creating)
          )
            publish();
          if (
            !active.aborted &&
            currentIntent() &&
            withdrawn &&
            native.layout.panelInfo.getSnapshot().activePanelId === null
          )
            native.layout.selectPanel(unavailable);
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
              rollbackDraft?: () => void;
              legacyModel?: NonNullable<
                EmployeeDraftHandoff['legacy']
              >['model'];
              restoredModel?: boolean;
              persistedDraft?: DraftInput;
              navigation?: AbortSignal;
            }
          | undefined;
        let catalogTimer: ReturnType<typeof setTimeout> | undefined;
        let stopCatalogWait: (() => void) | undefined;
        let admittedRoot: AccountWorkbenchRoot | undefined;
        let resumeOpen: (() => void) | undefined;
        let focusWarmComposer: (() => void) | undefined;
        let reclaimedBlank: string | undefined;
        let restoringOwnedDraft = false;
        let confirmingSchedule = false;
        let confirmedWarmDraft = false;
        let draftViewLease:
          | {
              root: AccountWorkbenchRoot;
              adopt: AdoptDraftView;
              kind: 'fresh' | 'restored';
            }
          | undefined;
        const canReuseBlank = (root: AccountWorkbenchRoot) =>
          reusableBlank(root, selection.threadId === root.target.threadId);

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
          const savedScope = draftScope(root);
          if (draftScopeCurrent(savedScope))
            opening.persistedDraft =
              (savedScope.unpublished &&
                readDraftCheckpoint(port.loginSessionId, {
                  ...root.target,
                  ...savedScope,
                })) ||
              readScopedNativeDraft(id);
          try {
            const handoff = port.consumeDraftHandoff?.(
              savedScope,
              scope,
              false,
              (payload) =>
                matchesDeferredDraft(id, payload, opening.persistedDraft),
            );
            if (handoff) {
              const transferred = await handoff;
              if (transferred && draftScopeCurrent(savedScope)) {
                if (
                  !scope.aborted &&
                  currentIntent() &&
                  rootFor(root.target) === root
                ) {
                  const draft = transferredDraft(id, transferred);
                  const changed =
                    draft !== undefined &&
                    !transferred.replacePersistedDraft &&
                    (hasNewerNativeDraft(id, draft) ||
                      hasConflictingDraft(opening.persistedDraft, draft));
                  if (!changed) opening.legacyModel = transferred.legacy?.model;
                  if (draft !== undefined && !changed) {
                    opening.rollbackDraft = stageNativeDraftValue(id, draft);
                    if (transferred.replacePersistedDraft)
                      opening.persistedDraft = draft;
                    scope.addEventListener(
                      'abort',
                      () => opening.rollbackDraft?.(),
                      { once: true },
                    );
                  }
                }
              }
              if (scope.aborted || !currentIntent()) return;
            }
          } catch (reason) {
            if (!scope.aborted) failed(reason);
            return;
          }
          if (
            !opening.rollbackDraft &&
            opening.persistedDraft &&
            !hasNewerNativeDraft(id, opening.persistedDraft)
          )
            stageNativeDraftValue(id, opening.persistedDraft);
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
              const startupBinding =
                attempt === 0 && currentStartup(root)
                  ? native.sessions.binding(id)
                  : undefined;
              const startupRetention = startupBinding
                ? native.sessions.retainInfo(id).getSnapshot()
                : undefined;
              const startupState = startupRetention?.connectionCount
                ? startupBinding?.session.getSnapshot()
                : undefined;
              if (startupState?.openState === 'error' && startupState.openError)
                throw startupState.openError;
              markAccountRootTiming(root.signal, 'retainStart');
              let binding: SessionBinding | undefined;
              if (startupBinding && startupRetention?.retainedBy.mainView) {
                // Stock retain publishes the catalog before calling open.
                // Let that reference own the first read and share its result.
                binding = await waitForStartupHistory(
                  native.sessions,
                  id,
                  startupBinding,
                  preparing,
                );
              }
              preparing.throwIfAborted();
              if (!binding && stopped) throw expired;
              const waitedState = binding?.session.getSnapshot();
              if (
                !binding ||
                native.sessions.binding(id) !== binding ||
                (!waitedState?.removed && waitedState?.openState !== 'error')
              ) {
                // Keep the history connected until the workbench commits it.
                reference = native.sessions.retain(id, {
                  source: 'allriceAccountOpening',
                  signal: preparing,
                });
                scope.addEventListener('abort', release, { once: true });
                scope.throwIfAborted();
                // Guide readiness is independent of native history.
                if (attempt === 0 && preparingNew)
                  guideCatalog?.prepare(root, scope);
                [binding] = await Promise.all([
                  reference.ready,
                  preparingNew ? port.blankCreationIntent?.(root) : undefined,
                ]);
              }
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
              if (
                opening.legacyModel &&
                savedScope.unpublished &&
                !port.firstPrompt?.wasAccepted(root)
              ) {
                const result = await native
                  .get('remote')
                  ?.session.selectModel({
                    sessionId: id,
                    ...opening.legacyModel,
                  })
                  .catch(() => undefined);
                preparing.throwIfAborted();
                if (!currentIntent() || rootFor(root.target) !== root) return;
                opening.restoredModel = result?.ok === true;
              }
              opening.opened = true;
              // Commit the confirmed warm editor before yielding to React's
              // scheduler. The sidebar's selection highlight can wait a frame.
              if (confirmedWarmDraft && resumeOpen) {
                flushSync(resumeOpen);
                focusWarmComposer?.();
                focusWarmComposer = undefined;
              } else resumeOpen?.();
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
          if (reclaimedBlank === root.target.threadId) {
            if (restoringOwnedDraft) {
              if (!isUnpublished(root)) return 'unavailable';
            } else if (!scheduleReady) {
              if (!confirmingSchedule) {
                confirmingSchedule = true;
                void waitForBlankReuse(signal).then(() => {
                  confirmingSchedule = false;
                  resumeOpen?.();
                }, failed);
              }
              return 'pending';
            } else if (!canReuseBlank(root)) return 'unavailable';
          }
          if (create && !options.restoreOnly) {
            const row = directoryRow(root);
            if (
              row?.teamSession ||
              row?.running ||
              row?.activeRunIds?.length ||
              row?.pendingInteraction ||
              scheduled.has(root.target.nativeSessionId)
            ) {
              port.retireBlankCreation?.(root);
              return 'unavailable';
            }
          }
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
          // Startup still joins the native restore after both catalogs.
          // A warm selection receipt can start the guarded history follow
          // as soon as the native session exists. Mount still needs membership.
          if (
            root === startupRoot
              ? !member || workspaces.phase !== 'ready'
              : !member &&
                (!preparingNew ||
                  port.isHostSelectionCurrent?.(root.target) !== true)
          )
            return 'pending';
          const id = native.sessions.list
            .getSnapshot()
            .ids.find((id) => id === nativeSessionId);
          if (!id) return 'pending';
          markAccountRootTiming(root.signal, 'nativeSessionSeen');
          const binding = native.sessions.binding(id);
          if (binding && revokedBindings.has(binding)) return 'pending';
          const fresh =
            draftViewLease?.root === root &&
            draftViewLease.kind === 'fresh' &&
            confirmedWarmDraft &&
            !preparation
              ? draftViewLease
              : undefined;
          if (fresh && !member) return 'pending';
          const state = fresh && binding?.session.getSnapshot();
          const scope = fresh && draftScope(root);
          // A freshly allocated UUID with its empty intent durably owned
          // can use the DSH blank Composer before its first history frame.
          const adoptFreshDraft =
            fresh &&
            scope?.unpublished &&
            draftScopeCurrent(scope) &&
            eligibleBlank(root) &&
            port.isHostSelectionCurrent?.(root.target) === true &&
            port.firstPrompt?.readAuthority(root).aborted === false &&
            !port.firstPrompt.read(root) &&
            (!state ||
              (state.blank &&
                !state.removed &&
                !state.running &&
                !state.promptAttempted &&
                state.openState !== 'error')) &&
            (!binding ||
              !occupiedInput(
                native.conversation.input.for(binding.ctx).state.getSnapshot(),
              )) &&
            !port.hasDraftHandoff?.(scope) &&
            !parkedAttachments.has(parkedDraftKey(scope)) &&
            !legacySelections.has(root.signal) &&
            !readScopedNativeDraft(id) &&
            !readDraftCheckpoint(port.loginSessionId, {
              ...root.target,
              ...scope,
            }) &&
            !readDraftMigration(port.loginSessionId, {
              ...root.target,
              ...scope,
            }) &&
            !accountDraftSubmission(port.loginSessionId, {
              ...root.target,
              ...scope,
            }).read()
              ? fresh.adopt
              : undefined;
          const adoptDraftLease =
            adoptFreshDraft ??
            (draftViewLease?.root === root && draftViewLease.kind === 'restored'
              ? draftViewLease.adopt
              : undefined);
          const prepareNow =
            !adoptFreshDraft &&
            (preparingNew ||
              root === startupRoot ||
              port.hasDraftHandoff?.(draftScope(root))) &&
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
          if (adoptFreshDraft) guideCatalog?.prepare(root, signal);
          stopCatalogWait?.();
          if (prepareNow) {
            if (preparation?.root !== root) return 'unavailable';
            if (!preparation.opened) return 'opening';
          }
          committing = true;
          const composerReveal = confirmedWarmDraft ? { order } : undefined;
          if (composerReveal) deferredSidebarHighlight = composerReveal;
          try {
            const draft: { ready?: Promise<void> } = {};
            const openNative = () =>
              commit(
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
                (ready) => {
                  draft.ready = ready;
                },
                (claimed) => {
                  if (!preparation) return;
                  if (!claimed) preparation.rollbackDraft?.();
                  preparation.rollbackDraft = undefined;
                },
                preparation?.restoredModel,
                preparation?.persistedDraft,
                adoptDraftLease,
                !!adoptFreshDraft,
              );
            const outcome = adoptFreshDraft
              ? flushSync(() => {
                  markAccountRootTiming(root.signal, 'flushStart');
                  return openNative();
                })
              : openNative();
            if (adoptFreshDraft) markAccountRootTiming(root.signal, 'flushEnd');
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
              if (request?.controller === current && request.prefill)
                request.prefillThreadId = root.target.threadId;
              // Opening the native session consumes the layout navigation.
              // A newer selection, closing the caller or revocation still wins.
              const finishOpening = () => {
                const currentView =
                  currentIntent() && request?.controller === current
                    ? getSelected()
                    : null;
                if (preparingNew && currentView) {
                  const prefill = request?.prefill;
                  if (scheduleReady && request?.controller === current)
                    request.prefill = undefined;
                  focusWarmComposer = prepareComposer(
                    currentView,
                    scheduleReady ? prefill : undefined,
                    options.focusComposer !== false && source !== 'plugin',
                    confirmedWarmDraft,
                  );
                  if (prefill && !scheduleReady) {
                    const waiting = new AbortController();
                    const prefillSignal = AbortSignal.any([
                      waiting.signal,
                      currentView.signal,
                      ...(caller ? [caller] : []),
                    ]);
                    const checkPanel = () => {
                      if (
                        native.layout.panelInfo.getSnapshot().activePanelId !==
                        null
                      ) {
                        waiting.abort();
                        if (request?.controller === current)
                          request.prefill = undefined;
                      }
                    };
                    const off = native.layout.panelInfo.subscribe(checkPanel);
                    checkPanel();
                    const prefillCurrent = () =>
                      !prefillSignal.aborted &&
                      currentIntent() &&
                      getSelected() === currentView;
                    void waitForBlankReuse(prefillSignal)
                      .catch(() => {})
                      .then(() => {
                        const apply = prefillCurrent();
                        if (request?.controller === current)
                          request.prefill = undefined;
                        if (apply) {
                          prepareComposer(currentView, prefill, false);
                        }
                      })
                      .finally(off);
                  }
                }
                const notice =
                  currentView && verifyLegacySelection(currentView);
                if (typeof notice === 'string') {
                  const currentBinding = native.sessions.binding(id);
                  if (currentBinding)
                    native.conversation.input
                      .for(currentBinding.ctx)
                      .notify('info', notice);
                }
                finish(currentView);
                current.abort();
              };
              if (draft.ready) void draft.ready.then(finishOpening);
              else finishOpening();
              if (adoptFreshDraft) {
                focusWarmComposer?.();
                focusWarmComposer = undefined;
              }
            }
            return outcome;
          } finally {
            committing = false;
            if (signal.aborted) cancel();
            if (composerReveal)
              queueMicrotask(() => {
                requestAnimationFrame(() => {
                  if (deferredSidebarHighlight !== composerReveal) return;
                  deferredSidebarHighlight = undefined;
                  if (!active.aborted) publish();
                });
              });
          }
        }
        if (!initial || preparingNew)
          port.onSelectionStarted?.(signal, create ? undefined : selection);
        if (options.mobileDirectoryNew && !signal.aborted) {
          const employeeVersion = employeeFor(selection.employeeInstanceId)
            ?.currentVersion.id;
          const checkTarget = () => {
            if (
              queryDocument.isDenied(selection) ||
              port.getDirectory()?.workspace.workspaceId !==
                selection.workspaceId ||
              employeeFor(selection.employeeInstanceId)?.currentVersion.id !==
                employeeVersion
            )
              current.abort();
          };
          const offAccess = queryDocument.subscribeAccess(checkTarget);
          const offDirectory = port.subscribeDirectory(checkTarget);
          signal.addEventListener(
            'abort',
            () => {
              offAccess();
              offDirectory();
            },
            { once: true },
          );
          // Selecting a DSH main panel collapses its mobile drawer in the same update.
          native.layout.selectPanel(employeeNewSessionPendingPanel);
        }
        if (deferNavigation) {
          const expectedPanel =
            native.layout.panelInfo.getSnapshot().activePanelId;
          const openedPanel = () => {
            const panel = native.layout.panelInfo.getSnapshot().activePanelId;
            if (!committing && panel !== expectedPanel) current.abort();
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
        function releaseAfterFocus(
          root: AccountWorkbenchRoot,
          confirmation: Promise<void> | undefined,
          retryOnReconnect = false,
        ) {
          if (!confirmation || root.signal.aborted) return releaseComposer();
          let offReconnect: (() => void) | undefined;
          const release = () => {
            offReconnect?.();
            if (releaseCancelledCreation === release)
              releaseCancelledCreation = undefined;
            root.signal.removeEventListener('abort', release);
            releaseComposer();
          };
          if (retryOnReconnect) releaseCancelledCreation = release;
          root.signal.addEventListener('abort', release, { once: true });
          const settled = (pending: Promise<void>) => {
            observeFocus(root, pending);
            void pending.then(release, (reason: unknown) => {
              if (
                !retryOnReconnect ||
                active.aborted ||
                order !== selectionOrder ||
                rootFor(root.target) !== root ||
                !(
                  reason instanceof DOMException && reason.name === 'AbortError'
                )
              )
                return release();
              offReconnect = port.sessionMuxBudget?.subscribe(() => {
                offReconnect?.();
                offReconnect = undefined;
                if (
                  active.aborted ||
                  order !== selectionOrder ||
                  activeRoot() !== root ||
                  rootFor(root.target) !== root
                )
                  return release();
                const recheck = port.onSelectionFocused?.(root.target);
                if (recheck) settled(recheck);
                else if (port.isHostSelectionCurrent?.(root.target) !== false)
                  release();
              });
            });
          };
          settled(confirmation);
        }
        if (preparingNew) {
          request.cancelAndRestore = () => {
            if (signal.aborted) return;
            const restore =
              dispatched &&
              previous &&
              activeRoot() === previous &&
              rootFor(previous.target) === previous;
            restoringComposer = Boolean(restore);
            // Only the automation gesture can abandon this create in place.
            dispatched = false;
            current.abort();
            if (!restore) return;
            queueMicrotask(() => {
              if (
                active.aborted ||
                order !== selectionOrder ||
                activeRoot() !== previous ||
                rootFor(previous.target) !== previous
              )
                return releaseComposer();
              releaseAfterFocus(
                previous,
                port.onSelectionFocused?.(previous.target),
                true,
              );
            });
          };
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
          if (denied && preparingNew && root) port.retireBlankCreation?.(root);
          if (denied && root) {
            keepalive.withdraw(root);
            if (activeRoot() === root || root === startupRoot) {
              dispatched = false;
              current.abort();
              withdrawCurrent(false, false, root);
              return;
            }
          }
          if (options.restoreOnly && isAccountThreadDataUnavailable(reason)) {
            const retired = activeRoot();
            if (retired?.target.threadId === reason.threadId) {
              dispatched = false;
              current.abort();
              withdrawCurrent(false, true, retired);
              return;
            }
          }
          if (
            isAccountThreadDataUnavailable(reason) &&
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
          const previousDraft = isAccountPreviousDraftPending(reason)
            ? reason
            : undefined;
          error =
            previousDraft?.message ??
            (denied ? '当前会话不可用' : '暂时无法打开会话');
          if (recover || (preparingNew && !denied && source !== 'plugin')) {
            const target = recover ? root.target : selection;
            const prefill = request?.prefill;
            const canRestore = () =>
              !isAccountDraftRestoreUnavailable(reason) &&
              !!restoredThreadId &&
              !!restorationVersion &&
              employeeFor(selection.employeeInstanceId)?.currentVersion.id ===
                restorationVersion;
            let withdrawing = false;
            const next = {
              root: recover && !preparingNew ? root : undefined,
              draftScope:
                recover && preparingNew ? draftScope(root) : undefined,
              ...(options.restoreOnly && { canRestore }),
              resume() {
                if (options.restoreOnly) {
                  if (!canRestore()) return;
                  void select(
                    { ...selection, threadId: restoredThreadId },
                    true,
                    'history',
                    undefined,
                    {
                      prefill,
                      restoreOnly: true,
                      workspaceStartedAt: options.workspaceStartedAt,
                    },
                  );
                  return;
                }
                const scopeChanged =
                  (next.draftScope && !draftScopeCurrent(next.draftScope)) ||
                  (preparingNew && isAccountThreadDataUnavailable(reason));
                if (scopeChanged && !canRetryDraft(target)) return;
                if (preparingNew || !recover || rootFor(target) === root)
                  void select(
                    scopeChanged
                      ? {
                          workspaceId: target.workspaceId,
                          employeeInstanceId: target.employeeInstanceId,
                        }
                      : target,
                    preparingNew || !recover,
                    'user',
                    undefined,
                    { prefill },
                  );
              },
              ...(previousDraft?.withdraw && {
                abandonUnconfirmed: previousDraft.abandonUnconfirmed,
                withdraw() {
                  if (withdrawing || retryView !== next) return;
                  withdrawing = true;
                  void previousDraft.withdraw!(active)
                    .then(
                      () => {
                        if (retryView === next) next.resume();
                      },
                      () => {
                        if (retryView !== next) return;
                        error = previousDraft.abandonUnconfirmed
                          ? '首条消息仍在核对，请重试。'
                          : '暂时无法确认任务是否取消。';
                        publish();
                      },
                    )
                    .finally(() => {
                      withdrawing = false;
                    });
                },
              }),
            };
            retryView = next;
            next.root?.signal.addEventListener(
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
            releaseAfterFocus(retained, confirmation);
          }
          if (retryView && currentIntent()) {
            const reopenSidebar =
              options.mobileDirectoryNew && options.keepMobileSidebarOpen?.();
            native.layout.selectPanel(retryPanel);
            if (reopenSidebar && currentIntent()) native.layout.toggleSidebar();
          }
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
          const draftNeedsHost =
            root &&
            port.hasDraftHandoff?.(draftScope(root)) &&
            port.isHostSelectionCurrent?.(root.target) === false;
          // Plugin entry and recovery both need the current Host receipt.
          if (
            !create &&
            !reselectingUnconfirmed &&
            !draftNeedsHost &&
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
                ...(preparingNew && { draft: true as const }),
                ...(options.restoreOnly && { restoreOnly: true }),
                ...(historicalThreadId && { historicalThreadId }),
                ...(create && {
                  reusableBlank: canReuseBlank,
                  workspaceStartedAt: request?.workspaceStartedAt,
                  prefill: () =>
                    currentIntent() && !signal.aborted
                      ? request?.prefill
                      : undefined,
                  ...(options.restoreOnly && {
                    onCreationClaimed(threadId) {
                      restoredThreadId = threadId;
                    },
                  }),
                  onBlankReuseClaimed(threadId, ownDraft) {
                    reclaimedBlank = threadId;
                    restoringOwnedDraft = ownDraft === true;
                  },
                  blankReuseReady: () => scheduleReady,
                  waitForBlankReuse,
                  ...((options.restoreOnly ||
                    (source === 'user' && !admission)) && {
                    onDraftViewLease(root, adopt, kind) {
                      draftViewLease = { root, adopt, kind };
                    },
                  }),
                  readNativeDraftCatalog(draft) {
                    const { sessionId } = draft.session;
                    const workspaces = native.workspaces.list.getSnapshot();
                    if (
                      workspaces.phase !== 'ready' ||
                      workspaces.archivedSessionIds.some(
                        (id) => id === sessionId,
                      )
                    )
                      return;
                    confirmedWarmDraft = source === 'user';
                    return {
                      workspace: workspaces.items.find(
                        ({ workspaceId }) =>
                          workspaceId === draft.workspace.workspaceId,
                      ),
                      hasSession: native.sessions.list
                        .getSnapshot()
                        .ids.some((id) => id === sessionId),
                    };
                  },
                }),
              });
          void selectedThread
            .then((receipt) => {
              const threadId =
                typeof receipt === 'string' ? receipt : receipt.root.threadId;
              resolveCreation?.(threadId);
              if (signal.aborted) return;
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
        cancelPendingCreation() {
          if (request?.creating) request.controller.abort();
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
        refreshSidebarCatalog(
          request?.signal.aborted ? undefined : request?.creationReceipt,
        );
        if (selected && !activeRoot())
          withdrawCurrent(true, false, selected.root);
        else publish();
      });
      const offStatus = sidebarStatus.subscribe(publish);
      let offSchedule: (() => void) | undefined;
      function waitForBlankReuse(signal: AbortSignal) {
        if (scheduleReady) return Promise.resolve();
        const wait = AbortSignal.any([signal, AbortSignal.timeout(6_000)]);
        return new Promise<void>((resolve, reject) => {
          let retried: typeof retrySchedule;
          const stopped = () => {
            off();
            reject(wait.reason);
          };
          const settled = () => {
            if (scheduleReady) {
              off();
              wait.removeEventListener('abort', stopped);
              resolve();
              return;
            }
            const observation = scheduleSource?.getSnapshot();
            const retry = retrySchedule;
            if (!retry || retry === retried || !observation) return;
            if (observation.status === 'loading') return;
            // A read can already be in flight when a private root changes the
            // directory. Retry its failure even if it settles after we wait.
            queueMicrotask(() => {
              if (
                wait.aborted ||
                scheduleReady ||
                automations?.isAuthorized() === false ||
                retry === retried ||
                retry !== retrySchedule ||
                observation !== scheduleSource?.getSnapshot()
              )
                return;
              retried = retry;
              void retry(observation.readRequest).catch(() => {});
            });
          };
          const off = subscribe(settled);
          if (wait.aborted) return stopped();
          wait.addEventListener('abort', stopped, { once: true });
          settled();
        });
      }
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
          records?.flatMap(({ target }) =>
            target.kind === 'new' ? [] : [target.sessionId],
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
      const offMounted = nativeSelection.subscribe(notify);
      const offFailedFocus = port.subscribeFocusFailure?.((root) => {
        if (activeRoot() === root) withdrawCurrent(true, false);
      });
      const syncSidebarReading = () => {
        if (!active.aborted && sidebarStatus.getSnapshot() !== publishedSidebar)
          publish();
      };
      let lastReadPanel = native.layout.panelInfo.getSnapshot().activePanelId;
      const offPanel = native.layout.panelInfo.subscribe(() => {
        const panelId = native.layout.panelInfo.getSnapshot().activePanelId;
        if (panelId !== lastReadPanel) {
          lastReadPanel = panelId;
          if (deferredSidebarHighlight && panelId !== null) {
            deferredSidebarHighlight = undefined;
            publish();
          } else syncSidebarReading();
        }
        if (
          !active.aborted &&
          withdrawn &&
          (!request || request.signal.aborted) &&
          panelId === null
        )
          native.layout.selectPanel(unavailable);
      });
      document.addEventListener('visibilitychange', syncSidebarReading, {
        signal: active,
      });
      window.addEventListener('focus', syncSidebarReading, { signal: active });
      window.addEventListener('blur', syncSidebarReading, { signal: active });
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
          getFocusedRoot: getSelected,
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
      const management = port.sidebar.management;
      const archiveSettings =
        port.loginSessionId && management
          ? {
              navigation: createEmployeeArchiveSettingsNavigation(active),
              management,
              getWorkspace: () => port.getDirectory()?.workspace,
              subscribe: port.subscribeDirectory,
            }
          : undefined;
      if (archiveSettings)
        native.provide('allriceEmployeeArchiveSettings', archiveSettings);
      bindEmployeeSidebar(
        native,
        {
          ...port.sidebar,
          signal: active,
          openSettingsArchive: archiveSettings?.navigation.open,
          onMobileDirectoryVisibilityChange(visible) {
            mobileDirectoryVisible = visible;
            syncSidebarReading();
          },
          inspectEmployee: features.inspectEmployee,
          getSnapshot: () => sidebarSnapshot,
          subscribe,
          openAutomations: automations?.open,
          cancelAutomationsNavigation: automations?.cancel,
          ...(port.loginSessionId && {
            vocationalSkillsPanel,
            employeeMarket: true,
            prefetchVocationalSkills: () => prefetchVocationalSkillsRef?.(),
            EmployeePlugins: bindEmployeeDetailPlugins(
              native,
              port.principal,
              port.loginSessionId,
              selection,
              pluginNavigation.selectPluginEmployee,
              active,
              Boolean(port.brandMediaReadAuthority),
            ),
          }),
        },
        queryHub,
      );
      const loginSessionId = port.loginSessionId;
      if (loginSessionId) {
        native.inject(['conversation', 'remote', 'remote.skills'], (ctx) =>
          ctx.effect(() =>
            bindEmployeeVocationalSkills(ctx, port, selection, {
              initializeSkillDraft(view, text, skill) {
                if (getSelected() !== view || view.signal.aborted)
                  return 'session-not-ready';
                const initialize = draftSkillInitializers.get(view.root.signal);
                return initialize?.(text, skill) ?? 'session-not-ready';
              },
              onPrefetchReady(prefetch) {
                prefetchVocationalSkillsRef = prefetch;
              },
            }),
          ),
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
                  if (
                    !version ||
                    signal.aborted ||
                    authority.aborted ||
                    queryDocument.isDenied({ workspaceId, employeeInstanceId })
                  )
                    return;
                  return {
                    target: {
                      workspaceId,
                      employeeInstanceId,
                      organizationId,
                      personId,
                      loginSessionId,
                      employeeVersionId: version,
                    },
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
              },
            );
            guideCatalog = binding;
            let workbenchReady = !('threadId' in port.initial);
            const syncIndustry = () => {
              if (!workbenchReady) {
                if (!getSelected()) return;
                workbenchReady = true;
              }
              const workspace = port.getDirectory()?.workspace;
              const { organizationId, personId } = port.principal;
              if (
                workspace?.organizationId !== organizationId ||
                workspace.viewerId !== personId ||
                queryDocument.isDenied({ workspaceId: workspace.workspaceId })
              ) {
                binding.industry.setWorkspace(undefined);
                return;
              }
              const { workspaceId } = workspace;
              let query: WorkbenchQueryScope;
              try {
                query = queryHub.openWorkspaceScope(
                  workspaceId,
                  'new-session-guide',
                );
              } catch {
                binding.industry.setWorkspace(undefined);
                return;
              }
              const roster = employeeChoices(workspace)
                .map(
                  (employee) =>
                    [
                      employeeChoiceId(employee),
                      employee.currentVersion.id,
                    ] as const,
                )
                .sort(([left], [right]) => left.localeCompare(right));
              binding.industry.setWorkspace({
                scope: {
                  organizationId,
                  personId,
                  workspaceId,
                  loginSessionId,
                },
                query,
                versions: new Map(roster),
                rosterKey: JSON.stringify(roster),
              });
            };
            const stopDirectory = port.subscribeDirectory(syncIndustry);
            const stopStartup = subscribe(() => {
              if (!getSelected()) return;
              stopStartup();
              syncIndustry();
            });
            const stopRead = port.subscribeQueryReadAuthority?.(syncIndustry);
            const stopAccess = queryDocument.subscribeAccess(syncIndustry);
            const revalidateIndustry = () => {
              const panel = native.layout.panelInfo.getSnapshot().activePanelId;
              if (
                panel === null ||
                panel === employeeNewSessionPendingPanel ||
                panel === vocationalSkillsPanel
              )
                void binding.industry.refreshPending()?.catch(() => {});
            };
            const refreshVisibleIndustry = () => {
              if (document.hidden) return;
              binding.industry.markStale();
              revalidateIndustry();
            };
            document.addEventListener(
              'visibilitychange',
              refreshVisibleIndustry,
              {
                signal: active,
              },
            );
            const stopPanel =
              native.layout.panelInfo.subscribe(revalidateIndustry);
            const stopIndustry = subscribeIndustryPackChanges(
              (_source, confirmed) => {
                binding.industry.invalidate(confirmed);
                revalidateIndustry();
              },
              active,
            );
            syncIndustry();
            return () => {
              stopDirectory();
              stopStartup();
              stopRead?.();
              stopAccess();
              stopPanel();
              stopIndustry();
              document.removeEventListener(
                'visibilitychange',
                refreshVisibleIndustry,
              );
              if (guideCatalog === binding) guideCatalog = undefined;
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
          verifyLegacySelection,
          (root) => port.captureDraftSelection?.(root),
        );
        native.effect(() =>
          native.slots.inject('conversation.input.dock', () =>
            native.slots.register(
              { name: 'conversation.input.dock', id: 'allrice-restored-model' },
              (props: PropsRuntime<'conversation.input.dock'>) => {
                const view = useSyncExternalStore(
                  subscribe,
                  () => {
                    const selected = getSelected();
                    if (
                      selected?.root.target.nativeSessionId ===
                        props.sessionId &&
                      legacySelections.get(selected.root.signal)?.remaining
                        .model
                    )
                      return selected;
                    return null;
                  },
                  () => null,
                );
                if (!view) return null;
                return createElement(
                  StatusNotice,
                  null,
                  legacyModelNotice,
                  createElement(
                    Button,
                    {
                      onClick: () => {
                        void confirmCurrentModel(view);
                      },
                    },
                    '继续使用当前模型',
                  ),
                );
              },
            ),
          ),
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
              startNewSession(employee.id, { prefill: prompt });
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
            if (
              !result.success ||
              port.getDirectory()?.workspace.workspaceId !==
                result.data.workspaceId
            )
              return;
            automations?.cancel();
            if (result.data.threadId) select(result.data, false);
            else startNewSession(result.data.employeeInstanceId);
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
            if (
              !result.success ||
              port.getDirectory()?.workspace.workspaceId !==
                result.data.workspaceId
            )
              return;
            automations?.cancel();
            if ('threadId' in result.data)
              select(result.data, false, 'history');
            else
              startNewSession(result.data.employeeInstanceId, {
                source: 'history',
              });
          },
          { signal: active },
        );
      }
      port.bindWorkspaceContributions?.(native, selection);
      publish();
      // The first catalog may already be loaded. Keep it ahead of the native
      // fallback navigation once the A1 guarded Session becomes visible.
      queueMicrotask(() => {
        if (request) return;
        if ('threadId' in port.initial) select(port.initial, false, 'initial');
        else
          startNewSession(port.initial.employeeInstanceId, {
            prefill: port.initialPrefill,
            source: port.restoringDraftHistory ? 'history' : 'initial',
            workspaceStartedAt: port.initialWorkspaceStartedAt,
          });
      });
      const clear = () => {
        releaseCancelledCreation?.();
        offDirectory();
        offStatus();
        offMounted();
        offFailedFocus?.();
        offPanel();
        closeQueries();
        clearSelected?.();
        offPrompt?.();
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
