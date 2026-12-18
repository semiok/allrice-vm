import { createAccountReadLifetime } from './employee-account-read-lifetime';
import {
  bindEmployeeDetailPlugins,
  type EmployeePluginSelectionAdmission,
} from './employee-detail-plugins';
import { bindEmployeeAntCollab } from './employee-ant-collab.js';
import {
  createElement,
  type ComponentProps,
  useLayoutEffect,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  Button,
  ComposerFrame,
  createWorkbenchQueryDocument,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusNotice,
  UserMessageBubble,
  WorkbenchQueryProvider,
  type WorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { Context } from '@deepseek-ai/cordis';
import { IconDatabaseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConversationController } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import {
  brandMediaModule,
  DEntrySelectionInputSchema,
  accountStartupSelectionSchema,
  type AccountStartupSelection,
  type DEntrySelectionInput,
  type DEntryDelegationStatus,
  type DEntryDelegationTeam,
  type DEntryAccountWorkbenchRoot,
  type AccountAntCollabViewState,
  type AccountAntCollabState,
  type AccountDraftModelCatalog,
  type AccountDraftModelCatalogInput,
  type DEntryDraftModel,
} from '@allrice/contracts';
import {
  employeeChoice,
  employeeChoiceId,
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
import { bindEmployeeBrandMedia } from './employee-brand-media';
import { bindEmployeePluginCarrier } from './employee-plugin-carrier';
import { trackEmployeePluginSelection } from './employee-plugin-carrier-selection';
import { readEmployeePluginGrant } from './employee-plugin-carrier-http';
import { bindEmployeeAccountPanels } from './employee-account-panels';
import {
  PendingNewSession,
  UnavailableSavedSession,
} from './employee-account-navigation-panels';
import { bindEmployeeAutomations } from './employee-automations';
import {
  getScheduleSnapshot,
  hasAccountScheduleDirectory,
  subscribeScheduleDirectory,
} from '../../../apps/web/lib/d-entry/schedule-directory';
import { bindEmployeeNewSessionGuide } from './employee-new-session-guide';
import {
  EmployeeSessionDraft,
  EmployeeSessionDraftView,
  waitForDraftSnapshot,
  type DraftModel,
  type DraftModelPickerProps,
} from './employee-session-draft.js';
import draftStyles from './employee-new-session-guide.module.css';
import { watchGuideIndustry } from './employee-new-session-guide-catalog';
import { bindEmployeeAccountTaskQueue } from './employee-account-task-queue';
import { bindEmployeeDelegationCard } from './employee-delegation-card';
import { bindEmployeeMemoryToolViews } from './employee-memory-tool-view';
import { checkEmployeeMemoryReceipt } from '../../../apps/web/lib/memory/employee-memory-client';
import {
  bindEmployeeChildHistory,
  bindEmployeeDelegationSidebar,
} from './employee-delegation-sidebar';
import { bindEmployeeDelegationTeam } from './employee-delegation-team';
import {
  bindEmployeeVocationalSkills,
  vocationalSkillsPanel,
} from './employee-vocational-skills';
import { bindEmployeeScienceMention } from './employee-science-mention';
import { bindSciencePackQueryHub } from './employee-science-pack-http';
import { bindEmployeeScienceReviewBoard } from './employee-science-review-board';

// The account owns the model picker and first-send notices. The draft
// supplies its editor and native Team switch independently of those controls.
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

function AccountDraftModelPicker({
  models,
  selected,
  disabled,
  loading,
  onSelect,
}: DraftModelPickerProps) {
  const label = ({ label, reasoningEffort }: DraftModel) =>
    reasoningEffort
      ? [
          label + ' ',
          createElement(
            'span',
            { key: 'effort', className: draftStyles.draftEffort },
            reasoningEffort[0]?.toUpperCase() + reasoningEffort.slice(1),
          ),
        ]
      : label;
  const fallback = loading
    ? '正在加载模型…'
    : models.length
      ? '选择模型'
      : '模型不可用';
  return createElement(
    Select<string>,
    {
      value: selected?.key ?? '',
      disabled,
      onValueChange: (key: string | null) => {
        if (key) onSelect(key);
      },
    },
    createElement(
      SelectTrigger,
      { 'aria-label': '选择模型', title: selected?.label ?? fallback },
      createElement(
        SelectValue,
        null,
        createElement(
          'span',
          { className: draftStyles.draftModelText },
          selected ? label(selected) : fallback,
        ),
        createElement(IconDatabaseOutlineRegular, {
          size: 16,
          className: draftStyles.draftModelIcon,
        }),
      ),
    ),
    createElement(
      SelectContent,
      null,
      models.map((model) =>
        createElement(
          SelectItem,
          { key: model.key, value: model.key },
          label(model),
        ),
      ),
    ),
  );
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

interface EmployeeAccountQueries {
  /** Join the exact committed root and a server-verified module lifetime. */
  openScope(
    view: EmployeeAccountActiveRoot,
    module: { moduleId: string; moduleRevision: number },
    authority: AbortSignal,
  ): WorkbenchQueryScope;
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
    team?: AccountAntCollabState,
    model?: DEntryDraftModel,
  ): void;
  subscribeDraftModelCatalog?(listener: () => void): () => void;
  bindScheduleAccess?(
    access: Pick<WorkbenchQueryDocument, 'isDenied' | 'subscribeAccess'>,
  ): () => void;
  readDraftReceipt?(
    selection: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    signal: AbortSignal,
    threadId?: string,
  ): Promise<
    | {
        threadId: string;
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
    read: (nativeSessionId: string) => number | undefined,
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
  readDelegation?(
    id: string,
    signal: AbortSignal,
  ): Promise<DEntryDelegationStatus>;
  retainTeamHistory?(
    source: DEntryAccountWorkbenchRoot,
    nativeSessionId: string,
    signal: AbortSignal,
  ): void;
  readDelegationTeam?(
    root: DEntryAccountWorkbenchRoot,
    signal: AbortSignal,
  ): Promise<DEntryDelegationTeam>;
  antCollab?(
    root: DEntryAccountWorkbenchRoot,
    wanted:
      | AccountAntCollabViewState
      | { readbackGrantEpoch: string; rootProof: string }
      | undefined,
    signal: AbortSignal,
    /** Stop waiting to send without cancelling a write already on the wire. */
    beforeDispatch?: AbortSignal,
  ): Promise<AccountAntCollabViewState>;
  /** Right-panel/settings owners use the current committed grant. */
  bindWorkspaceContributions?(
    ctx: Context,
    selection: EmployeeAccountSelection,
  ): void;
  /** The navigation signal ends on commit or on abandonment. */
  onSelectionStarted?(signal: AbortSignal): void;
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

const documentQueries = new WeakMap<
  EmployeeAccountWorkbenchPort,
  WorkbenchQueryDocument
>();

function documentQueriesFor(port: EmployeeAccountWorkbenchPort) {
  let queries = documentQueries.get(port);
  if (!queries) {
    queries = createWorkbenchQueryDocument(
      {
        documentGeneration: crypto.randomUUID(),
        organizationId: port.principal.organizationId,
        personId: port.principal.personId,
      },
      port.signal,
    );
    documentQueries.set(port, queries);
  }
  return queries;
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
      'conversation',
      'remote',
      'remote.session',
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
        modelRead?: number;
        modelAccount?: string;
        threadId?: string;
        receivedCreation?: true;
        opening?: AccountWorkbenchRoot;
        revealing?: boolean;
        releasePending?: () => void;
        teamPreference?: AccountAntCollabViewState;
      };
      let draft: DraftOwner | undefined;
      const retainedDrafts = new Map<string, DraftOwner>();
      const draftKey = (owner: DraftOwner) => {
        const { workspaceId, employeeInstanceId } = owner.view.scope;
        return employeeControllerKey(workspaceId, employeeInstanceId);
      };
      let draftGeneration = 0;
      let taskQueue:
        ReturnType<typeof bindEmployeeAccountTaskQueue> | undefined;
      const stagingThreads = new Set<string>();
      const firstMessageTitles = new WeakMap<AccountWorkbenchRoot, string>();
      let teamSidebar:
        ReturnType<typeof bindEmployeeDelegationSidebar> | undefined;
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
      let pluginPreflight:
        | {
            employeeInstanceId: string;
            preserveDuringWithdrawal(withdraw: () => void): void;
          }
        | undefined;
      const rootFor = (selection: DEntrySelectionInput) =>
        findAccountWorkbenchRoot(
          port.principal,
          port.getDirectory(),
          selection,
        );
      const nativeSelection = trackEmployeePluginSelection(native);
      const observedDrafts = new WeakMap<AccountWorkbenchRoot, boolean>();
      const scheduleSeat = 'sidebar.session.row.leading';
      type ScheduleSource = HostObservable<{
        settled: boolean;
        status: 'loading' | 'ready' | 'error';
        records: readonly { sessionId: string; status: string }[];
      }>;
      let scheduleSource: ScheduleSource | undefined;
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
      const directoryReadAuthority = port.queryReadAuthority?.bind(port);
      const queryDocument = documentQueriesFor(port);
      const offScheduleAccess = port.bindScheduleAccess?.(queryDocument);
      if (offScheduleAccess)
        active.addEventListener('abort', offScheduleAccess, { once: true });
      const effectiveReadAuthority = () => directoryReadAuthority?.() ?? active;
      const workspaceControllers = new Map<string, AbortController>();
      const employeeControllers = new Map<
        string,
        {
          controller: AbortController;
          workspaceSignal: AbortSignal;
          signal: AbortSignal;
          version?: string;
        }
      >();
      const activeEmployeeScopes = new Map<string, WorkbenchQueryScope>();
      const activeWorkspaceScopes = new Map<string, WorkbenchQueryScope>();
      const documentAuthorityCache = new WeakMap<AbortSignal, AbortSignal>();
      const scopedAuthorityCache = new WeakMap<
        AbortSignal,
        WeakMap<AbortSignal, AbortSignal>
      >();
      const employeeControllerKey = (
        workspaceId: string,
        employeeInstanceId: string,
      ) => JSON.stringify([workspaceId, employeeInstanceId]);
      const employeeScopeKey = (
        workspaceId: string,
        employeeInstanceId: string,
        moduleId: string,
      ) => JSON.stringify([workspaceId, employeeInstanceId, moduleId]);
      const workspaceScopeKey = (workspaceId: string, moduleId: string) =>
        JSON.stringify([workspaceId, moduleId]);

      function documentLifetimeAuthority(admitted: AbortSignal) {
        let combined = documentAuthorityCache.get(admitted);
        if (!combined) {
          combined =
            admitted === active ? active : AbortSignal.any([active, admitted]);
          documentAuthorityCache.set(admitted, combined);
        }
        return combined;
      }

      function combinedLifetimeAuthority(
        ownerSignal: AbortSignal,
        admitted: AbortSignal,
      ) {
        let byAdmitted = scopedAuthorityCache.get(ownerSignal);
        if (!byAdmitted) {
          byAdmitted = new WeakMap();
          scopedAuthorityCache.set(ownerSignal, byAdmitted);
        }
        let combined = byAdmitted.get(admitted);
        if (!combined) {
          combined = AbortSignal.any([active, ownerSignal, admitted]);
          byAdmitted.set(admitted, combined);
        }
        return combined;
      }

      function workspaceLifetimeSignal(workspaceId: string) {
        let controller = workspaceControllers.get(workspaceId);
        if (!controller || controller.signal.aborted) {
          controller = new AbortController();
          workspaceControllers.set(workspaceId, controller);
        }
        return controller.signal;
      }

      function employeeLifetimeSignal(
        workspaceId: string,
        employeeInstanceId: string,
      ) {
        const key = employeeControllerKey(workspaceId, employeeInstanceId);
        const wsSignal = workspaceLifetimeSignal(workspaceId);
        const workspace = port.getDirectory()?.workspace;
        const version =
          workspace &&
          employeeChoice(workspace, employeeInstanceId)?.currentVersion.id;
        let entry = employeeControllers.get(key);
        if (
          !entry ||
          entry.controller.signal.aborted ||
          entry.workspaceSignal !== wsSignal
        ) {
          const controller = new AbortController();
          entry = {
            controller,
            workspaceSignal: wsSignal,
            signal: AbortSignal.any([wsSignal, controller.signal]),
            version,
          };
          employeeControllers.set(key, entry);
        }
        return entry.signal;
      }

      function reconcileDirectoryQueryScopes() {
        const workspace = active.aborted
          ? undefined
          : port.getDirectory()?.workspace;
        const validWorkspace =
          workspace &&
          workspace.organizationId === port.principal.organizationId &&
          workspace.viewerId === port.principal.personId
            ? workspace
            : undefined;
        for (const [wsId, controller] of [...workspaceControllers]) {
          if (!validWorkspace || validWorkspace.workspaceId !== wsId) {
            workspaceControllers.delete(wsId);
            controller.abort();
          }
        }
        const liveEmployees = new Map(
          validWorkspace
            ? employeeChoices(validWorkspace).map(
                (employee) =>
                  [
                    employeeChoiceId(employee),
                    employee.currentVersion.id,
                  ] as const,
              )
            : [],
        );
        for (const [key, entry] of [...employeeControllers]) {
          const [wsId, empId] = JSON.parse(key) as [string, string];
          if (
            !validWorkspace ||
            validWorkspace.workspaceId !== wsId ||
            !liveEmployees.has(empId) ||
            entry.version !== liveEmployees.get(empId)
          ) {
            employeeControllers.delete(key);
            entry.controller.abort();
          }
        }
      }

      const queryHub: EmployeeWorkbenchQueryHub =
        Object.freeze<EmployeeWorkbenchQueryHub>({
          document: queryDocument,
          openDocumentScope(moduleId, moduleRevision = 0) {
            const admitted = effectiveReadAuthority();
            admitted.throwIfAborted();
            return queryDocument.openDocumentScope(
              { moduleId, moduleRevision },
              documentLifetimeAuthority(admitted),
            );
          },
          openOrgScope(moduleId, moduleRevision = 0) {
            const admitted = effectiveReadAuthority();
            admitted.throwIfAborted();
            return queryDocument.openDocumentScope(
              { moduleId: `org:${moduleId}`, moduleRevision },
              documentLifetimeAuthority(admitted),
            );
          },
          openWorkspaceScope(workspaceId, moduleId, moduleRevision = 0) {
            const admitted = effectiveReadAuthority();
            admitted.throwIfAborted();
            const scope = queryDocument.openWorkspaceScope(
              { workspaceId, moduleId, moduleRevision },
              combinedLifetimeAuthority(
                workspaceLifetimeSignal(workspaceId),
                admitted,
              ),
            );
            const key = workspaceScopeKey(workspaceId, moduleId);
            if (activeWorkspaceScopes.get(key) !== scope) {
              activeWorkspaceScopes.set(key, scope);
              scope.signal.addEventListener(
                'abort',
                () => {
                  if (activeWorkspaceScopes.get(key) === scope)
                    activeWorkspaceScopes.delete(key);
                },
                { once: true },
              );
            }
            return scope;
          },
          openEmployeeScope(
            workspaceId,
            employeeInstanceId,
            moduleId,
            moduleRevision = 0,
          ) {
            const admitted = effectiveReadAuthority();
            admitted.throwIfAborted();
            const scope = queryDocument.openEmployeeScope(
              { workspaceId, employeeInstanceId, moduleId, moduleRevision },
              combinedLifetimeAuthority(
                employeeLifetimeSignal(workspaceId, employeeInstanceId),
                admitted,
              ),
            );
            const key = employeeScopeKey(
              workspaceId,
              employeeInstanceId,
              moduleId,
            );
            if (activeEmployeeScopes.get(key) !== scope) {
              activeEmployeeScopes.set(key, scope);
              scope.signal.addEventListener(
                'abort',
                () => {
                  if (activeEmployeeScopes.get(key) === scope)
                    activeEmployeeScopes.delete(key);
                },
                { once: true },
              );
            }
            return scope;
          },
          peekEmployeeScope(workspaceId, employeeInstanceId, moduleId) {
            const scope = activeEmployeeScopes.get(
              employeeScopeKey(workspaceId, employeeInstanceId, moduleId),
            );
            return scope && !scope.signal.aborted ? scope : undefined;
          },
        });

      const unbindSciencePackQueryHub = bindSciencePackQueryHub(queryHub);
      active.addEventListener('abort', unbindSciencePackQueryHub, {
        once: true,
      });

      // Bridge cross-panel custom events into the Workbench Query Hub so
      // long-lived SWR caches stay fresh without full-page invalidation.
      if (typeof window !== 'undefined') {
        window.addEventListener(
          'allrice:workbench-files-changed',
          (event) => {
            if (active.aborted) return;
            const detail = (
              event as CustomEvent<{ kind?: string; sourceScope?: unknown }>
            ).detail;
            const kind = detail?.kind;
            for (const [key, scope] of activeWorkspaceScopes) {
              const [, moduleId] = JSON.parse(key) as [string, string];
              if (
                moduleId === 'workbench-files' &&
                !(kind === 'favorite' && detail?.sourceScope === scope) &&
                !scope.signal.aborted
              ) {
                void scope
                  .revalidateResource('deliverables', { refetchType: 'active' })
                  .catch(() => {});
              } else if (
                moduleId === 'enterprise-materials' &&
                kind !== 'favorite' &&
                !scope.signal.aborted
              ) {
                void scope
                  .revalidateResource('enterprise-materials', {
                    refetchType: 'active',
                  })
                  .catch(() => {});
              }
            }
          },
          { signal: active },
        );
        window.addEventListener(
          'allrice:industry-pack-changed',
          () => {
            if (active.aborted) return;
            for (const [key, scope] of activeWorkspaceScopes) {
              const [, moduleId] = JSON.parse(key) as [string, string];
              if (moduleId === 'industry-packs' && !scope.signal.aborted) {
                void scope.revalidate('industry-packs').catch(() => {});
              }
            }
          },
          { signal: active },
        );
      }

      const readLifetime = createAccountReadLifetime(active);
      const queries: EmployeeAccountQueries | undefined = directoryReadAuthority
        ? {
            openScope(view, module, authority) {
              if (getSelected() !== view)
                throw new DOMException('Session unavailable', 'AbortError');
              const admitted = directoryReadAuthority();
              admitted.throwIfAborted();
              const brandAuthority =
                module.moduleId === brandMediaModule.id
                  ? port.brandMediaReadAuthority?.()
                  : undefined;
              brandAuthority?.throwIfAborted();
              // The root bounds all reads. A plugin's observed grant can
              // survive a return to chat, but retires on selection change.
              const rootAnchor = view.root.signal;
              const target = view.root.target;
              return queryDocument.openScope(
                {
                  ...module,
                  workspaceId: target.workspaceId,
                  employeeInstanceId: target.employeeInstanceId,
                  rootId: JSON.stringify([
                    target.threadId,
                    target.nativeWorkspaceId,
                    target.nativeSessionId,
                  ]),
                },
                readLifetime(rootAnchor, authority, admitted, brandAuthority),
              );
            },
          }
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
        const activeId = creating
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
                  onSelectSession(threadId) {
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
                      )?.then(Boolean);
                  },
                  onEmployeeNavigate(employeeInstanceId) {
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
                    startDraft(employeeInstanceId);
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
          return select(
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
      const pendingWelcome = 'allrice-new-session-pending' as MainPanelId;
      const draftPanel = 'allrice-new-session-draft' as MainPanelId;
      const retryPanel = 'allrice-session-history-retry' as MainPanelId;
      function DraftPanel() {
        const owner = useSyncExternalStore(subscribe, () => draft);
        const binding = useSyncExternalStore(
          subscribeGuideCatalog,
          readGuideCatalog,
        );
        useLayoutEffect(() => {
          if (!owner || owner.view.signal.aborted) return;
          const { view } = owner;
          const stop = new AbortController();
          const signal = AbortSignal.any([view.signal, stop.signal]);
          const update = (allowed: boolean | undefined) => {
            if (signal.aborted || draft !== owner || guideCatalog !== binding)
              return;
            const current = view.snapshot();
            if (
              current.teamAllowed !== (allowed === true) ||
              (allowed === false && current.teamEnabled !== undefined)
            )
              view.patch({
                teamAllowed: allowed === true,
                ...(allowed === false && { teamEnabled: undefined }),
              });
          };
          update(undefined);
          if (teamDock) binding?.watchDraftTeam(view.scope, signal, update);
          return () => stop.abort();
        }, [owner, binding]);
        if (!owner || owner.view.signal.aborted) return null;
        return createElement(AccountDraftView, {
          key: owner.view.key,
          draft: owner.view,
          renderGuide: (input) => binding?.renderDraft(input),
          send: () => void sendDraft(owner),
          checkReceipt: () => {
            if (owner.view.snapshot().checkingReceipt && !owner.releasePending)
              void recoverDraftReceipt(owner);
            else if (owner.opening)
              void port.firstPrompt?.reconcile(
                owner.opening,
                owner.view.signal,
              );
          },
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
                renderGuide: () => null,
                send: () => {},
                checkReceipt: () =>
                  void port.firstPrompt?.reconcile(root, owner.view.signal),
                overlay: true,
              }),
          );
        return () => {
          coverDraft = undefined;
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

      function startDraft(employeeInstanceId: string) {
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
            native.layout.selectPanel(draftPanel);
            owner.view.focus();
          }
          publish();
          if (owner.view.snapshot().checkingReceipt && !owner.releasePending)
            void recoverDraftReceipt(owner);
          return;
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
        const next = { view, stop, authority };
        draft = next;
        authority.addEventListener('abort', () => closeDraft(next), {
          once: true,
          signal: stop.signal,
        });
        native.layout.selectPanel(draftPanel);
        publish();
        void loadDraftModels(next);
        void recoverDraftReceipt(next);
      }

      function recoverDraftReceipt(owner: DraftOwner) {
        if (!port.readDraftReceipt || owner.view.signal.aborted) return;
        if (owner.recovery) return owner.recovery;
        const { view } = owner;
        owner.recovery = port
          .readDraftReceipt(view.scope, view.signal, owner.threadId)
          .then((receipt) => {
            if (view.signal.aborted || !receipt) return;
            if (receipt.state === 'withdrawn') {
              const visible = draft === owner;
              closeDraft(owner);
              if (visible) startDraft(view.scope.employeeInstanceId);
              return;
            }
            owner.threadId = receipt.threadId;
            owner.receivedCreation = true;
            if (receipt.state === 'accepted') {
              const visible = draft === owner;
              closeDraft(owner);
              if (visible)
                void select(
                  {
                    workspaceId: view.scope.workspaceId,
                    employeeInstanceId: view.scope.employeeInstanceId,
                    threadId: receipt.threadId,
                  },
                  false,
                  'history',
                );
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
          .catch(() => {})
          .finally(() => {
            owner.recovery = undefined;
          });
        return owner.recovery;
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
        if (fresh) catalog.clearResourceData('models');
        view.patch({
          modelsLoading: true,
          ...(changedAccount && { models: [], currentModel: undefined }),
        });
        try {
          const result = await catalog.fetch({
            resource: 'models',
            params: [port.loginSessionId ?? null, accountId ?? null, version],
            staleTime: 1_500,
            async read(active) {
              const value = await lookup(target, active);
              if (!value) catalog.clearResourceData('models');
              return value ?? { options: [], current: null };
            },
          });
          if (!current()) return;
          const withKey = (
            model: AccountDraftModelCatalog['options'][number],
          ): DraftModel => ({
            ...model,
            key: draftModelKey(model.provider, model.model),
          });
          view.patch({
            models: result?.options.map(withKey) ?? [],
            currentModel: result?.current ? withKey(result.current) : undefined,
          });
        } catch {
          if (current()) view.patch({ models: [], currentModel: undefined });
        } finally {
          if (current()) view.patch({ modelsLoading: false });
        }
      }

      function draftModelKey(provider: string, model: string) {
        return JSON.stringify([provider, model]);
      }

      async function readDraftModels(signal: AbortSignal) {
        signal.throwIfAborted();
        const result = await native.remote.session.modelCatalog();
        if (!result.ok || signal.aborted) return;
        const options: DraftModel[] = result.value.groups.flatMap((group) =>
          group.models.map((model) => ({
            key: draftModelKey(group.id, model.id),
            label: model.name,
            provider: group.id,
            model: model.id,
            reasoningEffort: model.reasoning?.defaultEffort,
          })),
        );
        return options;
      }

      function firstMessageTitle(text: string) {
        const characters = Array.from(text.trim().replace(/\s+/g, ' '));
        return characters.length > 36
          ? characters.slice(0, 36).join('') + '…'
          : characters.join('') || '含附件的消息';
      }

      function sameDraftModel(
        a: Pick<DraftModel, 'provider' | 'model' | 'reasoningEffort'>,
        b: Pick<DraftModel, 'provider' | 'model' | 'reasoningEffort'>,
      ) {
        return (
          a.provider === b.provider &&
          a.model === b.model &&
          (b.reasoningEffort === undefined ||
            a.reasoningEffort === b.reasoningEffort)
        );
      }

      async function sendDraft(owner: DraftOwner) {
        if (owner.recovery) await owner.recovery;
        const { view } = owner;
        const input = view.snapshot();
        const text = input.text.trim() ? input.text : '';
        if (
          draft !== owner ||
          view.signal.aborted ||
          input.busy ||
          (!text && !input.files.length)
        )
          return;
        retainedDrafts.set(draftKey(owner), owner);
        view.patch({ busy: true, checkingReceipt: false, failure: undefined });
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
          const id = root.target
            .nativeSessionId as SessionReference['sessionId'];
          const binding = native.sessions.binding(id);
          if (
            !binding ||
            !binding.session.getSnapshot().blank ||
            !owner.releasePending
          )
            throw Error('Draft binding unavailable');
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
          const readySignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(8_000),
          ]);
          const readTeam = async () => {
            if (!teamDock) return;
            const previous = teamDock.getSnapshot();
            if (
              previous.root === rootView &&
              !previous.busy &&
              previous.historyGrant !== false &&
              !previous.preference
            )
              teamDock.retry(rootView);
            return waitForDraftSnapshot(
              () => {
                const current = teamDock.getSnapshot();
                if (current.root === rootView && !current.busy) return current;
              },
              teamDock.subscribe,
              readySignal,
            );
          };
          const queue = taskQueue;
          if (!queue) throw Error('Draft queue unavailable');
          attachments = conversation.createDrafts(id, input.files);
          const files = attachments.filter(({ kind }) => kind === 'file');
          const [, , catalog, team] = await Promise.all([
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
            input.model && readDraftModels(signal),
            readTeam(),
          ]);
          let teamPreference: AccountAntCollabViewState | undefined;
          if (teamDock && team) {
            if (!team.granted && team.historyGrant === false) {
              if (input.teamEnabled !== undefined)
                throw Error('Draft team authorization changed');
            } else {
              const current = team.preference;
              if (!current) throw Error('Draft team preference unavailable');
              const enabled = input.teamEnabled !== false;
              const own = owner.teamPreference;
              const writing = current.enabled !== enabled;
              if (
                writing &&
                current.revision !== 0 &&
                (own?.revision !== current.revision ||
                  own.grantEpoch !== current.grantEpoch)
              ) {
                // Re-present the draft for a new user gesture after observing
                // the intervening change. The current attempt never overwrites it.
                owner.teamPreference = current;
                throw Error('Draft team preference changed');
              }
              teamPreference = await teamDock.setDraftPreference(
                rootView,
                enabled,
                current,
                signal,
              );
              if (
                !teamPreference ||
                teamPreference.grantEpoch !== current.grantEpoch ||
                teamPreference.revision !==
                  current.revision + Number(writing) ||
                teamPreference.enabled !== enabled
              )
                throw Error('Draft team preference changed');
              if (writing) owner.teamPreference = teamPreference;
            }
          }
          const intendedModel = input.model;
          let draftModel: DEntryDraftModel | undefined;
          if (intendedModel) {
            const wanted = catalog?.find((option) =>
              sameDraftModel(option, intendedModel),
            );
            if (!wanted || port.isHostSelectionCurrent?.(root.target) === false)
              throw Error('Draft model unavailable');
            signal.throwIfAborted();
            try {
              draftModel = await port.selectDraftModel?.(root, wanted, signal);
              if (!draftModel || !sameDraftModel(draftModel, wanted))
                throw Error('Draft model unavailable');
              view.patch({
                currentModel: {
                  ...wanted,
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
          let submittedId: string | undefined;
          queue.observeSubmission(submitting, (requestId) => {
            submittedId = requestId;
            const team = teamPreference && {
              enabled: teamPreference.enabled,
              grantEpoch: teamPreference.grantEpoch,
              revision: teamPreference.revision,
            };
            port.prepareDraftPrompt?.(root, requestId, team, draftModel);
            firstMessageTitles.set(root, firstMessageTitle(text));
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
          });
          owner.preparation = undefined;
          // The RPC and its attachment leases can outlive the visible draft.
          // Only evidence for this request decides when to reveal the session.
          submission = conversation.sendSession(
            binding.session,
            text,
            ids,
            'queue',
            submitting,
          );
          const onReturned = (accepted: boolean) => {
            if (!submittedId) throw Error('Draft prompt unavailable');
            if (tracker) return receipt;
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
          const focused = draft === owner && getSelected() === rootView;
          closeDraft(owner);
          if (focused)
            requestAnimationFrame(() => {
              if (
                !draft &&
                getSelected() === rootView &&
                !rootView.signal.aborted
              )
                native.conversation.input.for(binding.ctx).focus();
            });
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
            view.patch({
              busy: false,
              checkingReceipt: false,
              failure: 'prepare',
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
            failure: owner.receivedCreation
              ? 'prepare'
              : owner.threadId
                ? create || replaying
                  ? 'check'
                  : 'retry-create'
                : 'create',
          });
          if (draft === owner) {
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
            if (attachments.length)
              conversation.releaseDraftAttachments(attachments);
          };
          if (submission)
            void submission.then(release, release).catch(() => {});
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
      function retireNativeBinding(id: SessionReference['sessionId']) {
        const binding = native.sessions.binding(id);
        if (!binding || revokedBindings.has(binding)) return;
        revokedBindings.add(binding);
        const info = native.sessions.retainInfo(id);
        if (!info.getSnapshot().referenceCount) return;
        // Explicit native tabs can own a view after the main reference moves.
        // Give the normal React unmount its commit before recycling the entry.
        const checkRetirement = () => {
          if (active.aborted) return;
          const cleanup = () => clearTimeout(check);
          const check = setTimeout(() => {
            active.removeEventListener('abort', cleanup);
            if (
              native.sessions.binding(id) === binding &&
              info.getSnapshot().referenceCount
            )
              port.replaceNativeDocument?.(getSelected()?.root.target);
          }, 150);
          active.addEventListener('abort', cleanup, { once: true });
        };
        if (request?.creating && !request.signal.aborted)
          request.signal.addEventListener('abort', checkRetirement, {
            once: true,
          });
        else checkRetirement();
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
          else retireNativeBinding(id);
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
            reauthorize.add(revoked.target.threadId);
            retireNativeBinding(id);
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
          ) {
            retireNativeBinding(mounted);
            if (revoked && request?.creating && !request.signal.aborted) {
              // The pending panel already shields the old view. Let the
              // intended native open consume this navigation and release it.
              request.signal.addEventListener(
                'abort',
                () => {
                  queueMicrotask(() => {
                    if (
                      !active.aborted &&
                      !selected &&
                      nativeSelection.selected() === mounted
                    )
                      withdrawCurrent(true, false, revoked);
                  });
                },
                { once: true },
              );
              return;
            }
            // rc.2 releases the native main reference when another authorized
            // root known to the Session Controller takes ownership. The
            // unavailable panel masks the native selection change.
            const { archivedSessionIds } = native.workspaces.list.getSnapshot();
            const { ids } = native.sessions.list.getSnapshot();
            const fallback = port.getDirectory()?.roots.find((root) => {
              const target = root.target
                .nativeSessionId as SessionReference['sessionId'];
              const binding = native.sessions.binding(target);
              return (
                target !== id &&
                !archivedSessionIds.includes(target) &&
                (binding || ids.includes(target)) &&
                (!binding || !revokedBindings.has(binding)) &&
                rootFor(root.target) === root
              );
            });
            if (fallback) {
              const panel = native.layout.panelInfo.getSnapshot().activePanelId;
              try {
                const target = fallback.target
                  .nativeSessionId as SessionReference['sessionId'];
                watchNativeAuthority(fallback, target);
                native.uiWorkspace.openSession(target);
                if (panel && panel !== unavailable)
                  native.layout.selectPanel(panel);
              } catch {
                port.replaceNativeDocument?.();
              }
            } else port.replaceNativeDocument?.();
          }
        };
        if (
          selected &&
          pluginPreflight &&
          pluginPreflight.employeeInstanceId !==
            selected.root.target.employeeInstanceId
        )
          pluginPreflight.preserveDuringWithdrawal(withdraw);
        else withdraw();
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

      function occupiedInput(
        input: ReturnType<
          ReturnType<
            Context['conversation']['input']['for']
          >['state']['getSnapshot']
        >,
      ) {
        return Boolean(
          input.draft ||
          input.attachmentIds.length ||
          input.occurrences.length ||
          input.queue.length ||
          input.phase === 'submitting' ||
          input.phase === 'adjudicating',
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
      ) {
        if (
          (source === 'plugin' || source === 'restore') &&
          port.isHostSelectionCurrent?.(root.target) === false
        )
          return 'unavailable';
        const nativeSessionId = id;
        if (authorized && !authorized()) return 'recheck';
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
            open();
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
                teamSidebar?.releaseForMain(previous.selected, nativeSessionId);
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
          brandMedia?: {
            calendar: BrandMediaCalendar;
            accept(seed: BrandMediaOpeningSeed): void;
            continueWith(navigation: AbortSignal): void;
          };
        } = {},
      ): Promise<EmployeeAccountActiveRoot | null> | undefined {
        if (active.aborted || caller?.aborted) return;
        const localDraft = options.localDraft;
        if (localDraft && draft !== localDraft) return;
        if (!localDraft) suspendDraft();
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
              input?.phase === 'submitting' ||
              input?.phase === 'adjudicating' ||
              options.blank?.phase === 'sending' ||
              options.blank?.phase === 'accepted' ||
              options.blank?.phase === 'retired'
            )
              historicalThreadId = root.target.threadId;
            const occupied = (value: typeof input) =>
              Boolean(
                value?.draft ||
                value?.attachmentIds.length ||
                value?.occurrences.length ||
                value?.queue.length,
              );
            const reusable =
              !historicalThreadId &&
              session?.openState === 'open' &&
              session.blank &&
              port.isHostSelectionCurrent?.(root.target) !== false &&
              !occupied(input);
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
                  occupied(readInput())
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
        const { admission, expectedRoot, restoreAddress, brandMedia } = options;
        const initial = source === 'initial';
        const openingInitial =
          initial && port.restoringOpenedThread && !create
            ? rootFor(selection)
            : undefined;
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
        if (startupRoot && pluginPreflight) return;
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
        const retainedAuthority =
          brandMedia && port.brandMediaReadAuthority?.();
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
          const id = native.sessions.list
            .getSnapshot()
            .ids.find((id) => id === nativeSessionId);
          if (!id) return 'pending';
          markAccountRootTiming(root.signal, 'nativeSessionSeen');
          const binding = native.sessions.binding(id);
          if (binding && revokedBindings.has(binding)) {
            port.replaceNativeDocument?.(root.target);
            return 'unavailable';
          }
          const prepareNow =
            (preparingNew || root === startupRoot) &&
            (!authorized || authorized());
          if (prepareNow) {
            if (port.isHostSelectionCurrent?.(root.target) === false)
              return 'unavailable';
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
              navigation && brandMedia
                ? { navigation, accept: brandMedia.continueWith }
                : undefined,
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
          const refresh = () => {
            if (
              signal.aborted ||
              !currentIntent() ||
              catalogRefresh ||
              native.sessions.list
                .getSnapshot()
                .ids.some((id) => id === admittedRoot?.target.nativeSessionId)
            )
              return;
            catalogRefresh = native.sessions
              .refresh()
              .catch(() => {})
              .finally(() => {
                catalogRefresh = undefined;
              });
          };
          const another = setTimeout(refresh, 800);
          catalogTimer = setTimeout(() => {
            failed(
              new DOMException('Native catalog timed out', 'TimeoutError'),
            );
          }, 6000);
          function stopWait() {
            clearTimeout(another);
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
          const selectedThread =
            brandMedia && port.openBrandMedia
              ? port.openBrandMedia(selection, {
                  calendar: brandMedia.calendar,
                  signal,
                })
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
                brandMedia?.accept(receipt);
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

      async function selectPluginEmployee(
        {
          workspaceId,
          employeeInstanceId,
        }: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
        signal: AbortSignal,
        authorize: (signal: AbortSignal) => Promise<void>,
        admission?: EmployeePluginSelectionAdmission,
        brandMedia?: { calendar: BrandMediaCalendar },
      ) {
        signal.throwIfAborted();
        if (request?.startupRestore) request.controller.abort();
        suspendDraft();
        const brandAuthority = brandMedia && port.brandMediaReadAuthority?.();
        const restoreAddress =
          brandMedia && typeof location !== 'undefined'
            ? location.href
            : undefined;
        const retainedBeforePreflight = brandMedia ? getSelected() : null;
        // Retire the pending view before the plugin owns a navigation. The
        // abandoned history's panel cleanup would otherwise cancel preflight.
        if (isPendingPanel(native.layout.panelInfo.getSnapshot().activePanelId))
          native.layout.selectPanel(pendingFallbackPanel);
        const panelBeforePreflight =
          native.layout.panelInfo.getSnapshot().activePanelId;
        const orderBeforePreflight = selectionOrder;
        const preflight = new AbortController();
        const preflightSignal = AbortSignal.any([
          active,
          signal,
          preflight.signal,
        ]);
        if (brandMedia) port.onSelectionStarted?.(signal);
        let navigation = native.layout.beginNavigation();
        const abandon = () => preflight.abort();
        const intent = {
          employeeInstanceId,
          preserveDuringWithdrawal(withdraw: () => void) {
            if (preflightSignal.aborted) return withdraw();
            const order = selectionOrder;
            // Hiding the retired root also consumes the native navigation.
            // Keep this newer employee's click cancellable across that change.
            navigation.removeEventListener('abort', abandon);
            try {
              withdraw();
            } finally {
              if (
                pluginPreflight === intent &&
                !preflightSignal.aborted &&
                order === selectionOrder
              ) {
                if (navigation.aborted)
                  navigation = native.layout.beginNavigation();
                navigation.addEventListener('abort', abandon, { once: true });
              } else abandon();
            }
          },
        };
        pluginPreflight = intent;
        navigation.addEventListener('abort', abandon, { once: true });
        let authorized = false;
        try {
          await authorize(preflightSignal);
          authorized = !preflightSignal.aborted;
          if (!authorized) return;
        } catch (error) {
          if (preflightSignal.aborted) return;
          throw error;
        } finally {
          navigation.removeEventListener('abort', abandon);
          const ownsPreflight = pluginPreflight === intent;
          if (ownsPreflight) pluginPreflight = undefined;
          if (
            ownsPreflight &&
            !authorized &&
            retainedBeforePreflight &&
            (!preflight.signal.aborted || signal.aborted) &&
            orderBeforePreflight === selectionOrder &&
            getSelected() === retainedBeforePreflight &&
            native.layout.panelInfo.getSnapshot().activePanelId ===
              panelBeforePreflight
          ) {
            const { root } = retainedBeforePreflight;
            if (brandAuthority?.aborted)
              retainAddress(root.target, restoreAddress, brandAuthority);
            else observeFocus(root, restoreFocus(root.target, restoreAddress));
          }
        }

        const matches = (entry: EmployeeAccountActiveRoot | null | undefined) =>
          entry?.root.target.workspaceId === workspaceId &&
          entry.root.target.employeeInstanceId === employeeInstanceId;
        const focused = getSelected();
        const focusedEmployee = focused && matches(focused) ? focused : null;
        if (focusedEmployee && !admission) return { root: focusedEmployee };
        if (focusedEmployee && admission) {
          const order = selectionOrder;
          const ownsFocus = () =>
            order === selectionOrder &&
            !active.aborted &&
            (!request || request.signal.aborted) &&
            getSelected() === focusedEmployee &&
            (brandMedia !== undefined ||
              port.isHostSelectionCurrent?.(focusedEmployee.root.target) ===
                true);
          const stillFocused = () =>
            !signal.aborted && !brandAuthority?.aborted && ownsFocus();
          if (stillFocused()) {
            if (
              !admission.current() &&
              !(await admission.refresh(
                AbortSignal.any([signal, focusedEmployee.signal]),
              ))
            )
              return null;
            if (!stillFocused() || !admission.current()) return null;
            return {
              root: focusedEmployee,
              ...(brandMedia && {
                brandMediaNavigation: navigation,
                confirm() {
                  // History may have moved while the previous native view
                  // stayed mounted. Commit its address only after the open.
                  if (stillFocused())
                    observeFocus(
                      focusedEmployee.root,
                      port.onSelectionCommitted?.(
                        focusedEmployee.root.target,
                        false,
                      ),
                    );
                },
                restore(superseded = false) {
                  if (!ownsFocus()) return;
                  const { root } = focusedEmployee;
                  if (superseded || brandAuthority?.aborted)
                    retainAddress(root.target, restoreAddress, brandAuthority);
                  else
                    observeFocus(
                      root,
                      restoreFocus(root.target, restoreAddress),
                    );
                },
              }),
            };
          }
        }
        const workspace = sidebarSnapshot?.tree.workspace;
        if (
          workspace?.workspaceId !== workspaceId ||
          !employeeChoice(workspace, employeeInstanceId)
        )
          return null;
        const threadId =
          focusedEmployee?.root.target.threadId ??
          sidebarSnapshot?.tree.sessions.find(
            (thread) => sessionEmployeeKey(thread) === employeeInstanceId,
          )?.id;
        let brandMediaBootstrap: BrandMediaOpeningSeed | undefined;
        let brandMediaNavigation: AbortSignal | undefined;
        const pending = select(
          { workspaceId, employeeInstanceId, threadId },
          false,
          admission ? 'plugin' : 'user',
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          {
            admission,
            restoreAddress,
            ...(brandMedia && {
              brandMedia: {
                calendar: brandMedia.calendar,
                accept(seed) {
                  brandMediaBootstrap = seed;
                },
                continueWith(navigation) {
                  brandMediaNavigation = navigation;
                },
              },
            }),
          },
        );
        const choosing = request?.controller;
        const chosen = await pending;
        const next = getSelected();
        if (!next || !matches(next) || request?.controller !== choosing)
          return null;
        const ownsFocus = () =>
          !active.aborted &&
          !(brandMedia && pluginPreflight) &&
          request?.controller === choosing &&
          getSelected() === next;
        const rememberSelection = (replace: boolean) => {
          if (!brandAuthority?.aborted && ownsFocus())
            observeFocus(
              next.root,
              port.onSelectionCommitted?.(next.root.target, replace),
            );
        };
        const restore = (superseded = false) => {
          if (focused === next || !ownsFocus()) return;
          if (superseded || brandAuthority?.aborted) {
            retainAddress(next.root.target, restoreAddress, brandAuthority);
            return;
          }
          if (native.layout.panelInfo.getSnapshot().activePanelId !== null)
            return;
          // The acknowledged target stays open if the earlier root is gone.
          if (!focused || focused.root.signal.aborted) {
            if (brandMedia)
              observeFocus(
                next.root,
                restoreFocus(next.root.target, restoreAddress),
              );
            else rememberSelection(true);
            return;
          }
          const { workspaceId, employeeInstanceId, threadId } =
            focused.root.target;
          return select(
            { workspaceId, employeeInstanceId, threadId },
            false,
            'restore',
            brandAuthority,
            { expectedRoot: focused.root, restoreAddress },
          );
        };
        if (chosen === next)
          return {
            root: next,
            restore,
            brandMediaBootstrap,
            brandMediaNavigation,
            confirm: admission
              ? () => {
                  if (!signal.aborted) rememberSelection(false);
                }
              : undefined,
          };
        if (admission && signal.aborted)
          restore(
            brandMedia !== undefined && brandMediaNavigation?.aborted !== false,
          );
        return null;
      }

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
            !owner.releasePending &&
            sessions?.some(
              (row) => row.id === owner.threadId && !row.awaitingFirstPrompt,
            )
          )
            void recoverDraftReceipt(owner);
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
        const native = scheduleSource?.getSnapshot();
        const account = hasAccountScheduleDirectory();
        const catalog = getScheduleSnapshot()?.catalog;
        scheduleReady =
          (!account && !native) ||
          (native?.status === 'ready' &&
            native.settled &&
            (!account || !!catalog));
        // An authorized pair still describes the sidebar during revalidation.
        // Reuse additionally requires the current native read to have settled.
        sidebarScheduleKnown =
          scheduleReady || (native?.status === 'loading' && !!catalog);
        const records = catalog?.records ?? (account ? [] : native?.records);
        scheduled = new Set(
          records
            ?.filter(({ status }) => status === 'active')
            .map(({ sessionId }) => sessionId),
        );
        publish();
      }
      const offScheduleDirectory = subscribeScheduleDirectory(updateSchedule);
      function syncScheduleSource() {
        const entry = native.slots
          .entriesOfSlot(scheduleSeat)
          .find(({ options }) => options.id === 'schedule-mark');
        const next = (
          entry?.inject?.() as
            { hooks?: { catalog?: ScheduleSource } } | undefined
        )?.hooks?.catalog;
        if (next === scheduleSource) return;
        offSchedule?.();
        scheduleSource = next;
        offSchedule = next?.subscribe(updateSchedule);
        updateSchedule();
      }
      const offScheduleSlot = native.on('slots/changed', (name) => {
        if (name === scheduleSeat) syncScheduleSource();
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
      const offMounted = nativeSelection.subscribe(() => {
        if (
          !committingSelection &&
          draft?.opening &&
          nativeSelection.selected() !== draft.opening.target.nativeSessionId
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
        if (owner && panel !== draftPanel) {
          if (panel !== null) suspendDraft();
          // The sidebar closes the current panel synchronously before it calls
          // the owner's plus action. Give that same gesture a chance to reuse it.
          else if (!owner.revealing)
            queueMicrotask(() => {
              if (
                draft === owner &&
                native.layout.panelInfo.getSnapshot().activePanelId !==
                  draftPanel
              )
                suspendDraft();
            });
        }
        if (
          !active.aborted &&
          withdrawn &&
          native.layout.panelInfo.getSnapshot().activePanelId === null
        )
          native.layout.selectPanel(unavailable);
      });
      bindEmployeePluginCarrier(native, {
        signal: active,
        revealingSession: () => committingSelection,
        subscribe,
        resolveScope(nativeId) {
          const view = getSelected();
          return view?.root.target.nativeSessionId === nativeId
            ? { scope: view.root.target, signal: view.signal }
            : null;
        },
        readGrant: (scope, moduleId, signal) =>
          readEmployeePluginGrant(scope, moduleId, signal, port.loginSessionId),
        brandMediaReadAuthority: port.brandMediaReadAuthority,
        ...(port.openBrandMedia && {
          async bootstrapBrandMedia(selection, calendar, signal) {
            const view = getSelected();
            if (!view || view.signal !== selection.signal)
              throw new DOMException('Session unavailable', 'AbortError');
            port.onSelectionStarted?.(signal);
            const seed = await port.openBrandMedia!(view.root.target, {
              calendar,
              signal,
              focused: true,
            });
            signal.throwIfAborted();
            if (getSelected() !== view || seed.root !== view.root.target)
              throw new DOMException('Session unavailable', 'AbortError');
            return seed;
          },
        }),
        ...(queries && {
          openQueries(selection, grant, signal) {
            const view = getSelected();
            if (!view || view.signal !== selection.signal)
              throw new DOMException('Session unavailable', 'AbortError');
            const scope = queries.openScope(
              view,
              {
                moduleId: grant.release.moduleId,
                moduleRevision: grant.revision,
              },
              signal,
            );
            return {
              scope,
              render: (children) =>
                createElement(WorkbenchQueryProvider, { scope, children }),
            };
          },
        }),
      });
      bindEmployeeBrandMedia(native);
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
      const readDelegation = port.readDelegation;
      if (readDelegation) {
        const seenDelegationThreads = new Set<string>();
        function canShowDelegation(target: DEntryDelegationStatus) {
          const workspace = port.getDirectory()?.workspace;
          if (workspace?.workspaceId !== target.workspaceId) return true;
          if (!employeeChoice(workspace, target.employeeInstanceId))
            return false;
          if (workspace.sessions.some(({ id }) => id === target.threadId)) {
            seenDelegationThreads.add(target.threadId);
            return true;
          }
          return !seenDelegationThreads.has(target.threadId);
        }
        bindEmployeeDelegationCard(
          native,
          readDelegation,
          async (receipt, caller, followWorkspace, cover, authorization) => {
            const source = getSelected();
            if (!source) return;
            const sidebar = teamSidebar;
            if (
              !followWorkspace &&
              authorization &&
              sidebar?.focusRetainedInline(source, receipt, authorization)
            )
              return;
            const opening =
              !followWorkspace &&
              sidebar?.beginInlineOpen(source, receipt.threadId, caller);
            const signal = opening
              ? opening.signal
              : AbortSignal.any([caller, source.signal]);
            const current = () => !signal.aborted && getSelected() === source;
            const root = source.root.target;
            const crossWorkspace = receipt.workspaceId !== root.workspaceId;
            try {
              const [target, team] = await Promise.all([
                readDelegation(receipt.id, signal),
                opening && sidebar?.readTeamForOpen(source, signal),
                cover(signal),
              ]);
              if (!current()) return;
              const { id, workspaceId, employeeInstanceId, threadId } = target;
              if (
                id !== receipt.id ||
                workspaceId !== receipt.workspaceId ||
                employeeInstanceId !== receipt.employeeInstanceId ||
                threadId !== receipt.threadId ||
                !canShowDelegation(target)
              )
                throw Error('Delegation unavailable');

              if (followWorkspace) {
                if (crossWorkspace) {
                  const query = new URLSearchParams({
                    workspaceId,
                    employeeInstanceId,
                    threadId,
                  });
                  location.assign('/chatflow/4.0?' + query);
                }
                return;
              }

              if (opening && team) {
                const roster = [team.lead, ...team.tasks];
                const sourceIsMember = roster.some(
                  (member) =>
                    member.threadId === root.threadId &&
                    member.workspaceId === root.workspaceId &&
                    member.employeeInstanceId === root.employeeInstanceId &&
                    member.nativeSessionId === root.nativeSessionId,
                );
                const member = team.tasks.find(
                  (row) =>
                    row.id === id &&
                    row.threadId === threadId &&
                    row.workspaceId === workspaceId &&
                    row.employeeInstanceId === employeeInstanceId &&
                    row.nativeSessionId !== root.nativeSessionId,
                );
                if (
                  sourceIsMember &&
                  member &&
                  opening.commit(member, authorization)
                )
                  return;
              }
            } finally {
              if (opening) opening.close();
            }
            return crossWorkspace ? 'workspace' : 'unavailable';
          },
          active,
          {
            subscribe: port.subscribeDirectory,
            getSnapshot: port.getDirectory,
            canShow: canShowDelegation,
            employeeName(target) {
              if (
                port.getDirectory()?.workspace.workspaceId ===
                target.workspaceId
              )
                return employeeName(target.employeeInstanceId);
            },
          },
        );
      }
      const antCollab = port.antCollab;
      const teamDock = antCollab
        ? bindEmployeeAntCollab(
            native,
            async (root, wanted, signal, beforeDispatch) => {
              const source = selected;
              const result = await antCollab(
                root,
                wanted,
                signal,
                beforeDispatch,
              );
              // A write already requires its input grant epoch to match. A late
              // write receipt cannot update the viewer's grant observation.
              if (
                !wanted &&
                source?.root.target === root &&
                !signal.aborted &&
                selected === source &&
                activeRoot() === source.root
              )
                teamSidebar?.observeGrant(source, result.grantEpoch);
              return result;
            },
            {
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
            },
          )
        : undefined;
      if (teamDock && port.readDelegationTeam) {
        const isTeamSession = (threadId: string) =>
          port
            .getDirectory()
            ?.workspace.sessions.some(
              (thread) => thread.id === threadId && thread.teamSession,
            ) ?? false;
        teamSidebar = bindEmployeeDelegationSidebar(
          native,
          port,
          selection,
          teamDock,
          isTeamSession,
          active,
          port.readDelegationTeam,
        );
        bindEmployeeDelegationTeam(
          native,
          teamDock,
          teamSidebar,
          isTeamSession,
          (id) =>
            employeeFor(id)?.currentVersion.manifest.appearance?.accentColor,
        );
      }
      let prefetchVocationalSkillsRef: (() => void) | undefined;
      bindEmployeeSidebar(native, {
        ...port.sidebar,
        getSnapshot: () => sidebarSnapshot,
        subscribe,
        ...(port.loginSessionId && {
          vocationalSkillsPanel,
          prefetchVocationalSkills: () => prefetchVocationalSkillsRef?.(),
          EmployeePlugins: bindEmployeeDetailPlugins(
            native,
            port.principal,
            port.loginSessionId,
            selection,
            selectPluginEmployee,
            active,
            teamDock,
            port.antCollab,
          ),
        }),
      });
      const loginSessionId = port.loginSessionId;
      if (loginSessionId) {
        native.inject(['conversation', 'remote', 'remote.skills'], (ctx) =>
          ctx.effect(() =>
            bindEmployeeVocationalSkills(ctx, port, selection, {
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
                teamTasks: teamDock,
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
                  !teamSidebar?.canStop(id))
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
              if (boundary?.type === 'turn/start') return boundary.seq;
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
        bindEmployeeScienceMention(native, port, selection);
        bindEmployeeScienceReviewBoard(native, port, selection);
        bindEmployeeAutomations(native, {
          create: (employee) => {
            if (
              port.getDirectory()?.workspace.workspaceId ===
                employee.workspaceId &&
              !queryDocument.isDenied({
                workspaceId: employee.workspaceId,
                employeeInstanceId: employee.id,
              })
            )
              startDraft(employee.id);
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
            else startDraft(result.data.employeeInstanceId);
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
        else startDraft(port.initial.employeeInstanceId);
      });
      const clear = () => {
        offDirectory();
        offStatus();
        offMounted();
        offFailedFocus?.();
        offPanel();
        for (const controller of workspaceControllers.values())
          controller.abort();
        workspaceControllers.clear();
        for (const entry of employeeControllers.values())
          entry.controller.abort();
        employeeControllers.clear();
        activeEmployeeScopes.clear();
        activeWorkspaceScopes.clear();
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
