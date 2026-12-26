'use client';

import { platformAdminLoginPath } from '@allrice/contracts/deployment';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  OperationsInventory,
  OrganizationPerson,
} from '@allrice/contracts';
import { ThreadDiagnosticsPanel } from './thread-diagnostics/panel';
import { AdminShell } from '../../components/admin/admin-shell';
import {
  AdminButton,
  AdminDialog,
  AdminIcon,
  type AdminIconName,
} from '../../components/admin/admin-ui';

import { OperationsSummary, OperationsResources } from './operations-resources';
import { GovernanceConsole } from './governance-console';
import { PlatformMcpSettingsPanel } from './platform-mcp-settings';
import { OrganizationAdministration } from './organization-administration';
import { OrganizationActivity } from './organization-activity';
import { TenantFeedback } from './tenant-feedback';
import { TechnicalAssistant } from './technical-assistant';
import { RunUsageSummary, RunUsageNotes } from './run-usage';
import { RunTimingSummary, RunTimingNotes } from './run-timing';
import { AssistantMarkdown } from '../chatflow/assistant-markdown';
import {
  runtimeCapabilityCatalog,
  type RuntimeCapabilityCatalogGroup,
} from './runtime-capability-catalog';
import { EmployeeProduction } from './employee-production';
import {
  runtimeCapabilityFacts,
  type RuntimeCapabilityResponse,
} from './runtime-capability-facts';
import {
  DshReleaseSummary,
  DshUpgradeCapabilities,
} from './dsh-upgrade-capabilities';
import {
  aggregateRuntimeTimelineEvents,
  runtimeTimelineCategory,
  runtimeTimelineStatus,
  type RuntimeTimelineEvent,
  type RuntimeTimelineItem,
  type RuntimeTimelineTurn,
} from './runtime-timeline';
import { bridgeDeviceName } from '../chatflow/bridge-view';
import styles from './runtime-console.module.css';
import { RuntimeSkillGroup } from './runtime-skill-group';

interface RuntimeInventoryItem {
  organization: { id: string; slug: string; name: string };
  workspace: { id: string; slug: string; name: string };
  owner: { id: string; email: string };
  session: { id: string; title: string; employeeName: string | null };
  runtime: {
    harness: 'dsh';
    state: 'idle' | 'running' | 'interrupted' | 'error';
    threadId: string | null;
    generation: number;
    activeRunId: string | null;
    activeTurnId: string | null;
    workerId: string | null;
    configFingerprint: string;
    lastErrorCode: string | null;
    contextPressureTokens: number;
    compactThresholdTokens: number;
    lastStartedAt: string | null;
    lastCompletedAt: string | null;
    updatedAt: string;
  };
  provider: {
    provider: string;
    route: string;
    model: string;
    reasoningEffort: string;
  } | null;
  process: {
    id: string;
    status: 'live' | 'offline';
    workerId: string | null;
    providerRoute: string | null;
    model: string | null;
    reasoningEffort: string | null;
    nativeTools: string[];
    startedAt: string | null;
    lastActivityAt: string | null;
    lastSeenAt: string | null;
  } | null;
}

interface TenantRuntimeItem {
  organization: { id: string; slug: string; name: string };
  workspace: { id: string; slug: string; name: string };
  sessions: {
    total: number;
    runtimeBound: number;
    active: number;
    error: number;
    lastRuntimeAt: string | null;
  };
  bridge: {
    deviceId: string;
    name: string;
    platform: string;
    protocolVersion: number | null;
    capabilities: string[];
    status: 'online' | 'offline';
    lastSeenAt: string | null;
    workspaceLabel: string | null;
  } | null;
}

interface RuntimeConsoleResponse {
  operations?: OperationsInventory | null;
  console: {
    name: string;
    authority: string;
    harness: string;
    mode: string;
    source: string;
  };
  tenants: TenantRuntimeItem[];
  employeeTenants: TenantRuntimeItem[];
  scope: { organizationId?: string; ownerId?: string };
  runtimes: RuntimeInventoryItem[];
}

interface RuntimeTimelineResponse {
  timeline: {
    sessionId: string;
    run: { id: string; status: string } | null;
    turns: RuntimeTimelineTurn[];
  };
}

function time(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(value));
}

function percentage(value: number, maximum: number) {
  if (maximum <= 0) return 0;
  return Math.min(100, Math.round((value / maximum) * 100));
}

function runtimeStateLabel(item: RuntimeInventoryItem) {
  if (item.process?.status === 'live') return 'LIVE';
  if (item.runtime.state === 'running') return '运行中';
  if (item.runtime.state === 'error') return '历史失败';
  if (item.runtime.state === 'interrupted') return '已中断';
  return '已结束';
}

type TenantBridgeState =
  'ready' | 'workspace-missing' | 'offline' | 'not-configured';

function tenantBridgeState(tenant: TenantRuntimeItem): TenantBridgeState {
  if (!tenant.bridge) return 'not-configured';
  if (tenant.bridge.status === 'offline') return 'offline';
  if (!tenant.bridge.workspaceLabel) return 'workspace-missing';
  return 'ready';
}

function tenantBridgeStatusLabel(tenant: TenantRuntimeItem) {
  const state = tenantBridgeState(tenant);
  if (state === 'ready') return 'AllRice 助手在线';
  if (state === 'workspace-missing') return 'AllRice 助手在线';
  if (state === 'offline') return 'AllRice 助手离线';
  return '未配置 AllRice 助手';
}

export function RuntimeConsole({
  employeeHost,
  feishuAppEnabled = false,
  materialsScienceEnabled = true,
}: {
  employeeHost?: string;
  feishuAppEnabled?: boolean;
  materialsScienceEnabled?: boolean;
} = {}) {
  const [organizationNavigation, setOrganizationNavigation] = useState({
    busy: false,
    dirty: false,
  });
  const [employeeNavigation, setEmployeeNavigation] = useState({
    busy: false,
    dirty: false,
  });
  const [view, setView] = useState<
    | 'activity'
    | 'runtimes'
    | 'employees'
    | 'capabilities'
    | 'governance'
    | 'apps'
    | 'tenants'
    | 'feedback'
    | 'technical'
    | 'diagnostics'
  >('tenants');
  const [data, setData] = useState<RuntimeConsoleResponse | null>(null);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState<
    string | null
  >(null);
  const [selectedOwnerId, setSelectedOwnerId] = useState<string | null>(null);
  const [people, setPeople] = useState<{
    organizationId: string;
    people: OrganizationPerson[];
  } | null>(null);
  const [peopleError, setPeopleError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [timeline, setTimeline] = useState<
    RuntimeTimelineResponse['timeline'] | null
  >(null);
  const [timelineError, setTimelineError] = useState('');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('view');
    if (
      requested === 'activity' ||
      requested === 'runtimes' ||
      requested === 'employees' ||
      requested === 'capabilities' ||
      requested === 'governance' ||
      requested === 'apps' ||
      requested === 'tenants' ||
      requested === 'feedback' ||
      requested === 'technical' ||
      requested === 'diagnostics'
    ) {
      setView(requested);
    }
  }, []);

  const selectView = useCallback(
    (
      next:
        | 'activity'
        | 'runtimes'
        | 'employees'
        | 'capabilities'
        | 'governance'
        | 'apps'
        | 'tenants'
        | 'feedback'
        | 'technical'
        | 'diagnostics',
    ) => {
      if (next === view) return;
      const navigation =
        view === 'tenants'
          ? organizationNavigation
          : view === 'employees'
            ? employeeNavigation
            : null;
      if (
        navigation &&
        (navigation.busy ||
          (navigation.dirty && !window.confirm('放弃尚未保存的修改？')))
      )
        return;
      setView(next);
      const url = new URL(window.location.href);
      url.searchParams.set('view', next);
      window.history.replaceState(null, '', url);
    },
    [view, organizationNavigation, employeeNavigation],
  );

  const openTechnicalSource = useCallback(
    (kind: 'run' | 'feedback', id: string) => {
      selectView('technical');
      const url = new URL(window.location.href);
      url.searchParams.set('sourceKind', kind);
      url.searchParams.set('sourceId', id);
      window.history.replaceState(null, '', url);
    },
    [selectView],
  );

  const load = useCallback(
    async (signal: AbortSignal) => {
      const query = new URLSearchParams({
        limit: selectedOwnerId ? '500' : '1',
      });
      if (selectedOrganizationId)
        query.set('organizationId', selectedOrganizationId);
      if (selectedOwnerId) query.set('ownerId', selectedOwnerId);
      const response = await fetch(`/api/v1/admin/runtime-console?${query}`, {
        cache: 'no-store',
        signal,
      });
      if (response.status === 401) {
        window.location.assign(platformAdminLoginPath('/runtime-console'));
        return;
      }
      const body = (await response.json().catch(() => null)) as
        RuntimeConsoleResponse | { error?: { message?: string } } | null;
      if (!response.ok) {
        throw new Error(
          (body as { error?: { message?: string } } | null)?.error?.message ??
            `Runtime Console 加载失败（${response.status}）`,
        );
      }
      if (signal.aborted) return;
      const next = body as RuntimeConsoleResponse;
      setData(next);
      setSelectedOrganizationId((current) =>
        current && next.tenants.some((item) => item.organization.id === current)
          ? current
          : (next.tenants[0]?.organization.id ?? null),
      );
      setUpdatedAt(new Date());
      setError('');
    },
    [selectedOrganizationId, selectedOwnerId],
  );

  useEffect(() => {
    if (view !== 'runtimes') return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        await load(controller.signal);
      } catch (reason) {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : '加载失败');
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [load, view]);

  useEffect(() => {
    if (!selectedOrganizationId || view !== 'runtimes') return;
    const controller = new AbortController();
    let pending = false;
    setPeopleError('');
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const items: OrganizationPerson[] = [];
        let after: string | null = null;
        do {
          const response = await fetch(
            `/api/v1/admin/organizations/${selectedOrganizationId}/people${after ? `?after=${after}` : ''}`,
            { cache: 'no-store', signal: controller.signal },
          );
          if (!response.ok) throw Error('员工列表加载失败，请稍后重试。');
          const page = (await response.json()) as {
            organizationId: string;
            people: OrganizationPerson[];
            nextCursor: string | null;
          };
          if (page.organizationId !== selectedOrganizationId)
            throw Error('员工列表不属于所选公司。');
          items.push(...page.people);
          after = page.nextCursor;
        } while (after && !controller.signal.aborted);
        if (controller.signal.aborted) return;
        items.sort((a, b) =>
          a.displayName.localeCompare(b.displayName, 'zh-CN'),
        );
        setPeople({ organizationId: selectedOrganizationId, people: items });
        setSelectedOwnerId((current) =>
          current && items.some((p) => p.userId === current)
            ? current
            : (items[0]?.userId ?? null),
        );
        setPeopleError('');
      } catch (reason) {
        if (!controller.signal.aborted)
          setPeopleError(
            reason instanceof Error ? reason.message : '员工列表加载失败',
          );
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [selectedOrganizationId, view]);

  const companies = useMemo(
    () =>
      Array.from(
        new Map(
          (data?.tenants ?? []).map((t) => [t.organization.id, t.organization]),
        ).values(),
      ),
    [data],
  );
  const companyPeople =
    people?.organizationId === selectedOrganizationId ? people.people : [];
  const selectedPerson =
    companyPeople.find((p) => p.userId === selectedOwnerId) ?? null;
  const scopedData =
    data?.scope?.organizationId === selectedOrganizationId &&
    data?.scope?.ownerId === selectedOwnerId;
  const employeeTenants = scopedData ? (data?.employeeTenants ?? []) : [];
  const tenantRuntimes = useMemo(
    () =>
      selectedOwnerId
        ? (data?.runtimes.filter(
            (item) =>
              item.organization.id === selectedOrganizationId &&
              item.owner.id === selectedOwnerId,
          ) ?? [])
        : [],
    [data, selectedOrganizationId, selectedOwnerId],
  );
  useEffect(() => {
    setSelectedId((current) =>
      current && tenantRuntimes.some((item) => item.session.id === current)
        ? current
        : (tenantRuntimes[0]?.session.id ?? null),
    );
  }, [tenantRuntimes]);

  useEffect(() => {
    if (!selectedId || view !== 'runtimes') {
      setTimeline(null);
      return;
    }
    let active = true;
    setTimeline(null);
    setTimelineError('');
    const loadTimeline = async () => {
      const response = await fetch(
        `/api/v1/admin/runtime-console/${selectedId}/events`,
        { cache: 'no-store' },
      );
      const body = (await response.json().catch(() => null)) as
        RuntimeTimelineResponse | { error?: { message?: string } } | null;
      if (!response.ok) {
        throw new Error(
          (body as { error?: { message?: string } } | null)?.error?.message ??
            `事件加载失败（${response.status}）`,
        );
      }
      if (!active) return;
      setTimeline((body as RuntimeTimelineResponse).timeline);
      setTimelineError('');
    };
    void loadTimeline().catch((reason: unknown) => {
      if (active)
        setTimelineError(
          reason instanceof Error ? reason.message : '事件加载失败',
        );
    });
    const timer = window.setInterval(
      () => void loadTimeline().catch(() => undefined),
      1_500,
    );
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [selectedId, view]);

  const selected =
    tenantRuntimes.find((item) => item.session.id === selectedId) ?? null;
  const running = data?.tenants.reduce(
    (total, t) => total + t.sessions.active,
    0,
  );
  const onlineBridges = data?.tenants.filter(
    (item) => item.bridge?.status === 'online',
  ).length;
  const totalSessions = data?.tenants.reduce(
    (total, tenant) => total + tenant.sessions.total,
    0,
  );
  const projectedTurns = useMemo(() => {
    return (timeline?.sessionId === selectedId ? timeline.turns : []).map(
      (turn) => {
        const answerEvent = [...turn.events]
          .reverse()
          .find((event) => event.kind === 'answer' && event.detail);
        return {
          ...turn,
          items: aggregateRuntimeTimelineEvents(
            turn.events.filter((event) => event.kind !== 'answer'),
            { runStatus: turn.run.status },
          ),
          answerText: answerEvent?.detail ?? turn.assistantMessage.text,
        };
      },
    );
  }, [timeline, selectedId]);

  return (
    <AdminShell
      items={[
        {
          label: '组织管理',
          icon: 'organization',
          active: view === 'tenants',
          onSelect: () => selectView('tenants'),
        },
        {
          label: 'AI 员工',
          icon: 'employee',
          active: view === 'employees',
          onSelect: () => selectView('employees'),
        },
        {
          label: '公司看板',
          icon: 'activity',
          active: view === 'activity',
          onSelect: () => selectView('activity'),
        },
        {
          label: '平台设置',
          icon: 'settings',
          active: [
            'capabilities',
            'governance',
            'apps',
            'runtimes',
            'feedback',
            'technical',
          ].includes(view),
          onSelect: () => selectView('capabilities'),
        },
        {
          label: '运行诊断',
          icon: 'gauge',
          active: view === 'diagnostics',
          onSelect: () => selectView('diagnostics'),
        },
      ]}
    >
      {[
        'capabilities',
        'governance',
        'apps',
        'runtimes',
        'feedback',
        'technical',
      ].includes(view) && (
        <nav className={styles.viewNav} aria-label="平台设置">
          <button
            aria-current={view === 'capabilities' ? 'page' : undefined}
            onClick={() => selectView('capabilities')}
          >
            版本与能力
          </button>
          <button
            aria-current={view === 'governance' ? 'page' : undefined}
            onClick={() => selectView('governance')}
          >
            模型与用量
          </button>
          <button
            aria-current={view === 'apps' ? 'page' : undefined}
            onClick={() => selectView('apps')}
          >
            应用连接
          </button>
          <button
            aria-current={view === 'runtimes' ? 'page' : undefined}
            onClick={() => selectView('runtimes')}
          >
            运行技术详情
          </button>
          <button
            aria-current={view === 'feedback' ? 'page' : undefined}
            onClick={() => selectView('feedback')}
          >
            员工反馈
          </button>
          <button
            aria-current={view === 'technical' ? 'page' : undefined}
            onClick={() => selectView('technical')}
          >
            技术助手
          </button>
        </nav>
      )}

      {view === 'diagnostics' ? (
        <ThreadDiagnosticsPanel />
      ) : view === 'activity' ? (
        <OrganizationActivity />
      ) : view === 'feedback' ? (
        <TenantFeedback
          onOpenTechnicalSource={(id) => openTechnicalSource('feedback', id)}
        />
      ) : view === 'technical' ? (
        <TechnicalAssistant />
      ) : view === 'tenants' ? (
        <OrganizationAdministration
          employeeHost={employeeHost}
          feishuAppEnabled={feishuAppEnabled}
          materialsScienceEnabled={materialsScienceEnabled}
          onNavigationStateChange={setOrganizationNavigation}
        />
      ) : view === 'employees' ? (
        <EmployeeProduction onNavigationStateChange={setEmployeeNavigation} />
      ) : view === 'capabilities' ? (
        <CapabilitySourceView onOpenEmployees={() => selectView('employees')} />
      ) : view === 'apps' ? (
        <PlatformMcpSettingsPanel />
      ) : view === 'governance' ? (
        <GovernanceConsole />
      ) : (
        <>
          <header className={styles.platformHeader}>
            <h1>运行技术详情</h1>
            <p>查看员工、设备与执行环境的实际状态。</p>
          </header>
          <section className={styles.summary}>
            <div>
              <span>公司</span>
              <strong>{companies.length}</strong>
            </div>
            <div>
              <span>Session</span>
              <strong>{totalSessions ?? 0}</strong>
            </div>
            <div>
              <span>活跃 Runtime</span>
              <strong>{running ?? 0}</strong>
            </div>
            <div>
              <span>在线 AllRice 助手</span>
              <strong>{onlineBridges ?? 0}</strong>
            </div>
            <OperationsSummary inventory={data?.operations} />
            <p>
              {updatedAt
                ? `最近刷新 ${time(updatedAt.toISOString())}`
                : '正在连接事实源…'}
            </p>
          </section>

          {error ? <p className={styles.error}>{error}</p> : null}
          <OperationsResources inventory={data?.operations} />
          <section className={styles.runtimeScope} aria-label="公司与员工选择">
            <h1>员工运行状态</h1>
            <div className={styles.scopeRow}>
              <span>公司</span>
              <div className={styles.scopeChoices} aria-label="选择公司">
                {companies.map((company) => (
                  <button
                    key={company.id}
                    aria-pressed={company.id === selectedOrganizationId}
                    onClick={() => {
                      if (company.id === selectedOrganizationId) return;
                      setSelectedOrganizationId(company.id);
                      setSelectedOwnerId(null);
                      setSelectedId(null);
                      setTimeline(null);
                    }}
                  >
                    {company.name}
                  </button>
                ))}
                {data && !companies.length && <p>当前没有公司。</p>}
              </div>
            </div>
            <div className={styles.scopeRow}>
              <span>员工</span>
              <div className={styles.scopeChoices} aria-label="选择员工">
                {companyPeople.map((person) => (
                  <button
                    key={person.userId}
                    aria-pressed={person.userId === selectedOwnerId}
                    onClick={() => {
                      if (person.userId === selectedOwnerId) return;
                      setSelectedOwnerId(person.userId);
                      setSelectedId(null);
                      setTimeline(null);
                    }}
                  >
                    {person.displayName}
                    <small>
                      {person.jobTitle || person.username || '未填写岗位'}
                      {person.status === 'disabled' ? ' · 已停用' : ''}
                    </small>
                  </button>
                ))}
                {selectedOrganizationId && !companyPeople.length && (
                  <p>
                    {people?.organizationId === selectedOrganizationId
                      ? '这家公司还没有员工。'
                      : '正在读取员工…'}
                  </p>
                )}
              </div>
            </div>
            {peopleError && (
              <p role="alert" className={styles.scopeError}>
                {peopleError}
              </p>
            )}
            {selectedPerson && (
              <div className={styles.employeeStatus} aria-label="员工运行概况">
                <strong>{selectedPerson.displayName}</strong>
                {!scopedData ? (
                  <span>正在读取运行状态…</span>
                ) : (
                  <>
                    <span>
                      Session{' '}
                      {employeeTenants.reduce(
                        (n, t) => n + t.sessions.total,
                        0,
                      )}
                    </span>
                    <span>
                      Runtime{' '}
                      {employeeTenants.reduce(
                        (n, t) => n + t.sessions.runtimeBound,
                        0,
                      )}
                    </span>
                    <span>
                      活跃{' '}
                      {employeeTenants.reduce(
                        (n, t) => n + t.sessions.active,
                        0,
                      )}
                    </span>
                    <span>
                      历史异常{' '}
                      {employeeTenants.reduce(
                        (n, t) => n + t.sessions.error,
                        0,
                      )}
                    </span>
                    {employeeTenants
                      .filter((t) => t.bridge)
                      .map((t) => (
                        <span
                          className={styles.employeeBridge}
                          key={t.workspace.id}
                          data-state={tenantBridgeState(t)}
                        >
                          {tenantBridgeStatusLabel(t)} ·{' '}
                          {bridgeDeviceName(t.bridge!.name)} ·{' '}
                          {t.bridge!.workspaceLabel ?? '未选择工作区'}
                          <small>最后心跳 {time(t.bridge!.lastSeenAt)}</small>
                        </span>
                      ))}
                    {!employeeTenants.some((t) => t.bridge) && (
                      <span>未配置 AllRice 助手 · 可使用云端 Runtime</span>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

          <div className={styles.content}>
            <aside className={styles.sidebar}>
              <header>
                <strong>Session Runtime</strong>
                <small>{tenantRuntimes.length}</small>
              </header>
              <div
                key={`${selectedOrganizationId}:${selectedOwnerId}`}
                className={styles.runtimeList}
                aria-label="员工 Session Runtime"
              >
                {tenantRuntimes.map((item) => (
                  <button
                    className={
                      item.session.id === selectedId ? styles.selected : ''
                    }
                    key={item.session.id}
                    data-session-id={item.session.id}
                    onClick={() => setSelectedId(item.session.id)}
                  >
                    <i
                      data-state={
                        item.process?.status === 'live'
                          ? 'running'
                          : item.runtime.state
                      }
                    />
                    <span>
                      <strong>{item.session.title}</strong>
                      <small>
                        {item.session.employeeName ?? 'AI 员工'} ·{' '}
                        {item.owner.email}
                      </small>
                    </span>
                    <em>{runtimeStateLabel(item)}</em>
                  </button>
                ))}
                {scopedData && selectedPerson && tenantRuntimes.length === 0 ? (
                  <p className={styles.empty}>
                    这位员工还没有绑定 DSH Runtime 的 Session。
                  </p>
                ) : null}
              </div>
            </aside>

            <section className={styles.detail}>
              {selected ? (
                <>
                  <header className={styles.detailHeader}>
                    <div>
                      <p>{selected.session.employeeName ?? 'AI 员工'}</p>
                      <h1>{selected.session.title}</h1>
                      <span>
                        {selectedPerson?.displayName} ·{' '}
                        {selected.workspace.name}
                      </span>
                    </div>
                    <span
                      className={styles.state}
                      data-state={
                        selected.process?.status === 'live'
                          ? 'running'
                          : selected.runtime.state
                      }
                    >
                      {runtimeStateLabel(selected)}
                    </span>
                  </header>

                  <div className={styles.grid}>
                    <article>
                      <p>Runtime 身份</p>
                      <dl>
                        <div>
                          <dt>Session</dt>
                          <dd>{selected.session.id}</dd>
                        </div>
                        <div>
                          <dt>Thread</dt>
                          <dd>{selected.runtime.threadId ?? '尚未绑定'}</dd>
                        </div>
                        <div>
                          <dt>Generation</dt>
                          <dd>{selected.runtime.generation}</dd>
                        </div>
                        <div>
                          <dt>Worker</dt>
                          <dd>
                            {selected.runtime.workerId ?? '当前无活跃租约'}
                          </dd>
                        </div>
                      </dl>
                    </article>
                    <article>
                      <p>冻结配置</p>
                      <dl>
                        <div>
                          <dt>Provider</dt>
                          <dd>{selected.provider?.route ?? 'unknown'}</dd>
                        </div>
                        <div>
                          <dt>Model</dt>
                          <dd>{selected.provider?.model ?? 'unknown'}</dd>
                        </div>
                        <div>
                          <dt>Reasoning</dt>
                          <dd>
                            {selected.provider?.reasoningEffort ?? 'unknown'}
                          </dd>
                        </div>
                        <div>
                          <dt>Fingerprint</dt>
                          <dd>{selected.runtime.configFingerprint}…</dd>
                        </div>
                      </dl>
                    </article>
                    <article>
                      <p>Worker 子进程</p>
                      <dl>
                        <div>
                          <dt>Process</dt>
                          <dd>{selected.process?.id ?? '没有活跃进程记录'}</dd>
                        </div>
                        <div>
                          <dt>状态</dt>
                          <dd>{selected.process?.status ?? 'not-started'}</dd>
                        </div>
                        <div>
                          <dt>最近心跳</dt>
                          <dd>{time(selected.process?.lastSeenAt ?? null)}</dd>
                        </div>
                        <div>
                          <dt>Native Tools</dt>
                          <dd>
                            {selected.process?.nativeTools.join(', ') || '—'}
                          </dd>
                        </div>
                      </dl>
                    </article>
                  </div>

                  <article className={styles.lifecycle}>
                    <header>
                      <strong>Context 与生命周期</strong>
                      <span>持久事实源</span>
                    </header>
                    <div className={styles.meter}>
                      <span
                        style={{
                          width: `${percentage(
                            selected.runtime.contextPressureTokens,
                            selected.runtime.compactThresholdTokens,
                          )}%`,
                        }}
                      />
                    </div>
                    <dl>
                      <div>
                        <dt>上下文压力</dt>
                        <dd>
                          {percentage(
                            selected.runtime.contextPressureTokens,
                            selected.runtime.compactThresholdTokens,
                          )}
                          %
                        </dd>
                      </div>
                      <div>
                        <dt>最近启动</dt>
                        <dd>{time(selected.runtime.lastStartedAt)}</dd>
                      </div>
                      <div>
                        <dt>最近完成</dt>
                        <dd>{time(selected.runtime.lastCompletedAt)}</dd>
                      </div>
                      <div>
                        <dt>最近错误</dt>
                        <dd>{selected.runtime.lastErrorCode ?? '无'}</dd>
                      </div>
                    </dl>
                  </article>

                  <article className={styles.timeline}>
                    <header>
                      <div>
                        <strong>Session 完整对话与事件</strong>
                        <span>
                          全部 {projectedTurns.length} 轮 · 最新轮次在前 · 1.5
                          秒刷新
                        </span>
                      </div>
                      <em data-state={timeline?.run?.status ?? 'idle'}>
                        {timeline?.run?.status ?? 'no run'}
                      </em>
                    </header>
                    {timelineError ? (
                      <p className={styles.timelineError}>{timelineError}</p>
                    ) : projectedTurns.length ? (
                      <div className={styles.turnList}>
                        {[...projectedTurns].reverse().map((turn, index) => (
                          <RuntimeTurn
                            key={`${selectedId}:${turn.run.id}`}
                            turn={turn}
                            number={projectedTurns.length - index}
                            latest={index === 0}
                            onOpenTechnicalSource={() =>
                              openTechnicalSource('run', turn.run.id)
                            }
                          />
                        ))}
                      </div>
                    ) : (
                      <p className={styles.timelineEmpty}>
                        这个 Session 还没有租户对话。
                      </p>
                    )}
                  </article>

                  <aside className={styles.notice}>
                    事件来自真实 Worker Runtime。ChatFlow
                    仅负责租户边界、持久化和
                    脱敏；这里不会展示原始提示词、工具参数、密钥、宿主机路径或隐藏推理。
                  </aside>
                </>
              ) : (
                <div className={styles.blank}>
                  先选择员工，再选择一个 Session 查看运行详情。
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </AdminShell>
  );
}

function RuntimeTurn(props: {
  number: number;
  latest: boolean;
  onOpenTechnicalSource: () => void;
  turn: RuntimeTimelineTurn & {
    items: RuntimeTimelineItem[];
    answerText: string | null;
  };
}) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? props.latest;
  return (
    <details
      className={styles.turn}
      open={open}
      data-run-id={props.turn.run.id}
    >
      <summary
        className={styles.turnHeader}
        aria-expanded={open}
        onClick={(event) => {
          event.preventDefault();
          setExpanded(!open);
        }}
      >
        <div>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span>
          <strong>第 {props.number} 轮</strong>
          <span>Run {props.turn.run.id.slice(0, 8)}</span>
        </div>
        <div>
          <em data-state={props.turn.run.status}>{props.turn.run.status}</em>
          <time>{time(props.turn.run.createdAt)}</time>
        </div>
      </summary>

      <div className={styles.turnMetrics}>
        <RunUsageSummary
          usage={props.turn.usage}
          runStatus={props.turn.run.status}
          showNotes={false}
        />
        <RunTimingSummary timing={props.turn.timing} showNotes={false} />
        {props.turn.usage?.receiptCount || props.turn.timing ? (
          <details className={styles.turnStatistics}>
            <summary>
              <AdminIcon name="info" />
              统计口径
            </summary>
            <div>
              <RunUsageNotes usage={props.turn.usage} />
              <RunTimingNotes timing={props.turn.timing} />
            </div>
          </details>
        ) : null}
      </div>

      <div className={styles.dialogueMessage} data-role="user">
        <header>
          <span>租户</span>
          <time>{time(props.turn.userMessage.occurredAt)}</time>
        </header>
        <p className={styles.dialogueText}>
          {props.turn.userMessage.text ?? '（没有可展示的文本）'}
        </p>
      </div>

      {props.turn.items.length ? (
        <ol className={styles.eventList}>
          {props.turn.items.map((item) => (
            <RuntimeEventItem item={item} key={item.key} />
          ))}
        </ol>
      ) : null}

      <div className={styles.dialogueMessage} data-role="assistant">
        <header>
          <span>Rice</span>
          <time>{time(props.turn.assistantMessage.occurredAt)}</time>
        </header>
        <RuntimeAnswer text={props.turn.answerText} />
      </div>
      <div className={styles.turnTechnical}>
        <AdminButton
          icon="wrench"
          variant="quiet"
          onClick={props.onOpenTechnicalSource}
        >
          查看技术问题
        </AdminButton>
      </div>
    </details>
  );
}

function RuntimeAnswer({ text }: { text: string | null }) {
  const [original, setOriginal] = useState(false);
  if (text === null) {
    return <p className={styles.dialogueText}>（本轮还没有回复文本）</p>;
  }
  return (
    <>
      {original ? (
        <pre className={styles.dialogueOriginal}>{text}</pre>
      ) : (
        <div className={styles.dialogueReading}>
          <AssistantMarkdown text={text} allowRemoteImages={false} />
        </div>
      )}
      <AdminButton
        variant="quiet"
        aria-pressed={original}
        onClick={() => setOriginal(!original)}
      >
        {original ? '返回阅读' : '查看原文'}
      </AdminButton>
    </>
  );
}

function RuntimeEventItem(props: { item: RuntimeTimelineItem }) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open =
    expanded ??
    (props.item.type === 'group' && props.item.kind === 'compaction');
  if (props.item.type === 'event') {
    return <RuntimeEvent event={props.item.event} />;
  }
  if (props.item.skillPhase) {
    return <RuntimeSkillGroup item={props.item} />;
  }
  return (
    <li
      className={styles.eventGroup}
      data-kind={props.item.kind}
      data-category={runtimeTimelineCategory(props.item)}
      data-event-key={props.item.key}
    >
      <i className={styles.eventNode} aria-hidden="true">
        <AdminIcon name={runtimeEventIcon(props.item)} />
      </i>
      <div className={styles.eventBody}>
        <details open={open}>
          <summary
            className={styles.eventRow}
            aria-expanded={open}
            onClick={(event) => {
              event.preventDefault();
              setExpanded(!open);
            }}
          >
            <span className={styles.eventPrimary}>
              <strong>{props.item.title}</strong>
              <RuntimeEventStatus status={props.item.status} />
            </span>
            <span className={styles.eventEnd}>
              <RuntimeEventTime value={props.item.occurredAt} />
              <span className={styles.eventChevron} aria-hidden="true">
                <AdminIcon name="chevron" />
              </span>
            </span>
          </summary>
          <ol
            className={styles.eventGroupList}
            aria-label={`${props.item.title}明细`}
          >
            {props.item.events.map((event) => (
              <li key={event.key} data-event-key={event.key}>
                <span className={styles.eventDot} aria-hidden="true" />
                <div className={styles.eventGroupContent}>
                  <div className={styles.eventRow}>
                    <strong>{event.title}</strong>
                    <span className={styles.eventEnd}>
                      <RuntimeEventStatus status={event.status} />
                      <RuntimeEventTime value={event.occurredAt} />
                    </span>
                  </div>
                  {event.detail ? <p>{event.detail}</p> : null}
                </div>
              </li>
            ))}
          </ol>
        </details>
      </div>
    </li>
  );
}

function runtimeEventIcon(
  event: Pick<RuntimeTimelineEvent, 'kind' | 'title'>,
): AdminIconName {
  if (event.title.startsWith('Skill 已加载')) return 'book';
  switch (runtimeTimelineCategory(event)) {
    case 'prepare':
      return 'folder';
    case 'context':
      return event.title.startsWith('上下文占用') ? 'gauge' : 'layers';
    case 'tool':
      return 'wrench';
    case 'think':
      return 'thought';
    case 'search':
      return 'search';
    case 'answer':
      return 'message';
    case 'todo':
      return 'list';
    default:
      return 'info';
  }
}

function RuntimeEventStatus({ status }: { status: string }) {
  const { label, tone, icon } = runtimeTimelineStatus(status);
  return (
    <span
      className={styles.eventStatus}
      data-tone={tone}
      data-state={status}
      title={status}
    >
      {icon && <AdminIcon name={icon} />}
      {label}
    </span>
  );
}

function RuntimeEventTime({ value }: { value: string | null }) {
  return (
    <time dateTime={value ?? undefined} title={time(value)}>
      {value
        ? new Intl.DateTimeFormat('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }).format(new Date(value))
        : '—'}
    </time>
  );
}

function RuntimeEvent(props: { event: RuntimeTimelineEvent }) {
  return (
    <li
      data-kind={props.event.kind}
      data-category={runtimeTimelineCategory(props.event)}
      data-event-key={props.event.key}
    >
      <i className={styles.eventNode} aria-hidden="true">
        <AdminIcon name={runtimeEventIcon(props.event)} />
      </i>
      <div className={styles.eventBody}>
        <div className={styles.eventRow}>
          <span className={styles.eventPrimary}>
            <strong>{props.event.title}</strong>
            <RuntimeEventStatus status={props.event.status} />
          </span>
          <span className={styles.eventEnd}>
            <RuntimeEventTime value={props.event.occurredAt} />
            <span className={styles.eventChevronSpace} />
          </span>
        </div>
        {props.event.detail ? <p>{props.event.detail}</p> : null}
      </div>
    </li>
  );
}

function CapabilityGroupCard(props: { group: RuntimeCapabilityCatalogGroup }) {
  return (
    <article
      className={styles.capabilityGroup}
      data-source={props.group.source}
    >
      <header>
        <div>
          <h2>{props.group.title}</h2>
          <p>{props.group.description}</p>
        </div>
        <span>{props.group.badge}</span>
      </header>
      <ul>
        {props.group.items.map((item) => (
          <li key={item.id}>
            <div>
              <strong>{item.name}</strong>
              {item.packageName ? <code>{item.packageName}</code> : null}
              <p>{item.detail}</p>
            </div>
            <span>{item.policy}</span>
          </li>
        ))}
      </ul>
    </article>
  );
}

function CapabilitySourceView(props: { onOpenEmployees: () => void }) {
  const [coreOpen, setCoreOpen] = useState(false);
  const [inventory, setInventory] = useState<RuntimeCapabilityResponse | null>(
    null,
  );
  const [skillsLoading, setSkillsLoading] = useState(true);
  const [skillsError, setSkillsError] = useState('');
  const allrice = runtimeCapabilityCatalog.find(
    (group) => group.source === 'allrice',
  );
  const blocked = runtimeCapabilityCatalog.find(
    (group) => group.source === 'blocked',
  );
  const facts = runtimeCapabilityFacts(inventory);
  const { availableSkills } = facts;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const response = await fetch(
          '/api/v1/admin/runtime-console/capabilities',
          {
            cache: 'no-store',
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(8_000),
            ]),
          },
        );
        if (response.status === 401) {
          window.location.assign(
            platformAdminLoginPath('/runtime-console?view=capabilities'),
          );
          return;
        }
        if (!response.ok) throw Error(`能力状态读取失败（${response.status}）`);
        const body = (await response.json()) as RuntimeCapabilityResponse;
        if (!active) return;
        setInventory(body);
        setSkillsError('');
      } catch (error) {
        if (!active) return;
        setInventory(null);
        setSkillsError(
          error instanceof Error ? error.message : '能力状态读取失败',
        );
      } finally {
        if (active) {
          setSkillsLoading(false);
          timer = setTimeout(() => void refresh(), 10_000);
        }
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, []);

  return (
    <section className={styles.capabilityPage}>
      <header className={styles.capabilityHeader}>
        <div>
          <h1>版本与能力</h1>
          <DshReleaseSummary />
          <span>
            按当前 Worker 安装与配置、平台 Skill 目录和租户员工发布版本展示。每
            10 秒刷新。
          </span>
        </div>
        <aside aria-label="能力统计">
          <div>
            <strong>{facts.componentCount}</strong>
            <span>已安装配置组件 / Worker</span>
          </div>
          <div>
            <strong>{facts.enhancementCount}</strong>
            <span>其中增强插件 / Worker</span>
          </div>
          <div>
            <strong>{inventory ? availableSkills.length : '—'}</strong>
            <span>可绑定业务 Skill</span>
          </div>
          <div>
            <strong>{inventory ? facts.publishedSkillIds.size : '—'}</strong>
            <span>租户员工已发布 Skill</span>
          </div>
        </aside>
      </header>

      <p
        className={styles.capabilityStatus}
        data-error={skillsError || !facts.measured ? 'true' : undefined}
        role="status"
      >
        {skillsLoading
          ? '正在读取实际能力状态…'
          : skillsError ||
            `${facts.workers.length} 个在线 Worker · 数据更新于 ${time(inventory?.checkedAt ?? null)}${!facts.measured ? ' · 运行配置未知或心跳已过期' : ''}`}
      </p>
      <DshUpgradeCapabilities
        onOpenEmployees={props.onOpenEmployees}
        inventory={inventory}
      />

      <div className={styles.capabilityTaxonomy}>
        <article>
          <strong>Runtime 组件</strong>
          <span>
            驱动 Agent、Session、模型调用和上下文管理，随 Runtime 运行。
          </span>
        </article>
        <article>
          <strong>Tool</strong>
          <span>提供可执行动作，每次调用都由 AllRice 按租户权限重新授权。</span>
        </article>
        <article>
          <strong>业务 Skill</strong>
          <span>
            告诉 Rice 何时、按什么方法工作，但不会自行扩大 Tool 权限。
          </span>
        </article>
      </div>

      <section className={styles.coreOverview}>
        <div>
          <span>DSH Restricted Runtime</span>
          <h2>{facts.componentCount} 个已安装配置组件 / Worker</h2>
          <p>
            读取 Worker 当前配置文件和本机安装包版本；表示新任务的组件配置，
            不等同于空闲时已有 DSH 进程装载。增强插件包含在组件总数内。
          </p>
        </div>
        <AdminButton
          type="button"
          onClick={() => setCoreOpen(true)}
          aria-haspopup="dialog"
        >
          查看实际组件
        </AdminButton>
      </section>

      <div className={styles.capabilityGroups}>
        <article className={styles.capabilityGroup}>
          <header>
            <div>
              <h2>租户员工实际发布</h2>
              <p>
                统计当前生效的用户分配版本；Skill 数量按 ID
                去重。已发布仍需在任务内校验成员权限、设备连接和具体操作授权。
              </p>
            </div>
          </header>
          <ul>
            {inventory?.publications.map((item) => (
              <li
                key={`${item.workspaceId}:${item.employeeName}:${item.version}`}
              >
                <div>
                  <strong>
                    {item.workspaceName} · {item.employeeName} v{item.version}
                  </strong>
                  <p>
                    {item.skillIds.length} 个 Skill · {item.toolNames.length}{' '}
                    个工具
                  </p>
                </div>
                <span>
                  {item.policyEnabled && item.policyMode === 'execute'
                    ? '执行策略已开启'
                    : '执行策略未开启'}
                </span>
              </li>
            ))}
          </ul>
          {!inventory?.publications.length ? (
            <p className={styles.capabilityStatus}>
              {inventory ? '暂无生效的租户员工发布' : '发布状态未知'}
            </p>
          ) : null}
        </article>
        {allrice ? <CapabilityGroupCard group={allrice} /> : null}

        <article className={styles.capabilityGroup} data-source="skills">
          <header>
            <div>
              <h2>平台业务 Skill 目录</h2>
              <p>
                Skill 是给 Employee 的工作方法，不是 DSH
                插件。这里显示平台已审核且可用的目录；只有绑定并发布给 Employee
                后，才会进入对应租户 Runtime。
              </p>
            </div>
            <AdminButton type="button" onClick={props.onOpenEmployees}>
              前往 AI 员工装配
            </AdminButton>
          </header>
          {skillsLoading ? (
            <p className={styles.capabilityStatus}>正在读取平台 Skill 目录…</p>
          ) : skillsError ? (
            <p className={styles.capabilityStatus} data-error="true">
              {skillsError}
            </p>
          ) : availableSkills.length ? (
            <ul>
              {availableSkills.map((skill) => (
                <li key={skill.id}>
                  <div>
                    <strong>{skill.name}</strong>
                    <code>
                      {skill.version} · {skill.checksum.slice(0, 20)}…
                    </code>
                    <p>
                      {skill.description}
                      {skill.requiredToolRefs.length
                        ? ` 所需 Tool：${skill.requiredToolRefs.join('、')}。`
                        : ' 不依赖额外 Tool。'}
                    </p>
                  </div>
                  <span>
                    {facts.publishedSkillIds.has(skill.id)
                      ? '已发布到租户员工'
                      : '目录可用 · 尚未发布'}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.capabilityStatus}>
              当前没有可绑定的业务 Skill。
            </p>
          )}
        </article>

        {blocked ? <CapabilityGroupCard group={blocked} /> : null}
      </div>

      <footer className={styles.capabilityFooter}>
        测试阶段升级能力默认开放，发现问题及时修复。此页如实显示当前安装、配置与发布状态，
        “未开启”或“未发布”代表仍需落实的开放项。
      </footer>

      {coreOpen ? (
        <AdminDialog
          title="Worker 实际配置组件"
          size="wide"
          onClose={() => setCoreOpen(false)}
        >
          <section className={styles.coreContents}>
            <p className={styles.capabilityStatus}>
              逐个 Worker
              显示安装版本和配置状态；停用、条件加载及缺失的组件不计入已配置总数。
            </p>
            {inventory?.workers.map((worker) => (
              <div key={worker.workerId}>
                <p className={styles.capabilityStatus}>
                  Worker {worker.workerId.slice(0, 8)} · DSH{' '}
                  {worker.version ?? '未知'} ·{' '}
                  {worker.online ? '在线' : '心跳过期'} ·{' '}
                  {time(worker.observedAt)} ·{' '}
                  {worker.releaseSha?.slice(0, 7) ?? '构建未知'}
                </p>
                {worker.profileStatus !== 'read' ? (
                  <p className={styles.capabilityStatus}>当前配置无法核实</p>
                ) : null}
                <ul>
                  {worker.components.map((component) => (
                    <li key={component.id}>
                      <div>
                        <strong>{component.id}</strong>
                        <code>
                          {component.packageName} ·{' '}
                          {component.version ?? '未安装'}
                        </code>
                      </div>
                      <span>
                        {!worker.online
                          ? '历史记录'
                          : {
                              configured: '已安装 · 已配置',
                              disabled: '配置已停用',
                              conditional: '条件加载 · 待运行核实',
                              missing: '安装包缺失',
                            }[component.state]}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {!inventory?.workers.length ? (
              <p className={styles.capabilityStatus}>暂无 Worker 上报</p>
            ) : null}
          </section>
        </AdminDialog>
      ) : null}
    </section>
  );
}
