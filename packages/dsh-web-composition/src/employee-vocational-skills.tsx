import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { DraftInitializationResult } from '@deepseek-ai/dsh-client-ui-conversation/client';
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
  IconPlusOutlineRegular,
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
import {
  employeeChoiceId,
  employeeChoices,
} from '../../../apps/web/app/chatflow/employee-instances';
import { employeeSkillHostCopy } from '../../../apps/web/app/chatflow/employee-skill-host-copy';
import {
  EmployeeSkillsHost,
  type EmployeeSkillsHostView,
  type EmployeeSkillWriteStore,
} from '../../../apps/web/app/chatflow/employee-skills-host';
import type { EmployeeSkillsView } from '../../../apps/web/app/chatflow/employee-skills-section';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  readVocationalCatalog,
  vocationalSkillHeaders,
  vocationalWriteSchema,
  VocationalSkillRequestError,
  writeVocationalSkill,
  type VocationalCatalog,
  type VocationalSkillScope,
  type VocationalSkillWrite,
} from './employee-vocational-skills-http';
import type { EmployeeApplicationPluginChange } from '@allrice/contracts/employee-application-plugin';
import {
  loadVocationalBrandMedia,
  useVocationalBrandMedia,
  type BrandMediaPendingChanges,
} from './employee-brand-media-shelf';
import {
  loadManagedVocationalPlugin,
  useSubagentVocationalPlugin,
} from './employee-subagent-plugin';
import { TeamTaskGuide } from './employee-team-task-plugin-guide';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { subagentPluginClient } from './employee-subagent-plugin-http';
import { employeePluginDirectoryChanged } from './employee-plugin-carrier-http';
import {
  observeIndustryPackReads,
  subscribeIndustryPackChanges,
} from './employee-science-pack-http';
import { bindEmployeeAuthoredSkillCard } from './employee-authored-skill-card';
import { EmployeeVocationalAvatar } from './employee-vocational-avatar';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  groupVocationalEntries,
  useRevealVocationalTab,
  VocationalCatalogGroups,
  VocationalCategorySidebar,
  vocationalDirectoryFacets,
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
  VocationalCatalogSkeleton,
} from './employee-vocational-industry';
import {
  EmployeeVocationalPluginCard,
  EmployeeVocationalPluginDialog,
  type VocationalPlugin,
} from './employee-vocational-plugin-card';
import {
  teamTaskDirectoryEntry,
  vocationalApplicationPluginCatalog,
} from './employee-vocational-plugin-catalog';
import { EmployeeVocationalSkillLayer } from './employee-vocational-skill-layer';
import {
  panelReadAccessLoss,
  panelReadDenied,
  panelReadRetryable,
  panelReadStatus,
  VocationalPanelCache,
  vocationalPluginVariant,
} from './employee-vocational-panel-cache';
import css from './employee-vocational-catalog.module.css';
import {
  McpEmployeeBindings,
  mcpEmployeeRows,
} from './employee-vocational-mcp/employee-bindings';
import { useVocationalMcpServices } from './employee-vocational-mcp/use-mcp-services';
import {
  McpServiceDialog,
  McpServiceDirectory,
  McpServiceFeedback,
} from './employee-vocational-mcp/view';
import type { VocationalIconInput } from './vocational-skill-icons/resolve-icon';

const teamTaskIcon = {
  kind: 'plugin',
  moduleId: teamTaskDirectoryEntry.id,
  title: teamTaskDirectoryEntry.title,
  description: teamTaskDirectoryEntry.description,
} as const;

export const vocationalSkillsPanel = 'allrice.vocational-skills' as MainPanelId;

const sections = [
  ['skills', '通用技能'],
  ['plugins', '应用插件'],
  ['mcp', 'MCP 服务'],
  ['solutions', '行业能力'],
  ['employees', '员工启停'],
] as const;
type Section = (typeof sections)[number][0];
const catalogLoadingLabel = '正在读取职业技能';
type ShelfEmployee = {
  id: string;
  name: string;
  appearance: EmployeeVersion['manifest']['appearance'];
};
type SelectedEmployeeState = {
  employeeId: string;
  selectedId: string;
};
type EmployeeGroupKey = 'skills' | 'plugins' | 'mcp' | 'solutions';

const employeeRoster = (employees: readonly ShelfEmployee[]) =>
  employees.map(({ id }) => id).sort();

function readablePluginEmployees(
  cache: VocationalPanelCache,
  scope: VocationalSkillScope,
  employees: readonly ShelfEmployee[],
) {
  return employees.filter(({ id }) => cache.canReadPluginEmployee(scope, id));
}

export function bindEmployeeVocationalSkills(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
  options?: {
    onPrefetchReady?: (prefetch: (() => void) | undefined) => void;
    initializeSkillDraft?(
      view: EmployeeAccountActiveRoot,
      prompt: string,
      skill: { name: string; revision?: string | null },
    ): DraftInitializationResult | 'session-not-ready';
    onNavigateReady?: (
      navigate?: (root: EmployeeAccountActiveRoot, packId: string) => boolean,
    ) => void;
  },
) {
  const brandEnabled = Boolean(workbench.brandMediaReadAuthority);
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
    const liveVersions = new Map(
      workspace &&
        employeeChoices(workspace).map((employee) => [
          employeeChoiceId(employee),
          employee.currentVersion,
        ]),
    );
    const previousEmployees = priorWorkspace
      ? employeeChoices(priorWorkspace)
      : [];
    if (
      priorWorkspace &&
      (!workspace ||
        priorWorkspace.organizationId !== workspace.organizationId ||
        priorWorkspace.viewerId !== workspace.viewerId ||
        priorWorkspace.loginSessionId !== workspace.loginSessionId ||
        priorWorkspace.workspaceId !== workspace.workspaceId ||
        (priorWorkspace.writable === false) !==
          (workspace.writable === false) ||
        previousEmployees.some(
          (employee) =>
            liveVersions.get(employeeChoiceId(employee))?.id !==
            employee.currentVersion.id,
        ) ||
        priorWorkspace.sessions.some(
          (previous) =>
            !workspace.sessions.some(({ id }) => id === previous.id),
        ))
    ) {
      cache.reset();
    } else if (
      priorWorkspace &&
      workspace &&
      priorWorkspace.employees.length !== workspace.employees.length
    ) {
      cache.invalidate('skills', 'industry-packs', 'mcp-employees');
    } else if (
      previousEmployees.some(
        (employee) =>
          liveVersions.get(employeeChoiceId(employee))?.manifest.name !==
          employee.currentVersion.manifest.name,
      )
    ) {
      cache.invalidate('mcp-employees');
    }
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
        const stopSubagent = subagentPluginClient.watch(
          scope,
          () => cache.invalidate('subagent'),
          true,
        );
        stopWatchingCatalogue = () => {
          stopSubagent();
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
  const stopTrackingIndustry = subscribeIndustryPackChanges((source) => {
    if (source !== cache) cache.invalidate('industry-packs');
  }, workbench.signal);
  const stopObservingIndustry = observeIndustryPackReads((scope, packs) =>
    cache.observeIndustryPacks(scope, packs),
  );
  window.addEventListener(employeePluginDirectoryChanged, clearBrandMedia);
  workbench.signal.addEventListener('abort', clearPrivateReads, { once: true });
  syncReadAuthority();
  function resolveTargetEmployee(
    workspace: typeof priorWorkspace,
    view: EmployeeAccountActiveRoot | null,
  ) {
    const employees =
      workspace &&
      workspace.organizationId === workbench.principal.organizationId &&
      workspace.viewerId === workbench.principal.personId &&
      (!workspace.loginSessionId ||
        workspace.loginSessionId === workbench.loginSessionId)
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
    return { employees, owned, employeeId };
  }
  let pendingIndustry:
    { root: EmployeeAccountActiveRoot; packId: string } | undefined;
  function Panel() {
    const [industryEntry] = useState(() => pendingIndustry);
    useEffect(() => {
      if (pendingIndustry === industryEntry) pendingIndustry = undefined;
    }, [industryEntry]);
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
    const { employees, owned, employeeId } = resolveTargetEmployee(
      workspace,
      view,
    );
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
    const scope = useMemo<VocationalSkillScope | undefined>(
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
    function initializeDraft(
      text: string,
      skill?: { name: string; revision?: string | null },
    ): DraftInitializationResult | 'session-not-ready' {
      const binding = currentBinding();
      if (!binding) return 'session-not-ready';
      try {
        const written =
          skill && owned && options?.initializeSkillDraft
            ? options.initializeSkillDraft(owned, text, skill)
            : ctx.conversation.input.requestDraftInitialization(binding, {
                prompt: text,
                clearPreviousDraft: false,
              });
        if (written === 'applied') back();
        return written;
      } catch (error) {
        if (currentBinding() !== binding) return 'session-not-ready';
        throw error;
      }
    }
    const writeDraft = (text: string) => initializeDraft(text) === 'applied';
    return (
      <VerifiedVocationalView
        key={JSON.stringify([
          cacheRevision,
          scope.organizationId,
          scope.personId,
          scope.loginSessionId,
          scope.workspaceId,
          scope.employeeInstanceId,
          scope.threadId,
          owned && viewKeys.get(owned),
        ])}
        initialPackId={
          industryEntry?.root === owned ? industryEntry?.packId : undefined
        }
        scope={scope}
        scopeSignal={scopeSignal}
        workspaceSignal={readSignal}
        workspaceWritable={workspace?.writable}
        cache={cache}
        recovery={recovery}
        brandEnabled={brandEnabled}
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
            ? async (name, signal, prompt, confirmVersion) => {
                const binding = currentBinding();
                if (!owned || !binding) return 'session-not-ready';
                const choice = workbench.readNativeSkillChoice
                  ? await workbench
                      .readNativeSkillChoice(owned.root, name, signal)
                      .catch(() => undefined)
                  : await ctx.remote.skills.list({ sessionId }, signal).then(
                      (catalog) =>
                        catalog.ok
                          ? catalog.value.skills.some(
                              ({ name: skill }) => skill === name,
                            )
                            ? {}
                            : null
                          : undefined,
                      () => undefined,
                    );
                signal.throwIfAborted();
                if (currentBinding() !== binding) return 'session-not-ready';
                if (choice === undefined) return 'catalog-failed';
                if (choice === null) return 'not-enabled';
                if (!(await confirmVersion())) return 'version-changed';
                signal.throwIfAborted();
                if (currentBinding() !== binding) return 'session-not-ready';
                return initializeDraft(prompt, { name, ...choice });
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
    if (!workspace) return;
    const target = selection.getSnapshot();
    const {
      employees,
      owned,
      employeeId: employeeInstanceId,
    } = resolveTargetEmployee(workspace, target);
    if (!employeeInstanceId) return;
    const scope: VocationalSkillScope = {
      organizationId: workbench.principal.organizationId,
      personId: workbench.principal.personId,
      loginSessionId: workbench.loginSessionId,
      workspaceId: workspace.workspaceId,
      employeeInstanceId,
      ...(owned && { threadId: owned.root.target.threadId }),
    };
    if (cache.blocked(scope)) return;
    const lifetime = AbortSignal.any([
      workbench.signal,
      readSignal,
      ...(owned ? [owned.signal] : []),
    ]);
    const cached = cache.get<VocationalCatalog>(scope, 'skills');
    void cache
      .loadCatalog(scope, lifetime)
      .then(async (catalog) => {
        if (selection.getSnapshot() !== target || lifetime.aborted) return;
        const roster = employeeRoster(
          readablePluginEmployees(cache, scope, employees),
        );
        const variant = vocationalPluginVariant(
          roster,
          catalog.canManageModules,
        );
        const brand =
          brandEnabled && !cache.hasFresh(scope, 'brand-media', variant);
        const subagent =
          catalog.canManageModules &&
          !inFlightPluginChanges.size &&
          !cache.hasFresh(scope, 'subagent', variant);
        if (!brand && !subagent) return;
        if (cached === catalog) await cache.checkAccess(scope, lifetime);
        lifetime.throwIfAborted();
        if (
          selection.getSnapshot() !== target ||
          cache.get(scope, 'skills') !== catalog
        )
          return;
        if (brand)
          void loadVocationalBrandMedia(
            cache,
            scope,
            roster,
            variant,
            lifetime,
          ).catch(() => {});
        if (subagent)
          void loadManagedVocationalPlugin(
            cache,
            scope,
            roster,
            variant,
            lifetime,
          ).catch(() => {});
      })
      .catch(() => {});
  };
  options?.onPrefetchReady?.(prefetchCatalog);
  options?.onNavigateReady?.((root, packId) => {
    if (root.signal.aborted || selection.getSnapshot() !== root) return false;
    pendingIndustry = { root, packId };
    ctx.layout.selectPanel(vocationalSkillsPanel);
    return true;
  });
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
    options?.onNavigateReady?.();
    stopTrackingDirectory();
    stopTrackingIndustry();
    stopObservingIndustry();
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
          className={css.backButton}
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
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState<'retry' | 'error'>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (verified) return;
    const active = new AbortController();
    const lifetime = AbortSignal.any([active.signal, scopeSignal]);
    void cache.verifyOpening(scope, lifetime).then(
      () => {
        if (lifetime.aborted) return;
        setVerified(true);
      },
      (failure) => {
        if (lifetime.aborted) return;
        setError(
          panelReadRetryable(failure) ||
            (failure instanceof DOMException && failure.name === 'AbortError')
            ? 'retry'
            : 'error',
        );
      },
    );
    return () => active.abort();
  }, [cache, scope, scopeSignal, verified, attempt]);

  // A background tab can retain an A document after its HttpOnly Cookie has
  // changed to B. Requalify the visible scope before reading document memory.
  if (verified) return <VocationalView {...props} />;
  const section = props.initialPackId ? 'solutions' : 'skills';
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
        <Tabs value={section}>
          <VocationalSectionTabs section={section} disabled />
          <TabsContent value={section} className={css.body}>
            <VocationalCatalogSkeleton label={catalogLoadingLabel} />
          </TabsContent>
        </Tabs>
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
  invocationRevision?: string;
  installationId?: string;
  official?: OfficialSkillView;
  examples?: string[];
}>;

function skillIcon(
  item: CardDetail,
): VocationalIconInput & { description: string } {
  const metadata = {
    title: item.title,
    description: item.description,
    category: item.category,
  };
  return item.official
    ? {
        ...metadata,
        kind: 'official-skill',
        skillId: item.official.id,
        name: item.official.name,
        tags: item.official.tags,
      }
    : { ...metadata, kind: 'skill', skillId: item.id };
}

function invocationRevision(
  item: ShelfSkill | VocationalCatalog['platform'][number],
) {
  if ('versionId' in item)
    return JSON.stringify([item.versionId, item.revision]);
  if ('tier' in item) return JSON.stringify([item.version, item.revision]);
  return item.checksum;
}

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

function VocationalSectionTabs({
  section,
  counts,
  disabled,
}: {
  section: Section;
  counts?: Readonly<Record<Section, number | undefined>>;
  disabled?: boolean;
}) {
  const list = useRevealVocationalTab(section);
  return (
    <TabsList
      ref={list}
      aria-label="职业技能类型"
      className={css.tabs}
      activateOnFocus
    >
      {sections.map(([value, label]) => (
        <TabsTrigger key={value} value={value} disabled={disabled}>
          {tabLabel(label, counts?.[value])}
          {!counts && <span aria-hidden="true" className={css.tabCountSpace} />}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

type BringSkillResult =
  | DraftInitializationResult
  | 'session-not-ready'
  | 'catalog-failed'
  | 'version-changed'
  | 'not-enabled';

const bringSkillNotice: Record<Exclude<BringSkillResult, 'applied'>, string> = {
  preserved: '当前对话输入框已有内容或附件，请先清空后再带入。',
  blocked: '当前对话输入框正忙，请稍后再带入。',
  'session-not-ready': '当前会话尚未就绪，请打开会话后重试。',
  'catalog-failed': '暂时无法读取当前员工的技能目录，请重试。',
  'version-changed': '技能版本已变化，请核对详情后重新带入。',
  'not-enabled': '当前会话的员工尚未启用此技能，启用后可带入。',
};

function VocationalView({
  initialPackId,
  scope,
  scopeSignal,
  workspaceSignal,
  workspaceWritable,
  cache,
  recovery,
  brandEnabled,
  employees: scopeEmployees,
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
  initialPackId?: string;
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  workspaceSignal: AbortSignal;
  workspaceWritable?: boolean;
  cache: VocationalPanelCache;
  recovery: VocationalRecovery;
  brandEnabled: boolean;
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
    confirmVersion: () => Promise<boolean>,
  ) => Promise<BringSkillResult>;
}) {
  const employees = useMemo(
    () => scopeEmployees.filter(({ id }) => cache.canReadEmployee(scope, id)),
    [cache, scope, scopeEmployees],
  );
  const abort = useRef<AbortController | null>(null);
  const [section, setSection] = useState<Section>(
    initialPackId ? 'solutions' : 'skills',
  );
  const [filters, setFilters] = useState({
    skills: 'all',
    plugins: 'all',
  });
  const [loadPlugins, setLoadPlugins] = useState(
    () =>
      !!recovery.remainingPlugins ||
      !!recovery.uncertain?.employeePlugins ||
      recovery.brand.size > 0,
  );
  const [pluginRead, setPluginRead] = useState(0);
  const [catalog, setCatalog] = useState(() =>
    cache.get<VocationalCatalog>(scope, 'skills'),
  );
  const lastWritable = useRef(catalog?.canManageModules);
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
  const [catalogRead, setCatalogRead] = useState(0);
  const [industryRead, setIndustryRead] = useState(0);
  const invalidateSkills = () => cache.invalidate('skills');
  const refresh = () => {
    setReadBusy(true);
    cache.skillsChanged();
  };
  const [selection, setSelection] = useState<CardDetail>();
  const [uninstallRevision, setUninstallRevision] = useState<number>();
  const [skillEditing, setSkillEditing] = useState<{
    revision: number;
    employeeIds: string[];
  }>();
  const [pluginSelection, setPluginSelection] = useState<{
    id: string;
    mode: 'details' | 'manage';
  }>();
  const [skillExample, setSkillExample] = useState<{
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
  const pluginEmployees = useMemo(
    () => readablePluginEmployees(cache, scope, employees),
    [cache, scope, employees],
  );
  const roster = useMemo(
    () => employeeRoster(pluginEmployees),
    [pluginEmployees],
  );
  const pluginVariant = catalog
    ? vocationalPluginVariant(roster, catalog.canManageModules)
    : undefined;
  const canManagePlugins =
    workspaceWritable !== false &&
    catalog?.canManageModules === true &&
    catalogVerified &&
    !loadFailed;
  const mcp = useVocationalMcpServices({
    cache,
    scope,
    scopeSignal,
    workspaceSignal,
    enabled: section === 'mcp' || section === 'employees',
    employeeTab: section === 'employees',
    canManage: canManagePlugins,
    fallbackFocus: () => heading.current,
  });
  const brand = useVocationalBrandMedia({
    scope,
    scopeSignal,
    cache,
    roster,
    variant: pluginVariant,
    employees,
    pendingChanges: recovery.brand,
    canManage: canManagePlugins,
    active: brandEnabled && loadPlugins,
    refresh: pluginRead,
    open: (signal, launcher) =>
      openPlugin(brandMediaRelease.moduleId, signal, launcher),
  });
  const subagent = useSubagentVocationalPlugin({
    scope,
    scopeSignal,
    cache,
    roster,
    variant: catalog?.canManageModules ? pluginVariant : undefined,
    employees: pluginEmployees,
    pendingChanges: pendingPluginChanges,
    inFlightChanges: inFlightPluginChanges,
    canManage: canManagePlugins,
    active: loadPlugins,
    refresh: pluginRead,
    back,
  });
  const industry = useVocationalIndustryPacks({
    scope,
    scopeSignal,
    cache,
    refresh: industryRead,
    canManage: canManagePlugins,
  });
  const industryPackages = industry.packages;
  const plugins = independentVocationalEntries(
    brandEnabled ? [brand, subagent] : [subagent],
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
    void cache.loadCatalog(scope, signal).then(
      (next) => {
        if (signal.aborted) return;
        if (
          lastWritable.current !== undefined &&
          lastWritable.current !== next.canManageModules
        ) {
          cache.invalidate(
            'brand-media',
            'subagent',
            'industry-packs',
            'mcp-services',
            'mcp-employees',
          );
          setPluginSelection(undefined);
        }
        lastWritable.current = next.canManageModules;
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
        setSkillExample(undefined);
        setLoadFailed(panelReadRetryable(error) ? 'retry' : 'error');
        setReadBusy(false);
      },
    );
    return () => read.abort();
  }, [cache, scope, scopeSignal, skillRevision, catalogRead]);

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
        setSkillExample(undefined);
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
    if (
      batch.changes.length &&
      !cache.canReadPluginEmployee(scope, batch.employeeId)
    ) {
      setNotice('当前账号或员工的面板权限已变化。');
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

  async function bringIntoConversation(item: CardDetail, prompt: string) {
    const owned = abort.current;
    if (
      !owned ||
      !useNativeSkill ||
      !item.slug ||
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
      const result = await useNativeSkill(
        item.slug,
        signal,
        prompt,
        async () => {
          const fresh = await readVocationalCatalog(scope, signal);
          const current = item.official
            ? fresh.official.find(({ id }) => id === item.official?.id)
            : item.installationId
              ? fresh.library.find(({ id }) => id === item.installationId)
              : fresh.platform.find(({ id }) => 'platform:' + id === item.id);
          if (
            current &&
            item.invocationRevision === invocationRevision(current)
          )
            return true;
          if (!signal.aborted) setCatalog(fresh);
          return false;
        },
      );
      if (result !== 'applied' && !signal.aborted)
        setNotice(bringSkillNotice[result]);
    } catch (error) {
      if (!signal.aborted) {
        cache.readFailed(scope, 'skills', error);
        if (!cache.blocked(scope)) setNotice('技能带入未完成，请重试。');
      }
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
    invocationRevision: invocationRevision(item),
    examples: item.card?.examples,
    category: item.card?.category,
    installationId: item.id,
    state: item.state,
  }));
  const officialSkills = (catalog?.official ?? []).map(officialCard);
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
        invocationRevision: invocationRevision(item),
      })),
      ...personalSkills,
    ],
    industryPackages,
    'skills',
  );
  const counts: Record<Section, number | undefined> = {
    skills: catalog ? allSkills.length : undefined,
    plugins: plugins.length + 1,
    mcp: undefined,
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
    setSkillExample(undefined);
    rememberDialogOpener(launcher);
    setNotice('');
    setUninstallRevision(undefined);
    setSkillEditing(undefined);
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
    const state = candidate?.state ?? item.state;
    const meta = [item.source, item.version].filter(Boolean).join(' · ');
    return (
      <EmployeeVocationalCatalogCard
        key={item.id}
        meta={meta}
        icon={skillIcon(item)}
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
        loading={plugin.initialReading || (!catalog && !loadFailed)}
        onDetails={(launcher) => showPluginDetails(plugin, 'details', launcher)}
        onManage={(launcher) => showPluginDetails(plugin, 'manage', launcher)}
      />
    );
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
      invocationRevision: invocationRevision(item),
      official: item,
    };
  }

  function catalogFeedback() {
    return loadFailed ? (
      <div className={css.empty}>
        <StatusNotice tone="danger">暂时无法读取职业技能。</StatusNotice>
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
      <VocationalCatalogSkeleton label={catalogLoadingLabel} />
    );
  }

  function groupedDirectory<T>(
    key: 'skills' | 'plugins',
    label: string,
    entries: readonly T[],
    isInstalled: (item: T) => boolean,
    category: (item: T) => string,
    render: (item: T) => ReactNode,
    mine?: readonly T[],
  ) {
    const facets = vocationalDirectoryFacets(
      entries,
      key === 'skills' ? '全部' : '全部插件',
      isInstalled,
      category,
      mine,
    );
    const pendingInstallStatus =
      key === 'plugins' &&
      plugins.some(({ installed }) => installed === undefined);
    return (
      <VocationalCategorySidebar
        label={label}
        categories={facets.map(({ entries, ...facet }) => ({
          ...facet,
          count: entries.length,
        }))}
        active={filters[key]}
        fallback="all"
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
    if (section === 'mcp')
      return (
        <>
          <McpServiceFeedback mcp={mcp} />
          <McpServiceDirectory mcp={mcp} />
        </>
      );
    if (section === 'solutions')
      return (
        <EmployeeVocationalIndustry
          packages={industryPackages}
          initialPackId={initialPackId}
          employees={employees}
          activeEmployeeId={scope.employeeInstanceId}
          loading={industry.loading}
          failed={industry.failed}
          saving={industry.saving}
          onRetry={industry.retry}
          stageDraft={stageDraft}
          projectionCurrent={industry.projectionCurrent}
          setEmployees={industry.setEmployees}
        />
      );
    if (section === 'plugins') {
      const entries = vocationalApplicationPluginCatalog.flatMap<
        typeof teamTaskDirectoryEntry | VocationalPlugin
      >((entry) => {
        if (entry.kind === 'built-in') return [entry];
        const plugin = plugins.find(({ id }) => id === entry.id);
        return plugin ? [plugin] : [];
      });
      return (
        <>
          {!catalog && loadFailed && catalogFeedback()}
          {pluginFeedback()}
          {groupedDirectory(
            'plugins',
            '应用插件筛选',
            independentVocationalEntries(entries, industryPackages, 'plugins'),
            (plugin) => plugin.kind === 'built-in' || plugin.installed === true,
            ({ kind }) => (kind === 'panel' ? '工作台面板' : '对话能力'),
            (plugin) =>
              plugin.kind === 'built-in' ? (
                <div className={css.pluginCard} key={plugin.id}>
                  <EmployeeVocationalCatalogCard
                    icon={teamTaskIcon}
                    state="builtin"
                    onDetails={(launcher) => {
                      rememberDialogOpener(launcher);
                      setPluginSelection({
                        id: teamTaskPlugin.id,
                        mode: 'details',
                      });
                    }}
                  />
                </div>
              ) : (
                cardForPlugin(plugin)
              ),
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
      const detail = allSkills.find(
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
    const activePlugins = plugins.filter(({ installed }) => installed);
    const mcpReady =
      mcp.directory !== undefined &&
      !mcp.directoryError &&
      !mcp.directoryNeedsRefresh &&
      mcp.activeServices.every(
        (service) =>
          !mcp.matrixFailed(service) &&
          !mcp.matrixNeedsRefresh(service) &&
          mcp.matrix(service)?.status === 'active',
      );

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
      const generalEnabled = skillRows.filter(enabledFor).length;
      const pluginEnabled = employeePlugins.filter(
        ({ choice }) => choice.checked,
      ).length;
      const solutionEnabled = industryPackages.filter(
        ({ enabledEmployeeIds }) => enabledEmployeeIds.includes(employee.id),
      ).length;
      const mcpRows = mcpEmployeeRows(mcp, employee.id);
      const mcpEnabled = mcpRows.filter(
        ({ binding }) => binding.enabled,
      ).length;
      return {
        enabledFor,
        employeePlugins,
        pluginsReady,
        generalEnabled,
        pluginEnabled,
        solutionEnabled,
        mcpRows,
        mcpEnabled,
        totalCount:
          pluginsReady && mcpReady
            ? generalEnabled + pluginEnabled + solutionEnabled + mcpEnabled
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
      groupKey: 'skills',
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
        <McpServiceFeedback mcp={mcp} />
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
              pluginEnabled,
              solutionEnabled,
              mcpRows,
              mcpEnabled,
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
                        已启用：技能 {generalEnabled} · 插件{' '}
                        {pluginsReady ? pluginEnabled : '—'}
                        {mcp.activeServices.length > 0 &&
                          ` · MCP ${mcpReady ? mcpEnabled : '—'}`}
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
                    skillRows,
                    employee,
                    generalEnabled,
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
                      <p className={css.muted}>
                        {pluginsReady
                          ? '暂无已安装项目。'
                          : '部分插件的安装状态尚未确认。'}
                      </p>
                    ),
                  )}
                  {mcp.activeServices.length > 0 &&
                    renderEmployeeGroup(
                      'mcp',
                      'MCP 服务',
                      mcpReady ? `${mcpEnabled} / ${mcpRows.length}` : '—',
                      <McpEmployeeBindings
                        mcp={mcp}
                        employee={employee}
                        rows={mcpRows}
                        disabled={employeeBatch}
                      />,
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
            if (
              next === 'skills' &&
              catalog &&
              !readingCatalog &&
              !cache.hasFresh(scope, 'skills')
            )
              setCatalogRead((read) => read + 1);
            if (next === 'plugins' || next === 'employees') {
              if (!loadPlugins) setLoadPlugins(true);
              else if (
                pluginVariant !== undefined &&
                ((brandEnabled &&
                  !cache.hasFresh(scope, 'brand-media', pluginVariant)) ||
                  (catalog?.canManageModules &&
                    !cache.hasFresh(scope, 'subagent', pluginVariant)))
              )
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
            if (
              (next === 'solutions' || next === 'employees') &&
              !cache.hasFresh(scope, 'industry-packs')
            )
              setIndustryRead((read) => read + 1);
            setSection(next);
          }}
        >
          <VocationalSectionTabs
            section={section}
            counts={counts}
            disabled={employeeBatch}
          />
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
      {!host?.layer && <McpServiceDialog mcp={mcp} stageDraft={stageDraft} />}
      {host?.layer && (
        <EmployeeVocationalSkillLayer
          key={host.layer.navigationKey}
          layer={host.layer}
          returnFocus={returnFocus}
        />
      )}
      {selection && !host?.layer && details()}
      {pluginSelection?.id === teamTaskPlugin.id && !host?.layer && (
        <EmployeeVocationalDialog
          title={teamTaskPlugin.name}
          description="内置对话能力"
          pluginDetail
          icon={teamTaskIcon}
          onClose={closePlugin}
          returnFocus={returnFocus}
        >
          <div className={css.pluginDetailGuide}>
            <TeamTaskGuide />
          </div>
        </EmployeeVocationalDialog>
      )}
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
        lastWritable.current = false;
        cache.invalidate(
          'brand-media',
          'subagent',
          'industry-packs',
          'mcp-services',
          'mcp-employees',
        );
        setPluginSelection(undefined);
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
    setSkillExample(undefined);
    setSkillEditing(undefined);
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

  function manageQuick(item: ShelfSkill, detail: CardDetail) {
    if (!skillEditing) return null;
    const editing = skillEditing;
    const changed = editing.revision !== item.revision;
    return (
      <EmployeeVocationalQuickDialog
        title={detail.title}
        icon={skillIcon(detail)}
        installing={item.state === 'uninstalled'}
        choices={skillChoices(item, editing.employeeIds)}
        pending={pending}
        blocked={!catalog?.canManage || !!uncertain || changed || readBusy}
        canSave
        onClose={closeSkillDetails}
        onDetails={() => {
          setSkillEditing(undefined);
          setSkillExample(undefined);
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
    const detail = allSkills.find(({ id }) => id === selection?.id);
    if (!detail) return null;
    if (skillEditing && skill) return manageQuick(skill, detail);
    if (uninstallRevision !== undefined && skill) {
      const item = skill;
      const changed =
        item.state !== 'installed' || item.revision !== uninstallRevision;
      return (
        <EmployeeVocationalDialog
          size="confirm"
          title={`卸载“${detail.title}”？`}
          icon={skillIcon(detail)}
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
    if (detail.official?.details.workflowSteps?.length)
      return guidedSkillDetails(detail, detail.official);
    return detail.slug ? skillDetails(detail, detail.slug) : null;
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
        setNotice(bringSkillNotice['not-enabled']);
      else void bringIntoConversation(item, `/${slug} `);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={item.title}
        icon={skillIcon(item)}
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
              / 带入
            </Button>
          </>
        }
      >
        <p>
          {item.description}{' '}
          <span className={css.muted}>
            为员工启用后，可以直接交代任务，也可以在对话里用{' '}
            <code>/{slug}</code> 调用。
          </span>
        </p>
        {unsupported && (
          <StatusNotice>此技能包含资源文件，当前工作台无法使用。</StatusNotice>
        )}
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

  function guidedSkillDetails(detail: CardDetail, item: OfficialSkillView) {
    const current = skill && 'tier' in skill ? skill : undefined;
    const enabled =
      current?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
    const disabled = busy || !catalog?.canManage || !current || !!uncertain;
    const continuation =
      skillExample?.id === item.id ? skillExample : undefined;
    function stage(example = '') {
      if (!current || disabled) return;
      if (!enabled) {
        setSkillExample({ id: item.id, example });
        if (current.state === 'uninstalled') configureSkill(current);
        return;
      }
      void bringIntoConversation(detail, `/${current.name} ${example}`);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={item.title}
        icon={skillIcon(detail)}
        description={`通用技能 · AllRice 官方 · ${item.version} · /${item.name}`}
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
            <h3>执行步骤</h3>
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
            {enabled ? '已可以使用。' : '请先给当前员工启用这项技能。'}
            {continuation.example && `待填入：${continuation.example}`}
          </StatusNotice>
        )}
        {inlineEmployees(detail)}
        {writeFeedback()}
      </EmployeeVocationalDialog>
    );
  }
}
