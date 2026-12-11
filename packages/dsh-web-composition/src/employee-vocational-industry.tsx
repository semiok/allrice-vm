import { Badge, Button, StatusNotice } from '@allrice/ui/workbench';
import {
  IconAgentPresetOutlineRegular,
  IconChecklistOutlineRegular,
  IconListPenOutlineRegular,
  IconSearchOutlineRegular,
  IconSkillOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  IndustryPackId,
  IndustryPackVolumeHealth,
  MeIndustryPackView,
} from '@allrice/contracts';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  invalidateIndustryPackCache,
  readScopedIndustryPacks,
  subscribeIndustryPackChanges,
  updateMeIndustryPackEmployees,
} from './employee-science-pack-http';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  groupVocationalEntries,
  VocationalCatalogGroups,
  VocationalCategorySidebar,
} from './employee-vocational-category-sidebar';
import {
  VocationalEmployeePicker,
  type EmployeeBindingReceipt,
} from './employee-vocational-controls';
import { EmployeeVocationalDialog } from './employee-vocational-dialog';
import {
  panelReadAccessLoss,
  panelReadRetryable,
  panelReadStatus,
  type VocationalPanelCache,
} from './employee-vocational-panel-cache';
import type { VocationalSkillScope } from './employee-vocational-skills-http';
import css from './employee-vocational-catalog.module.css';

const memberKinds = {
  software: '软件与计算环境',
  datasets: '参考数据集与赝势库',
  models: '机器学习势模型',
  scienceSkills: '专用技能',
  qualityRules: '交付质检规则',
  examples: '示例任务',
  skills: '通用技能',
  workflows: '工作流程',
  plugins: '应用插件',
} as const;

export type IndustryMemberKind = keyof typeof memberKinds;

type IndustryMember = Readonly<{
  id: string;
  kind: IndustryMemberKind;
  title: string;
  description: string;
  meta?: string;
  details?: ReactNode;
  draftPrompt?: string;
  action?: ReactNode;
}>;

export type VocationalIndustryPackage = Readonly<{
  id: string;
  packId?: IndustryPackId;
  title: string;
  shortTitle?: string;
  description: string;
  version?: string;
  memoryTierMiB?: number;
  revision?: number;
  releaseDigest?: string;
  volumeHealth?: IndustryPackVolumeHealth;
  canManage?: boolean;
  environment: readonly string[];
  enabledEmployeeIds: readonly string[];
  members: readonly IndustryMember[];
}>;

const VOLUME_HEALTH_BADGE: Record<
  IndustryPackVolumeHealth,
  { label: string; tone: 'neutral' | 'danger' }
> = {
  mounted: { label: '计算盘已验签', tone: 'neutral' },
  pending_host_probe: { label: '启动时验封挂载', tone: 'neutral' },
  degraded_missing_disk: { label: '环境盘未就绪', tone: 'danger' },
};

function shortDigest(digest: string) {
  return digest.length > 26
    ? `${digest.slice(0, 18)}…${digest.slice(-6)}`
    : digest;
}

function mapPackToVocationalPackage(
  pack: MeIndustryPackView,
): VocationalIndustryPackage {
  const enabledEmployeeIds = pack.employees
    .filter((entry) => entry.enabled)
    .map((entry) => entry.instanceId);

  const members: IndustryMember[] = [
    ...pack.catalog.software.map((item) => ({
      id: `software:${item.id}`,
      kind: 'software' as const,
      title: `${item.name} ${item.version}`,
      description: item.summary,
      meta: `环境 ${item.envArtifactId} · ${item.memoryHintMiB} MiB · 随所属行业包统一启停`,
      details: (
        <dl className={css.industryMeta}>
          <dt>软件版本</dt>
          <dd>{item.version}</dd>
          <dt>只读环境盘</dt>
          <dd className={css.industryCode}>{item.envArtifactId}</dd>
          <dt>推荐内存档</dt>
          <dd>{item.memoryHintMiB} MiB</dd>
          <dt>开源许可</dt>
          <dd>{item.license}</dd>
          <dt>推荐参数</dt>
          <dd className={css.industryCode}>{item.recommendedParams}</dd>
        </dl>
      ),
    })),
    ...pack.catalog.datasets.map((item) => ({
      id: `dataset:${item.id}`,
      kind: 'datasets' as const,
      title: item.name,
      description: item.summary,
      meta: `${item.mode === 'local-ro' ? '离线只读盘' : '宿主代理'} · ${item.license} · 随所属行业包统一启停`,
      details: (
        <dl className={css.industryMeta}>
          <dt>版本</dt>
          <dd>{item.version}</dd>
          <dt>访问模式</dt>
          <dd>
            {item.mode === 'local-ro'
              ? '本地离线只读卷（ro,noexec）'
              : '宿主受控出网代理'}
          </dd>
          {item.volumeArtifactId && (
            <>
              <dt>只读数据盘</dt>
              <dd className={css.industryCode}>{item.volumeArtifactId}</dd>
            </>
          )}
          {item.sha256 && (
            <>
              <dt>SHA-256</dt>
              <dd className={css.industryCode}>{shortDigest(item.sha256)}</dd>
            </>
          )}
          <dt>许可</dt>
          <dd>{item.license}</dd>
        </dl>
      ),
    })),
    ...pack.catalog.models.map((item) => ({
      id: `model:${item.id}`,
      kind: 'models' as const,
      title: `${item.name} ${item.version}`,
      description: item.summary,
      meta: `${item.memoryHintMiB} MiB 档 · ${item.license} · 随所属行业包统一启停`,
      details: (
        <dl className={css.industryMeta}>
          <dt>模型版本</dt>
          <dd>{item.version}</dd>
          <dt>权重许可</dt>
          <dd>{item.license}</dd>
          <dt>建议内存档</dt>
          <dd>{item.memoryHintMiB} MiB</dd>
          <dt>只读卷</dt>
          <dd className={css.industryCode}>{item.volumeArtifactId}</dd>
          <dt>SHA-256</dt>
          <dd className={css.industryCode}>{shortDigest(item.sha256)}</dd>
          <dt>运行参数</dt>
          <dd className={css.industryCode}>{item.recommendedParams}</dd>
        </dl>
      ),
    })),
    ...pack.catalog.skills.map((item) => ({
      id: `skill:${item.id}`,
      kind: 'scienceSkills' as const,
      title: item.title,
      description: item.summary,
      meta: `${item.category} · 随所属行业包统一启停`,
      draftPrompt: item.exampleTask,
      details: (
        <dl className={css.industryMeta}>
          <dt>技能标识</dt>
          <dd className={css.industryCode}>{item.name}</dd>
          <dt>任务编号</dt>
          <dd>{item.matIds.join(' / ')}</dd>
          <dt>交付对象</dt>
          <dd className={css.industryCode}>{item.deliverableType}</dd>
          <dt>运行环境盘</dt>
          <dd className={css.industryCode}>{item.envArtifactId}</dd>
          <dt>示例任务</dt>
          <dd>{item.exampleTask}</dd>
        </dl>
      ),
    })),
    ...pack.catalog.qualityRules.map((item) => ({
      id: `rule:${item.id}`,
      kind: 'qualityRules' as const,
      title: item.name,
      description: item.summary,
      meta: `${item.level} · 随所属行业包统一启停`,
      details: (
        <dl className={css.industryMeta}>
          <dt>规则级别</dt>
          <dd>{item.level}</dd>
          <dt>适用范围</dt>
          <dd>{item.scope}</dd>
        </dl>
      ),
    })),
    ...pack.catalog.examples.map((item) => ({
      id: `example:${item.id}`,
      kind: 'examples' as const,
      title: item.title,
      description: item.summary,
      meta: `${item.matId} · 点击详情可一键回填草稿 · 随所属行业包统一启停`,
      draftPrompt: item.draftPrompt,
      details: (
        <dl className={css.industryMeta}>
          <dt>示例编号</dt>
          <dd>{item.matId}</dd>
          <dt>推荐参数</dt>
          <dd className={css.industryCode}>{item.recommendedParams}</dd>
          <dt>交付对象</dt>
          <dd className={css.industryCode}>{item.deliverableType}</dd>
          <dt>草稿内容</dt>
          <dd>{item.draftPrompt}</dd>
        </dl>
      ),
    })),
  ];

  const envVolumes = pack.volumes.filter((v) => v.role === 'env').length;
  const dataVolumes = pack.volumes.filter((v) => v.role === 'data').length;
  return {
    id: pack.packId,
    packId: pack.packId,
    title: pack.displayName,
    shortTitle: pack.shortName,
    description: pack.description,
    version: pack.contentVersion,
    memoryTierMiB: pack.memoryTierMiB,
    revision: pack.revision,
    releaseDigest: pack.releaseDigest,
    volumeHealth: pack.volumeHealth,
    canManage: pack.canManage,
    environment: [
      `v${pack.contentVersion}`,
      `${pack.memoryTierMiB} MiB 档`,
      `${envVolumes} 块环境盘 / ${dataVolumes} 块只读数据盘`,
    ],
    enabledEmployeeIds,
    members,
  };
}

export function useVocationalIndustryPacks({
  scope,
  scopeSignal,
  cache,
  refresh,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  cache: VocationalPanelCache;
  refresh: number;
}) {
  const [rawPacks, setRawPacks] = useState<readonly MeIndustryPackView[]>(
    () =>
      cache.get<readonly MeIndustryPackView[]>(scope, 'industry-packs') ?? [],
  );
  const [loaded, setLoaded] = useState(
    () => cache.get(scope, 'industry-packs') !== undefined,
  );
  const [failed, setFailed] = useState<'retry' | 'error'>();
  const [saving, setSaving] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    return subscribeIndustryPackChanges(() => {
      cache.invalidate('industry-packs');
      setReloadTick((value) => value + 1);
    }, scopeSignal);
  }, [cache, scopeSignal]);

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    setFailed(undefined);
    void cache
      .load(
        scope,
        'industry-packs',
        signal,
        async (active) => {
          // VocationalPanelCache owns panel caching/invalidation; always bypass
          // the separate 30s mention-scoped cache here so cache.reset() or
          // cache.invalidate() always reads fresh server state.
          const response = await readScopedIndustryPacks(scope, active, {
            bypassCache: true,
          });
          return response.packs;
        },
        refresh > 0 || reloadTick > 0 ? { revalidate: true } : undefined,
      )
      .then(
        (next) => {
          if (signal.aborted) return;
          setRawPacks(next);
          setLoaded(true);
          setFailed(undefined);
        },
        (error) => {
          if (signal.aborted || cache.blocked(scope)) return;
          if (error instanceof DOMException && error.name === 'AbortError') {
            setLoaded(true);
            setFailed('retry');
            return;
          }
          if (!panelReadRetryable(error)) {
            setRawPacks([]);
            invalidateIndustryPackCache();
          }
          setLoaded(true);
          setFailed(panelReadRetryable(error) ? 'retry' : 'error');
        },
      );
    return () => read.abort();
  }, [cache, scope, scopeSignal, refresh, reloadTick]);

  const packages = useMemo(
    () => rawPacks.map(mapPackToVocationalPackage),
    [rawPacks],
  );

  const setEmployees = useCallback(
    async (
      packageId: string,
      employeeIds: readonly string[],
      enabled: boolean,
      receipt?: EmployeeBindingReceipt,
    ): Promise<boolean> => {
      const target = rawPacks.find((pack) => pack.packId === packageId);
      if (!target || !employeeIds.length) return false;
      setSaving(true);
      try {
        const result = await updateMeIndustryPackEmployees(
          scope,
          target.packId,
          {
            employeeIds,
            enabled,
            expectedRevision: target.revision,
          },
          scopeSignal,
        );
        if (scopeSignal.aborted) return false;
        setRawPacks((previous) =>
          previous.map((pack) =>
            pack.packId === result.packId
              ? {
                  ...pack,
                  revision: result.revision,
                  employees: result.employees,
                }
              : pack,
          ),
        );
        for (const id of employeeIds) receipt?.(id);
        cache.invalidate('industry-packs');
        return true;
      } catch (error) {
        if (!scopeSignal.aborted) {
          const status = panelReadStatus(error);
          const accessLoss = panelReadAccessLoss(error);
          if (accessLoss !== undefined || status === 401 || status === 410) {
            cache.readFailed(scope, 'industry-packs', error);
          } else if (status === 409 || status === 403 || status === 404) {
            // Company disabled the pack (409 PACK_NOT_ENABLED), revision changed (409),
            // or targeted employee changed: refresh industry packs cleanly without
            // locking unrelated Vocational Center tabs.
            invalidateIndustryPackCache();
            cache.invalidate('industry-packs');
            setReloadTick((value) => value + 1);
          }
        }
        return false;
      } finally {
        if (!scopeSignal.aborted) setSaving(false);
      }
    },
    [cache, rawPacks, scope, scopeSignal],
  );

  const retry = useCallback(() => {
    invalidateIndustryPackCache();
    cache.invalidate('industry-packs');
    setReloadTick((value) => value + 1);
  }, [cache]);

  return {
    packages,
    loading: !loaded && !failed,
    failed,
    saving,
    retry,
    setEmployees,
  };
}

export function independentVocationalEntries<T extends { id: string }>(
  items: readonly T[],
  packages: readonly VocationalIndustryPackage[],
  kind: IndustryMemberKind,
) {
  const bundled = new Set(
    packages.flatMap(({ members }) =>
      members.filter((member) => member.kind === kind).map(({ id }) => id),
    ),
  );
  return items.filter(({ id }) => !bundled.has(id));
}

function memberIcon(kind: IndustryMemberKind) {
  if (kind === 'datasets') return <IconSearchOutlineRegular size={16} />;
  if (kind === 'models') return <IconAgentPresetOutlineRegular size={16} />;
  if (kind === 'qualityRules' || kind === 'workflows')
    return <IconChecklistOutlineRegular size={16} />;
  if (kind === 'examples') return <IconListPenOutlineRegular size={16} />;
  return <IconSkillOutlineRegular size={16} />;
}

export function EmployeeVocationalIndustry({
  packages,
  employees,
  activeEmployeeId,
  loading,
  failed,
  saving,
  onRetry,
  stageDraft,
  setEmployees,
}: {
  packages: readonly VocationalIndustryPackage[];
  employees: readonly { id: string; name: string }[];
  activeEmployeeId?: string;
  loading?: boolean;
  failed?: 'retry' | 'error';
  saving?: boolean;
  onRetry?(): void;
  stageDraft?(text: string): boolean;
  setEmployees?(
    packageId: string,
    employeeIds: readonly string[],
    enabled: boolean,
    receipt?: EmployeeBindingReceipt,
  ): Promise<boolean | void>;
}) {
  const [active, setActive] = useState('');
  const [activeGroup, setActiveGroup] = useState('all');
  const [opened, setOpened] = useState<{
    packageId: string;
    id: string;
    kind: IndustryMemberKind;
  }>();
  const [draftNotice, setDraftNotice] = useState<string>();
  const [saveFailed, setSaveFailed] = useState<string>();
  const opener = useRef<HTMLElement | null>(null);

  if (loading && !packages.length) {
    return (
      <p role="status" className={css.empty}>
        正在读取行业解决方案…
      </p>
    );
  }
  if (failed && !packages.length) {
    return (
      <div className={css.empty}>
        <p role="alert">暂时无法读取行业解决方案。</p>
        {failed === 'retry' && onRetry && (
          <Button type="button" variant="outline" onClick={onRetry}>
            重试
          </Button>
        )}
      </div>
    );
  }
  if (!packages.length) {
    return <p className={css.empty}>暂无已发布的行业能力。</p>;
  }

  const selectedPack = packages.find(({ id }) => id === opened?.packageId);
  const detail = selectedPack?.members.find(
    ({ id, kind }) => id === opened?.id && kind === opened?.kind,
  );
  const activeEmployeeEnabled =
    !activeEmployeeId ||
    !selectedPack ||
    selectedPack.enabledEmployeeIds.includes(activeEmployeeId);

  return (
    <>
      <VocationalCategorySidebar
        label="行业能力包"
        categories={packages.map(({ id, title, shortTitle, members }) => ({
          id,
          label: shortTitle ?? title,
          count: members.length,
        }))}
        active={active}
        onSelect={(next) => {
          setActive(next);
          setActiveGroup('all');
        }}
      >
        {(id) => {
          const current = packages.find((entry) => entry.id === id);
          if (!current) return null;
          const healthBadge = current.volumeHealth
            ? VOLUME_HEALTH_BADGE[current.volumeHealth]
            : undefined;
          const canTogglePack = Boolean(
            setEmployees && current.canManage !== false,
          );
          const allGroups = groupVocationalEntries(
            current.members,
            ({ kind }) => memberKinds[kind],
          );
          const showGroupFilter = Boolean(
            current.packId && allGroups.length > 1,
          );
          const visibleGroups =
            showGroupFilter && activeGroup !== 'all'
              ? allGroups.filter(({ title }) => title === activeGroup)
              : allGroups;
          return (
            <>
              <section
                className={css.industrySummary}
                aria-label={current.title}
              >
                <div className={css.industrySummaryHeader}>
                  <h2>{current.title}</h2>
                  {current.version && <Badge>v{current.version}</Badge>}
                  {current.memoryTierMiB && (
                    <Badge>{current.memoryTierMiB} MiB 档</Badge>
                  )}
                  {healthBadge && (
                    <Badge tone={healthBadge.tone}>{healthBadge.label}</Badge>
                  )}
                </div>
                <p>{current.description}</p>
                {current.packId && (
                  <p className={css.muted}>
                    整包一体随公司开通自动安装并默认对全部员工启用；单员工可整包停用或恢复，不拆单条技能或环境。
                  </p>
                )}
                {current.volumeHealth === 'degraded_missing_disk' && (
                  <StatusNotice tone="danger">
                    材料科研计算盘未就绪，暂不可运行计算任务，已归档成果仍可只读查看与评审。
                  </StatusNotice>
                )}
                {current.environment.length > 0 && (
                  <dl className={css.industryMeta}>
                    <dt>配套环境</dt>
                    <dd>{current.environment.join(' · ')}</dd>
                    {current.releaseDigest && (
                      <>
                        <dt>发布摘要</dt>
                        <dd className={css.industryCode}>
                          {shortDigest(current.releaseDigest)}
                        </dd>
                      </>
                    )}
                  </dl>
                )}
                <VocationalEmployeePicker
                  choices={employees.map(({ id: empId, name }) => ({
                    id: empId,
                    label: name,
                    checked: current.enabledEmployeeIds.includes(empId),
                    disabled: !canTogglePack,
                  }))}
                  disabled={!canTogglePack}
                  busy={saving}
                  commit={
                    canTogglePack && setEmployees
                      ? async (employeeIds, enabled, receipt) => {
                          setSaveFailed(undefined);
                          try {
                            const result = await setEmployees(
                              id,
                              employeeIds,
                              enabled,
                              receipt,
                            );
                            const ok = result !== false;
                            if (!ok) setSaveFailed(id);
                            return ok;
                          } catch {
                            setSaveFailed(id);
                            return false;
                          }
                        }
                      : undefined
                  }
                />
                {saveFailed === id && (
                  <StatusNotice tone="danger">
                    暂时无法保存行业包设置，请重试。
                  </StatusNotice>
                )}
              </section>
              {showGroupFilter && (
                <div
                  className={css.industryFilterBar}
                  role="group"
                  aria-label="行业内容分类筛选"
                >
                  <Button
                    type="button"
                    variant={activeGroup === 'all' ? 'default' : 'outline'}
                    onClick={() => setActiveGroup('all')}
                  >
                    全部内容 {current.members.length}
                  </Button>
                  {allGroups.map(({ title, entries }) => (
                    <Button
                      key={title}
                      type="button"
                      variant={activeGroup === title ? 'default' : 'outline'}
                      onClick={() => setActiveGroup(title)}
                    >
                      {title} {entries.length}
                    </Button>
                  ))}
                </div>
              )}
              <VocationalCatalogGroups
                groups={visibleGroups}
                render={(member) => (
                  <EmployeeVocationalCatalogCard
                    key={`${member.kind}:${member.id}`}
                    title={member.title}
                    description={member.description}
                    icon={memberIcon(member.kind)}
                    meta={member.meta ?? '随所属行业包统一启停'}
                    onDetails={(launcher) => {
                      opener.current = launcher;
                      setDraftNotice(undefined);
                      setOpened({
                        packageId: id,
                        kind: member.kind,
                        id: member.id,
                      });
                    }}
                  />
                )}
              />
            </>
          );
        }}
      </VocationalCategorySidebar>
      {detail && (
        <EmployeeVocationalDialog
          title={detail.title}
          description={selectedPack?.title}
          returnFocus={() =>
            opener.current?.isConnected ? opener.current : null
          }
          onClose={() => {
            setDraftNotice(undefined);
            setOpened(undefined);
          }}
          footer={
            detail.action ??
            (detail.draftPrompt && stageDraft ? (
              <Button
                type="button"
                disabled={
                  selectedPack?.volumeHealth === 'degraded_missing_disk' ||
                  !activeEmployeeEnabled
                }
                onClick={() => {
                  const applied = stageDraft(detail.draftPrompt!);
                  if (applied) {
                    setDraftNotice(undefined);
                    setOpened(undefined);
                  } else {
                    setDraftNotice('当前对话有草稿或正在提交，原输入已保留。');
                  }
                }}
              >
                用这个例子
              </Button>
            ) : undefined)
          }
        >
          <p>{detail.description}</p>
          {detail.details}
          {detail.draftPrompt && !activeEmployeeEnabled && (
            <StatusNotice>为当前员工启用后，可带入对话。</StatusNotice>
          )}
          {draftNotice && (
            <StatusNotice tone="danger">{draftNotice}</StatusNotice>
          )}
          <StatusNotice>随所属行业包统一启停</StatusNotice>
        </EmployeeVocationalDialog>
      )}
    </>
  );
}
