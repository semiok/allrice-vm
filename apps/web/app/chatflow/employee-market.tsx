'use client';

import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import {
  EmployeeMarketCatalogSchema,
  EmployeeMarketHireReplySchema,
  EmployeeMarketReceiptSchema,
  UuidSchema,
  type EmployeeMarketCatalog,
  type EmployeeMarketSelection,
} from '@allrice/contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  StatusNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useWorkbenchQuery,
  type WorkbenchQueryScope,
  type WorkbenchRead,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  beginEmployeePageWrite,
  recordEmployeePageWrite,
} from '../../lib/d-entry/page-write-safety';
import { readJson } from './chatflow-utils';
import { EmployeeAvatar } from './employee-avatar';
import type { EmployeeSidebarManagement } from './4.0/employee-sidebar-management';
import { VocationalCatalogSkeleton } from '../../../../packages/dsh-web-composition/src/employee-vocational-industry';
import catalogCss from '../../../../packages/dsh-web-composition/src/employee-vocational-catalog.module.css';
import css from './employee-market.module.css';

type Team = EmployeeMarketCatalog['teams'][number];
type Role = Team['roles'][number];
type Skill = Role['skills'][number];
type View = 'team' | 'role';
type Details = { teamId: string; roleId?: string; fromTeam?: boolean };
const circles = ['①', '②', '③', '④', '⑤'];

type MarketReadResult =
  | { catalog: EmployeeMarketCatalog; error?: never }
  | { catalog?: never; error: string };

function readMarketJson<T>(
  reply: Response,
  management: EmployeeSidebarManagement,
  read = false,
) {
  const { onAuthenticationRequired, acceptSessionChangeReply } = management;
  return readJson<T>(reply, {
    read,
    onAuthenticationRequired:
      onAuthenticationRequired ??
      (acceptSessionChangeReply && (() => acceptSessionChangeReply(reply))),
  });
}

export function employeeMarketCatalogRead(
  workspaceId: string,
  management: EmployeeSidebarManagement,
): WorkbenchRead<MarketReadResult> {
  const { headers, scopeId, lifetime } = management;
  return {
    resource: 'catalog',
    params: [scopeId],
    staleTime: 30_000,
    gcTime: Infinity,
    async read(caller) {
      const signal = lifetime ? AbortSignal.any([caller, lifetime]) : caller;
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (scopeId !== management.scopeId)
          throw new DOMException(
            'Employee market carrier replaced',
            'AbortError',
          );
      };
      assertCurrent();
      const query = new URLSearchParams({ workspaceId });
      const reply = await fetch('/api/v1/employee-market?' + query, {
        headers,
        signal,
        cache: 'no-store',
      });
      assertCurrent();
      try {
        const catalog = EmployeeMarketCatalogSchema.parse(
          await readMarketJson(reply, management, true),
        );
        assertCurrent();
        return { catalog };
      } catch (error) {
        assertCurrent();
        if ([401, 403, 404].includes(reply.status))
          return {
            error:
              error instanceof Error ? error.message : '暂时无法读取员工市场。',
          };
        throw error;
      }
    },
  };
}

function hiddenMarketRequests(
  prefix: string,
  teams: readonly Team[],
  receiptStorage: () => Pick<Storage, 'length' | 'key' | 'getItem'>,
  receiptIds: ReadonlyMap<string, string>,
) {
  const visible = new Set(
    teams.flatMap((team) => [
      prefix + 'team/' + team.id,
      ...team.roles.map((role) => prefix + 'role/' + role.id),
    ]),
  );
  const requests = new Map(receiptIds);
  try {
    const storage = receiptStorage();
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix) || requests.has(key)) continue;
      const id = UuidSchema.safeParse(storage.getItem(key));
      if (id.success) requests.set(key, id.data);
    }
  } catch {
    /* Storage can be unavailable. */
  }
  return [...requests]
    .filter(([key]) => key.startsWith(prefix) && !visible.has(key))
    .map(([key, id]) => ({ key, id }));
}

function Skills({ skills }: { skills: readonly Skill[] }) {
  return (
    <span className={css.tags}>
      {skills.map((skill) => (
        <span className={css.tag} key={skill.id}>
          {skill.title}
        </span>
      ))}
    </span>
  );
}

function Hired({ count, unit }: { count: number; unit: '队' | '位' }) {
  return count ? (
    <Badge tone="success">
      已招 {count} {unit}
    </Badge>
  ) : null;
}

function TeamCard({
  team,
  onOpen,
}: {
  team: Team;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const title = useId();
  const skills = [
    ...new Map(
      team.roles
        .flatMap((role) => role.skills.slice(0, 2))
        .map((skill) => [skill.id, skill]),
    ).values(),
  ];
  return (
    <Button
      variant="ghost"
      size="inline"
      type="button"
      className={css.card}
      aria-labelledby={title}
      onClick={(event) => onOpen(event as MouseEvent<HTMLButtonElement>)}
    >
      <span className={css.cardBody}>
        <span className={css.cardHead}>
          <span className={css.titleLine}>
            <span className={css.cardTitle} id={title}>
              {team.name}
            </span>
            <span className={css.staffing}>{team.roles.length} 人编制</span>
            <Hired count={team.hired} unit="队" />
          </span>
          <IconChevronRightOutlineRegular size={16} />
        </span>
        <span className={css.tagline}>{team.tagline}</span>
        <span className={css.relay}>
          <strong>协作方式</strong>
          {team.relay}
        </span>
        <span className={css.members}>
          {team.roles.map((role, index) => (
            <span className={css.memberLane} key={role.id}>
              {index > 0 && (
                <span className={css.arrow} aria-hidden="true">
                  →
                </span>
              )}
              <span className={css.member}>
                <EmployeeAvatar accentColor={role.accentColor} size={18} />
                <strong>{role.name}</strong>
                <span>· {role.badge}</span>
              </span>
            </span>
          ))}
        </span>
        <Skills skills={skills} />
      </span>
    </Button>
  );
}

function RoleCard({
  team,
  role,
  onOpen,
  compact = false,
}: {
  team: Team;
  role: Role;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
  compact?: boolean;
}) {
  const title = useId();
  return (
    <Button
      variant="ghost"
      size="inline"
      type="button"
      className={`${css.card} ${compact ? css.configCard : css.roleCard}`}
      aria-labelledby={title}
      onClick={(event) => onOpen(event as MouseEvent<HTMLButtonElement>)}
    >
      <span className={css.cardBody}>
        <span className={css.cardHead}>
          <span className={css.roleTitle}>
            <EmployeeAvatar accentColor={role.accentColor} size={32} />
            <span>
              <span className={css.titleLine}>
                <span className={css.cardTitle} id={title}>
                  {role.name}
                </span>
                {!compact && <Hired count={role.hired} unit="位" />}
              </span>
              <span className={css.roleSub}>
                {compact ? role.badge : team.name + ' · ' + role.badge}
              </span>
            </span>
          </span>
          <IconChevronRightOutlineRegular size={16} />
        </span>
        <span className={css.mission}>{role.mission}</span>
        {compact && (
          <span className={css.compactSteps} aria-label="工作流程">
            {role.workflow.map((step, index) => (
              <span key={step}>
                <span aria-hidden="true">{circles[index]}</span> {step}
              </span>
            ))}
          </span>
        )}
        <Skills skills={role.skills} />
      </span>
    </Button>
  );
}

function Workflows({
  steps,
}: {
  steps: readonly { title?: string; description: string }[];
}) {
  return (
    <ol className={css.steps} role="list">
      {steps.map(({ title, description }, index) => (
        <li key={description}>
          <span className={css.circle} aria-hidden="true">
            {circles[index]}
          </span>
          <span>
            {title && <strong>{title}</strong>}
            {description}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function EmployeeMarket({
  workspaceId,
  organizationId,
  viewerId,
  catalogQuery,
  materialsScienceEnabled,
  writable,
  management,
  onCreateEmployee,
  onBack,
}: {
  workspaceId: string;
  organizationId: string;
  viewerId: string;
  catalogQuery: WorkbenchQueryScope;
  materialsScienceEnabled?: boolean;
  writable?: boolean;
  management: EmployeeSidebarManagement;
  onCreateEmployee?(): void;
  onBack(): void;
}) {
  const { headers, lifetime } = management;
  const receiptStorage = () =>
    management.marketReceiptStorage ?? sessionStorage;
  const read = employeeMarketCatalogRead(workspaceId, management);
  const catalogRead = useWorkbenchQuery(read, undefined, catalogQuery);
  const catalog = catalogRead.data?.catalog;
  const error =
    catalogRead.data?.error ??
    (catalogRead.error instanceof Error ? catalogRead.error.message : '');
  const refresh = () =>
    void catalogQuery
      .revalidate(read.resource, ...(read.params ?? []))
      .catch(() => {});
  const [view, setView] = useState<View>('team');
  const [category, setCategory] = useState('all');
  const [details, setDetails] = useState<Details>();
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const [writeError, setWriteError] = useState('');
  const [receiptCheckError, setReceiptCheckError] = useState('');
  const [addedWarnings, setAddedWarnings] = useState<Skill[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const lifetimeRef = useRef<AbortController>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const teamRoleLauncher = useRef<HTMLButtonElement>(null);
  const receiptIds = useRef(new Map<string, string>());
  const scroller = useRef<HTMLElement>(null);
  const titleId = useId();
  const canHire = !error && writable !== false && catalog?.canHire === true;

  useEffect(() => {
    const controller = new AbortController();
    lifetimeRef.current = controller;
    if (writable === false) {
      setConfirm(false);
      setBusy(false);
    }
    return () => controller.abort();
  }, [workspaceId, management.scopeId, writable]);
  useEffect(() => {
    if (!catalog) {
      setDetails(undefined);
      return;
    }
    const available = catalog.teams.filter(
      (team) =>
        !team.requiresMaterialsScience ||
        (materialsScienceEnabled !== false && catalog.materialsScienceEnabled),
    );
    setCategory((value) =>
      value === 'all' ||
      value === 'hired' ||
      available.some((team) => team.category === value)
        ? value
        : 'all',
    );
    setDetails((item) =>
      item && available.some(({ id }) => id === item.teamId) ? item : undefined,
    );
  }, [catalog, materialsScienceEnabled]);

  const teams =
    catalog?.teams.filter(
      (team) =>
        !team.requiresMaterialsScience ||
        (materialsScienceEnabled !== false && catalog.materialsScienceEnabled),
    ) ?? [];
  const roles = teams.flatMap((team) =>
    team.roles.map((role) => ({ team, role })),
  );
  const categories = [...new Set(teams.map((team) => team.category))];
  const activeTeam = teams.find(({ id }) => id === details?.teamId);
  const activeRole = activeTeam?.roles.find(({ id }) => id === details?.roleId);
  const isTeam = view === 'team';
  const unit = isTeam ? '团队' : '岗位';
  const selected = activeRole ?? activeTeam;
  const selection: EmployeeMarketSelection | undefined = selected
    ? { kind: activeRole ? 'role' : 'team', templateId: selected.id }
    : undefined;
  const receiptPrefix =
    [
      'allrice.employee-market.request',
      organizationId,
      workspaceId,
      viewerId,
    ].join('/') + '/';
  const operationKey =
    selection && receiptPrefix + selection.kind + '/' + selection.templateId;
  const hiddenRequests = catalog?.canHire
    ? hiddenMarketRequests(
        receiptPrefix,
        teams,
        receiptStorage,
        receiptIds.current,
      )
    : [];
  const recoveringReceipt =
    operationKey && Boolean(readReceiptId(operationKey));
  const warnings = [
    ...new Map(
      [
        ...(
          activeRole?.skills ??
          activeTeam?.roles.flatMap(({ skills }) => skills) ??
          []
        ).filter((skill) => skill.needsReinstall),
        ...addedWarnings,
      ].map((skill) => [skill.id, skill]),
    ).values(),
  ];
  const teamRoles = activeTeam?.roles;
  const lead = teamRoles?.find(({ id }) => id === activeTeam?.leadRoleId);
  const entries: { team: Team; role?: Role; hired: number }[] = isTeam
    ? teams.map((team) => ({ team, hired: team.hired }))
    : roles.map((item) => ({ ...item, hired: item.role.hired }));
  const visible = entries.filter(
    (entry) =>
      category === 'all' ||
      (category === 'hired'
        ? entry.hired > 0
        : entry.team.category === category),
  );

  function choose(item: Details, button: HTMLButtonElement) {
    launcher.current = button;
    teamRoleLauncher.current = null;
    setDetails(item);
    setConfirm(false);
    setAddedWarnings([]);
    setWriteError('');
  }
  function close() {
    if (pending.current) return;
    setDetails(undefined);
    setConfirm(false);
    requestAnimationFrame(() =>
      launcher.current?.focus({ preventScroll: true }),
    );
  }
  function filter(value: string) {
    setCategory(value);
    scroller.current?.scrollTo({ top: 0 });
  }
  function readReceiptId(key: string) {
    let id = receiptIds.current.get(key);
    try {
      id ??= receiptStorage().getItem(key) ?? undefined;
    } catch {
      /* Storage can be unavailable. */
    }
    return id;
  }
  function saveReceiptId(key: string) {
    try {
      const storage = receiptStorage();
      const outstanding = receiptIds.current.get(key) ?? storage.getItem(key);
      const id = outstanding ?? crypto.randomUUID();
      storage.setItem(key, id);
      if (storage.getItem(key) !== id) throw Error('Receipt was not persisted');
      receiptIds.current.set(key, id);
      return { id, outstanding };
    } catch {
      throw Error('当前浏览器无法保存招聘请求，请允许保存网站数据后重试。');
    }
  }
  function forgetReceiptId(key: string) {
    receiptIds.current.delete(key);
    try {
      receiptStorage().removeItem(key);
    } catch {
      /* Receipt confirmed. */
    }
  }
  async function checkHiddenReceipts() {
    const controller = lifetimeRef.current;
    if (!controller || pending.current || !canHire || !hiddenRequests.length)
      return;
    const signal = lifetime
      ? AbortSignal.any([controller.signal, lifetime])
      : controller.signal;
    pending.current = true;
    setBusy(true);
    setReceiptCheckError('');
    try {
      const results = await Promise.all(
        hiddenRequests.map(async ({ key, id }) => {
          const query = new URLSearchParams({ workspaceId, receiptId: id });
          const response = await fetch('/api/v1/employee-market?' + query, {
            headers,
            signal,
            cache: 'no-store',
          });
          // Preserve the original ID if the commit cannot yet be found.
          if (response.status === 404) return null;
          const receipt = EmployeeMarketReceiptSchema.parse(
            await readMarketJson(response, management, true),
          );
          if (receipt.requestId !== id) throw Error('暂时无法核对招聘结果。');
          return { key, count: receipt.employees.length };
        }),
      );
      if (signal.aborted) return;
      let count = 0;
      for (const result of results) {
        if (!result) continue;
        recordEmployeePageWrite(document, result.key);
        forgetReceiptId(result.key);
        count += result.count;
      }
      if (count) {
        setNotice(`已核对招聘结果，共 ${count} 位员工。`);
        refresh();
        management.onDirectoryChanged?.();
      }
      if (results.includes(null))
        setReceiptCheckError('暂未查到全部招聘记录，请稍后再核对。');
    } catch (cause) {
      if (!signal.aborted)
        setReceiptCheckError(
          cause instanceof Error && cause.name !== 'ZodError'
            ? cause.message
            : '暂时无法核对招聘结果，请稍后重试。',
        );
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function hire() {
    if (
      pending.current ||
      !selection ||
      !operationKey ||
      !canHire ||
      !lifetimeRef.current
    )
      return;
    const key = operationKey;
    const signal = lifetime
      ? AbortSignal.any([lifetimeRef.current.signal, lifetime])
      : lifetimeRef.current.signal;
    pending.current = true;
    setBusy(true);
    setWriteError('');
    let finish: ReturnType<typeof beginEmployeePageWrite>;
    let outcome: boolean | 'recorded' = false;
    try {
      signal.throwIfAborted();
      const { id, outstanding } = saveReceiptId(key);
      finish = beginEmployeePageWrite(document, key);
      const reply = await fetch('/api/v1/employee-market', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...selection,
          workspaceId,
          requestId: id,
          restoreSkillIds: warnings.map(({ id }) => id),
        }),
        signal,
      });
      const refused =
        reply.headers.get('x-allrice-employee-market-result') ===
          'not-committed' || [400, 401, 404, 409, 422].includes(reply.status);
      // A refusal only settles this attempt. An earlier request with the same
      // key can still be preparing its write outside the server's transaction.
      if (!outstanding && refused) {
        outcome = 'recorded';
        forgetReceiptId(key);
      }
      const receipt = EmployeeMarketHireReplySchema.parse(
        await readMarketJson(reply, management),
      );
      if (receipt.status === 'confirm_skills') {
        if (!outstanding) {
          outcome = 'recorded';
          forgetReceiptId(key);
        }
        if (!signal.aborted)
          setAddedWarnings((previous) => [...previous, ...receipt.skills]);
        return;
      }
      if (receipt.requestId !== id) throw Error('招聘结果待确认，请重试。');
      outcome = 'recorded';
      forgetReceiptId(key);
      if (signal.aborted) return;
      pending.current = false;
      close();
      setNotice(
        activeRole
          ? '已招聘' + receipt.employees[0]!.name
          : `已招聘${activeTeam!.name} · ${receipt.employees.length} 位员工`,
      );
      refresh();
      management.onDirectoryChanged?.();
    } catch (cause) {
      if (!signal.aborted) {
        setWriteError(
          cause instanceof Error && cause.name !== 'ZodError'
            ? cause.message
            : '招聘结果待确认，请重试。',
        );
        if (outcome) refresh();
      }
    } finally {
      finish?.(outcome);
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <section
      className={`${catalogCss.page} ${css.surface}`}
      ref={scroller}
      aria-labelledby={titleId}
      data-allrice-employee-market
    >
      <div className={catalogCss.back}>
        <Button
          variant="outline"
          className={catalogCss.backButton}
          startIcon={<IconChevronLeftOutlineRegular size={16} />}
          onClick={onBack}
        >
          返回聊天
        </Button>
      </div>
      <div className={catalogCss.inner}>
        <header className={`${catalogCss.header} ${css.heading}`}>
          <div>
            <h1 id={titleId}>员工市场</h1>
            <p>
              选一位得力的 AI
              员工，或直接组建一支专业团队，把复杂的工作协同做完。
            </p>
          </div>
          {onCreateEmployee && writable !== false && (
            <Button
              type="button"
              startIcon={<IconPlusOutlineRegular size={16} />}
              aria-haspopup="dialog"
              onClick={onCreateEmployee}
            >
              创建员工
            </Button>
          )}
        </header>
        {notice && (
          <div role="status" className={css.notice}>
            {notice}
          </div>
        )}
        {!!hiddenRequests.length && (
          <StatusNotice tone={receiptCheckError ? 'danger' : 'neutral'}>
            {receiptCheckError || '有招聘结果待核对。'}{' '}
            <Button
              variant="outline"
              disabled={busy || !canHire}
              onClick={() => void checkHiddenReceipts()}
            >
              {busy ? '核对中…' : '核对招聘结果'}
            </Button>
          </StatusNotice>
        )}
        {error ? (
          <StatusNotice tone="danger">
            {error}{' '}
            <Button variant="outline" onClick={() => refresh()}>
              重试
            </Button>
          </StatusNotice>
        ) : (
          <Tabs
            value={view}
            onValueChange={(value) => {
              setView(value as View);
              filter('all');
            }}
          >
            <TabsList
              aria-label="招聘类型"
              activateOnFocus
              className={catalogCss.tabs}
            >
              <TabsTrigger value="team">
                团队招聘{' '}
                <span
                  className={
                    catalog ? catalogCss.count : catalogCss.tabCountSpace
                  }
                >
                  {catalog && teams.length}
                </span>
              </TabsTrigger>
              <TabsTrigger value="role">
                岗位招聘{' '}
                <span
                  className={
                    catalog ? catalogCss.count : catalogCss.tabCountSpace
                  }
                >
                  {catalog && roles.length}
                </span>
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value={view}
              className={
                catalog
                  ? `${catalogCss.body} ${catalogCss.directory}`
                  : catalogCss.body
              }
            >
              {!catalog ? (
                <VocationalCatalogSkeleton label="正在加载员工市场" />
              ) : (
                <>
                  <nav className={catalogCss.categorySidebar} aria-label="职能">
                    <Button
                      variant="ghost"
                      type="button"
                      className={`${catalogCss.categoryTab} ${css.filter}`}
                      aria-pressed={category === 'hired'}
                      onClick={() => filter('hired')}
                    >
                      <span>已招{unit}</span>
                      <span className={catalogCss.count}>
                        {entries.reduce((sum, entry) => sum + entry.hired, 0)}
                      </span>
                    </Button>
                    {['all', ...categories].map((item) => (
                      <Button
                        variant="ghost"
                        type="button"
                        className={`${catalogCss.categoryTab} ${css.filter}`}
                        data-starts-group={item === 'all' || undefined}
                        key={item}
                        aria-pressed={category === item}
                        onClick={() => filter(item)}
                      >
                        <span>{item === 'all' ? '全部' : item}</span>
                        <span className={catalogCss.count}>
                          {item === 'all'
                            ? entries.length
                            : entries.filter(
                                ({ team }) => team.category === item,
                              ).length}
                        </span>
                      </Button>
                    ))}
                  </nav>
                  {visible.length ? (
                    <div className={css.cards} data-view={view}>
                      {visible.map(({ team, role }) =>
                        role ? (
                          <RoleCard
                            key={role.id}
                            team={team}
                            role={role}
                            onOpen={(event) =>
                              choose(
                                { teamId: team.id, roleId: role.id },
                                event.currentTarget,
                              )
                            }
                          />
                        ) : (
                          <TeamCard
                            key={team.id}
                            team={team}
                            onOpen={(event) =>
                              choose({ teamId: team.id }, event.currentTarget)
                            }
                          />
                        ),
                      )}
                    </div>
                  ) : (
                    <div className={css.empty}>
                      <h2>
                        {category === 'hired'
                          ? '还没有已招' + unit
                          : '该职能暂无' + unit}
                      </h2>
                      <Button variant="outline" onClick={() => filter('all')}>
                        查看全部
                      </Button>
                    </div>
                  )}
                </>
              )}
            </TabsContent>
          </Tabs>
        )}
      </div>
      {activeTeam && selected && (
        <Dialog
          open
          disablePointerDismissal={busy}
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <DialogContent size="detail" className={css.dialog}>
            <DialogHeader
              className={css.dialogHeader}
              close={
                <IconButton
                  variant="outline"
                  aria-label="关闭弹框"
                  onClick={close}
                  disabled={busy}
                >
                  <IconCloseOutlineRegular size={16} />
                </IconButton>
              }
            >
              {details?.fromTeam && !confirm && (
                <Button
                  variant="ghost"
                  size="inline"
                  type="button"
                  className={css.backDetail}
                  onClick={() => {
                    setDetails({ teamId: activeTeam.id });
                    requestAnimationFrame(() =>
                      teamRoleLauncher.current?.focus({ preventScroll: true }),
                    );
                  }}
                >
                  ‹ 返回团队详情
                </Button>
              )}
              <div className={css.dialogIdentity}>
                {activeRole && (
                  <EmployeeAvatar
                    accentColor={activeRole.accentColor}
                    size={32}
                  />
                )}
                <div>
                  <DialogTitle>
                    {confirm ? '确认招聘' : selected.name}
                  </DialogTitle>
                  <DialogDescription>
                    {confirm
                      ? selected.name
                      : activeRole
                        ? activeTeam.name +
                          ' · ' +
                          activeRole.badge +
                          (activeRole.id === activeTeam.leadRoleId
                            ? ' · 建议牵头'
                            : '')
                        : activeTeam.tagline}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <DialogBody className={css.dialogBody}>
              {!confirm && !!selected.hired && (
                <p className={css.hireNote}>
                  {activeRole
                    ? `已招聘 ${selected.hired} 位该岗位员工`
                    : `已基于此模板招聘 ${selected.hired} 队`}
                </p>
              )}
              {confirm ? (
                <>
                  <p>
                    {activeRole
                      ? '招聘后，该员工会置顶显示在侧栏员工列表。'
                      : `招聘后，${activeTeam.roles.length} 位员工会按团队顺序置顶显示在侧栏员工列表。`}
                  </p>
                  {warnings.length > 0 && (
                    <p className={css.reinstall} role="status">
                      之前卸载过
                      {warnings
                        .map(({ title }) => '「' + title + '」')
                        .join('、')}
                      。本次仅为新员工启用，现有员工的技能开关保持原设置。
                    </p>
                  )}
                  {writeError && (
                    <StatusNotice tone="danger">{writeError}</StatusNotice>
                  )}
                </>
              ) : activeRole ? (
                <div className={css.sections}>
                  <section>
                    <h3>岗位使命</h3>
                    <p>{activeRole.mission}</p>
                  </section>
                  <section>
                    <h3>工作流程</h3>
                    <Workflows
                      steps={activeRole.workflow.map((description) => ({
                        description,
                      }))}
                    />
                  </section>
                  <section>
                    <h3>预装技能</h3>
                    <Skills skills={activeRole.skills} />
                    {activeTeam.requiresMaterialsScience && (
                      <span className={css.pack}>材料科研行业包</span>
                    )}
                  </section>
                </div>
              ) : (
                <div className={css.sections}>
                  <section>
                    <div className={css.relayHeading}>
                      <h3>协作方式</h3>
                      {lead && (
                        <div className={css.lead}>
                          <span>建议牵头人</span>
                          <strong>
                            <EmployeeAvatar
                              accentColor={lead.accentColor}
                              size={18}
                            />{' '}
                            {lead.name}
                          </strong>
                        </div>
                      )}
                    </div>
                    <Workflows steps={activeTeam.workflow} />
                  </section>
                  <section>
                    <h3>岗位配置</h3>
                    <div className={css.configs}>
                      {activeTeam.roles.map((role) => (
                        <RoleCard
                          key={role.id}
                          team={activeTeam}
                          role={role}
                          compact
                          onOpen={(event) => {
                            teamRoleLauncher.current = event.currentTarget;
                            setDetails({
                              teamId: activeTeam.id,
                              roleId: role.id,
                              fromTeam: true,
                            });
                          }}
                        />
                      ))}
                    </div>
                  </section>
                </div>
              )}
            </DialogBody>
            <DialogFooter className={css.dialogFooter}>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (confirm) {
                    setConfirm(false);
                    setWriteError('');
                    setAddedWarnings([]);
                  } else close();
                }}
              >
                {confirm ? '返回详情' : '关闭'}
              </Button>
              {canHire && (
                <Button
                  disabled={busy}
                  onClick={() => {
                    if (confirm) void hire();
                    else setConfirm(true);
                  }}
                >
                  {busy
                    ? '招聘中…'
                    : confirm
                      ? '确认招聘'
                      : recoveringReceipt
                        ? '继续上次招聘'
                        : selected.hired
                          ? '再次招聘'
                          : activeRole
                            ? '招聘员工'
                            : '招聘团队'}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
