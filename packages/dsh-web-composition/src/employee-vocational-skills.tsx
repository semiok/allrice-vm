import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import {
  Badge,
  Button,
  CapabilityGrid,
  StatusNotice,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  Checkbox,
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
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  readVocationalCatalog,
  readVocationalWorkflow,
  readVocationalWorkflows,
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
import { EmployeeBrandMediaShelf } from './employee-brand-media-shelf';
import { EmployeeManagedApplicationPlugins } from './employee-team-task-plugin';
import { bindEmployeeAuthoredSkillCard } from './employee-authored-skill-card';
import { EmployeeVocationalAvatar } from './employee-vocational-avatar';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  EmployeeVocationalDialog,
  useVocationalEscapeGuard,
} from './employee-vocational-dialog';
import { EmployeeVocationalSkillLayer } from './employee-vocational-skill-layer';
import css from './employee-vocational-catalog.module.css';

export const vocationalSkillsPanel = 'allrice.vocational-skills' as MainPanelId;

const sections = [
  ['skills', '通用技能'],
  ['workflows', '工作流程'],
  ['plugins', '应用插件'],
  ['solutions', '行业解决方案'],
  ['employees', '员工启停'],
] as const;
type Section = (typeof sections)[number][0];
const skillFilters = [
  { value: 'all', label: '全部' },
  { value: 'installed', label: '已安装' },
  { value: 'mine', label: '我的添加' },
] as const;
type SkillFilter =
  (typeof skillFilters)[number]['value'] | `category:${string}`;
type PublishedWorkflows = Awaited<ReturnType<typeof readVocationalWorkflows>>;
type ShelfEmployee = {
  id: string;
  name: string;
  appearance: EmployeeVersion['manifest']['appearance'];
};
type EmployeeExpansion = {
  employeeId: string;
  ids: ReadonlySet<string>;
};

export function bindEmployeeVocationalSkills(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const writes: EmployeeSkillWriteStore = new Map();
  const pendingPluginChanges = new Map<
    string,
    EmployeeApplicationPluginChange
  >();
  // Sidebar navigation unmounts the panel while keeping this workbench bound.
  const expansionByWorkspace = new Map<string, EmployeeExpansion>();
  const viewKeys = new WeakMap<EmployeeAccountActiveRoot, number>();
  let nextViewKey = 0;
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
    const scope = useMemo(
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
    if (!scope || workbench.signal.aborted)
      return (
        <VocationalPage back={back}>
          <p role="status" className={css.muted}>
            创建员工后，可查看本账号的职业技能。
          </p>
        </VocationalPage>
      );
    if (owned && !viewKeys.has(owned)) viewKeys.set(owned, ++nextViewKey);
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
      <VocationalView
        key={owned ? viewKeys.get(owned) : scope.employeeInstanceId}
        scope={scope}
        scopeSignal={owned?.signal ?? workbench.signal}
        employees={employees}
        expansionByWorkspace={expansionByWorkspace}
        writes={writes}
        pendingPluginChanges={pendingPluginChanges}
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
  const card = bindEmployeeAuthoredSkillCard(ctx, selection);
  const stopTrackingEmployee = selection.subscribe(() => {
    const current = selection.getSnapshot();
    if (!current || current.signal.aborted) return;
    const { workspaceId, employeeInstanceId } = current.root.target;
    const saved = expansionByWorkspace.get(workspaceId);
    if (saved && saved.employeeId !== employeeInstanceId)
      expansionByWorkspace.set(workspaceId, {
        employeeId: employeeInstanceId,
        ids: new Set(saved.ids).add(employeeInstanceId),
      });
  });
  return () => {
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

type ShelfSkill = PersonalSkillItem | OfficialSkillView;

const skillStateLabels = {
  builtin: '内置',
  installed: '已安装',
  uninstalled: '未安装',
} satisfies Record<ShelfSkill['state'], string>;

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
      {label} <Badge className={css.count}>{count}</Badge>
    </>
  );
}

function VocationalView({
  scope,
  scopeSignal,
  employees,
  expansionByWorkspace,
  writes,
  pendingPluginChanges,
  back,
  openPlugin,
  createSkillDraft,
  stageDraft,
  useNativeSkill,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  employees: readonly ShelfEmployee[];
  expansionByWorkspace: Map<string, EmployeeExpansion>;
  writes: EmployeeSkillWriteStore;
  pendingPluginChanges: Map<string, EmployeeApplicationPluginChange>;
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
  const [skillFilter, setSkillFilter] = useState<SkillFilter>('all');
  const [publishedWorkflows, setPublishedWorkflows] =
    useState<PublishedWorkflows | null>();
  const [workflowRead, setWorkflowRead] = useState(0);
  const [catalog, setCatalog] = useState<VocationalCatalog>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [readBusy, setReadBusy] = useState(true);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => {
    setReadBusy(true);
    setRevision((version) => version + 1);
  };
  const [selection, setSelection] = useState<CardDetail>();
  const [workflowBody, setWorkflowBody] = useState<string>();
  const [workflowError, setWorkflowError] = useState<'changed' | 'retry'>();
  const [workflowRetry, setWorkflowRetry] = useState(0);
  const [uninstalling, setUninstalling] = useState(false);
  const [skillEditing, setSkillEditing] = useState<{
    mode: 'install' | 'employees';
    revision: number;
    employeeIds: string[];
  }>();
  const [workflowContinuation, setWorkflowContinuation] = useState<{
    id: string;
    example: string;
  }>();
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<VocationalSkillWrite[]>();
  const { workspaceId, employeeInstanceId } = scope;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const saved = expansionByWorkspace.get(workspaceId);
    return saved?.employeeId === employeeInstanceId
      ? saved.ids
      : new Set(saved?.ids).add(employeeInstanceId);
  });
  useLayoutEffect(() => {
    if (section !== 'employees') return;
    expansionByWorkspace.set(workspaceId, {
      employeeId: employeeInstanceId,
      ids: expanded,
    });
  }, [
    section,
    workspaceId,
    employeeInstanceId,
    expanded,
    expansionByWorkspace,
  ]);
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

  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    return () => controller.abort();
  }, [scopeSignal]);

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    void readVocationalCatalog(scope, signal).then(
      (next) => {
        if (signal.aborted) return;
        setCatalog(next);
        setLoadFailed(false);
        setReadBusy(false);
      },
      () => {
        if (signal.aborted) return;
        setCatalog(undefined);
        setSelection(undefined);
        setUninstalling(false);
        setSkillEditing(undefined);
        setWorkflowContinuation(undefined);
        setLoadFailed(true);
        setReadBusy(false);
      },
    );
    return () => read.abort();
  }, [scope, scopeSignal, revision]);

  useEffect(() => {
    if (!scope.threadId) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    const settle = (items: PublishedWorkflows | null) => {
      if (signal.aborted) return;
      setPublishedWorkflows(items);
      setSelection((current) =>
        current?.workflow &&
        !items?.some(
          ({ id, ref }) =>
            id === current.id &&
            JSON.stringify(ref) === JSON.stringify(current.workflow),
        )
          ? undefined
          : current,
      );
    };
    void readVocationalWorkflows(scope, signal).then(settle, () =>
      settle(null),
    );
    return () => read.abort();
  }, [scope, scopeSignal, revision, workflowRead]);

  const workflow = selection?.workflow;
  useEffect(() => {
    if (!workflow) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    void readVocationalWorkflow(scope, workflow, signal).then(
      (text) => {
        if (!signal.aborted) setWorkflowBody(text);
      },
      (error) => {
        if (signal.aborted) return;
        setWorkflowError(
          error instanceof VocationalSkillRequestError &&
            [401, 403, 404, 409].includes(error.status)
            ? 'changed'
            : 'retry',
        );
      },
    );
    return () => read.abort();
  }, [scope, scopeSignal, workflow, workflowRetry]);

  const manageable = catalog
    ? [
        ...catalog.official.filter(({ state }) => state !== 'builtin'),
        ...catalog.library,
      ]
    : [];
  const skill = manageable.find(({ id }) => id === selection?.installationId);
  const busy = pending || readBusy;
  const installed = manageable.filter((item) => item.state === 'installed');
  const actionLabel = pending ? '正在保存…' : '保存';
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
  async function submit(write: VocationalSkillWrite | VocationalSkillWrite[]) {
    const owned = abort.current;
    if (
      !owned ||
      !scope.threadId ||
      actionInFlight.current ||
      scopeSignal.aborted ||
      owned.signal.aborted
    )
      return;
    const signal = AbortSignal.any([owned.signal, scopeSignal]);
    actionInFlight.current = true;
    setPending(true);
    setNotice('');
    const writes = Array.isArray(write) ? write : [write];
    let input: VocationalSkillWrite | undefined;
    let confirmed = 0;
    try {
      for (input of writes) {
        signal.throwIfAborted();
        await writeVocationalSkill(
          { ...scope, threadId: scope.threadId },
          input,
          signal,
        );
        confirmed++;
      }
      if (signal.aborted) return;
      setUncertain(undefined);
      setSkillEditing(undefined);
      if (input?.operation === 'uninstall') {
        setUninstalling(false);
        setSelection(undefined);
        setWorkflowContinuation(undefined);
      }
      refresh();
    } catch (error) {
      if (signal.aborted) return;
      if (
        error instanceof VocationalSkillRequestError &&
        error.status < 500 &&
        error.status !== 408
      ) {
        setUncertain(undefined);
        setSkillEditing(undefined);
        setNotice('技能状态或权限已变化，正在刷新。');
        refresh();
      } else {
        setUncertain(writes.slice(confirmed));
        setNotice(
          writes.length > 1
            ? '部分员工设置可能已保存。请核对上次操作，再继续保存剩余设置。'
            : '暂时无法确认保存结果。',
        );
      }
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function toggle(
    item: ShelfSkill,
    employee: { id: string; name: string },
    skillLabel = item.name,
  ) {
    const checked = enabledEmployeesFor(item).includes(employee.id);
    const disabled = !catalog?.canManage || busy || !!uncertain;
    if (hasUnsupportedResources(item))
      return (
        <span className={css.bindingNote}>
          <span className={css.muted}>未生效 · 含资源文件</span>
          {checked && (
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                void submit(makeWrite(item, 'disable', employee.id))
              }
            >
              停用绑定
            </Button>
          )}
        </span>
      );
    return (
      <Switch
        label={`${employee.name} · ${skillLabel}`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) =>
          void submit(makeWrite(item, next ? 'enable' : 'disable', employee.id))
        }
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
  const allSkills: CardDetail[] = [
    ...officialSkills,
    ...(catalog?.platform ?? []).map((item) => ({
      id: 'platform:' + item.id,
      title: item.displayName,
      slug: item.name,
      description: item.description,
      source: '平台技能',
      state: 'builtin' as const,
      version: item.version,
    })),
    ...personalSkills,
  ];
  const workflows: CardDetail[] = [
    ...officialCards('workflows'),
    ...(publishedWorkflows ?? []).map((item) => ({
      id: item.id,
      title: item.name,
      description: item.description,
      version: item.version,
      source: '已发布',
      workflow: item.ref,
    })),
  ];
  const counts: Record<Section, number | undefined> = {
    skills: catalog ? allSkills.length : undefined,
    workflows:
      catalog && (!scope.threadId || publishedWorkflows)
        ? workflows.length
        : undefined,
    plugins: 3,
    solutions: 0,
    employees: employees.length,
  };
  function selectDetails(item: CardDetail) {
    dialogOpener.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setWorkflowBody(undefined);
    setWorkflowError(undefined);
    setNotice('');
    setSelection(item);
  }

  function beginInstall(item: ShelfSkill) {
    if ('tier' in item && item.details.workflowSteps) {
      selectDetails(officialCard(item));
      configureSkill(item);
    } else void submit(makeWrite(item, 'install'));
  }

  function installButton(item: ShelfSkill) {
    const workflow = 'tier' in item && item.details.workflowSteps;
    return (
      <Button
        type="button"
        variant="outline"
        disabled={busy || !!uncertain}
        onClick={() => beginInstall(item)}
      >
        {workflow ? '安装…' : '安装'}
      </Button>
    );
  }

  const cards = (items: readonly CardDetail[]) => (
    <CapabilityGrid>
      {items.map((item) => {
        const candidate = manageable.find(
          ({ id }) => id === item.installationId,
        );
        const onDetails = () => selectDetails(item);
        // r1-exempt(own-text): 研究与证据是官方技能目录的固定分类，只选卡片图标。
        const isResearchCategory = item.category === '研究与证据';
        const Icon =
          section === 'workflows'
            ? IconChecklistOutlineRegular
            : isResearchCategory
              ? IconSearchOutlineRegular
              : IconSkillOutlineRegular;
        const action =
          !catalog?.canManage || !candidate
            ? undefined
            : candidate.state === 'uninstalled'
              ? {
                  status: 'available' as const,
                  run: () => beginInstall(candidate),
                  busy: busy || !!uncertain,
                }
              : { status: 'installed' as const, run: onDetails };
        return (
          <EmployeeVocationalCatalogCard
            key={item.id}
            title={item.title}
            description={item.description}
            source={
              item.workflow
                ? item.version && `版本 ${item.version}`
                : [item.source, item.version].filter(Boolean).join(' · ')
            }
            statusLabel={
              item.state ? skillStateLabels[item.state] : item.source
            }
            icon={<Icon size={16} />}
            action={action}
            onDetails={onDetails}
          />
        );
      })}
    </CapabilityGrid>
  );

  const pluginGrid = () => (
    <CapabilityGrid>
      <EmployeeBrandMediaShelf
        scope={scope}
        signal={scopeSignal}
        canManage={catalog?.canManageModules === true}
        open={(signal, launcher) =>
          openPlugin(brandMediaRelease.moduleId, signal, launcher)
        }
      />
      <EmployeeManagedApplicationPlugins
        scope={scope}
        scopeSignal={scopeSignal}
        employees={employees}
        pendingChanges={pendingPluginChanges}
        back={back}
      />
    </CapabilityGrid>
  );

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
    setPublishedWorkflows(undefined);
    setWorkflowRead((read) => read + 1);
  }

  function workflowFeedback() {
    if (publishedWorkflows === undefined)
      return (
        <p role="status" className={css.empty}>
          正在读取已发布的工作流程…
        </p>
      );
    if (publishedWorkflows === null)
      return (
        <div className={css.empty}>
          <p role="alert">暂时无法读取已发布的工作流程。</p>
          <Button type="button" variant="outline" onClick={reloadWorkflows}>
            重试
          </Button>
        </div>
      );
  }

  function catalogFeedback() {
    return loadFailed ? (
      <div className={css.empty}>
        <p role="alert">暂时无法读取职业技能。</p>
        <Button type="button" variant="outline" onClick={refresh}>
          重试
        </Button>
      </div>
    ) : (
      <p role="status" className={css.empty}>
        正在读取职业技能…
      </p>
    );
  }

  function tabContent() {
    if (section === 'solutions')
      return <p className={css.empty}>行业解决方案将随 4.2 行业包开放。</p>;
    if (section === 'workflows') {
      const publishedFeedback = scope.threadId ? workflowFeedback() : undefined;
      return (
        <>
          {workflows.length > 0 && cards(workflows)}
          {!catalog && catalogFeedback()}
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
    if (section === 'plugins') return pluginGrid();
    if (!catalog) return catalogFeedback();
    if (section === 'skills') {
      const filters = {
        all: allSkills,
        installed: allSkills.filter(
          ({ state }) => state === 'installed' || state === 'builtin',
        ),
        mine: personalSkills,
      };
      const categories = new Set(
        officialSkills.flatMap(({ category }) => (category ? [category] : [])),
      );
      const makeFilter = (
        value: SkillFilter,
        label: string,
        items: readonly CardDetail[],
      ) => ({
        value,
        label: tabLabel(label, items.length),
        items,
      });
      const [all, ...others] = skillFilters;
      const filterTabs = [
        makeFilter(all.value, all.label, filters[all.value]),
        ...others.map(({ value, label }) =>
          makeFilter(value, label, filters[value]),
        ),
        ...Array.from(categories, (category) =>
          makeFilter(
            `category:${category}`,
            category,
            allSkills.filter((item) => item.category === category),
          ),
        ),
      ] as const;
      const activeFilter =
        filterTabs.find(({ value }) => value === skillFilter) ?? filterTabs[0];
      return (
        <Tabs
          value={activeFilter.value}
          onValueChange={(value) => {
            const next = filterTabs.find((item) => item.value === value);
            if (next) setSkillFilter(next.value);
          }}
        >
          <TabsList
            aria-label="通用技能筛选"
            className={css.skillFilters}
            activateOnFocus
          >
            {filterTabs.map(({ value, label }) => (
              <TabsTrigger key={value} value={value}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {filterTabs.map(({ value, items }) => (
            <TabsContent key={value} value={value}>
              {value === activeFilter.value &&
                (items.length ? (
                  cards(items)
                ) : (
                  <p className={css.empty}>
                    {value === 'mine' ? '还没有添加的技能。' : '暂无可用技能。'}
                  </p>
                ))}
            </TabsContent>
          ))}
        </Tabs>
      );
    }
    const installedRows = installed.map((item) => ({
      item,
      title: 'title' in item ? item.title : (item.card?.title ?? item.name),
    }));
    const titleCounts = new Map<string, number>();
    for (const { title } of installedRows)
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    const usedLabels = new Set(titleCounts.keys());
    const employeeSkillRows = installedRows.map(({ item, title }) => {
      if ('title' in item || titleCounts.get(title) === 1)
        return { item, label: title };
      const slugLabel = `${title} · @${item.name}`;
      let label = slugLabel;
      // Another title can already contain the exact slug suffix.
      for (let suffix = 2; usedLabels.has(label); suffix++)
        label = `${slugLabel}（${suffix}）`;
      usedLabels.add(label);
      return { item, label };
    });
    const workflowRows = employeeSkillRows.filter(
      ({ item }) => 'tier' in item && isOfficialWorkflow(item),
    );
    const skillRows = employeeSkillRows.filter(
      ({ item }) => !('tier' in item && isOfficialWorkflow(item)),
    );

    function renderSkills(
      title: string,
      rows: typeof employeeSkillRows,
      employee: ShelfEmployee,
    ) {
      return (
        <section aria-label={title}>
          <h3>{title}</h3>
          {rows.length ? (
            <ul className={css.bindings}>
              {rows.map(({ item, label }) => (
                <li key={item.id}>
                  <span>{label}</span>
                  {toggle(item, employee, label)}
                </li>
              ))}
            </ul>
          ) : (
            <p className={css.muted}>暂无已安装项目。</p>
          )}
        </section>
      );
    }

    return (
      <EmployeeManagedApplicationPlugins
        scope={scope}
        scopeSignal={scopeSignal}
        employees={employees}
        pendingChanges={pendingPluginChanges}
        back={back}
        renderEmployees={(plugins) => (
          <>
            {plugins.map(({ plugin, feedback }) =>
              feedback ? (
                <div key={plugin.id} className={css.peopleNotice}>
                  {feedback}
                </div>
              ) : null,
            )}
            <CapabilityGrid mode="employee" className={css.people}>
              {employees.map((employee) => {
                const open = expanded.has(employee.id);
                const detailsId = id + '-employee-' + employee.id;
                const skillCount = skillRows.filter(({ item }) =>
                  enabledEmployeesFor(item).includes(employee.id),
                ).length;
                const workflowCount = workflowRows.filter(({ item }) =>
                  enabledEmployeesFor(item).includes(employee.id),
                ).length;
                const enabledPlugins = plugins.filter(({ view }) =>
                  view?.enabledEmployeeIds.includes(employee.id),
                ).length;
                return (
                  <EmployeeBrandMediaShelf
                    key={employee.id}
                    scope={scope}
                    signal={scopeSignal}
                    canManage={catalog.canManageModules}
                    employee={{
                      ...employee,
                      render: ({ enabled, content }) => (
                        <section className={css.person}>
                          <Button
                            type="button"
                            variant="outline"
                            className={css.personHeader}
                            aria-label={employee.name}
                            aria-describedby={detailsId + '-summary'}
                            aria-controls={detailsId}
                            aria-expanded={open}
                            onClick={() =>
                              setExpanded((current) => {
                                const next = new Set(current);
                                if (next.has(employee.id))
                                  next.delete(employee.id);
                                else next.add(employee.id);
                                return next;
                              })
                            }
                          >
                            <EmployeeVocationalAvatar
                              name={employee.name}
                              appearance={employee.appearance}
                            />
                            <span className={css.personIdentity}>
                              <strong>{employee.name}</strong>
                              <span
                                className={css.meta}
                                id={detailsId + '-summary'}
                              >
                                已启用：技能 {skillCount} · 流程 {workflowCount}{' '}
                                · 插件{' '}
                                {enabled === undefined ||
                                plugins.some(({ view }) => view === undefined)
                                  ? '—'
                                  : Number(enabled) + enabledPlugins}
                              </span>
                            </span>
                            {open ? (
                              <IconChevronDownOutlineRegular size={16} />
                            ) : (
                              <IconChevronRightOutlineRegular size={16} />
                            )}
                          </Button>
                          <div
                            id={detailsId}
                            hidden={!open}
                            className={css.personCapabilities}
                          >
                            {open && (
                              <>
                                {renderSkills('通用技能', skillRows, employee)}
                                {renderSkills(
                                  '工作流程',
                                  workflowRows,
                                  employee,
                                )}
                                <section aria-label="应用插件">
                                  <h3>应用插件</h3>
                                  <ul className={css.bindings}>
                                    <li className={css.pluginBinding}>
                                      {content}
                                    </li>
                                    {plugins.map(
                                      ({ plugin, view, saving, setEnabled }) =>
                                        view?.installed ? (
                                          <li key={plugin.id}>
                                            <span>{plugin.name}</span>
                                            <Switch
                                              label={`${employee.name} · ${plugin.name}`}
                                              checked={view.enabledEmployeeIds.includes(
                                                employee.id,
                                              )}
                                              disabled={
                                                saving ||
                                                !catalog.canManageModules
                                              }
                                              onCheckedChange={(next) =>
                                                setEnabled(employee.id, next)
                                              }
                                            />
                                          </li>
                                        ) : null,
                                    )}
                                  </ul>
                                </section>
                              </>
                            )}
                          </div>
                        </section>
                      ),
                    }}
                  />
                );
              })}
            </CapabilityGrid>
          </>
        )}
      />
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
            if (next === 'workflows' && publishedWorkflows !== undefined)
              setWorkflowRead((read) => read + 1);
            setSection(next);
          }}
        >
          <TabsList
            aria-label="职业技能类型"
            className={css.tabs}
            activateOnFocus
          >
            {sections.map(([value, label]) => (
              <TabsTrigger key={value} value={value}>
                {tabLabel(label, counts[value])}
              </TabsTrigger>
            ))}
          </TabsList>
          {notice && !selection && (
            <StatusNotice tone="danger">{notice}</StatusNotice>
          )}
          {uncertain && !selection && checkPreviousWrite()}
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
    </>
  );
  return scope.threadId ? (
    <EmployeeSkillsHost
      scope={{
        scopeId: JSON.stringify([
          scope.organizationId,
          scope.personId,
          scope.workspaceId,
          scope.threadId,
        ]),
        workspaceId: scope.workspaceId,
        instanceId: scope.employeeInstanceId,
        dEntryThreadId: scope.threadId,
        headers: vocationalSkillHeaders(scope),
      }}
      ownerView={!scopeSignal.aborted}
      employeeName={employeeName ?? ''}
      copy={employeeSkillHostCopy}
      scopeSignal={scopeSignal}
      writes={writes}
      active
      backLabel="返回职业技能"
      onSkillChanged={refresh}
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

  function details() {
    if (!selection) return null;
    if (selection.official?.details.workflowSteps && !uninstalling) {
      return workflowDetails(selection.official);
    }
    if (selection.slug && !uninstalling)
      return skillDetails(selection, selection.slug);
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        size={uninstalling ? 'confirm' : 'default'}
        title={uninstalling ? `卸载“${selection.title}”？` : selection.title}
        onClose={() => {
          if (!pending) {
            setSelection(undefined);
            setUninstalling(false);
          }
        }}
        footer={
          skill && catalog?.canManage ? (
            <>
              {uncertain ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void submit(uncertain)}
                >
                  核对上次操作
                </Button>
              ) : skill.state === 'uninstalled' ? (
                installButton(skill)
              ) : uninstalling ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setUninstalling(false)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void submit(makeWrite(skill, 'uninstall'))}
                  >
                    {pending ? actionLabel : '确认卸载'}
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setUninstalling(true)}
                >
                  卸载
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        {uninstalling ? (
          <p>卸载会停用账号下所有员工的这项技能。</p>
        ) : (
          <>
            <p className={css.muted}>
              {selection.source}
              {selection.version ? ` · ${selection.version}` : ''}
            </p>
            <p>{selection.description}</p>
            {selection.workflow &&
              (workflowError ? (
                <>
                  <StatusNotice tone="danger">
                    {workflowError === 'changed'
                      ? '工作流程版本或权限已变化。'
                      : '暂时无法读取此版本。'}
                  </StatusNotice>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setWorkflowError(undefined);
                      if (workflowError === 'changed') {
                        setSelection(undefined);
                        setPublishedWorkflows(undefined);
                        refresh();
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
          </>
        )}
        {notice && <StatusNotice tone="danger">{notice}</StatusNotice>}
      </EmployeeVocationalDialog>
    );
  }

  function configureSkill(item: ShelfSkill) {
    setSkillEditing({
      mode: item.state === 'uninstalled' ? 'install' : 'employees',
      revision: item.revision,
      employeeIds: enabledEmployeesFor(item),
    });
  }

  function saveSkillEmployees(item: ShelfSkill) {
    if (!skillEditing || skillEditing.revision !== item.revision) return;
    const writes: VocationalSkillWrite[] = [];
    if (item.state === 'uninstalled') writes.push(makeWrite(item, 'install'));
    const current = enabledEmployeesFor(item);
    for (const employee of employees) {
      const enabled = skillEditing.employeeIds.includes(employee.id);
      if (enabled === current.includes(employee.id)) continue;
      writes.push(
        makeWrite(
          { ...item, revision: item.revision + writes.length },
          enabled ? 'enable' : 'disable',
          employee.id,
        ),
      );
    }
    void submit(writes);
  }

  function cancelEmployeeEditing() {
    setSkillEditing(undefined);
    setWorkflowContinuation(undefined);
  }

  function closeSkillDetails() {
    if (pending) return;
    cancelEmployeeEditing();
    setSelection(undefined);
  }

  function editingFooter(item: ShelfSkill, disabled: boolean) {
    if (!skillEditing) return;
    return (
      <>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={cancelEmployeeEditing}
        >
          取消
        </Button>
        <Button
          type="button"
          disabled={disabled || skillEditing.revision !== item.revision}
          onClick={() => saveSkillEmployees(item)}
        >
          {pending
            ? actionLabel
            : skillEditing.mode === 'employees'
              ? '保存'
              : skillEditing.employeeIds.length
                ? '安装并启用'
                : '仅安装'}
        </Button>
      </>
    );
  }

  function editingBody(
    item: ShelfSkill | undefined,
    disabled: boolean,
    workflow: boolean,
  ) {
    if (!skillEditing) return;
    const changed = skillEditing.revision !== item?.revision;
    return (
      <>
        <p>
          {skillEditing.mode === 'install'
            ? '账号只安装一份。可以稍后启用，也可以现在勾选员工。'
            : workflow
              ? '勾选可使用这项工作流程的员工。'
              : '勾选可使用这项技能的员工。'}
        </p>
        {changed && !uncertain && (
          <StatusNotice tone="danger">
            员工设置已变化，请返回详情后重新选择。
          </StatusNotice>
        )}
        <ul className={css.bindings}>
          {employees.map(({ id, name }) => {
            const checked = skillEditing.employeeIds.includes(id);
            return (
              <li key={id}>
                <Checkbox
                  label={
                    id === scope.employeeInstanceId
                      ? `${name}（当前员工）`
                      : name
                  }
                  checked={checked}
                  disabled={
                    disabled ||
                    changed ||
                    (!checked && hasUnsupportedResources(item))
                  }
                  onChange={(enabled) =>
                    setSkillEditing(
                      (previous) =>
                        previous && {
                          ...previous,
                          employeeIds: enabled
                            ? [...previous.employeeIds, id]
                            : previous.employeeIds.filter(
                                (employee) => employee !== id,
                              ),
                        },
                    )
                  }
                />
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  function checkPreviousWrite() {
    return (
      uncertain && (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void submit(uncertain)}
        >
          核对上次操作
        </Button>
      )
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
      if (
        skill &&
        !enabledEmployeesFor(skill).includes(scope.employeeInstanceId)
      ) {
        if (canManage) configureSkill(skill);
        return;
      }
      void bringIntoConversation(slug, `@${slug} `);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={
          skillEditing?.mode === 'install'
            ? `安装${item.title}`
            : skillEditing?.mode === 'employees'
              ? '启用到员工'
              : item.title
        }
        description={
          skillEditing
            ? item.title
            : ['通用技能', source, item.version].filter(Boolean).join(' · ')
        }
        size={skillEditing ? 'confirm' : 'default'}
        onClose={closeSkillDetails}
        footer={
          uncertain ? (
            checkPreviousWrite()
          ) : skillEditing ? (
            skill && editingFooter(skill, disabled || !canManage)
          ) : (
            <>
              {canManage && skill && (
                <>
                  {skill.state === 'installed' && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => setUninstalling(true)}
                    >
                      卸载
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => configureSkill(skill)}
                  >
                    {skill.state === 'installed' ? '启用到员工…' : '安装…'}
                  </Button>
                </>
              )}
              <Button
                type="button"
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
          )
        }
      >
        {skillEditing ? (
          editingBody(skill, disabled || !canManage, false)
        ) : (
          <>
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
                      type="button"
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
          </>
        )}
        {notice && <StatusNotice tone="danger">{notice}</StatusNotice>}
      </EmployeeVocationalDialog>
    );
  }

  function workflowDetails(item: OfficialSkillView) {
    // The catalog refresh is the source of truth after any install or binding write.
    const current = skill && 'tier' in skill ? skill : undefined;
    const canManage = !!current && catalog?.canManage;
    const disabled = busy || !canManage || !!uncertain;
    const enabled =
      current?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
    const continuation =
      workflowContinuation?.id === item.id ? workflowContinuation : undefined;
    function stage(example = '') {
      if (!current || disabled) return;
      if (current.state === 'uninstalled' || !enabled) {
        setWorkflowContinuation({ id: item.id, example });
        configureSkill(current);
        return;
      }
      void bringIntoConversation(current.name, `/${current.name} ${example}`);
    }
    return (
      <EmployeeVocationalDialog
        blocked={pending}
        returnFocus={returnFocus}
        title={
          skillEditing?.mode === 'install'
            ? `安装${item.title}`
            : skillEditing?.mode === 'employees'
              ? '启用到员工'
              : item.title
        }
        description={
          skillEditing
            ? item.title
            : `工作流程 · AllRice 官方 · ${item.version} · /${item.name}`
        }
        size={skillEditing ? 'confirm' : 'wide'}
        onClose={closeSkillDetails}
        footer={
          uncertain ? (
            checkPreviousWrite()
          ) : canManage && current ? (
            skillEditing ? (
              editingFooter(current, disabled)
            ) : (
              <>
                {current.state === 'installed' && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => setUninstalling(true)}
                  >
                    卸载
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => configureSkill(current)}
                >
                  {current.state === 'installed' ? '启用到员工…' : '安装…'}
                </Button>
                <Button
                  type="button"
                  disabled={disabled}
                  onClick={() => stage(continuation?.example)}
                >
                  {continuation
                    ? enabled
                      ? '填入草稿'
                      : '启用到当前员工…'
                    : '@ 带入'}
                </Button>
              </>
            )
          ) : undefined
        }
      >
        {skillEditing ? (
          editingBody(current, disabled, true)
        ) : (
          <>
            <p>{item.details.whatItDoes}</p>
            <h3>流程步骤</h3>
            <ol className={css.workflowSteps}>
              {item.details.workflowSteps?.map(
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
            <h3>示例任务</h3>
            <div className={css.workflowExamples}>
              {item.details.exampleTasks.map((task) => (
                <Button
                  key={task}
                  type="button"
                  variant="outline"
                  className={css.workflowExample}
                  disabled={disabled}
                  onClick={() => stage(task)}
                >
                  <span>{task}</span>
                  <IconChevronRightOutlineRegular size={14} />
                </Button>
              ))}
            </div>
            {continuation && (
              <StatusNotice>
                {enabled ? '已可以使用。' : '请先给当前员工启用这项工作流程。'}
                {continuation.example && `待填入：${continuation.example}`}
              </StatusNotice>
            )}
          </>
        )}
        {notice && <StatusNotice tone="danger">{notice}</StatusNotice>}
      </EmployeeVocationalDialog>
    );
  }
}
