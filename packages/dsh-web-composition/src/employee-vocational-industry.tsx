import {
  Badge,
  Button,
  CapabilityGrid,
  StatusNotice,
} from '@allrice/ui/workbench';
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
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  invalidateIndustryPackCache,
  readVocationalIndustryPacks,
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
import { VocationalSkillIcon } from './vocational-skill-icons/vocational-skill-icon';

const memberKinds = {
  software: '软件与计算环境',
  datasets: '参考数据集与赝势库',
  models: '机器学习势模型',
  scienceSkills: '专用技能',
  qualityRules: '交付质检规则',
  examples: '示例任务',
  skills: '通用技能',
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
  examplePrompt?: string;
  unavailable?: string;
  requiresLocalVolume?: boolean;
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

export const scienceGuideGroups = {
  datasets: {
    title: memberKinds.datasets,
    description: '晶体结构、材料参考数据与赝势。',
  },
  models: {
    title: memberKinds.models,
    description: '查阅模型权重、版本和适用条件。',
  },
  scienceSkills: {
    title: memberKinds.scienceSkills,
    description: '晶体建模、谱图分析、相图与阻抗谱等。',
  },
  examples: {
    title: memberKinds.examples,
    description: '把行业包的示例任务带入草稿。',
  },
} as const;

export type ScienceGuideGroup = keyof typeof scienceGuideGroups;
export type ScienceGuideEntry = Pick<
  IndustryMember,
  'id' | 'title' | 'description' | 'meta'
> & {
  kind: ScienceGuideGroup;
  prompt: string;
};

function referenceMember(member: IndustryMember) {
  return (
    member.kind === 'software' ||
    member.kind === 'datasets' ||
    member.kind === 'models'
  );
}

function industryDraftUnavailable(
  pack: VocationalIndustryPackage,
  member: IndustryMember,
  employeeId: string,
) {
  if (member.unavailable) return member.unavailable;
  if (!pack.enabledEmployeeIds.includes(employeeId))
    return '为当前员工启用后，可带入对话。';
  if (!referenceMember(member) && pack.volumeHealth === 'degraded_missing_disk')
    return '环境盘未就绪，暂时无法带入对话。';
}

function industryDraftPrompt(
  pack: VocationalIndustryPackage,
  member: IndustryMember,
  text: string,
) {
  if (referenceChecksAtStartup(pack, member))
    return `请先核对所需的只读资源是否已挂载且版本匹配。若资源不可用，请停在预检并说明缺少哪些资源。\n\n${text}`;
  return text;
}

function referenceChecksAtStartup(
  pack: VocationalIndustryPackage,
  member: IndustryMember,
) {
  return (
    referenceMember(member) &&
    pack.volumeHealth === 'pending_host_probe' &&
    member.requiresLocalVolume
  );
}

export function scienceGuideEntries(
  pack: MeIndustryPackView,
  employeeId: string,
): ScienceGuideEntry[] {
  const catalog = mapPackToVocationalPackage(pack);
  return catalog.members.flatMap((member) => {
    const { id, kind, title, description, meta, draftPrompt } = member;
    if (
      !Object.hasOwn(scienceGuideGroups, kind) ||
      !draftPrompt ||
      industryDraftUnavailable(catalog, member, employeeId)
    )
      return [];
    return [
      {
        id,
        kind: kind as ScienceGuideGroup,
        title,
        description,
        meta,
        prompt: industryDraftPrompt(catalog, member, draftPrompt),
      },
    ];
  });
}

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

const examplePrompts: Readonly<Partial<Record<string, string>>> = {
  qe: '请用 Quantum ESPRESSO 为硅原胞准备 SCF 输入，分别安排截断能和 k 点网格收敛测试。',
  lammps:
    '请用 LAMMPS 准备 FCC 铝超胞，列出体积应变、单位和 EAM 势文件的核对步骤。',
  pymatgen:
    '请用 pymatgen 与 ASE 标准化我提供的 CIF 并构建 2×2×2 超胞，回读核对元素和周期性。',
  gsas2:
    '请用 GSAS-II 检查我提供的粉末 XRD 数据，列出峰位、物相候选和分阶段精修计划。',
  spectra: '请对我提供的拉曼谱做基线校正和峰拟合，输出残差图与峰位表。',
  pycalphad:
    '请用 pycalphad 和 Al-Zn TDB 按成分扫描平衡相分数，并核对成分守恒。',
  'impedance-py':
    '请用 impedance.py 对我提供的 EIS 数据做 Lin-KK 检验，保留 20% 频点复验拟合。',
  'sssp-ref': '请从 SSSP 参考集中核对硅的 UPF 赝势版本、摘要和推荐截止能。',
  'cod-snapshot':
    '请在 COD 离线快照中查找与我提供的 XRD 峰位相符的 CIF，列出物相候选和来源。',
  'oqmd-alexandria':
    '请用 OQMD 与 Alexandria 核对给定材料的形成能和结构，标明方法差异与缺失值。',
  'materials-tdb':
    '请核对 Al-Zn TDB 的成分范围、单位和相名，选一个温度复核系联线。',
  'mp-proxy':
    '请通过 Materials Project 宿主代理检索我给出的材料，列出材料编号和公开数据出处。',
  'mace-mp0-small':
    '请用 MACE-MP-0 small 对给定无机结构进行单点能量和受力推断，注明权重版本。',
  'mattersim-1m':
    '请用 MatterSim-v1 1M 对我提供的晶体做初步结构松弛，报告收敛状态和最大受力。',
  chgnet:
    '请对我提供的电池正极结构用 CHGNet 做受限步数松弛，记录最大受力和权重版本。',
};

function mapPackToVocationalPackage(
  pack: MeIndustryPackView,
): VocationalIndustryPackage {
  const enabledEmployeeIds = pack.employees
    .filter((entry) => entry.enabled)
    .map((entry) => entry.instanceId);

  function localResourceStatus(artifactId: string | undefined) {
    if (!artifactId) return undefined;
    if (pack.volumeHealth === 'degraded_missing_disk')
      return '环境盘未就绪，暂时无法带入对话。';
    if (!pack.volumes.some((volume) => volume.artifactId === artifactId))
      return '需要的环境或资源待挂载。';
  }

  const members: IndustryMember[] = [
    ...pack.catalog.software.map((item) => ({
      id: `software:${item.id}`,
      kind: 'software' as const,
      title: `${item.name} ${item.version}`,
      description: item.summary,
      meta: `${item.memoryHintMiB} MiB 档 · ${item.license}`,
      draftPrompt: `请参考 ${item.name} ${item.version}，结合我提供的材料说明分析步骤和环境要求。`,
      examplePrompt: examplePrompts[item.id],
      requiresLocalVolume: item.requiresLocalVolume,
      unavailable: localResourceStatus(
        item.requiresLocalVolume ? item.envArtifactId : undefined,
      ),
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
      meta: `${item.mode === 'local-ro' ? '离线只读盘' : '宿主代理'} · ${item.license}`,
      draftPrompt: `请参考 ${item.name}（${item.version}），核对相关数据并注明来源与适用范围。`,
      examplePrompt: examplePrompts[item.id],
      requiresLocalVolume: item.requiresLocalVolume,
      unavailable: localResourceStatus(
        item.requiresLocalVolume ? item.volumeArtifactId : undefined,
      ),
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
      meta: `${item.memoryHintMiB} MiB 档 · ${item.license}`,
      draftPrompt: `请参考 ${item.name} ${item.version}，说明它对我提供的结构是否适用，并核对权重与计算条件。`,
      examplePrompt: examplePrompts[item.id],
      requiresLocalVolume: true,
      // The shared weights disk for MACE and CHGNet requires this separate runtime.
      unavailable:
        localResourceStatus(item.volumeArtifactId) ??
        (item.volumeArtifactId === 'materials-phase1-models'
          ? localResourceStatus('chem-mlip-cpu')
          : undefined),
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
      meta: item.category,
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
      meta: item.level,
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
      meta: item.matId,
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

const noIndustryPacks: readonly MeIndustryPackView[] = [];

export function useVocationalIndustryPacks({
  scope,
  scopeSignal,
  cache,
  refresh,
  canManage,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  cache: VocationalPanelCache;
  refresh: number;
  canManage: boolean;
}) {
  const subscribe = useCallback(
    (listener: () => void) => cache.subscribeIndustry(scope, listener),
    [cache, scope],
  );
  const revision = useSyncExternalStore(subscribe, () =>
    cache.industryRevision(scope),
  );
  const refreshRevision = useSyncExternalStore(subscribe, () =>
    cache.industryRefreshRevision(scope),
  );
  // Keep mounted controls on the confirmed cache value through revalidation.
  // Eviction removes their snapshot without waiting for a React state update.
  const cachedPacks = useSyncExternalStore(subscribe, () =>
    cache.getIndustryPacks(scope),
  );
  const [view, setView] = useState<{
    scope: VocationalSkillScope;
    revision: number;
    packs?: readonly MeIndustryPackView[];
    failed?: 'retry' | 'error';
  }>();
  const current =
    view?.scope === scope && view.revision === revision ? view : undefined;
  const packs = scope.loginSessionId ? cachedPacks : current?.packs;
  const rawPacks = packs ?? noIndustryPacks;
  const failed = current?.failed;
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, scopeSignal]);
    const revision = cache.industryRevision(scope);
    const superseded = () =>
      signal.aborted ||
      cache.industryRefreshRevision(scope) !== refreshRevision ||
      cache.blocked(scope);
    setView((previous) =>
      previous?.scope === scope &&
      previous.revision === revision &&
      previous.failed
        ? { ...previous, failed: undefined }
        : previous,
    );
    void cache
      .loadIndustryPacks(scope, signal, (active) =>
        readVocationalIndustryPacks(scope, active),
      )
      .then(
        (packs) => {
          if (!superseded() && cache.industryRevision(scope) === revision)
            setView(
              scope.loginSessionId ? undefined : { scope, revision, packs },
            );
        },
        (error) => {
          if (superseded()) return;
          const retryable =
            panelReadRetryable(error) ||
            (error instanceof DOMException && error.name === 'AbortError');
          if (!retryable) invalidateIndustryPackCache();
          const failedRevision = cache.industryRevision(scope);
          setView((previous) => ({
            scope,
            revision: failedRevision,
            packs:
              retryable &&
              previous?.scope === scope &&
              previous.revision === failedRevision
                ? previous.packs
                : undefined,
            failed: retryable ? 'retry' : 'error',
          }));
        },
      );
    return () => read.abort();
  }, [cache, scope, scopeSignal, refresh, refreshRevision]);

  const packages = useMemo(
    () =>
      rawPacks.map((pack) =>
        mapPackToVocationalPackage({
          ...pack,
          canManage: canManage && pack.canManage,
        }),
      ),
    [canManage, rawPacks],
  );
  const projectionCurrent = useCallback(
    () =>
      !scopeSignal.aborted &&
      cache.industryRevision(scope) === revision &&
      (!scope.loginSessionId || cache.retainsIndustryPacks(scope, rawPacks)),
    [cache, rawPacks, revision, scope, scopeSignal],
  );

  const setEmployees = useCallback(
    async (
      packageId: string,
      employeeIds: readonly string[],
      enabled: boolean,
      receipt?: EmployeeBindingReceipt,
    ): Promise<boolean> => {
      const target = rawPacks.find((pack) => pack.packId === packageId);
      if (
        !employeeIds.length ||
        !canManage ||
        !target?.canManage ||
        !projectionCurrent()
      )
        return false;
      setSaving(true);
      try {
        await updateMeIndustryPackEmployees(
          scope,
          target.packId,
          {
            employeeIds,
            enabled,
            expectedRevision: target.revision,
          },
          scopeSignal,
          {
            source: cache,
            apply: (result) =>
              !scopeSignal.aborted &&
              cache.confirmIndustryEmployees(scope, revision, result),
          },
        );
        if (scopeSignal.aborted) return false;
        for (const id of employeeIds) receipt?.(id);
        return true;
      } catch (error) {
        if (!scopeSignal.aborted) {
          const status = panelReadStatus(error);
          const accessLoss = panelReadAccessLoss(error);
          if (accessLoss !== undefined || status === 401 || status === 410) {
            cache.readFailed(scope, 'industry-packs', error);
          } else if (status === 409 || status === 403 || status === 404) {
            // A refusal makes the previous package or employee projection stale.
            invalidateIndustryPackCache();
            if (cache.industryRevision(scope) === revision)
              cache.invalidate('industry-packs');
          }
        }
        return false;
      } finally {
        if (!scopeSignal.aborted) setSaving(false);
      }
    },
    [
      cache,
      canManage,
      projectionCurrent,
      rawPacks,
      revision,
      scope,
      scopeSignal,
    ],
  );

  const retry = useCallback(() => {
    invalidateIndustryPackCache();
    cache.invalidate('industry-packs');
  }, [cache]);

  return {
    packages,
    loading: packs === undefined && !failed,
    failed,
    saving,
    retry,
    projectionCurrent,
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

function memberIcon(packId: string, member: IndustryMember) {
  return {
    kind: 'member' as const,
    packId,
    memberId: member.id,
    title: member.title,
    description: member.description,
    category: memberKinds[member.kind],
    example: member.kind === 'examples',
  };
}

export function VocationalCatalogSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      aria-busy="true"
      data-slot="vocational-catalog-skeleton"
    >
      <div aria-hidden="true" className={css.directory}>
        <div className={css.skeletonFilters}>
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className={css.skeletonFilter}>
              <span />
              <span />
            </div>
          ))}
        </div>
        <div className={css.categoryContent}>
          <div className={css.groupHeading}>
            <span className={css.skeletonHeading} />
          </div>
          <CapabilityGrid className={css.catalogGrid}>
            {[0, 1, 2].map((card) => (
              <span key={card} className={css.skeletonCard}>
                <span className={css.skeletonCardRow}>
                  <span className={css.skeletonIcon} />
                  <span className={css.skeletonTitle} />
                </span>
                <span className={css.skeletonDescription}>
                  <span />
                  <span />
                </span>
                <span className={css.skeletonCardRow}>
                  <span className={css.skeletonMeta} />
                  <span className={css.skeletonAction} />
                </span>
              </span>
            ))}
          </CapabilityGrid>
        </div>
      </div>
    </div>
  );
}

export function EmployeeVocationalIndustry({
  packages,
  initialPackId,
  employees,
  activeEmployeeId,
  loading,
  failed,
  saving,
  onRetry,
  stageDraft,
  projectionCurrent,
  setEmployees,
}: {
  packages: readonly VocationalIndustryPackage[];
  initialPackId?: string;
  employees: readonly { id: string; name: string }[];
  activeEmployeeId?: string;
  loading?: boolean;
  failed?: 'retry' | 'error';
  saving?: boolean;
  onRetry?(): void;
  stageDraft?(text: string): boolean;
  projectionCurrent?(): boolean;
  setEmployees?(
    packageId: string,
    employeeIds: readonly string[],
    enabled: boolean,
    receipt?: EmployeeBindingReceipt,
  ): Promise<boolean | void>;
}) {
  const [active, setActive] = useState(initialPackId ?? '');
  const [activeGroup, setActiveGroup] = useState('all');
  const [opened, setOpened] = useState<{
    packageId: string;
    id: string;
    kind: IndustryMemberKind;
  }>();
  const [draftNotice, setDraftNotice] = useState<string>();
  const [saveFailed, setSaveFailed] = useState<string>();
  const opener = useRef<HTMLElement | null>(null);

  if (loading && !packages.length)
    return <VocationalCatalogSkeleton label="正在读取行业解决方案" />;
  if (failed && !packages.length) {
    return (
      <div className={css.empty}>
        <StatusNotice tone="danger">暂时无法读取行业解决方案。</StatusNotice>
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
  const isReference = detail && referenceMember(detail);
  const checksAtStartup =
    selectedPack && detail && referenceChecksAtStartup(selectedPack, detail);
  let draftUnavailable = detail?.unavailable;
  if (detail?.draftPrompt) {
    if (!stageDraft || !activeEmployeeId)
      draftUnavailable = '请先打开员工对话。';
    else if (selectedPack)
      draftUnavailable = industryDraftUnavailable(
        selectedPack,
        detail,
        activeEmployeeId,
      );
  }

  function applyDraft(text: string) {
    if (
      draftUnavailable ||
      !selectedPack ||
      !detail ||
      projectionCurrent?.() === false
    )
      return;
    const prompt = industryDraftPrompt(selectedPack, detail, text);
    if (stageDraft?.(prompt)) {
      setDraftNotice(undefined);
      setOpened(undefined);
    } else {
      setDraftNotice('当前对话有草稿或正在提交，原输入已保留。');
    }
  }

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
                  <div className={css.detailTitle}>
                    <VocationalSkillIcon
                      input={{
                        kind: 'pack',
                        packId: current.packId ?? current.id,
                        title: current.title,
                        description: current.description,
                        category: '行业能力',
                      }}
                    />
                    <h2>{current.title}</h2>
                  </div>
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
                  collapsible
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
                    variant="outline"
                    className={css.industryFilter}
                    aria-pressed={activeGroup === 'all'}
                    onClick={() => setActiveGroup('all')}
                  >
                    全部内容 {current.members.length}
                  </Button>
                  {allGroups.map(({ title, entries }) => (
                    <Button
                      key={title}
                      type="button"
                      variant="outline"
                      className={css.industryFilter}
                      aria-pressed={activeGroup === title}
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
                    icon={memberIcon(current.packId ?? current.id, member)}
                    meta={member.meta}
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
      {detail && selectedPack && (
        <EmployeeVocationalDialog
          title={detail.title}
          description={selectedPack.title}
          icon={memberIcon(selectedPack.packId ?? selectedPack.id, detail)}
          returnFocus={() =>
            opener.current?.isConnected ? opener.current : null
          }
          onClose={() => {
            setDraftNotice(undefined);
            setOpened(undefined);
          }}
          footer={
            detail.action ??
            (detail.draftPrompt && (isReference || stageDraft) ? (
              <Button
                type="button"
                disabled={Boolean(draftUnavailable)}
                onClick={() => applyDraft(detail.draftPrompt!)}
              >
                {isReference ? '引用到对话' : '用这个例子'}
              </Button>
            ) : undefined)
          }
        >
          <p>{detail.description}</p>
          {detail.details}
          {detail.examplePrompt && (
            <section className={css.workflowExamples} aria-label="示例任务">
              <strong>示例任务</strong>
              <Button
                type="button"
                variant="outline"
                className={css.workflowExample}
                disabled={Boolean(draftUnavailable)}
                onClick={() => applyDraft(detail.examplePrompt!)}
              >
                <span>{detail.examplePrompt}</span>
              </Button>
            </section>
          )}
          {draftUnavailable ? (
            <StatusNotice>{draftUnavailable}</StatusNotice>
          ) : checksAtStartup ? (
            <StatusNotice>
              所需资源会在员工环境启动时验封。草稿会先核对挂载和版本。
            </StatusNotice>
          ) : null}
          {draftNotice && (
            <StatusNotice tone="danger">{draftNotice}</StatusNotice>
          )}
          <StatusNotice>随所属行业包统一启停</StatusNotice>
        </EmployeeVocationalDialog>
      )}
    </>
  );
}
