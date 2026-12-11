import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import {
  Badge,
  Button,
  StatusNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChecklistOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSkillOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaRelease,
  type OfficialSkillView,
  type PersonalSkillItem,
} from '@allrice/contracts';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from 'react';
import type { EmployeeVersion } from '../../../apps/web/app/chatflow/chatflow-types';
import { employeeChoices } from '../../../apps/web/app/chatflow/employee-instances';
import { employeeSkillHostCopy } from '../../../apps/web/app/chatflow/employee-skill-host-copy';
import {
  EmployeeSkillsHost,
  type EmployeeSkillsHostView,
  type EmployeeSkillWriteStore,
} from '../../../apps/web/app/chatflow/employee-skills-host';
import type { EmployeeSkillsView } from '../../../apps/web/app/chatflow/employee-skills-section';
import { watchEmployeeWorkflowChanges } from '../../../apps/web/app/chatflow/use-employee-scene-catalog';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  readVocationalCatalog,
  readVocationalWorkflow,
  readVocationalWorkflows,
  verifyVocationalPanelAccess,
  vocationalSkillHeaders,
  vocationalWriteSchema,
  VocationalSkillRequestError,
  writeVocationalSkill,
  type VocationalCatalog,
  type VocationalSkillScope,
  type VocationalSkillWrite,
  type VocationalWorkflowRef,
} from './employee-vocational-skills-http';
import type { EmployeeApplicationPluginChange } from '@allrice/contracts/employee-application-plugin';
import {
  useVocationalBrandMedia,
  type BrandMediaPendingChanges,
} from './employee-brand-media-shelf';
import { useManagedVocationalPlugins } from './employee-team-task-plugin';
import {
  subagentPluginClient,
  teamTaskPluginClient,
} from './employee-team-task-plugin-http';
import { employeePluginDirectoryChanged } from './employee-plugin-carrier-http';
import { bindEmployeeAuthoredSkillCard } from './employee-authored-skill-card';
import { EmployeeVocationalAvatar } from './employee-vocational-avatar';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  groupVocationalEntries,
  VocationalCatalogGroups,
  VocationalCategorySidebar,
} from './employee-vocational-category-sidebar';
import {
  type EmployeeBindingChange,
  type EmployeeBindingReceipt,
  useCurrentEmployeeIds,
  VocationalEmployeePicker,
  VocationalBindingSwitch,
  VocationalSelectAll,
} from './employee-vocational-controls';
import {
  EmployeeVocationalDialog,
  EmployeeVocationalQuickDialog,
  useVocationalEscapeGuard,
} from './employee-vocational-dialog';
import {
  EmployeeVocationalIndustry,
  independentVocationalEntries,
  useVocationalIndustryPacks,
} from './employee-vocational-industry';
import {
  EmployeeVocationalPluginCard,
  EmployeeVocationalPluginDialog,
  type VocationalPlugin,
} from './employee-vocational-plugin-card';
import { EmployeeVocationalSkillLayer } from './employee-vocational-skill-layer';
import {
  panelReadAccessLoss,
  panelReadDenied,
  panelReadRetryable,
  panelReadStatus,
  VocationalPanelCache,
} from './employee-vocational-panel-cache';
import css from './employee-vocational-catalog.module.css';

export const vocationalSkillsPanel = 'allrice.vocational-skills' as MainPanelId;

const sections = [
  ['skills', '通用技能'],
  ['workflows', '工作流程'],
  ['plugins', '应用插件'],
  ['solutions', '行业能力'],
  ['employees', '员工启停'],
] as const;
type Section = (typeof sections)[number][0];
type PublishedWorkflows = ReadonlyArray<
  Awaited<ReturnType<typeof readVocationalWorkflows>>[number]
>;
type ShelfEmployee = {
  id: string;
  name: string;
  appearance: EmployeeVersion['manifest']['appearance'];
};
type SelectedEmployeeState = {
  employeeId: string;
  selectedId: string;
};
type EmployeeGroupKey = 'skills' | 'workflows' | 'plugins' | 'solutions';

export function bindEmployeeVocationalSkills(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
  options?: { onPrefetchReady?: (prefetch: (() => void) | undefined) => void },
) {
  const cache = new VocationalPanelCache({
    queryHub: ctx.get?.('allriceWorkbenchQueries'),
    freshMs: 5 * 60_000,
    lifetimeMs: 10 * 60_000,
  });
  const writes: EmployeeSkillWriteStore = new Map();
  const pendingPluginChanges = new Map<
    string,
    EmployeeApplicationPluginChange
  >();
  const inFlightPluginChanges = new Map<string, Promise<void>>();
  // Sidebar navigation unmounts the panel while keeping this workbench bound.
  const selectedEmployeeByWorkspace = new Map<string, SelectedEmployeeState>();
  const recoveries = new WeakMap<
    AbortSignal,
    Map<string, VocationalRecovery>
  >();
  const viewKeys = new WeakMap<EmployeeAccountActiveRoot, number>();
  let nextViewKey = 0;
  let priorWorkspace:
    | NonNullable<ReturnType<typeof workbench.getDirectory>>['workspace']
    | undefined;
  let readAuthority: AbortSignal | undefined;
  let watchedWorkspace: string | undefined;
  let stopWatchingCatalogue: (() => void) | undefined;
  const clearPrivateReads = () => cache.reset();
  const clearBrandMedia = () => cache.invalidate('brand-media');
  function syncReadAuthority() {
    const workspace = workbench.getDirectory()?.workspace;
    if (
      priorWorkspace &&
      (!workspace ||
        priorWorkspace.organizationId !== workspace.organizationId ||
        priorWorkspace.viewerId !== workspace.viewerId ||
        priorWorkspace.workspaceId !== workspace.workspaceId ||
        priorWorkspace.employees.some(
          (previous) =>
            !workspace.employees.some(
              (next) =>
                next.instanceId === previous.instanceId &&
                next.currentVersion.id === previous.currentVersion.id,
            ),
        ) ||
        priorWorkspace.sessions.some(
          (previous) =>
            !workspace.sessions.some(({ id }) => id === previous.id),
        ))
    )
      cache.reset();
    priorWorkspace = workspace;
    if (workspace?.workspaceId !== watchedWorkspace) {
      stopWatchingCatalogue?.();
      watchedWorkspace = workspace?.workspaceId;
      if (workspace) {
        const scope = {
          organizationId: workbench.principal.organizationId,
          personId: workbench.principal.personId,
          workspaceId: workspace.workspaceId,
          employeeInstanceId: workbench.initial.employeeInstanceId,
        };
        const stopTeam = teamTaskPluginClient.watch(
          scope,
          () => cache.invalidate('team-task'),
          true,
        );
        const stopSubagent = subagentPluginClient.watch(
          scope,
          () => cache.invalidate('subagent'),
          true,
        );
        const stopWorkflows = watchEmployeeWorkflowChanges(
          { ...scope, viewerId: scope.personId },
          cache.workflowsChanged,
        );
        stopWatchingCatalogue = () => {
          stopTeam();
          stopSubagent();
          stopWorkflows();
        };
      }
    }
    const signal = workbench.queryReadAuthority?.();
    if (signal === readAuthority) return;
    readAuthority?.removeEventListener('abort', clearPrivateReads);
    readAuthority = signal;
    if (signal?.aborted) cache.reset();
    else signal?.addEventListener('abort', clearPrivateReads, { once: true });
  }
  const stopTrackingDirectory = workbench.subscribeDirectory(syncReadAuthority);
  window.addEventListener(employeePluginDirectoryChanged, clearBrandMedia);
  workbench.signal.addEventListener('abort', clearPrivateReads, { once: true });
  syncReadAuthority();
  function Panel() {
    const view = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const directory = useSyncExternalStore(
      workbench.subscribeDirectory,
      workbench.getDirectory,
    );
    const workspace = directory?.workspace;
    const cacheRevision = useSyncExternalStore(cache.subscribe, cache.revision);
    const readSignal = workbench.queryReadAuthority?.() ?? workbench.signal;
    const back = () => ctx.layout.selectPanel(null);
    const employees =
      workspace &&
      workspace.organizationId === workbench.principal.organizationId &&
      workspace.viewerId === workbench.principal.personId
        ? employeeChoices(workspace).flatMap(
            ({ instanceId, currentVersion }) =>
              instanceId
                ? [
                    {
                      id: instanceId,
                      name: currentVersion.manifest.name,
                      appearance: currentVersion.manifest.appearance,
                    },
                  ]
                : [],
          )
        : [];
    const owned =
      view &&
      !view.signal.aborted &&
      view.root.target.workspaceId === workspace?.workspaceId &&
      employees.some(({ id }) => id === view.root.target.employeeInstanceId)
        ? view
        : undefined;
    const employeeId =
      owned?.root.target.employeeInstanceId ??
      (workspace?.workspaceId === workbench.initial.workspaceId &&
      employees.some(({ id }) => id === workbench.initial.employeeInstanceId)
        ? workbench.initial.employeeInstanceId
        : employees[0]?.id);
    const selectionScope = useMemo(
      () =>
        owned?.root.target ??
        (workspace && employeeId
          ? {
              organizationId: workspace.organizationId,
              personId: workbench.principal.personId,
              workspaceId: workspace.workspaceId,
              employeeInstanceId: employeeId,
            }
          : undefined),
      [owned, workspace, employeeId, workbench.principal.personId],
    );
    const scope = useMemo(
      () =>
        selectionScope && {
          ...selectionScope,
          loginSessionId: workbench.loginSessionId,
        },
      [selectionScope],
    );
    const ownerSignal = owned?.signal ?? workbench.signal;
    const scopeSignal = useMemo(
      () => AbortSignal.any([ownerSignal, readSignal]),
      [ownerSignal, readSignal],
    );
    if (!scope || workbench.signal.aborted)
      return (
        <VocationalPage back={back}>
          <p role="status" className={css.muted}>
            创建员工后，可查看本账号的职业技能。
          </p>
        </VocationalPage>
      );
    if (scopeSignal.aborted || cache.blocked(scope))
      return (
        <VocationalPage back={back}>
          <StatusNotice tone="danger">
            当前账号或员工的面板权限已变化。
          </StatusNotice>
        </VocationalPage>
      );
    if (owned && !viewKeys.has(owned)) viewKeys.set(owned, ++nextViewKey);
    const recoveryKey = JSON.stringify([
      scope.organizationId,
      scope.personId,
      scope.workspaceId,
      scope.employeeInstanceId,
      owned?.root.target.threadId ?? null,
    ]);
    let scoped = recoveries.get(ownerSignal);
    if (!scoped) {
      scoped = new Map();
      recoveries.set(ownerSignal, scoped);
      ownerSignal.addEventListener('abort', () => scoped?.clear(), {
        once: true,
      });
    }
    let recovery = scoped.get(recoveryKey);
    if (!recovery) {
      recovery = { brand: new Map() };
      scoped.set(recoveryKey, recovery);
    }
    const sessionId = owned?.root.target.nativeSessionId as
      Parameters<Context['sessions']['binding']>[0] | undefined;
    const currentBinding = () => {
      if (
        !owned ||
        !sessionId ||
        selection.getSnapshot() !== owned ||
        owned.signal.aborted
      )
        return undefined;
      const binding = ctx.sessions.binding(sessionId);
      return binding?.session.getSnapshot().openState === 'open'
        ? binding
        : undefined;
    };
    function writeDraft(text: string) {
      const binding = currentBinding();
      if (!binding) return false;
      const written = ctx.conversation.input.requestDraftInitialization(
        binding,
        {
          prompt: text,
          clearPreviousDraft: false,
        },
      );
      if (written !== 'applied') return false;
      back();
      return true;
    }
    return (
      <VerifiedVocationalView
        key={JSON.stringify([
          cacheRevision,
          scope.workspaceId,
          owned ? viewKeys.get(owned) : scope.employeeInstanceId,
        ])}
        scope={scope}
        scopeSignal={scopeSignal}
        cache={cache}
        recovery={recovery}
        employees={employees}
        selectedEmployeeByWorkspace={selectedEmployeeByWorkspace}
        writes={writes}
        pendingPluginChanges={pendingPluginChanges}
        inFlightPluginChanges={inFlightPluginChanges}
        back={back}
        openPlugin={async (moduleId, signal, launcher) => {
          const carrier = ctx.get('allriceEmployeePluginCarrier');
          if (!carrier) throw new Error('Employee plugin carrier unavailable');
          await carrier.open(moduleId, undefined, signal, { launcher });
        }}
        createSkillDraft={
          owned
            ? () =>
                writeDraft(
                  '请帮我做一个技能。它要完成的工作是：\n我会提供：\n我希望得到：',
                )
            : undefined
        }
        stageDraft={owned ? writeDraft : undefined}
        useNativeSkill={
          sessionId
            ? async (name, signal, prompt) => {
                const binding = currentBinding();
                if (!binding) return false;
                const catalog = await ctx.remote.skills.list(
                  { sessionId },
                  signal,
                );
                signal.throwIfAborted();
                return (
                  currentBinding() === binding &&
                  catalog.ok &&
                  catalog.value.skills.some((entry) => entry.name === name) &&
                  writeDraft(prompt)
                );
              }
            : undefined
        }
      />
    );
  }
  const main = ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: vocationalSkillsPanel }, Panel),
  );
  const card = bindEmployeeAuthoredSkillCard(ctx, selection, {
    loginSessionId: workbench.loginSessionId,
    onWriteSettled: cache.skillsChanged,
    onAccessLost: (scope, error) => cache.readFailed(scope, 'skills', error),
  });
  const prefetchCatalog = () => {
    const readSignal = workbench.queryReadAuthority?.() ?? workbench.signal;
    if (
      workbench.signal.aborted ||
      readSignal.aborted ||
      !workbench.loginSessionId
    )
      return;
    const workspace = workbench.getDirectory()?.workspace;
    if (
      !workspace ||
      workspace.organizationId !== workbench.principal.organizationId ||
      workspace.viewerId !== workbench.principal.personId
    )
      return;
    const view = selection.getSnapshot();
    const firstEmployeeId = employeeChoices(workspace)[0]?.instanceId;
    const employeeInstanceId =
      view?.root.target.workspaceId === workspace.workspaceId
        ? view.root.target.employeeInstanceId
        : firstEmployeeId;
    if (!employeeInstanceId) return;
    const scope: VocationalSkillScope = {
      organizationId: workbench.principal.organizationId,
      personId: workbench.principal.personId,
      loginSessionId: workbench.loginSessionId,
      workspaceId: workspace.workspaceId,
      employeeInstanceId,
      ...(view?.root.target.workspaceId === workspace.workspaceId &&
      view.root.target.employeeInstanceId === employeeInstanceId
        ? { threadId: view.root.target.threadId }
        : {}),
    };
    if (cache.blocked(scope)) return;
    void cache
      .load(scope, 'skills', readSignal, (signal) =>
        readVocationalCatalog(scope, signal),
      )
      .catch(() => {});
  };
  options?.onPrefetchReady?.(prefetchCatalog);
  const stopTrackingEmployee = selection.subscribe(() => {
    const current = selection.getSnapshot();
    if (!current || current.signal.aborted) return;
    const { workspaceId, employeeInstanceId } = current.root.target;
    const saved = selectedEmployeeByWorkspace.get(workspaceId);
    if (saved && saved.employeeId !== employeeInstanceId)
      selectedEmployeeByWorkspace.set(workspaceId, {
        employeeId: employeeInstanceId,
        selectedId: employeeInstanceId,
      });
  });
  return () => {
    options?.onPrefetchReady?.(undefined);
    stopTrackingDirectory();
    stopWatchingCatalogue?.();
    window.removeEventListener(employeePluginDirectoryChanged, clearBrandMedia);
    workbench.signal.removeEventListener('abort', clearPrivateReads);
    readAuthority?.removeEventListener('abort', clearPrivateReads);
    cache.reset();
    stopTrackingEmployee();
    card();
    main();
  };
}

function VocationalPage({
  back,
  action,
  children,
  heading,
}: {
  back(): void;
  action?: ReactNode;
  children: ReactNode;
  heading?: Ref<HTMLHeadingElement>;
}) {
  const ignoreEscape = useVocationalEscapeGuard();
  return (
    <section
      className={css.page}
      aria-label="职业技能"
      data-allrice-vocational-catalog
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          ignoreEscape(event.nativeEvent) ||
          (event.target instanceof Element &&
            event.target.closest('[role="dialog"]'))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
    >
      <div className={css.back}>
        <Button
          variant="outline"
          startIcon={<IconChevronLeftOutlineRegular size={16} />}
          onClick={back}
        >
          返回聊天
        </Button>
      </div>
      <div className={css.inner}>
        <header className={css.header}>
          <div>
            <h1 ref={heading} tabIndex={-1}>
              职业技能
            </h1>
            <p>账号安装一份，各员工按需启用。</p>
          </div>
          {action}
        </header>
        {children}
      </div>
    </section>
  );
}

function VerifiedVocationalView(props: ComponentProps<typeof VocationalView>) {
  const { cache, scope, scopeSignal, back } = props;
  const [verified, setVerified] = useState(() => !cache.hasReads(scope));
  const [error, setError] = useState<'retry' | 'error'>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (verified) return;
    const active = new AbortController();
    const lifetime = AbortSignal.any([active.signal, scopeSignal]);
    const bounded = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)]);
    void verifyVocationalPanelAccess(scope, bounded).then(
      ({ readOnly }) => {
        if (lifetime.aborted) return;
        if (readOnly) cache.invalidate();
        setVerified(true);
      },
      (failure) => {
        if (lifetime.aborted) return;
        cache.readFailed(scope, 'skills', failure);
        setError(panelReadRetryable(failure) ? 'retry' : 'error');
      },
    );
    return () => active.abort();
  }, [cache, scope, scopeSignal, verified, attempt]);

  // A background tab can retain an A document after its HttpOnly Cookie has
  // changed to B. Requalify the visible scope before reading document memory.
  if (verified) return <VocationalView {...props} />;
  return (
    <VocationalPage back={back}>
      {error ? (
        <StatusNotice tone="danger">
          {employeeSkillHostCopy.catalogError}
          {error === 'retry' && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setError(undefined);
                setAttempt((current) => current + 1);
              }}
            >
              重试
            </Button>
          )}
        </StatusNotice>
      ) : (
        <p role="status" className={css.muted}>
          {employeeSkillHostCopy.loading}
        </p>
      )}
    </VocationalPage>
  );
}

type ShelfSkill = PersonalSkillItem | OfficialSkillView;
type EmployeePluginBatch = Readonly<{
  employeeId: string;
  enabled: boolean;
  changes: readonly { id: string; revision: string }[];
}>;
type UnconfirmedSkillWrites = Readonly<{
  writes: readonly VocationalSkillWrite[];
  employeePlugins?: EmployeePluginBatch;
}>;
type VocationalRecovery = {
  brand: BrandMediaPendingChanges;
  uncertain?: UnconfirmedSkillWrites;
  remainingPlugins?: EmployeePluginBatch;
};

type CardDetail = Readonly<{
  id: string;
  title: string;
  description: string;
  source: string;
  slug?: string;
  state?: ShelfSkill['state'];
  category?: string;
  version?: string | number | null;
  installationId?: string;
  official?: OfficialSkillView;
  workflow?: VocationalWorkflowRef;
  examples?: string[];
}>;

function enabledEmployeesFor(item: ShelfSkill) {
  return 'tier' in item
    ? item.enabledEmployeeIds
    : item.bindings
        .filter(({ enabled }) => enabled)
        .map(({ instanceId }) => instanceId);
}

function hasUnsupportedResources(item: ShelfSkill | undefined) {
  return (
    !!item &&
    'resourceCount' in item &&
    !!item.resourceCount &&
    item.source.kind !== 'employee_authored'
  );
}

function tabLabel(label: string, count: number | undefined) {
  return count === undefined ? (
    label
  ) : (
    <>
      {label} <span className={css.count}>{count}</span>
    </>
  );
}

function VocationalView({
  scope,
  scopeSignal,
  cache,
  recovery,
  employees,
  selectedEmployeeByWorkspace,
  writes,
  pendingPluginChanges,
  inFlightPluginChanges,
  back,
  openPlugin,
  createSkillDraft,
  stageDraft,
  useNativeSkill,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  cache: VocationalPanelCache;
  recovery: VocationalRecovery;
  employees: readonly ShelfEmployee[];
  selectedEmployeeByWorkspace: Map<string, SelectedEmployeeState>;
  writes: EmployeeSkillWriteStore;
  pendingPluginChanges: Map<string, EmployeeApplicationPluginChange>;
  inFlightPluginChanges: Map<string, Promise<void>>;
  back(): void;
  openPlugin(
    moduleId: string,
    signal: AbortSignal,
    launcher: HTMLElement,
  ): Promise<void>;
  createSkillDraft?: () => boolean;
  stageDraft?: (text: string) => boolean;
  useNativeSkill?: (
    name: string,
    signal: AbortSignal,
    prompt: string,
  ) => Promise<boolean>;
}) {
  const abort = useRef<AbortController | null>(null);
  const [section, setSection] = useState<Section>('skills');
  const [filters, setFilters] = useState({
    skills: 'all',
    workflows: 'all',
    plugins: 'all',
  });
  const [loadPlugins, setLoadPlugins] = useState(
    () =>
      !!recovery.remainingPlugins ||
      !!recovery.uncertain?.employeePlugins ||
      recovery.brand.size > 0,
  );
  const [pluginRead, setPluginRead] = useState(0);
  const [workflowItems, setPublishedWorkflows] = useState<PublishedWorkflows>();
  const workflowsReceivedAt = useRef(0);
  const [workflowRead, setWorkflowRead] = useState(0);
  const [workflowFailure, setWorkflowFailure] = useState<'retry' | 'error'>();
  const withdrawnWorkflows = useRef(new Map<string, symbol>());
  const [catalog, setCatalog] = useState(() =>
    cache.get<VocationalCatalog>(scope, 'skills'),
  );
  const [loadFailed, setLoadFailed] = useState<'retry' | 'error'>();
  const [catalogVerified, setCatalogVerified] = useState(false);
  const [readingCatalog, setReadBusy] = useState(true);
  const catalogView = useMemo<EmployeeSkillsView>(
    () =>
      loadFailed
        ? { status: 'error', message: employeeSkillHostCopy.catalogError }
        : catalog
          ? { status: 'ready', catalog: catalog.employee }
          : { status: 'loading', label: employeeSkillHostCopy.loading },
    [catalog, loadFailed],
  );
  const skillScope = useMemo(
    () => ({
      scopeId: JSON.stringify([
        scope.organizationId,
        scope.personId,
        scope.loginSessionId,
        scope.workspaceId,
        scope.threadId,
      ]),
      workspaceId: scope.workspaceId,
      instanceId: scope.employeeInstanceId,
      dEntryThreadId: scope.threadId,
      headers: vocationalSkillHeaders(scope),
    }),
    [scope],
  );
  const readBusy = readingCatalog || (!!catalog && loadFailed !== undefined);
  const [notice, setNotice] = useState('');
  const skillRevision = useSyncExternalStore(
    cache.subscribe,
    cache.skillRevision,
  );
  const workflowRevision = useSyncExternalStore(
    cache.subscribe,
    cache.workflowRevision,
  );
  useSyncExternalStore(cache.subscribe, cache.withdrawalRevision);
  const publishedWorkflows = workflowItems?.filter(
    ({ ref }) => !cache.workflowWithdrawn(scope, JSON.stringify(ref)),
  );
  const [catalogRead, setCatalogRead] = useState(0);
  const [industryRead, setIndustryRead] = useState(0);
  const invalidateSkills = () => cache.invalidate('skills');
  const refresh = () => {
    setReadBusy(true);
    cache.skillsChanged();
  };
  const [selectedDetail, setSelection] = useState<CardDetail>();
  const selection =
    selectedDetail?.workflow &&
    cache.workflowWithdrawn(scope, JSON.stringify(selectedDetail.workflow))
      ? undefined
      : selectedDetail;
  const [workflowBody, setWorkflowBody] = useState<string>();
  const [workflowError, setWorkflowError] = useState<'changed' | 'retry'>();
  const [workflowRetry, setWorkflowRetry] = useState(0);
  useEffect(() => {
    if (selectedDetail && !selection) {
      setSelection(undefined);
      setWorkflowBody(undefined);
      setWorkflowError(undefined);
    }
  }, [selectedDetail, selection]);
  const [uninstallRevision, setUninstallRevision] = useState<number>();
  const [skillEditing, setSkillEditing] = useState<{
    revision: number;
    employeeIds: string[];
  }>();
  const [pluginSelection, setPluginSelection] = useState<{
    id: string;
    mode: 'details' | 'manage';
  }>();
  const [workflowContinuation, setWorkflowContinuation] = useState<{
    id: string;
    example: string;
  }>();
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(recovery.uncertain);
  const [employeeBatch, setEmployeeBatch] = useState(false);
  const [activeBatchKeys, setActiveBatchKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [batchChanges, setBatchChanges] = useState<
    ReadonlyMap<string, EmployeeBindingChange>
  >(() => new Map());
  const [directChanges, setDirectChanges] = useState<
    ReadonlyMap<string, EmployeeBindingChange>
  >(() => new Map());
  const [remainingPlugins, setRemainingPlugins] = useState(
    recovery.remainingPlugins,
  );
  function showUncertain(next: UnconfirmedSkillWrites | undefined) {
    recovery.uncertain = next;
    setUncertain(next);
  }
  function showRemainingPlugins(next: EmployeePluginBatch | undefined) {
    recovery.remainingPlugins = next;
    setRemainingPlugins(next);
  }
  const batchInFlight = useRef(false);
  const { workspaceId, employeeInstanceId } = scope;
  const employeeIds = useCurrentEmployeeIds(employees);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string>(() => {
    const saved = selectedEmployeeByWorkspace.get(workspaceId);
    if (
      saved?.employeeId === employeeInstanceId &&
      employees.some(({ id }) => id === saved.selectedId)
    )
      return saved.selectedId;
    return employees.some(({ id }) => id === employeeInstanceId)
      ? employeeInstanceId
      : (employees[0]?.id ?? '');
  });
  const [collapsedEmployeeGroups, setCollapsedEmployeeGroups] = useState<
    ReadonlySet<EmployeeGroupKey>
  >(() => new Set());
  const activeEmployee =
    employees.find(({ id }) => id === selectedEmployeeId) ??
    employees.find(({ id }) => id === employeeInstanceId) ??
    employees[0];
  useLayoutEffect(() => {
    if (section !== 'employees' || !activeEmployee) return;
    selectedEmployeeByWorkspace.set(workspaceId, {
      employeeId: employeeInstanceId,
      selectedId: activeEmployee.id,
    });
  }, [
    section,
    workspaceId,
    employeeInstanceId,
    activeEmployee,
    selectedEmployeeByWorkspace,
  ]);
  function toggleEmployeeGroup(groupKey: EmployeeGroupKey) {
    setCollapsedEmployeeGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }
  const actionInFlight = useRef(false);
  const dialogOpener = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useCallback(() => {
    const opener = dialogOpener.current;
    return opener?.isConnected &&
      !opener.matches(':disabled, [aria-disabled="true"]')
      ? opener
      : heading.current;
  }, []);
  const id = useId();
  const employeeName = employees.find(
    ({ id }) => id === scope.employeeInstanceId,
  )?.name;
  const brand = useVocationalBrandMedia({
    scope,
    scopeSignal,
    cache,
    employees,
    pendingChanges: recovery.brand,
    canManage:
      catalog?.canManageModules === true && catalogVerified && !loadFailed,
    active: loadPlugins,
    refresh: pluginRead,
    open: (signal, launcher) =>
      openPlugin(brandMediaRelease.moduleId, signal, launcher),
  });
  const managedPlugins = useManagedVocationalPlugins({
    scope,
    scopeSignal,
    cache,
    employees,
    pendingChanges: pendingPluginChanges,
    inFlightChanges: inFlightPluginChanges,
    canManage:
      catalog?.canManageModules === true && catalogVerified && !loadFailed,
    active: loadPlugins,
    refresh: pluginRead,
    back,
  });
  const industry = useVocationalIndustryPacks({
    scope,
    scopeSignal,
    cache,
    refresh: industryRead,
  });
  const industryPackages = industry.packages;
  const plugins = independentVocationalEntries(
    [brand, ...managedPlugins],
    industryPackages,
    'plugins',
  );
  const selectedPlugin = plugins.find(({ id }) => id === pluginSelection?.id);
  const closePlugin = useCallback(() => setPluginSelection(undefined), []);

  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    return () => controller.abort();
  }, [scopeSignal]);

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    setReadBusy(true);
    setLoadFailed(undefined);
    void cache
      .load(scope, 'skills', signal, (active) =>
        readVocationalCatalog(scope, active),
      )
      .then(
        (next) => {
          if (signal.aborted) return;
          setCatalog(next);
          setCatalogVerified(true);
          setReadBusy(false);
        },
        (error) => {
          if (
            signal.aborted ||
            cache.blocked(scope) ||
            (error instanceof DOMException && error.name === 'AbortError')
          )
            return;
          if (!panelReadRetryable(error)) setCatalog(undefined);
          setCatalogVerified(false);
          setSelection(undefined);
          setUninstallRevision(undefined);
          setSkillEditing(undefined);
          setWorkflowContinuation(undefined);
          setLoadFailed(panelReadRetryable(error) ? 'retry' : 'error');
          setReadBusy(false);
        },
      );
    return () => read.abort();
  }, [cache, scope, scopeSignal, skillRevision, catalogRead]);

  useEffect(() => {
    if (!scope.threadId) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    const withdrawnAtStart = new Map(withdrawnWorkflows.current);
    const settle = (items: PublishedWorkflows) => {
      if (signal.aborted) return;
      workflowsReceivedAt.current = Date.now();
      const visibleItems = items.filter(({ ref }) => {
        const key = JSON.stringify(ref);
        const withdrawn = withdrawnWorkflows.current.get(key);
        if (!withdrawn) return true;
        if (withdrawn !== withdrawnAtStart.get(key)) return false;
        withdrawnWorkflows.current.delete(key);
        return true;
      });
      setPublishedWorkflows(visibleItems);
      setSelection((current) =>
        current?.workflow &&
        !visibleItems.some(
          ({ id, ref }) =>
            id === current.id &&
            JSON.stringify(ref) === JSON.stringify(current.workflow),
        )
          ? undefined
          : current,
      );
    };
    setWorkflowFailure(undefined);
    void cache
      .load(
        scope,
        'workflows',
        signal,
        (active) => readVocationalWorkflows(scope, active),
        // Each open view needs a current source read. Its result survives
        // category switches inside this view, including the initial prefetch.
        { variant: id, store: false },
      )
      .then(settle, (error) => {
        if (
          signal.aborted ||
          cache.blocked(scope) ||
          (error instanceof DOMException && error.name === 'AbortError')
        )
          return;
        if (!panelReadRetryable(error)) {
          setPublishedWorkflows(undefined);
          setSelection((current) => (current?.workflow ? undefined : current));
          setWorkflowBody(undefined);
        }
        setWorkflowFailure(panelReadRetryable(error) ? 'retry' : 'error');
      });
    return () => read.abort();
  }, [cache, scope, scopeSignal, id, workflowRead, workflowRevision]);

  const workflow = selection?.workflow;
  useEffect(() => {
    if (!workflow) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    void cache
      .load(
        scope,
        'workflows',
        signal,
        (active) => readVocationalWorkflow(scope, workflow, active),
        { detail: JSON.stringify(workflow) },
      )
      .then(
        (text) => {
          if (!signal.aborted) setWorkflowBody(text);
        },
        (error) => {
          if (signal.aborted) return;
          const status = panelReadStatus(error);
          if (status === 404 && !panelReadAccessLoss(error)) {
            const removed = JSON.stringify(workflow);
            withdrawnWorkflows.current.set(removed, Symbol());
            setPublishedWorkflows((items) =>
              items?.filter(({ ref }) => JSON.stringify(ref) !== removed),
            );
            setWorkflowBody(undefined);
            setSelection(undefined);
            return;
          }
          if (panelReadDenied(error)) {
            setPublishedWorkflows(undefined);
            setWorkflowBody(undefined);
            setSelection(undefined);
            setWorkflowFailure('error');
            return;
          }
          setWorkflowError(panelReadRetryable(error) ? 'retry' : 'changed');
        },
      );
    return () => read.abort();
  }, [cache, scope, scopeSignal, workflow, workflowRetry]);

  const manageable = catalog
    ? [
        ...catalog.official.filter(({ state }) => state !== 'builtin'),
        ...catalog.library,
      ]
    : [];
  const skill = manageable.find(({ id }) => id === selection?.installationId);
  const busy = pending || readBusy;
  const bindingKey = (employeeId: string, id: string) => `${employeeId}/${id}`;
  function batchFeedback(employeeId: string, id: string) {
    const key = bindingKey(employeeId, id);
    return {
      batchChange: batchChanges.get(key) ?? directChanges.get(key),
      batchPending: activeBatchKeys.has(key),
      onDirectChange(change: EmployeeBindingChange) {
        setBatchChanges((previous) => {
          if (!previous.has(key)) return previous;
          const next = new Map(previous);
          next.delete(key);
          return next;
        });
        setDirectChanges((previous) => new Map(previous).set(key, change));
      },
    };
  }
  function confirmBatchBinding(
    employeeId: string,
    id: string,
    enabled: boolean,
  ) {
    setBatchChanges((previous) =>
      new Map(previous).set(bindingKey(employeeId, id), {
        enabled,
        confirmed: true,
      }),
    );
  }
  function unconfirmedBinding(id: string, employeeId: string) {
    return uncertain?.writes.some((write) => {
      const instanceId = 'instanceId' in write ? write.instanceId : undefined;
      return (
        write.installationId === id &&
        (!instanceId || instanceId === employeeId)
      );
    });
  }
  const installed = manageable.filter((item) => item.state === 'installed');
  const makeWrite = (
    item: ShelfSkill,
    operation: VocationalSkillWrite['operation'],
    instanceId?: string,
  ): VocationalSkillWrite =>
    vocationalWriteSchema.parse({
      ...('tier' in item && { source: 'official' }),
      installationId: item.id,
      expectedRevision: item.revision,
      operation,
      workspaceId: scope.workspaceId,
      requestId: window.crypto.randomUUID(),
      ...(instanceId && { instanceId }),
    });
  async function submit(
    write: VocationalSkillWrite | readonly VocationalSkillWrite[],
    employeePlugins?: EmployeePluginBatch,
    receipt?: EmployeeBindingReceipt,
  ) {
    const owned = abort.current;
    if (
      !owned ||
      !scope.threadId ||
      !catalog?.canManage ||
      readBusy ||
      actionInFlight.current ||
      scopeSignal.aborted ||
      owned.signal.aborted
    )
      return false;
    const signal = AbortSignal.any([owned.signal, scopeSignal]);
    actionInFlight.current = true;
    setPending(true);
    setNotice('');
    const writes = 'operation' in write ? [write] : write;
    let input: VocationalSkillWrite | undefined;
    let confirmed = 0;
    function finishIfEmployeeRemoved() {
      const id =
        employeePlugins?.employeeId ??
        (input && 'instanceId' in input ? input.instanceId : undefined);
      if (!id || employeeIds.current.has(id)) return false;
      if (employeePlugins) finishRemovedBatch(id);
      else {
        showUncertain(undefined);
        setNotice('该员工已移出目录，剩余技能设置已结束。');
        refresh();
      }
      return true;
    }
    try {
      for (input of writes) {
        signal.throwIfAborted();
        if (finishIfEmployeeRemoved()) return false;
        recovery.uncertain = {
          writes: writes.slice(confirmed),
          employeePlugins,
        };
        invalidateSkills();
        await writeVocationalSkill(
          { ...scope, threadId: scope.threadId },
          input,
          signal,
        );
        confirmed++;
        if (signal.aborted || (employeePlugins && finishIfEmployeeRemoved()))
          return false;
        if ('instanceId' in input && input.instanceId)
          receipt?.(input.instanceId);
        if (employeePlugins)
          confirmBatchBinding(
            employeePlugins.employeeId,
            input.installationId,
            employeePlugins.enabled,
          );
      }
      if (signal.aborted) return false;
      if (employeePlugins?.changes.length)
        recovery.remainingPlugins = employeePlugins;
      showUncertain(undefined);
      setSkillEditing(undefined);
      if (input?.operation === 'uninstall') {
        setUninstallRevision(undefined);
        setSelection(undefined);
        setWorkflowContinuation(undefined);
      }
      refresh();
      return true;
    } catch (error) {
      if (signal.aborted || finishIfEmployeeRemoved()) return false;
      if (
        panelReadDenied(error) &&
        (panelReadStatus(error) !== 404 || panelReadAccessLoss(error))
      ) {
        showUncertain(undefined);
        cache.readFailed(scope, 'skills', error);
        return false;
      }
      if (
        error instanceof VocationalSkillRequestError &&
        error.status < 500 &&
        error.status !== 408
      ) {
        showUncertain(undefined);
        setSkillEditing(undefined);
        setNotice('技能状态或权限已变化，正在刷新。');
        refresh();
      } else {
        showUncertain({ writes: writes.slice(confirmed), employeePlugins });
        setNotice(
          writes.length > 1
            ? '部分员工设置可能已保存。请核对上次操作，再继续保存剩余设置。'
            : '暂时无法确认保存结果。',
        );
        refresh();
      }
      return false;
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function finishRemovedBatch(employeeId: string) {
    if (recovery.uncertain?.employeePlugins?.employeeId === employeeId)
      showUncertain(undefined);
    if (recovery.remainingPlugins?.employeeId === employeeId)
      showRemainingPlugins(undefined);
    setNotice('该员工已移出目录，剩余批量设置已结束。');
    refresh();
  }

  async function applyEmployeeBatch(
    writes: readonly VocationalSkillWrite[],
    batch: EmployeePluginBatch,
  ) {
    const view = abort.current?.signal;
    if (
      batchInFlight.current ||
      !view ||
      view.aborted ||
      scopeSignal.aborted ||
      busy ||
      plugins.some(({ saving, reading }) => saving || reading)
    )
      return;
    if (!employeeIds.current.has(batch.employeeId)) {
      finishRemovedBatch(batch.employeeId);
      return;
    }
    batchInFlight.current = true;
    setEmployeeBatch(true);
    const keys = [
      ...writes.map(({ installationId }) => installationId),
      ...batch.changes.map(({ id }) => id),
    ].map((id) => bindingKey(batch.employeeId, id));
    setActiveBatchKeys(new Set(keys));
    setDirectChanges((previous) => {
      const prefix = `${batch.employeeId}/`;
      let changed = false;
      const next = new Map(previous);
      for (const key of previous.keys()) {
        if (key.startsWith(prefix)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
    setBatchChanges((previous) => {
      const next = new Map(previous);
      for (const key of keys) next.set(key, { enabled: batch.enabled });
      return next;
    });
    try {
      if (writes.length && !(await submit(writes, batch))) return;
      for (const [index, change] of batch.changes.entries()) {
        if (view.aborted || scopeSignal.aborted) return;
        if (!employeeIds.current.has(batch.employeeId)) {
          finishRemovedBatch(batch.employeeId);
          return;
        }
        const remainder = { ...batch, changes: batch.changes.slice(index) };
        recovery.remainingPlugins = remainder;
        const plugin = plugins.find(({ id }) => id === change.id);
        const applied = await plugin?.setEmployees(
          [batch.employeeId],
          batch.enabled,
          change.revision,
        );
        if (view.aborted || scopeSignal.aborted) return;
        if (!employeeIds.current.has(batch.employeeId)) {
          finishRemovedBatch(batch.employeeId);
          return;
        }
        if (!applied) {
          showRemainingPlugins(remainder);
          setNotice('部分设置未保存。请核对并继续，或结束这次批量操作。');
          return;
        }
        confirmBatchBinding(batch.employeeId, change.id, batch.enabled);
      }
      if (!view.aborted && !scopeSignal.aborted) {
        showRemainingPlugins(undefined);
        setNotice('');
      }
    } finally {
      batchInFlight.current = false;
      if (!view.aborted && !scopeSignal.aborted) {
        setEmployeeBatch(false);
        setActiveBatchKeys(new Set());
        setBatchChanges((previous) => {
          const next = new Map(previous);
          for (const key of keys) {
            if (next.get(key)?.confirmed === undefined)
              next.set(key, { enabled: batch.enabled, confirmed: false });
          }
          return next;
        });
      }
    }
  }

  function skillEmployeeWrites(
    item: ShelfSkill,
    ids: readonly string[],
    enabled: (id: string) => boolean,
    installing = false,
  ) {
    const writes = installing ? [makeWrite(item, 'install')] : [];
    const current = enabledEmployeesFor(item);
    for (const { id } of employees) {
      const next = enabled(id);
      if (
        !ids.includes(id) ||
        next === current.includes(id) ||
        (next && hasUnsupportedResources(item))
      )
        continue;
      writes.push(
        makeWrite(
          { ...item, revision: item.revision + writes.length },
          next ? 'enable' : 'disable',
          id,
        ),
      );
    }
    return writes;
  }

  function toggle(
    item: ShelfSkill,
    employee: { id: string; name: string },
    skillLabel = item.name,
  ) {
    const checked = enabledEmployeesFor(item).includes(employee.id);
    const disabled =
      !catalog?.canManage || busy || !!uncertain || employeeBatch;
    const control = {
      label: `${employee.name} · ${skillLabel}`,
      checked,
      disabled,
      reading: readBusy,
      unconfirmed: unconfirmedBinding(item.id, employee.id),
      ...batchFeedback(employee.id, item.id),
      onChange: (next: boolean) =>
        submit(makeWrite(item, next ? 'enable' : 'disable', employee.id)),
    };
    return (
      <VocationalBindingSwitch
        {...control}
        disableOnly={hasUnsupportedResources(item)}
      />
    );
  }

  async function bringIntoConversation(name: string, prompt: string) {
    const owned = abort.current;
    if (
      !owned ||
      !useNativeSkill ||
      actionInFlight.current ||
      scopeSignal.aborted ||
      owned.signal.aborted
    )
      return;
    const signal = AbortSignal.any([owned.signal, scopeSignal]);
    actionInFlight.current = true;
    setPending(true);
    setNotice('');
    try {
      if (!(await useNativeSkill(name, signal, prompt)) && !signal.aborted)
        setNotice('此技能暂时无法带入当前对话，原输入已保留。');
    } catch {
      if (!signal.aborted) setNotice('暂时无法确认此技能可用，请重试。');
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  const personalSkills: CardDetail[] = (catalog?.library ?? []).map((item) => ({
    id: item.id,
    title: item.card?.title ?? item.name,
    slug: item.name,
    description: item.description,
    source:
      item.source.kind === 'employee_authored'
        ? `AI 员工创作 · ${item.source.employeeName}`
        : item.source.kind === 'github'
          ? 'GitHub 导入'
          : 'ZIP 上传',
    version: item.card?.version ?? item.version,
    examples: item.card?.examples,
    category: item.card?.category,
    installationId: item.id,
    state: item.state,
  }));
  const officialSkills = officialCards('skills');
  const allSkills: CardDetail[] = independentVocationalEntries(
    [
      ...officialSkills,
      ...(catalog?.platform ?? []).map((item) => ({
        id: 'platform:' + item.id,
        title: item.displayName,
        slug: item.name,
        description: item.description,
        source: '平台技能',
        category: '平台技能',
        state: 'builtin' as const,
        version: item.version,
      })),
      ...personalSkills,
    ],
    industryPackages,
    'skills',
  );
  const workflows: CardDetail[] = independentVocationalEntries(
    [
      ...officialCards('workflows'),
      ...(publishedWorkflows ?? []).map((item) => ({
        id: item.id,
        title: item.name,
        description: item.description,
        version: item.version,
        source: item.ref.source === 'personal' ? '个人' : '已发布',
        category: item.ref.source === 'personal' ? '个人流程' : '已发布流程',
        workflow: item.ref,
      })),
    ],
    industryPackages,
    'workflows',
  );
  const counts: Record<Section, number | undefined> = {
    skills: catalog ? allSkills.length : undefined,
    workflows:
      catalog && (!scope.threadId || publishedWorkflows)
        ? workflows.length
        : undefined,
    plugins: plugins.length,
    solutions: industryPackages.length,
    employees: employees.length,
  };

  function rememberDialogOpener(launcher?: HTMLElement) {
    dialogOpener.current =
      launcher ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
  }

  function selectDetails(item: CardDetail, launcher?: HTMLElement) {
    rememberDialogOpener(launcher);
    setWorkflowBody(undefined);
    setWorkflowError(undefined);
    setNotice('');
    setUninstallRevision(undefined);
    setSkillEditing(undefined);
    setWorkflowContinuation(undefined);
    setSelection(item);
  }

  function showPluginDetails(
    plugin: VocationalPlugin,
    mode: 'details' | 'manage',
    launcher: HTMLElement,
  ) {
    rememberDialogOpener(launcher);
    setPluginSelection({ id: plugin.id, mode });
  }

  function builtinEmployeeCount(item: CardDetail) {
    const official = catalog?.official.find(
      ({ id }) => id === item.official?.id,
    );
    if (!item.official) return undefined;
    return employees.filter(({ id }) =>
      official?.enabledEmployeeIds.includes(id),
    ).length;
  }

  function cardFor(item: CardDetail) {
    const candidate = manageable.find(({ id }) => id === item.installationId);
    // r1-exempt(own-text): 研究与证据是官方技能目录的固定分类，只选卡片图标。
    const research = item.category === '研究与证据';
    const Icon =
      section === 'workflows'
        ? IconChecklistOutlineRegular
        : research
          ? IconSearchOutlineRegular
          : IconSkillOutlineRegular;
    const enabled =
      candidate &&
      enabledEmployeesFor(candidate).filter((id) =>
        employees.some((employee) => employee.id === id),
      ).length;
    const state = candidate?.state ?? item.state;
    const builtinEnabled =
      state === 'builtin' ? builtinEmployeeCount(item) : undefined;
    const lifecycleMeta =
      state === 'builtin'
        ? builtinEnabled === undefined
          ? '平台内置 · 当前员工'
          : builtinEnabled === employees.length
            ? '基础内置 · 全员'
            : `基础内置 · 已启 ${builtinEnabled} 位员工`
        : state === 'installed'
          ? enabled
            ? `已启 ${enabled} 位员工`
            : '已安装 · 未启用'
          : [item.source, item.version].filter(Boolean).join(' · ');
    const meta =
      state === 'installed' && !item.official
        ? `${item.source} · ${lifecycleMeta}`
        : lifecycleMeta;
    return (
      <EmployeeVocationalCatalogCard
        key={item.id}
        title={item.title}
        description={item.description}
        meta={meta}
        icon={<Icon size={16} />}
        state={state === 'uninstalled' ? 'available' : state}
        busy={pending && candidate?.id === skill?.id}
        onDetails={(launcher) => selectDetails(item, launcher)}
        disabled={busy || !!uncertain}
        onManage={
          catalog?.canManage && candidate
            ? (launcher) => {
                selectDetails(item, launcher);
                configureSkill(candidate);
              }
            : undefined
        }
      />
    );
  }

  function cardForPlugin(plugin: VocationalPlugin) {
    return (
      <EmployeeVocationalPluginCard
        key={plugin.id}
        plugin={plugin}
        onDetails={(launcher) => showPluginDetails(plugin, 'details', launcher)}
        onManage={(launcher) => showPluginDetails(plugin, 'manage', launcher)}
      />
    );
  }

  function isOfficialWorkflow(item: OfficialSkillView) {
    // r1-exempt(own-text): 工作流程是仓库官方技能目录定义的固定分类。
    return item.category === '工作流程';
  }

  function officialCards(tab: 'skills' | 'workflows'): CardDetail[] {
    return (catalog?.official ?? [])
      .filter((item) => isOfficialWorkflow(item) === (tab === 'workflows'))
      .map(officialCard);
  }

  function officialCard(item: OfficialSkillView): CardDetail {
    return {
      id: 'official:' + item.id,
      title: item.title,
      slug: item.name,
      description: item.shortDescription,
      source: item.tier === 'preinstalled' ? '官方预装' : '官方技能',
      state: item.state,
      category: item.category,
      ...(item.state !== 'builtin' && { installationId: item.id }),
      version: item.version,
      official: item,
    };
  }

  function reloadWorkflows() {
    setWorkflowRead((read) => read + 1);
  }

  function workflowFeedback() {
    if (workflowFailure)
      return (
        <div className={css.empty}>
          <p role="alert">暂时无法读取已发布的工作流程。</p>
          {workflowFailure === 'retry' && (
            <Button type="button" variant="outline" onClick={reloadWorkflows}>
              重试
            </Button>
          )}
        </div>
      );
    if (publishedWorkflows === undefined)
      return (
        <p role="status" className={css.empty}>
          正在读取已发布的工作流程…
        </p>
      );
  }

  function catalogFeedback() {
    return loadFailed ? (
      <div className={css.empty}>
        <p role="alert">暂时无法读取职业技能。</p>
        {loadFailed === 'retry' && (
          <Button
            type="button"
            variant="outline"
            onClick={() => setCatalogRead((value) => value + 1)}
          >
            重试
          </Button>
        )}
      </div>
    ) : (
      <p role="status" className={css.empty}>
        正在读取职业技能…
      </p>
    );
  }

  function groupedDirectory<T>(
    key: 'skills' | 'workflows' | 'plugins',
    label: string,
    entries: readonly T[],
    isInstalled: (item: T) => boolean,
    category: (item: T) => string,
    render: (item: T) => ReactNode,
    mine?: readonly T[],
  ) {
    const all =
      key === 'skills' ? '全部' : key === 'workflows' ? '全部流程' : '全部插件';
    const quick = [
      { id: 'all', label: all, entries },
      {
        id: 'installed',
        label: '已安装',
        entries: entries.filter(isInstalled),
      },
      ...(mine ? [{ id: 'mine', label: '我的添加', entries: mine }] : []),
    ];
    const pendingInstallStatus =
      key === 'plugins' &&
      plugins.some(({ installed }) => installed === undefined);
    const groups = groupVocationalEntries(entries, category);
    const facets = [
      ...quick,
      ...groups.map(({ title, entries }, index) => ({
        id: `category:${title}`,
        label: title,
        entries,
        startsGroup: index === 0,
      })),
    ];
    return (
      <VocationalCategorySidebar
        label={label}
        categories={facets.map(({ entries, ...facet }) => ({
          ...facet,
          count: entries.length,
        }))}
        active={filters[key]}
        onSelect={(value) =>
          setFilters((current) => ({ ...current, [key]: value }))
        }
      >
        {(id) => {
          const items = facets.find((facet) => facet.id === id)?.entries ?? [];
          return items.length ? (
            <VocationalCatalogGroups
              groups={groupVocationalEntries(items, category)}
              render={render}
            />
          ) : (
            <p className={css.empty}>
              {id === 'mine'
                ? '还没有添加的技能。'
                : id === 'installed'
                  ? pendingInstallStatus
                    ? '部分插件的安装状态尚未确认。'
                    : '暂无已安装项目。'
                  : '暂无可用项目。'}
            </p>
          );
        }}
      </VocationalCategorySidebar>
    );
  }

  function pluginFeedback() {
    return plugins.map(({ id, title, feedback }) =>
      feedback ? (
        <section
          key={id}
          className={css.peopleNotice}
          aria-label={`${title}状态`}
        >
          {feedback}
        </section>
      ) : null,
    );
  }

  function tabContent() {
    if (section === 'solutions')
      return (
        <EmployeeVocationalIndustry
          packages={industryPackages}
          employees={employees}
          activeEmployeeId={scope.employeeInstanceId}
          loading={industry.loading}
          failed={industry.failed}
          saving={industry.saving}
          onRetry={industry.retry}
          stageDraft={stageDraft}
          setEmployees={industry.setEmployees}
        />
      );
    if (section === 'plugins')
      return (
        <>
          {pluginFeedback()}
          {groupedDirectory(
            'plugins',
            '应用插件筛选',
            plugins,
            ({ installed }) => installed === true,
            ({ kind }) => (kind === 'panel' ? '工作台面板' : '对话能力'),
            cardForPlugin,
          )}
        </>
      );
    if (section === 'workflows') {
      const publishedFeedback = scope.threadId ? workflowFeedback() : undefined;
      return (
        <>
          {workflows.length > 0 &&
            groupedDirectory(
              'workflows',
              '工作流程筛选',
              workflows,
              ({ state }) => state === 'builtin' || state === 'installed',
              ({ category }) => category ?? '工作流程',
              cardFor,
            )}
          {(!catalog || loadFailed) && catalogFeedback()}
          {publishedFeedback}
          {catalog && !publishedFeedback && workflows.length === 0 && (
            <p className={css.empty}>
              {scope.threadId
                ? '当前员工暂无已发布的工作流程。'
                : '打开员工对话后可查看这一页。'}
            </p>
          )}
        </>
      );
    }
    if (!catalog) return catalogFeedback();
    if (section === 'skills')
      return (
        <>
          {loadFailed && catalogFeedback()}
          {groupedDirectory(
            'skills',
            '通用技能筛选',
            allSkills,
            ({ state }) => state === 'installed' || state === 'builtin',
            ({ category }) => category ?? '其他技能',
            cardFor,
            independentVocationalEntries(
              personalSkills,
              industryPackages,
              'skills',
            ),
          )}
        </>
      );

    const installedRows = installed.flatMap((item) => {
      const detail = [...allSkills, ...workflows].find(
        ({ installationId }) => installationId === item.id,
      );
      return detail ? [{ item, detail, title: detail.title }] : [];
    });
    const titleCounts = new Map<string, number>();
    for (const { title } of installedRows)
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    const usedLabels = new Set(titleCounts.keys());
    const skillRows = installedRows.map(({ item, detail, title }) => {
      if ('title' in item || titleCounts.get(title) === 1)
        return { item, detail, label: title };
      const slugLabel = `${title} · @${item.name}`;
      let label = slugLabel;
      // Another title can already contain the exact slug suffix.
      for (let suffix = 2; usedLabels.has(label); suffix++)
        label = `${slugLabel}（${suffix}）`;
      usedLabels.add(label);
      return { item, detail, label };
    });
    const workflowRows = skillRows.filter(
      ({ item }) => 'tier' in item && isOfficialWorkflow(item),
    );
    const generalRows = skillRows.filter((row) => !workflowRows.includes(row));
    const activePlugins = plugins.filter(({ installed }) => installed);

    if (!activeEmployee)
      return (
        <>
          {pluginFeedback()}
          <p className={css.empty}>创建员工后，可管理员工启停。</p>
        </>
      );

    function employeeSummaryData(employee: ShelfEmployee) {
      const enabledFor = ({ item }: (typeof skillRows)[number]) =>
        enabledEmployeesFor(item).includes(employee.id);
      const employeePlugins = activePlugins.flatMap((plugin) => {
        const choice = plugin.choices.find(({ id }) => id === employee.id);
        return choice ? [{ plugin, choice }] : [];
      });
      const pluginsReady = plugins.every(
        (plugin) =>
          plugin.installed !== undefined &&
          plugin.choices.some(
            ({ id, revision }) => id === employee.id && revision !== undefined,
          ),
      );
      const generalEnabled = generalRows.filter(enabledFor).length;
      const workflowEnabled = workflowRows.filter(enabledFor).length;
      const pluginEnabled = employeePlugins.filter(
        ({ choice }) => choice.checked,
      ).length;
      const solutionEnabled = industryPackages.filter(
        ({ enabledEmployeeIds }) => enabledEmployeeIds.includes(employee.id),
      ).length;
      return {
        enabledFor,
        employeePlugins,
        pluginsReady,
        generalEnabled,
        workflowEnabled,
        pluginEnabled,
        solutionEnabled,
        totalCount: pluginsReady
          ? generalEnabled + workflowEnabled + pluginEnabled + solutionEnabled
          : '—',
      };
    }

    function renderEmployeeGroup(
      groupKey: EmployeeGroupKey,
      title: string,
      countText: string,
      content: ReactNode,
    ) {
      const open = !collapsedEmployeeGroups.has(groupKey);
      const panelId = `${id}-employee-group-${groupKey}`;
      return (
        <section
          key={groupKey}
          className={css.employeeGroup}
          aria-label={title}
        >
          <h3 className={css.employeeGroupHeading}>
            <Button
              variant="ghost"
              type="button"
              className={css.employeeGroupToggle}
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => toggleEmployeeGroup(groupKey)}
            >
              <span className={css.employeeGroupLabel}>
                <span className={css.employeeGroupTitle}>{title}</span>
                <span className={css.count}>{countText}</span>
              </span>
              <span className={css.employeeGroupChevron} aria-hidden="true">
                <IconChevronDownOutlineRegular size={16} />
              </span>
            </Button>
          </h3>
          <div
            id={panelId}
            hidden={!open}
            className={css.employeeBindingContainer}
          >
            {content}
          </div>
        </section>
      );
    }

    function renderSkillGroup(
      groupKey: 'skills' | 'workflows',
      title: string,
      rows: typeof skillRows,
      employee: ShelfEmployee,
      enabledCount: number,
    ) {
      return renderEmployeeGroup(
        groupKey,
        title,
        `${enabledCount} / ${rows.length}`,
        rows.length ? (
          <ul
            className={css.employeeBindings}
            data-vocational-employee-bindings
          >
            {rows.map(({ item, detail, label }) => {
              const unsupported = hasUnsupportedResources(item);
              const titleButton = (
                <Button
                  variant="ghost"
                  className={css.bindingTitle}
                  title={label}
                  onClick={(event) =>
                    selectDetails(detail, event.currentTarget)
                  }
                >
                  <span className={css.bindingTitleText}>{label}</span>
                </Button>
              );
              return (
                <li key={detail.id} data-unsupported={unsupported || undefined}>
                  {unsupported ? (
                    <div className={css.bindingMain}>
                      {titleButton}
                      <span
                        className={css.bindingNoteText}
                        title="未生效 · 含资源文件"
                      >
                        未生效 · 含资源文件
                      </span>
                    </div>
                  ) : (
                    titleButton
                  )}
                  {toggle(item, employee, label)}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={css.muted}>暂无已安装项目。</p>
        ),
      );
    }

    const activeEmployeeId = activeEmployee.id;

    return (
      <>
        {pluginFeedback()}
        <VocationalCategorySidebar
          label="员工列表"
          categories={employees.map((employee) => {
            const { totalCount } = employeeSummaryData(employee);
            return {
              id: employee.id,
              label: employee.name,
              count: totalCount,
              disabled: employeeBatch && employee.id !== activeEmployeeId,
              media: (
                <EmployeeVocationalAvatar
                  name={employee.name}
                  appearance={employee.appearance}
                  className={css.sidebarAvatar}
                />
              ),
            };
          })}
          active={activeEmployeeId}
          onSelect={(nextId) => {
            if (!employeeBatch) setSelectedEmployeeId(nextId);
          }}
        >
          {(selectedId) => {
            const employee =
              employees.find(({ id }) => id === selectedId) ?? activeEmployee;
            const {
              enabledFor,
              employeePlugins,
              pluginsReady,
              generalEnabled,
              workflowEnabled,
              pluginEnabled,
              solutionEnabled,
            } = employeeSummaryData(employee);
            const pluginChoices = employeePlugins.flatMap(
              ({ plugin, choice }) =>
                plugin.canManage &&
                !choice.disabled &&
                choice.revision !== undefined
                  ? [
                      {
                        id: plugin.id,
                        title: plugin.title,
                        revision: choice.revision,
                        checked: choice.checked,
                      },
                    ]
                  : [],
            );
            const skillChoices = catalog.canManage
              ? skillRows.filter(
                  (row) =>
                    !hasUnsupportedResources(row.item) || enabledFor(row),
                )
              : [];
            return (
              <section className={css.employeePanel} aria-label={employee.name}>
                <div className={css.employeeHeader}>
                  <div className={css.employeeIdentity}>
                    <EmployeeVocationalAvatar
                      name={employee.name}
                      appearance={employee.appearance}
                    />
                    <div className={css.employeeIdentityText}>
                      <h2>{employee.name}</h2>
                      <span className={css.employeeSummary}>
                        已启用：技能 {generalEnabled} · 流程 {workflowEnabled} ·
                        插件 {pluginsReady ? pluginEnabled : '—'}
                        {industryPackages.length > 0 &&
                          ` · 行业 ${solutionEnabled}`}
                      </span>
                    </div>
                  </div>
                  <VocationalSelectAll
                    choices={[
                      ...skillChoices.map((row) => ({
                        id: row.detail.id,
                        label: row.label,
                        checked: enabledFor(row),
                      })),
                      ...pluginChoices.map(({ id, title, checked }) => ({
                        id,
                        label: title,
                        checked,
                      })),
                    ]}
                    disabled={
                      busy ||
                      !!uncertain ||
                      employeeBatch ||
                      !!remainingPlugins ||
                      !pluginsReady ||
                      plugins.some(({ saving, reading }) => saving || reading)
                    }
                    onChange={(ids, enabled) =>
                      void applyEmployeeBatch(
                        skillChoices
                          .filter(({ detail }) => ids.includes(detail.id))
                          .flatMap(({ item }) =>
                            skillEmployeeWrites(
                              item,
                              [employee.id],
                              () => enabled,
                            ),
                          ),
                        {
                          employeeId: employee.id,
                          enabled,
                          changes: pluginChoices
                            .filter(({ id }) => ids.includes(id))
                            .map(({ id, revision }) => ({ id, revision })),
                        },
                      )
                    }
                  />
                </div>
                <div className={css.employeeGroups}>
                  {renderSkillGroup(
                    'skills',
                    '通用技能',
                    generalRows,
                    employee,
                    generalEnabled,
                  )}
                  {renderSkillGroup(
                    'workflows',
                    '工作流程',
                    workflowRows,
                    employee,
                    workflowEnabled,
                  )}
                  {renderEmployeeGroup(
                    'plugins',
                    '应用插件',
                    pluginsReady
                      ? `${pluginEnabled} / ${employeePlugins.length}`
                      : '—',
                    employeePlugins.length ? (
                      <ul
                        className={css.employeeBindings}
                        data-vocational-employee-bindings
                      >
                        {employeePlugins.map(({ plugin, choice }) => (
                          <li key={plugin.id}>
                            <Button
                              variant="ghost"
                              className={css.bindingTitle}
                              title={plugin.title}
                              onClick={(event) =>
                                showPluginDetails(
                                  plugin,
                                  'details',
                                  event.currentTarget,
                                )
                              }
                            >
                              <span className={css.bindingTitleText}>
                                {plugin.title}
                              </span>
                            </Button>
                            <VocationalBindingSwitch
                              label={`${employee.name} · ${plugin.title}`}
                              checked={choice.checked}
                              reading={choice.reading ?? plugin.reading}
                              readFailed={choice.readFailed}
                              unconfirmed={choice.unconfirmed}
                              {...batchFeedback(employee.id, plugin.id)}
                              disabled={
                                choice.disabled ||
                                plugin.saving ||
                                !plugin.canManage ||
                                employeeBatch
                              }
                              onChange={(next) =>
                                plugin.setEmployees([employee.id], next)
                              }
                            />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className={css.muted}>暂无已安装项目。</p>
                    ),
                  )}
                  {industryPackages.length > 0 &&
                    renderEmployeeGroup(
                      'solutions',
                      '行业能力',
                      `${solutionEnabled} / ${industryPackages.length}`,
                      <ul
                        className={css.employeeBindings}
                        data-vocational-employee-bindings
                      >
                        {industryPackages.map((pkg) => (
                          <li key={pkg.id}>
                            <span
                              className={css.bindingTitleText}
                              title={pkg.title}
                            >
                              {pkg.title}
                            </span>
                            <VocationalBindingSwitch
                              label={`${employee.name} · ${pkg.title}`}
                              checked={pkg.enabledEmployeeIds.includes(
                                employee.id,
                              )}
                              disabled={
                                pkg.canManage === false ||
                                industry.saving ||
                                employeeBatch
                              }
                              onChange={(next) =>
                                industry.setEmployees(
                                  pkg.id,
                                  [employee.id],
                                  next,
                                )
                              }
                            />
                          </li>
                        ))}
                      </ul>,
                    )}
                </div>
              </section>
            );
          }}
        </VocationalCategorySidebar>
      </>
    );
  }

  const contents = (host?: EmployeeSkillsHostView) => (
    <>
      <VocationalPage
        back={back}
        heading={heading}
        action={
          section === 'skills' &&
          catalog?.canManage && (
            <Button
              type="button"
              startIcon={<IconPlusOutlineRegular size={16} />}
              aria-haspopup="dialog"
              disabled={
                !host?.layer && (!host?.addSkill || busy || !!uncertain)
              }
              onClick={(event) => {
                dialogOpener.current = event.currentTarget;
                setNotice('');
                host?.addSkill?.();
              }}
            >
              添加技能
            </Button>
          )
        }
      >
        {!scope.threadId && section === 'skills' && (
          <p className={css.muted}>打开员工对话后可管理技能。</p>
        )}
        {host?.retryAddSkill && section === 'skills' && (
          <StatusNotice tone="danger">
            技能添加表单暂时不可用。{' '}
            <Button
              type="button"
              variant="outline"
              onClick={host.retryAddSkill}
            >
              重试添加表单
            </Button>
          </StatusNotice>
        )}
        <Tabs
          value={section}
          onValueChange={(value) => {
            const next = sections.find(
              ([candidate]) => candidate === value,
            )?.[0];
            if (!next || next === section) return;
            if (next === 'skills' && catalog && !readingCatalog)
              setCatalogRead((read) => read + 1);
            if (
              next === 'workflows' &&
              (publishedWorkflows || workflowFailure) &&
              Date.now() - workflowsReceivedAt.current >= cache.freshMs
            )
              setWorkflowRead((read) => read + 1);
            if (next === 'plugins' || next === 'employees') {
              setLoadPlugins(true);
              setPluginRead((read) => read + 1);
            }
            if (section === 'employees') {
              setDirectChanges((previous) => {
                let changed = false;
                const next = new Map(previous);
                for (const [key, entry] of previous) {
                  if (entry.confirmed !== undefined) {
                    next.delete(key);
                    changed = true;
                  }
                }
                return changed ? next : previous;
              });
            }
            if (next === 'solutions' || next === 'employees') {
              setIndustryRead((read) => read + 1);
            }
            setSection(next);
          }}
        >
          <TabsList
            aria-label="职业技能类型"
            className={css.tabs}
            activateOnFocus
          >
            {sections.map(([value, label]) => (
              <TabsTrigger key={value} value={value} disabled={employeeBatch}>
                {tabLabel(label, counts[value])}
              </TabsTrigger>
            ))}
          </TabsList>
          {!selection && (notice || uncertain || remainingPlugins) && (
            <StatusNotice tone="danger">
              {notice || '有一批员工设置待核对。'}
            </StatusNotice>
          )}
          {uncertain && !selection && checkPreviousWrite()}
          {(remainingPlugins || uncertain?.employeePlugins) && (
            <div className={css.batchActions}>
              {remainingPlugins && (
                <Button
                  variant="outline"
                  disabled={
                    busy ||
                    employeeBatch ||
                    plugins.some(({ saving, reading }) => saving || reading)
                  }
                  onClick={() => void applyEmployeeBatch([], remainingPlugins)}
                >
                  核对并继续批量设置
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy || employeeBatch}
                onClick={() => {
                  if (uncertain?.employeePlugins) showUncertain(undefined);
                  showRemainingPlugins(undefined);
                  setNotice('');
                  refresh();
                }}
              >
                结束这次批量设置
              </Button>
            </div>
          )}
          {sections.map(([value]) => (
            <TabsContent key={value} value={value} className={css.body}>
              {value === section && tabContent()}
            </TabsContent>
          ))}
        </Tabs>
      </VocationalPage>
      {host?.layer && (
        <EmployeeVocationalSkillLayer
          key={host.layer.navigationKey}
          layer={host.layer}
          returnFocus={returnFocus}
        />
      )}
      {selection && !host?.layer && details()}
      {selectedPlugin && pluginSelection && !host?.layer && (
        <EmployeeVocationalPluginDialog
          key={selectedPlugin.id}
          plugin={selectedPlugin}
          initialMode={pluginSelection.mode}
          onClose={closePlugin}
          returnFocus={returnFocus}
        />
      )}
    </>
  );
  return scope.threadId ? (
    <EmployeeSkillsHost
      scope={skillScope}
      ownerView={!scopeSignal.aborted}
      employeeName={employeeName ?? ''}
      copy={employeeSkillHostCopy}
      scopeSignal={scopeSignal}
      writes={writes}
      active
      catalogView={catalogView}
      backLabel="返回职业技能"
      onSkillChanged={refresh}
      onSkillWriteStarted={invalidateSkills}
      onSkillWriteAuthorityLost={() => {
        setCatalog(
          (current) =>
            current && {
              ...current,
              employee: { ...current.employee, canInstall: false },
              canManage: false,
              canManageModules: false,
            },
        );
        refresh();
      }}
      onSkillAccessLost={(error) => {
        if (
          error.status === 404 &&
          !error.panelAccessLoss &&
          error.operation !== 'catalog'
        )
          refresh();
        else cache.readFailed(scope, 'skills', error);
      }}
      onCreateSkillDraft={
        createSkillDraft &&
        (() => {
          if (!createSkillDraft())
            setNotice('当前对话有草稿或正在提交，原输入已保留。');
        })
      }
    >
      {contents}
    </EmployeeSkillsHost>
  ) : (
    contents()
  );

  function closeSkillDetails() {
    if (pending) return;
    setSkillEditing(undefined);
    setWorkflowContinuation(undefined);
    setSelection(undefined);
    setUninstallRevision(undefined);
  }

  function configureSkill(item: ShelfSkill) {
    setSkillEditing({
      revision: item.revision,
      employeeIds: enabledEmployeesFor(item),
    });
  }

  function checkPreviousWrite() {
    return (
      uncertain && (
        <Button
          variant="outline"
          disabled={busy || employeeBatch}
          onClick={() => {
            if (uncertain.employeePlugins)
              void applyEmployeeBatch(
                uncertain.writes,
                uncertain.employeePlugins,
              );
            else void submit(uncertain.writes);
          }}
        >
          核对上次操作
        </Button>
      )
    );
  }

  function skillChoices(item: ShelfSkill, selected: readonly string[]) {
    return employees.map(({ id, name }) => ({
      id,
      label: name,
      checked: selected.includes(id),
      disabled: hasUnsupportedResources(item) && !selected.includes(id),
      unconfirmed: unconfirmedBinding(item.id, id) ?? false,
    }));
  }

  function inlineEmployees(item: CardDetail) {
    if (item.state === 'builtin') {
      const enabled = builtinEmployeeCount(item);
      return (
        <StatusNotice>
          {enabled === undefined
            ? '平台内置技能，当前员工可用。'
            : enabled === employees.length
              ? '基础内置技能，全员默认启用'
              : `基础内置技能，已为 ${enabled} 位员工提供。`}
        </StatusNotice>
      );
    }
    if (skill?.state !== 'installed') return null;
    const installedSkill = skill;
    return (
      <VocationalEmployeePicker
        choices={skillChoices(
          installedSkill,
          enabledEmployeesFor(installedSkill),
        )}
        disabled={!catalog?.canManage || !!uncertain}
        busy={busy}
        reading={readBusy}
        commit={(ids, enabled, receipt) =>
          submit(
            skillEmployeeWrites(installedSkill, ids, () => enabled),
            undefined,
            receipt,
          )
        }
      />
    );
  }

  function writeFeedback() {
    return (
      <>
        {notice && <StatusNotice tone="danger">{notice}</StatusNotice>}
        {checkPreviousWrite()}
      </>
    );
  }

  function manageQuick(item: ShelfSkill, title: string) {
    if (!skillEditing) return null;
    const editing = skillEditing;
    const changed = editing.revision !== item.revision;
    return (
      <EmployeeVocationalQuickDialog
        title={title}
        installing={item.state === 'uninstalled'}
        choices={skillChoices(item, editing.employeeIds)}
        pending={pending}
        blocked={!catalog?.canManage || !!uncertain || changed || readBusy}
        canSave
        onClose={closeSkillDetails}
        onDetails={() => {
          setSkillEditing(undefined);
          setWorkflowContinuation(undefined);
        }}
        onChange={(ids, enabled) =>
          setSkillEditing(
            (current) =>
              current && {
                ...current,
                employeeIds: enabled
                  ? [...new Set([...current.employeeIds, ...ids])]
                  : current.employeeIds.filter((id) => !ids.includes(id)),
              },
          )
        }
        onSave={() =>
          void submit(
            skillEmployeeWrites(
              item,
              employees.map(({ id }) => id),
              (id) => editing.employeeIds.includes(id),
              item.state === 'uninstalled',
            ),
          )
        }
        returnFocus={returnFocus}
      >
        {changed && !uncertain && (
          <StatusNotice tone="danger">
            员工设置已变化，请重新打开后再保存。
          </StatusNotice>
        )}
        {writeFeedback()}
      </EmployeeVocationalQuickDialog>
    );
  }

  function detailActions() {
    if (!skill || !catalog?.canManage) return null;
    const item = skill;
    return item.state === 'installed' ? (
      <Button
        variant="outline"
        disabled={busy || !!uncertain}
        onClick={() => setUninstallRevision(item.revision)}
      >
        卸载
      </Button>
    ) : (
      <Button
        variant="outline"
        disabled={busy || !!uncertain}
        onClick={() => configureSkill(item)}
      >
        安装
      </Button>
    );
  }

  function details() {
    const detail = selection?.workflow
      ? selection
      : [...allSkills, ...workflows].find(({ id }) => id === selection?.id);
    if (!detail) return null;
    if (skillEditing && skill) return manageQuick(skill, detail.title);
    if (uninstallRevision !== undefined && skill) {
      const item = skill;
      const changed =
        item.state !== 'installed' || item.revision !== uninstallRevision;
      return (
        <EmployeeVocationalDialog
          size="confirm"
          title={`卸载“${detail.title}”？`}
          blocked={pending}
          returnFocus={returnFocus}
          onClose={closeSkillDetails}
          footer={
            <>
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => setUninstallRevision(undefined)}
              >
                取消
              </Button>
              <Button
                tone="danger"
                loading={pending}
                disabled={busy || !!uncertain || !catalog?.canManage || changed}
                onClick={() => {
                  if (!changed) void submit(makeWrite(item, 'uninstall'));
                }}
              >
                确认卸载
              </Button>
            </>
          }
        >
          <p>卸载会停用账号下所有员工的这项技能。</p>
          {changed && (
            <StatusNotice tone="danger">
              技能状态已变化，请返回详情核对。
            </StatusNotice>
          )}
          {writeFeedback()}
        </EmployeeVocationalDialog>
      );
    }
    if (detail.official && isOfficialWorkflow(detail.official))
      return workflowDetails(detail, detail.official);
    if (detail.slug) return skillDetails(detail, detail.slug);
    return (
      <EmployeeVocationalDialog
        returnFocus={returnFocus}
        title={detail.title}
        description={['工作流程', detail.source, detail.version]
          .filter(Boolean)
          .join(' · ')}
        onClose={closeSkillDetails}
      >
        <p>{detail.description}</p>
        {detail.workflow &&
          (workflowError ? (
            <>
              <StatusNotice tone="danger">
                {workflowError === 'changed'
                  ? '工作流程版本或权限已变化。'
                  : '暂时无法读取此版本。'}
              </StatusNotice>
              <Button
                variant="outline"
                onClick={() => {
                  setWorkflowError(undefined);
                  if (workflowError === 'changed') {
                    setSelection(undefined);
                    setPublishedWorkflows(undefined);
                    reloadWorkflows();
                  } else setWorkflowRetry((counter) => counter + 1);
                }}
              >
                {workflowError === 'changed' ? '刷新工作流程' : '重试'}
              </Button>
            </>
          ) : workflowBody === undefined ? (
            <p role="status">正在读取工作流程…</p>
          ) : (
            <div className={css.workflowBody}>{workflowBody}</div>
          ))}
        {writeFeedback()}
      </EmployeeVocationalDialog>
    );
  }

  function skillDetails(item: CardDetail, slug: string) {
    const canManage = !!skill && !!catalog?.canManage;
    const disabled = busy || !!uncertain;
    const unsupported = hasUnsupportedResources(skill);
    const builtinAvailable =
      item.state !== 'builtin' ||
      !item.official ||
      catalog?.official
        .find(({ id }) => id === item.official?.id)
        ?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
    const examples = (
      item.official?.details.exampleTasks ??
      item.examples ??
      []
    ).slice(0, 2);
    const source = item.official
      ? 'AllRice 官方'
      : skill && 'source' in skill && skill.source.kind === 'employee_authored'
        ? 'AI 员工创作'
        : item.source;
    function bring() {
      if (skill?.state === 'uninstalled' && canManage) configureSkill(skill);
      else if (
        skill &&
        !enabledEmployeesFor(skill).includes(scope.employeeInstanceId)
      )
        setNotice('为当前员工启用后，可带入对话。');
      else void bringIntoConversation(slug, `@${slug} `);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={item.title}
        description={['通用技能', source, item.version]
          .filter(Boolean)
          .join(' · ')}
        onClose={closeSkillDetails}
        footer={
          <>
            {detailActions()}
            <Button
              disabled={
                disabled ||
                !useNativeSkill ||
                unsupported ||
                !builtinAvailable ||
                (item.state !== 'builtin' && !canManage)
              }
              onClick={bring}
            >
              @ 带入
            </Button>
          </>
        }
      >
        <p>
          {item.description}{' '}
          <span className={css.muted}>
            为员工启用后，可以直接交代任务，也可以在对话里用{' '}
            <code>@{slug}</code> 引用。
          </span>
        </p>
        {unsupported && <p>此技能包含资源文件，当前工作台无法使用。</p>}
        {examples.length > 0 && (
          <>
            <h3>示例任务</h3>
            <div className={css.workflowExamples}>
              {examples.map((example, index) => (
                <Button
                  key={index}
                  variant="outline"
                  className={css.workflowExample}
                  disabled={disabled || !stageDraft}
                  onClick={() => {
                    if (!stageDraft?.(example))
                      setNotice('当前对话有草稿或正在提交，原输入已保留。');
                  }}
                >
                  <span>{example}</span>
                  <IconChevronRightOutlineRegular size={14} />
                </Button>
              ))}
            </div>
          </>
        )}
        {inlineEmployees(item)}
        {writeFeedback()}
      </EmployeeVocationalDialog>
    );
  }

  function workflowDetails(detail: CardDetail, item: OfficialSkillView) {
    const current = skill && 'tier' in skill ? skill : undefined;
    const enabled =
      current?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
    const disabled = busy || !catalog?.canManage || !current || !!uncertain;
    const continuation =
      workflowContinuation?.id === item.id ? workflowContinuation : undefined;
    function stage(example = '') {
      if (!current || disabled) return;
      if (!enabled) {
        setWorkflowContinuation({ id: item.id, example });
        if (current.state === 'uninstalled') configureSkill(current);
        return;
      }
      void bringIntoConversation(current.name, `/${current.name} ${example}`);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={item.title}
        description={`工作流程 · AllRice 官方 · ${item.version} · /${item.name}`}
        size="wide"
        onClose={closeSkillDetails}
        footer={
          <>
            {detailActions()}
            <Button
              disabled={
                disabled ||
                !useNativeSkill ||
                (!!continuation && !enabled && current?.state === 'installed')
              }
              onClick={() => stage(continuation?.example)}
            >
              {continuation && enabled ? '填入草稿' : '/ 带入'}
            </Button>
          </>
        }
      >
        <p>{item.details.whatItDoes}</p>
        {item.details.workflowSteps?.length ? (
          <>
            <h3>流程步骤</h3>
            <ol className={css.workflowSteps}>
              {item.details.workflowSteps.map(
                ({ text, confirmation }, index) => (
                  <li key={text}>
                    <span aria-hidden="true">
                      <Badge>{index + 1}</Badge>
                    </span>
                    <span>
                      {text}
                      {confirmation && (
                        <Badge className={css.workflowConfirmation}>
                          {confirmation === 'required'
                            ? '需要你确认'
                            : '有疑问时需确认'}
                        </Badge>
                      )}
                    </span>
                  </li>
                ),
              )}
            </ol>
          </>
        ) : null}
        {item.details.exampleTasks.length > 0 && (
          <>
            <h3>示例任务</h3>
            <div className={css.workflowExamples}>
              {item.details.exampleTasks.map((task) => (
                <Button
                  key={task}
                  variant="outline"
                  className={css.workflowExample}
                  disabled={disabled || !useNativeSkill}
                  onClick={() => stage(task)}
                >
                  <span>{task}</span>
                  <IconChevronRightOutlineRegular size={14} />
                </Button>
              ))}
            </div>
          </>
        )}
        {continuation && (
          <StatusNotice>
            {enabled ? '已可以使用。' : '请先给当前员工启用这项工作流程。'}
            {continuation.example && `待填入：${continuation.example}`}
          </StatusNotice>
        )}
        {inlineEmployees(detail)}
        {writeFeedback()}
      </EmployeeVocationalDialog>
    );
  }
}
