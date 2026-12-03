import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import {
  Button,
  Checkbox,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconPlusOutlineRegular,
  Modal,
  SegmentedTabs,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaRelease,
  type OfficialSkillView,
  type PersonalSkillItem,
} from '@allrice/contracts';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { employeeChoices } from '../../../apps/web/app/chatflow/employee-instances';
import { employeeSkillHostCopy } from '../../../apps/web/app/chatflow/employee-skill-host-copy';
import {
  EmployeeSkillLayerDialog,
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
import { readEmployeePluginDirectory } from './employee-plugin-carrier-http';
import type { TeamTaskPluginChange } from '@allrice/contracts/team-task-plugin';
import { EmployeeTeamTaskPlugin } from './employee-team-task-plugin';
import { bindEmployeeAuthoredSkillCard } from './employee-authored-skill-card';
import css from './employee-vocational-skills.module.css';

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
type CapabilitySection = 'workflows' | 'plugins';
type PublishedWorkflows = Awaited<ReturnType<typeof readVocationalWorkflows>>;

export function bindEmployeeVocationalSkills(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const writes: EmployeeSkillWriteStore = new Map();
  const pendingTeamChanges = new Map<string, TeamTaskPluginChange>();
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
                ? [{ id: instanceId, name: currentVersion.manifest.name }]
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
        writes={writes}
        pendingTeamChanges={pendingTeamChanges}
        back={back}
        openPlugin={async (moduleId, signal) => {
          const carrier = ctx.get('allriceEmployeePluginCarrier');
          if (!carrier) throw new Error('Employee plugin carrier unavailable');
          await carrier.open(moduleId, undefined, signal);
        }}
        createSkillDraft={
          owned
            ? () =>
                writeDraft(
                  '请帮我做一个技能。它要完成的工作是：\n我会提供：\n我希望得到：',
                )
            : undefined
        }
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
                  (!prompt || writeDraft(prompt))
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
  return () => {
    card();
    main();
  };
}

function VocationalPage({
  back,
  action,
  children,
}: {
  back(): void;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={css.page}
      aria-label="职业技能"
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          (event.target instanceof Element &&
            event.target.closest('[role="dialog"]'))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
    >
      <div className={css.inner}>
        <div className={css.back}>
          <Button
            size="sm"
            type="button"
            icon={<IconChevronLeftOutlineRegular />}
            onClick={back}
          >
            返回聊天
          </Button>
        </div>
        <header className={css.header}>
          <div>
            <h1>职业技能</h1>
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
  state?: ShelfSkill['state'];
  category?: string;
  version?: string | number | null;
  installationId?: string;
  builtinName?: string;
  official?: OfficialSkillView;
  workflow?: VocationalWorkflowRef;
  examples?: string[];
}>;

function tabLabel(label: string, count: number | undefined) {
  return count === undefined ? (
    label
  ) : (
    <span className={css.tabLabel}>
      {label}{' '}
      <Tag tone="neutral" className={css.tabCount}>
        {count}
      </Tag>
    </span>
  );
}

function VocationalView({
  scope,
  scopeSignal,
  employees,
  writes,
  pendingTeamChanges,
  back,
  openPlugin,
  createSkillDraft,
  useNativeSkill,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  employees: readonly { id: string; name: string }[];
  writes: EmployeeSkillWriteStore;
  pendingTeamChanges: Map<string, TeamTaskPluginChange>;
  back(): void;
  openPlugin(moduleId: string, signal: AbortSignal): Promise<void>;
  createSkillDraft?: () => boolean;
  useNativeSkill?: (
    name: string,
    signal: AbortSignal,
    prompt?: string,
  ) => Promise<boolean>;
}) {
  const abort = useRef<AbortController | null>(null);
  const [section, setSection] = useState<Section>('skills');
  const [skillFilter, setSkillFilter] = useState<SkillFilter>('all');
  const [publishedWorkflows, setPublishedWorkflows] =
    useState<PublishedWorkflows | null>();
  const [brandAvailable, setBrandAvailable] = useState<boolean | null>();
  const [workflowRead, setWorkflowRead] = useState(0);
  const [pluginRead, setPluginRead] = useState(0);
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
  const [builtinAvailability, setBuiltinAvailability] = useState<
    'available' | 'unavailable'
  >();
  const [uninstalling, setUninstalling] = useState(false);
  const [workflowEditing, setWorkflowEditing] = useState<{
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
  const [expanded, setExpanded] = useState<string>();
  const actionInFlight = useRef(false);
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
        setWorkflowEditing(undefined);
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

  useEffect(() => {
    if (!scope.threadId) return;
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    void readEmployeePluginDirectory(
      { ...scope, threadId: scope.threadId },
      signal,
    ).then(
      (modules) => {
        if (!signal.aborted)
          setBrandAvailable(
            modules?.some(
              ({ release }) => release.moduleId === brandMediaRelease.moduleId,
            ) ?? null,
          );
      },
      () => {
        if (!signal.aborted) setBrandAvailable(null);
      },
    );
    return () => read.abort();
  }, [scope, scopeSignal, revision, pluginRead]);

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

  const builtinName = selection?.builtinName;
  const officialBuiltinAvailable =
    !selection?.official ||
    catalog?.official
      .find(({ id }) => id === selection.official?.id)
      ?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
  useEffect(() => {
    if (!builtinName || !useNativeSkill || !officialBuiltinAvailable) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, scopeSignal]);
    void useNativeSkill(builtinName, signal).then(
      (available) => {
        if (!signal.aborted)
          setBuiltinAvailability(available ? 'available' : 'unavailable');
      },
      () => {
        if (!signal.aborted) setBuiltinAvailability('unavailable');
      },
    );
    return () => controller.abort();
  }, [builtinName, officialBuiltinAvailable, scopeSignal, useNativeSkill]);

  const manageable = catalog
    ? [
        ...catalog.official.filter(({ state }) => state !== 'builtin'),
        ...catalog.library,
      ]
    : [];
  const skill = manageable.find(({ id }) => id === selection?.installationId);
  const busy = pending || readBusy;
  const installed = manageable.filter((item) => item.state === 'installed');
  const selectedSkillState = skill?.state ?? selection?.state;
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
      setWorkflowEditing(undefined);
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
        setWorkflowEditing(undefined);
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
    const checked =
      'tier' in item
        ? item.enabledEmployeeIds.includes(employee.id)
        : item.bindings.some(
            (binding) => binding.instanceId === employee.id && binding.enabled,
          );
    const disabled = !catalog?.canManage || busy || !!uncertain;
    if (
      'resourceCount' in item &&
      item.resourceCount &&
      item.source.kind !== 'employee_authored'
    )
      return (
        <span className={css.catalogActions}>
          <span className={css.muted}>未生效 · 含资源文件</span>
          {checked && (
            <Button
              type="button"
              size="sm"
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
        onChange={(next) =>
          void submit(makeWrite(item, next ? 'enable' : 'disable', employee.id))
        }
      />
    );
  }

  async function bringIntoConversation(name: string, example = '') {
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
      if (
        !(await useNativeSkill(name, signal, `/${name} ${example}`)) &&
        !signal.aborted
      )
        setNotice('此技能暂时无法带入当前对话，原输入已保留。');
    } catch {
      if (!signal.aborted) setNotice('暂时无法确认此技能可用，请重试。');
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  async function openBrandMedia() {
    const owned = abort.current;
    if (
      !owned ||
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
      await openPlugin(brandMediaRelease.moduleId, signal);
    } catch {
      if (!signal.aborted) {
        setNotice('暂时无法打开品牌自媒体，请核对当前员工的权限。');
        refresh();
      }
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  const personalSkills: CardDetail[] = (catalog?.library ?? []).map((item) => ({
    id: item.id,
    title: item.card?.title ?? item.name,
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
      description: item.description,
      source: '平台技能',
      state: 'builtin' as const,
      builtinName: item.name,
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
    plugins:
      scope.threadId && brandAvailable == null
        ? undefined
        : 1 + Number(brandAvailable === true),
    solutions: 0,
    employees: employees.length,
  };
  const tab = ([value, label]: (typeof sections)[number]) => ({
    value,
    label: tabLabel(label, counts[value]),
    id: id + value,
    panelId: id + 'panel',
  });
  const [first, ...others] = sections;
  const tabs: Parameters<typeof SegmentedTabs<Section>>[0]['items'] = [
    tab(first),
    ...others.map(tab),
  ];

  function installButton(item: ShelfSkill) {
    const workflow = 'tier' in item && item.details.workflowSteps;
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || !!uncertain}
        onClick={() => {
          if (workflow) {
            setSelection(officialCard(item));
            configureWorkflow(item);
          } else void submit(makeWrite(item, 'install'));
        }}
      >
        {workflow ? '安装…' : '安装'}
      </Button>
    );
  }

  const cards = (items: readonly CardDetail[]) => (
    <div className={css.grid}>
      {items.map((item) => {
        const candidate = manageable.find(
          ({ id }) => id === item.installationId,
        );
        return (
          <article className={css.card} key={item.id}>
            <div className={css.cardHeader}>
              <Button
                type="button"
                size="sm"
                className={css.cardTitle}
                onClick={() => {
                  setWorkflowBody(undefined);
                  setWorkflowError(undefined);
                  setBuiltinAvailability(undefined);
                  setSelection(item);
                }}
              >
                {item.title}
              </Button>
              {item.state && (
                <span className={css.badge}>
                  {skillStateLabels[item.state]}
                </span>
              )}
            </div>
            {item.description && <p>{item.description}</p>}
            <div className={css.meta}>
              {item.source}
              {item.version ? ` · ${item.version}` : ''}
            </div>
            {candidate?.state === 'uninstalled' &&
              catalog?.canManage &&
              installButton(candidate)}
          </article>
        );
      })}
    </div>
  );

  const pluginGrid = (brandMedia?: ReactNode) => (
    <div className={css.grid}>
      {brandMedia}
      <EmployeeTeamTaskPlugin
        scope={scope}
        scopeSignal={scopeSignal}
        employees={employees}
        pendingChanges={pendingTeamChanges}
        back={back}
      />
    </div>
  );

  function officialCards(tab: 'skills' | 'workflows'): CardDetail[] {
    return (catalog?.official ?? [])
      .filter(
        // r1-exempt(own-text): 工作流程是仓库官方技能目录定义的固定分类。
        ({ category }) => (category === '工作流程') === (tab === 'workflows'),
      )
      .map(officialCard);
  }

  function officialCard(item: OfficialSkillView): CardDetail {
    return {
      id: 'official:' + item.id,
      title: item.title,
      description: item.shortDescription,
      source: item.tier === 'preinstalled' ? '官方预装' : '官方技能',
      state: item.state,
      category: item.category,
      ...(item.state === 'builtin'
        ? { builtinName: item.name }
        : { installationId: item.id }),
      version: item.version,
      official: item,
    };
  }

  function reloadCapability(section: CapabilitySection) {
    if (section === 'workflows') {
      setPublishedWorkflows(undefined);
      setWorkflowRead((read) => read + 1);
    } else {
      setBrandAvailable(undefined);
      setPluginRead((read) => read + 1);
    }
  }

  function capabilityFeedback(expected: CapabilitySection) {
    const result =
      expected === 'workflows' ? publishedWorkflows : brandAvailable;
    if (result === undefined)
      return (
        <p role="status" className={css.empty}>
          {expected === 'workflows' ? '正在读取已发布的工作流程…' : '正在读取…'}
        </p>
      );
    if (result === null)
      return (
        <div className={css.empty}>
          <p role="alert">
            {expected === 'workflows'
              ? '暂时无法读取已发布的工作流程。'
              : '暂时无法读取这一页。'}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              reloadCapability(expected);
            }}
          >
            重试
          </Button>
        </div>
      );
  }

  function catalogFeedback() {
    return loadFailed ? (
      <div className={css.empty}>
        <p role="alert">暂时无法读取职业技能。</p>
        <Button type="button" size="sm" variant="outline" onClick={refresh}>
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
      const publishedFeedback = scope.threadId
        ? capabilityFeedback('workflows')
        : undefined;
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
    if (section === 'plugins') {
      if (!scope.threadId) return pluginGrid();
      const feedback = capabilityFeedback('plugins');
      if (feedback) return pluginGrid(feedback);
      return pluginGrid(
        brandAvailable ? (
          <article className={css.card}>
            <h2>品牌自媒体</h2>
            <p>集中管理品牌内容的选题、稿件和发布排期。</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void openBrandMedia()}
            >
              打开
            </Button>
          </article>
        ) : undefined,
      );
    }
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
      const filtersId = id + '-skills';
      const makeFilter = (
        value: SkillFilter,
        label: string,
        items: readonly CardDetail[],
      ) => ({
        value,
        label: tabLabel(label, items.length),
        id: `${filtersId}-${encodeURIComponent(value)}`,
        panelId: `${filtersId}-panel`,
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
        <>
          <SegmentedTabs
            items={filterTabs}
            label="通用技能筛选"
            value={activeFilter.value}
            onChange={setSkillFilter}
            className={css.skillFilters}
          />
          <div
            role="tabpanel"
            id={activeFilter.panelId}
            aria-labelledby={activeFilter.id}
          >
            {activeFilter.items.length ? (
              cards(activeFilter.items)
            ) : (
              <p className={css.empty}>
                {activeFilter.value === 'mine'
                  ? '还没有添加的技能。'
                  : '暂无可用技能。'}
              </p>
            )}
          </div>
        </>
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
    return (
      <div className={css.people}>
        {employees.map((employee) => (
          <section className={css.person} key={employee.id}>
            <Button
              type="button"
              aria-expanded={expanded === employee.id}
              onClick={() =>
                setExpanded(expanded === employee.id ? undefined : employee.id)
              }
            >
              {employee.name}
            </Button>
            {expanded === employee.id &&
              (installed.length ? (
                <ul className={css.bindings}>
                  {employeeSkillRows.map(({ item, label }) => (
                    <li key={item.id}>
                      <span>{label}</span>
                      {toggle(item, employee, label)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={css.muted}>账号暂无已安装的个人技能。</p>
              ))}
          </section>
        ))}
      </div>
    );
  }

  const contents = (host?: EmployeeSkillsHostView) => (
    <>
      <VocationalPage
        back={back}
        action={
          section === 'skills' &&
          catalog?.canManage && (
            <Button
              type="button"
              variant="primary"
              icon={<IconPlusOutlineRegular size={16} />}
              aria-haspopup="dialog"
              disabled={
                !host?.layer && (!host?.addSkill || busy || !!uncertain)
              }
              onClick={() => {
                setNotice('');
                host?.addSkill?.();
              }}
            >
              添加技能
            </Button>
          )
        }
      >
        {!scope.threadId && (
          <p className={css.muted}>打开员工对话后可管理技能。</p>
        )}
        {host?.retryAddSkill && section === 'skills' && (
          <p className={css.notice} role="alert">
            技能添加表单暂时不可用。{' '}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={host.retryAddSkill}
            >
              重试添加表单
            </Button>
          </p>
        )}
        <SegmentedTabs
          items={tabs}
          value={section}
          onChange={(next) => {
            if (next === section) return;
            if (next === 'workflows' && publishedWorkflows !== undefined)
              setWorkflowRead((read) => read + 1);
            if (next === 'plugins' && brandAvailable !== undefined)
              setPluginRead((read) => read + 1);
            setSection(next);
          }}
          label="职业技能类型"
          className={css.tabs}
        />
        {notice && !selection && (
          <p role="alert" className={css.notice}>
            {notice}
          </p>
        )}
        {uncertain && !selection && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void submit(uncertain)}
          >
            核对上次操作
          </Button>
        )}
        <div
          role="tabpanel"
          id={id + 'panel'}
          aria-labelledby={id + section}
          className={css.body}
        >
          {tabContent()}
        </div>
      </VocationalPage>
      {host?.layer && <EmployeeSkillLayerDialog layer={host.layer} />}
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
    return (
      <Modal
        open
        closeLabel="关闭"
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
                  size="sm"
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
                    variant="primary"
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
          ) : selection.builtinName &&
            catalog?.canManage &&
            officialBuiltinAvailable &&
            builtinAvailability === 'available' ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (selection.builtinName)
                  void bringIntoConversation(selection.builtinName);
              }}
            >
              带入对话
            </Button>
          ) : undefined
        }
      >
        {uninstalling ? (
          <p>卸载会停用账号下所有员工的这项技能。</p>
        ) : (
          <>
            <p className={css.muted}>
              {selectedSkillState &&
                `${skillStateLabels[selectedSkillState]} · `}
              {selection.source}
              {selection.version ? ` · ${selection.version}` : ''}
            </p>
            <p>{selection.description}</p>
            {!!selection.examples?.length && (
              <>
                <h3>示例任务</h3>
                <ul>
                  {selection.examples.map((example, index) => (
                    <li key={index}>{example}</li>
                  ))}
                </ul>
              </>
            )}
            {selection.official && (
              <>
                <h3>怎么操作</h3>
                <ol>
                  {selection.official.details.howToUse.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <h3>示例任务</h3>
                <ul>
                  {selection.official.details.exampleTasks.map((task) => (
                    <li key={task}>{task}</li>
                  ))}
                </ul>
              </>
            )}
            {selection.builtinName && scope.threadId && (
              <p role="status" className={css.muted}>
                {officialBuiltinAvailable && builtinAvailability === 'available'
                  ? '当前对话可用。'
                  : !officialBuiltinAvailable ||
                      builtinAvailability === 'unavailable'
                    ? '当前对话暂不可直接使用此技能。'
                    : '正在确认当前对话可用性…'}
              </p>
            )}
            {selection.workflow &&
              (workflowError ? (
                <>
                  <p role="alert" className={css.notice}>
                    {workflowError === 'changed'
                      ? '工作流程版本或权限已变化。'
                      : '暂时无法读取此版本。'}
                  </p>
                  <Button
                    type="button"
                    size="sm"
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
            {skill &&
              'resourceCount' in skill &&
              !!skill.resourceCount &&
              skill.source.kind !== 'employee_authored' && (
                <p>此技能包含资源文件，当前工作台无法使用。</p>
              )}
            {skill?.state === 'installed' && (
              <ul className={css.bindings}>
                {employees.map((employee) => (
                  <li key={employee.id}>
                    <span>{employee.name}</span>
                    {toggle(skill, employee)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {notice && (
          <p role="alert" className={css.notice}>
            {notice}
          </p>
        )}
      </Modal>
    );
  }

  function configureWorkflow(item: OfficialSkillView) {
    setWorkflowEditing({
      mode: item.state === 'uninstalled' ? 'install' : 'employees',
      revision: item.revision,
      employeeIds: item.enabledEmployeeIds,
    });
  }

  function saveWorkflowEmployees(item: OfficialSkillView) {
    if (!workflowEditing || workflowEditing.revision !== item.revision) return;
    const writes: VocationalSkillWrite[] = [];
    if (item.state === 'uninstalled') writes.push(makeWrite(item, 'install'));
    for (const employee of employees) {
      const enabled = workflowEditing.employeeIds.includes(employee.id);
      if (enabled === item.enabledEmployeeIds.includes(employee.id)) continue;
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

  function workflowDetails(item: OfficialSkillView) {
    // The catalog refresh is the source of truth after any install or binding write.
    const current = skill && 'tier' in skill ? skill : undefined;
    const canManage = !!current && catalog?.canManage;
    const disabled = busy || !canManage || !!uncertain;
    const editingChanged =
      !!workflowEditing && workflowEditing.revision !== current?.revision;
    const enabled =
      current?.enabledEmployeeIds.includes(scope.employeeInstanceId) === true;
    const continuation =
      workflowContinuation?.id === item.id ? workflowContinuation : undefined;
    function stage(example = '') {
      if (!current || disabled) return;
      if (current.state === 'uninstalled' || !enabled) {
        setWorkflowContinuation({ id: item.id, example });
        configureWorkflow(current);
        return;
      }
      void bringIntoConversation(current.name, example);
    }
    return (
      <Modal
        open
        closeLabel="关闭"
        title={
          workflowEditing?.mode === 'install'
            ? `安装${item.title}`
            : workflowEditing?.mode === 'employees'
              ? '启用到员工'
              : item.title
        }
        description={
          workflowEditing
            ? item.title
            : `工作流程 · AllRice 官方 · ${item.version} · /${item.name}`
        }
        className={css.workflowDialog}
        contentClassName={css.workflowDialogContent}
        onClose={() => {
          if (pending) return;
          setWorkflowEditing(undefined);
          setWorkflowContinuation(undefined);
          setSelection(undefined);
        }}
        footer={
          uncertain ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void submit(uncertain)}
            >
              核对上次操作
            </Button>
          ) : canManage && current ? (
            workflowEditing ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setWorkflowEditing(undefined);
                    setWorkflowContinuation(undefined);
                  }}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={disabled || editingChanged}
                  onClick={() => saveWorkflowEmployees(current)}
                >
                  {pending
                    ? actionLabel
                    : workflowEditing.mode === 'employees'
                      ? '保存'
                      : workflowEditing.employeeIds.length
                        ? '安装并启用'
                        : '仅安装'}
                </Button>
              </>
            ) : (
              <>
                {current.state === 'installed' && (
                  <Button
                    type="button"
                    variant="ghost"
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
                  onClick={() => configureWorkflow(current)}
                >
                  {current.state === 'installed' ? '启用到员工…' : '安装…'}
                </Button>
                <Button
                  type="button"
                  variant="primary"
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
        {workflowEditing ? (
          <>
            <p>
              {workflowEditing.mode === 'install'
                ? '账号只安装一份。可以稍后启用，也可以现在勾选员工。'
                : '勾选可使用这项工作流程的员工。'}
            </p>
            {editingChanged && !uncertain && (
              <p role="alert" className={css.notice}>
                员工设置已变化，请返回详情后重新选择。
              </p>
            )}
            <ul className={css.bindings}>
              {employees.map(({ id, name }) => (
                <li key={id}>
                  <Checkbox
                    label={
                      id === scope.employeeInstanceId
                        ? `${name}（当前员工）`
                        : name
                    }
                    checked={workflowEditing.employeeIds.includes(id)}
                    disabled={disabled || editingChanged}
                    onChange={(enabled) =>
                      setWorkflowEditing(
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
              ))}
            </ul>
          </>
        ) : (
          <>
            <p>{item.details.whatItDoes}</p>
            <ol className={css.workflowSteps}>
              {item.details.workflowSteps?.map(
                ({ text, confirmation }, index) => (
                  <li key={text}>
                    <span aria-hidden="true">
                      <Tag tone="neutral">{index + 1}</Tag>
                    </span>
                    <span>
                      {text}
                      {confirmation && (
                        <Tag
                          className={css.workflowConfirmation}
                          tone={
                            confirmation === 'required' ? 'warning' : 'quiet'
                          }
                        >
                          {confirmation === 'required'
                            ? '需要你确认'
                            : '有疑问时需确认'}
                        </Tag>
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
              <p role="status" className={css.workflowContinuation}>
                {enabled ? '已可以使用。' : '请先给当前员工启用这项工作流程。'}
                {continuation.example && `待填入：${continuation.example}`}
              </p>
            )}
          </>
        )}
        {notice && (
          <p role="alert" className={css.notice}>
            {notice}
          </p>
        )}
      </Modal>
    );
  }
}
