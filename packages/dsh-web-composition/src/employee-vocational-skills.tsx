import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconPlusOutlineRegular,
  Modal,
  SegmentedTabs,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaRelease,
  VocationalSkillManageRequestSchema,
  type PersonalSkillItem,
} from '@allrice/contracts';
import {
  useEffect,
  useId,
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
  type EmployeeSkillWriteStore,
} from '../../../apps/web/app/chatflow/employee-skills-host';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  readVocationalCatalog,
  vocationalSkillHeaders,
  VocationalSkillRequestError,
  writeVocationalSkill,
  type VocationalCatalog,
  type VocationalSkillWrite,
} from './employee-vocational-skills-http';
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

export function bindEmployeeVocationalSkills(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const writes: EmployeeSkillWriteStore = new Map();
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
    const target = view?.root.target;
    const back = () => ctx.layout.selectPanel(null);
    const employees =
      workspace &&
      target &&
      workspace.organizationId === target.organizationId &&
      workspace.viewerId === target.personId &&
      workspace.workspaceId === target.workspaceId
        ? employeeChoices(workspace).flatMap(
            ({ instanceId, currentVersion }) =>
              instanceId
                ? [{ id: instanceId, name: currentVersion.manifest.name }]
                : [],
          )
        : [];
    const current = employees.find(
      ({ id }) => id === target?.employeeInstanceId,
    );
    if (!view || view.signal.aborted || !current)
      return (
        <VocationalPage back={back}>
          <p role="status" className={css.muted}>
            打开已有对话后，可查看本账号的职业技能。
          </p>
        </VocationalPage>
      );
    if (!viewKeys.has(view)) viewKeys.set(view, ++nextViewKey);
    return (
      <VocationalView
        key={viewKeys.get(view)}
        current={view}
        employees={employees}
        writes={writes}
        back={back}
        openPlugin={(moduleId, signal) =>
          ctx.allriceEmployeePluginCarrier.open(moduleId, undefined, signal)
        }
      />
    );
  }
  return ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: vocationalSkillsPanel }, Panel),
  );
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

type CardDetail = Readonly<{
  id: string;
  title: string;
  description: string;
  source: string;
  status?: '内置' | '已安装' | '未安装';
  version?: string | number | null;
  installationId?: string;
}>;

function VocationalView({
  current,
  employees,
  writes,
  back,
  openPlugin,
}: {
  current: EmployeeAccountActiveRoot;
  employees: readonly { id: string; name: string }[];
  writes: EmployeeSkillWriteStore;
  back(): void;
  openPlugin(moduleId: string, signal: AbortSignal): Promise<void>;
}) {
  const scope = current.root.target;
  const abort = useRef<AbortController | null>(null);
  const [section, setSection] = useState<Section>('skills');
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
  const [uninstalling, setUninstalling] = useState(false);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<VocationalSkillWrite>();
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
  }, [current.signal]);

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, current.signal]);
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
        setLoadFailed(true);
        setReadBusy(false);
      },
    );
    return () => read.abort();
  }, [scope, current.signal, revision]);

  const skill = catalog?.library.find(
    ({ id }) => id === selection?.installationId,
  );
  const busy = pending || readBusy;
  const installed =
    catalog?.library.filter((item) => item.state === 'installed') ?? [];
  const skillStatus = (item: PersonalSkillItem): '已安装' | '未安装' =>
    item.state === 'installed' ? '已安装' : '未安装';
  const selectedStatus = skill ? skillStatus(skill) : selection?.status;
  const actionLabel = pending ? '正在保存…' : '保存';
  const makeWrite = (
    item: PersonalSkillItem,
    operation: VocationalSkillWrite['operation'],
    instanceId?: string,
  ): VocationalSkillWrite =>
    VocationalSkillManageRequestSchema.parse({
      installationId: item.id,
      expectedRevision: item.revision,
      operation,
      workspaceId: scope.workspaceId,
      requestId: window.crypto.randomUUID(),
      ...(instanceId && { instanceId }),
    });
  async function submit(input: VocationalSkillWrite) {
    const owned = abort.current;
    if (
      !owned ||
      actionInFlight.current ||
      current.signal.aborted ||
      owned.signal.aborted
    )
      return;
    const signal = AbortSignal.any([owned.signal, current.signal]);
    actionInFlight.current = true;
    setPending(true);
    setNotice('');
    try {
      await writeVocationalSkill(scope, input, signal);
      if (signal.aborted) return;
      setUncertain(undefined);
      if (input.operation === 'uninstall') {
        setUninstalling(false);
        setSelection(undefined);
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
        setNotice('技能状态或权限已变化，正在刷新。');
        refresh();
      } else {
        setUncertain(input);
        setNotice('暂时无法确认保存结果。');
      }
    } finally {
      actionInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function toggle(
    item: PersonalSkillItem,
    employee: { id: string; name: string },
  ) {
    const checked = item.bindings.some(
      (binding) => binding.instanceId === employee.id && binding.enabled,
    );
    return (
      <Switch
        label={`${employee.name} · ${item.name}`}
        checked={checked}
        disabled={!catalog?.canManage || busy || !!uncertain}
        onChange={(next) =>
          void submit(makeWrite(item, next ? 'enable' : 'disable', employee.id))
        }
      />
    );
  }

  async function openBrandMedia() {
    const owned = abort.current;
    if (
      !owned ||
      actionInFlight.current ||
      current.signal.aborted ||
      owned.signal.aborted
    )
      return;
    const signal = AbortSignal.any([owned.signal, current.signal]);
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

  const tab = ([value, label]: (typeof sections)[number]) => ({
    value,
    label,
    id: id + value,
    panelId: id + 'panel',
  });
  const [first, ...others] = sections;
  const tabs: Parameters<typeof SegmentedTabs<Section>>[0]['items'] = [
    tab(first),
    ...others.map(tab),
  ];

  function installButton(item: PersonalSkillItem) {
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || !!uncertain}
        onClick={() => void submit(makeWrite(item, 'install'))}
      >
        安装
      </Button>
    );
  }

  const cards = (items: readonly CardDetail[]) => (
    <div className={css.grid}>
      {items.map((item) => {
        const candidate = catalog?.library.find(
          ({ id }) => id === item.installationId,
        );
        return (
          <article className={css.card} key={item.id}>
            <div className={css.cardHeader}>
              <Button
                type="button"
                size="sm"
                className={css.cardTitle}
                onClick={() => setSelection(item)}
              >
                {item.title}
              </Button>
              {item.status && <span className={css.badge}>{item.status}</span>}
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

  function tabContent() {
    if (section === 'solutions')
      return <p className={css.empty}>行业解决方案将随 4.2 行业包开放。</p>;
    if (!catalog)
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
    if (section === 'skills') {
      const items: CardDetail[] = [
        ...catalog.platform.map((item) => ({
          id: 'platform:' + item.id,
          title: item.displayName,
          description: item.description,
          source: '平台技能',
          status: '内置' as const,
          version: item.version,
        })),
        ...catalog.library.map((item) => ({
          id: item.id,
          title: item.name,
          description: item.description,
          source:
            item.source.kind === 'github'
              ? '自行添加 · GitHub'
              : '自行添加 · 文件',
          version: item.version,
          installationId: item.id,
          status: skillStatus(item),
        })),
      ];
      return items.length ? (
        cards(items)
      ) : (
        <p className={css.empty}>暂无可用技能。</p>
      );
    }
    if (section === 'workflows') {
      return catalog.workflows.length ? (
        cards(
          catalog.workflows.map((item) => ({
            id: item.id,
            title: item.name,
            description: item.description,
            version: item.version,
            source: '已发布',
          })),
        )
      ) : (
        <p className={css.empty}>当前员工暂无已发布的工作流程。</p>
      );
    }
    if (section === 'plugins') {
      const brand = catalog.modules.find(
        ({ release }) => release.moduleId === brandMediaRelease.moduleId,
      );
      return brand ? (
        <div className={css.grid}>
          <article className={css.card}>
            <h2>品牌自媒体</h2>
            <p>集中管理品牌内容的选题、稿件和发布排期。</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void openBrandMedia()}
            >
              打开
            </Button>
          </article>
        </div>
      ) : (
        <p className={css.empty}>当前员工暂无已启用的应用插件。</p>
      );
    }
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
                  {installed.map((item) => (
                    <li key={item.id}>
                      <span>{item.name}</span>
                      {toggle(item, employee)}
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

  return (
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
      ownerView={!current.signal.aborted}
      employeeName={employeeName ?? ''}
      copy={employeeSkillHostCopy}
      scopeSignal={current.signal}
      writes={writes}
      active
      backLabel="返回职业技能"
      onSkillChanged={refresh}
    >
      {(host) => (
        <>
          <VocationalPage
            back={back}
            action={
              section === 'skills' &&
              catalog?.canManage && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  icon={<IconPlusOutlineRegular />}
                  disabled={!host.addSkill || busy || !!uncertain}
                  onClick={host.addSkill}
                >
                  添加技能
                </Button>
              )
            }
          >
            <SegmentedTabs
              items={tabs}
              value={section}
              onChange={setSection}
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
          {host.layer && <EmployeeSkillLayerDialog layer={host.layer} />}
          {selection && !host.layer && (
            <Modal
              open
              closeLabel="关闭"
              title={
                uninstalling ? `卸载“${selection.title}”？` : selection.title
              }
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
                          onClick={() =>
                            void submit(makeWrite(skill, 'uninstall'))
                          }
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
                    {selectedStatus && `${selectedStatus} · `}
                    {selection.source}
                    {selection.version ? ` · ${selection.version}` : ''}
                  </p>
                  <p>{selection.description}</p>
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
          )}
        </>
      )}
    </EmployeeSkillsHost>
  );
}
