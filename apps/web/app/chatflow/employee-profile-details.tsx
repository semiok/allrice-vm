'use client';
import { useId, useState, type ReactNode } from 'react';
import type {
  EmployeeAccentColor,
  EmployeeDetails,
  EmployeeContentReference,
  EmployeeResolvedContent,
  ReferenceSelection,
  ContentOwnership,
} from '@allrice/contracts';
import {
  Badge,
  Button,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  IconEditOutlineRegular,
  IconSparkleRegular,
  IconShieldOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { EmployeePersonaCard } from './employee-persona-card';
import { canEditEmployeePersona } from './employee-profile-form';
import {
  createEmployeeScenePrompt,
  adjustEmployeeContentPrompt,
} from './employee-detail-prompts';
import css from './employee-profile-details.module.css';

export interface EmployeeProfileDetailsData {
  name: string;
  description: string;
  appearance?: { accentColor?: EmployeeAccentColor };
  identity: {
    role: string;
    mission: string;
    workStyle: string;
    behaviorRules: string[];
    safetyBoundaries: string[];
  };
  skills: Array<{
    id: string;
    name: string;
    description: string;
  }>;
  model: {
    harness: 'dsh';
    provider: string;
    model: string;
    reasoningEffort: string;
  };
}

const sectionNames = {
  requirements: '执行要求',
  procedures: '执行流程',
  references: '参考资料',
};
type Section = keyof typeof sectionNames;
const sectionFor = (kind: EmployeeContentReference['sourceKind']): Section =>
  kind === 'requirement' || kind === 'company_rule'
    ? 'requirements'
    : kind === 'procedure' || kind === 'workflow'
      ? 'procedures'
      : 'references';
const exactKey = (ref: EmployeeContentReference) =>
  `${ref.sourceKind}/${ref.contentId}/${ref.revisionId}/${ref.digest}`;
const scopeNames = {
  platform: '平台',
  company: '公司',
  department: '部门',
  personal: '个人',
};
const procedureGroups = [
  {
    kind: 'procedure',
    title: '文字流程',
    description: '用文字说明工作方法，由 AI 结合当前任务灵活执行。',
    empty: '暂无已生效的文字流程。',
  },
] as const;

export function ContentSourceBadge({
  scope,
  canMaintain,
}: {
  scope: ContentOwnership['scope'] | null;
  canMaintain: boolean;
}) {
  const maintainable = canMaintain && scope !== null && scope !== 'platform';
  return (
    <Badge data-maintenance={maintainable ? scope : 'readonly'}>
      {scope !== 'personal' || !maintainable ? (
        <IconShieldOutlineRegular size={13} />
      ) : null}
      {scope
        ? scope === 'personal'
          ? `个人${maintainable ? '' : '只读'}`
          : `${scopeNames[scope]}继承`
        : '已有授权引用'}
    </Badge>
  );
}

export function EmployeeProfileSkeletonBlock({
  className,
}: {
  className?: string;
}) {
  return (
    <span
      className={
        className ? `${css.skeletonBlock} ${className}` : css.skeletonBlock
      }
      aria-hidden="true"
    />
  );
}

export function EmployeeProfileSkeleton() {
  return (
    <div
      className={`${css.details} ${css.skeleton}`}
      role="status"
      aria-label="正在加载员工详情"
      aria-busy="true"
    >
      <div className={css.intro} aria-hidden="true">
        <div className={css.identity}>
          <EmployeeProfileSkeletonBlock className={css.skeletonAvatar} />
          <div className={css.identityText}>
            <EmployeeProfileSkeletonBlock className={css.skeletonName} />
            <EmployeeProfileSkeletonBlock className={css.skeletonMission} />
          </div>
        </div>
        <div className={css.skeletonPersona}>
          <EmployeeProfileSkeletonBlock />
          <EmployeeProfileSkeletonBlock />
        </div>
      </div>
      <div className={css.workArea} aria-hidden="true">
        <div className={css.sceneRail}>
          <EmployeeProfileSkeletonBlock className={css.skeletonName} />
          <EmployeeProfileSkeletonBlock className={css.skeletonScene} />
        </div>
        <div className={css.workMain}>
          <div className={css.skeletonTabs}>
            {Array.from({ length: 3 }, (_, index) => (
              <EmployeeProfileSkeletonBlock key={index} />
            ))}
          </div>
          <div className={css.skeletonLines}>
            {Array.from({ length: 6 }, (_, index) => (
              <EmployeeProfileSkeletonBlock key={index} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function EmployeeProfileDetails({
  details,
  onPreview,
  view = 'personal',
  flatPersona = false,
  memoryEntry,
  sceneContent,
  onEdit,
  onPrepare,
}: {
  details: EmployeeDetails;
  onPreview: (reference: ReferenceSelection) => void;
  view?: 'personal' | 'shared';
  flatPersona?: boolean;
  memoryEntry?: ReactNode;
  sceneContent?: ReactNode;
  onEdit?: () => void;
  onPrepare?: (text: string) => void;
}) {
  const { profile, content } = details;
  const [section, setSection] = useState<Section>('requirements');
  const [sceneId, setSceneId] = useState('');
  const tabsId = useId();
  const personal =
    view === 'personal' &&
    profile.kind === 'custom' &&
    profile.canMaintainPersonal;
  const publishedRules = content.platform.revisionId
    ? content.platform.requirements
    : [...profile.identity.behaviorRules, ...profile.identity.safetyBoundaries];
  const scene = content.scenes.find((s) => s.id === sceneId);
  const wanted = new Map(
    [...content.common, ...(scene?.references ?? [])].map((ref) => [
      exactKey(ref),
      ref,
    ]),
  );
  const sources = new Map(
    content.sources.map((source) => [exactKey(source.reference), source]),
  );
  const selected: EmployeeResolvedContent[] = [...wanted].map(
    ([key, ref]) =>
      sources.get(key) ?? {
        reference: ref,
        available: false,
        ownership: null,
        canMaintain: false,
      },
  );
  const rows = selected.filter(
    (source) => sectionFor(source.reference.sourceKind) === section,
  );
  const prepareContent =
    personal && onPrepare
      ? (source: EmployeeResolvedContent) =>
          onPrepare(
            adjustEmployeeContentPrompt({
              employeeName: profile.name,
              sceneName: content.common.some(
                (reference) =>
                  exactKey(reference) === exactKey(source.reference),
              )
                ? undefined
                : scene?.name,
              source,
            }),
          )
      : undefined;
  const editAction =
    view === 'personal' && canEditEmployeePersona(profile) && onEdit ? (
      <Button
        variant="outline"
        aria-label="编辑员工"
        startIcon={<IconEditOutlineRegular size={16} />}
        onClick={onEdit}
      >
        编辑
      </Button>
    ) : null;
  if (view === 'personal' && sceneContent !== undefined)
    return (
      <div className={css.details}>
        <EmployeePersonaCard
          profile={profile}
          flat={flatPersona}
          view={view}
          memoryEntry={view === 'personal' ? memoryEntry : undefined}
          editAction={editAction}
        />
        {sceneContent}
      </div>
    );
  return (
    <div className={css.details}>
      {view === 'shared' && (
        <p className={css.notice}>
          已配发基础人设与公司／部门共享内容。个人名称、人设、偏好、场景和资料由本人查看，不在组织视图中展示。
        </p>
      )}
      <EmployeePersonaCard
        profile={profile}
        view={view}
        memoryEntry={view === 'personal' ? memoryEntry : undefined}
        editAction={editAction}
      />
      <section className={css.workArea} aria-label="工作场景与内容">
        <aside className={css.sceneRail} aria-label="工作场景导航">
          <h4>工作场景</h4>
          <div className={css.sceneList} role="group" aria-label="工作场景">
            <Button
              variant={!scene ? 'installed' : 'outline'}
              type="button"
              className={css.sceneButton}
              aria-pressed={!scene}
              onClick={() => setSceneId('')}
            >
              通用内容
            </Button>
            {content.scenes.map((entry) => (
              <Button
                variant={sceneId === entry.id ? 'installed' : 'outline'}
                key={entry.id}
                type="button"
                className={css.sceneButton}
                aria-pressed={sceneId === entry.id}
                onClick={() => setSceneId(entry.id)}
              >
                {entry.name}
              </Button>
            ))}
          </div>
          {personal && onPrepare && (
            <div className={css.sceneFooter}>
              <Button
                variant="outline"
                type="button"
                aria-label="AI新增工作场景"
                onClick={() => onPrepare(createEmployeeScenePrompt(details))}
              >
                <IconSparkleRegular size={16} />
                AI 新增
              </Button>
            </div>
          )}
        </aside>
        <Tabs
          className={css.workMain}
          aria-label={scene?.name ?? '通用内容'}
          value={section}
          onValueChange={setSection}
        >
          <TabsList aria-label="工作内容" activateOnFocus className={css.tabs}>
            {(Object.entries(sectionNames) as [Section, string][]).map(
              ([key, name]) => (
                <TabsTrigger key={key} value={key}>
                  {name}
                </TabsTrigger>
              ),
            )}
          </TabsList>
          {Object.keys(sectionNames).map((key) => (
            <TabsContent key={key} value={key} className={css.content}>
              {key === section && (
                <>
                  {scene?.appliesWhen && (
                    <p className={css.hint}>{scene.appliesWhen}</p>
                  )}
                  {section === 'requirements' && publishedRules.length > 0 && (
                    <article className={css.item}>
                      <header>
                        <div className={css.itemHeading}>
                          <h4>
                            {content.platform.revisionId
                              ? '平台通用要求'
                              : '历史配发要求'}
                          </h4>
                          <ContentSourceBadge
                            scope={
                              content.platform.revisionId ? 'platform' : null
                            }
                            canMaintain={false}
                          />
                        </div>
                      </header>
                      <ul>
                        {publishedRules.map((text, i) => (
                          <li key={i}>{text}</li>
                        ))}
                      </ul>
                      <details className={css.origin}>
                        <summary>查看来源与版本</summary>
                        <p>
                          来源版本：
                          {content.platform.revisionId ??
                            profile.source.employeeVersionId}
                        </p>
                      </details>
                    </article>
                  )}
                  {section === 'procedures' ? (
                    <div className={css.procedureGroups}>
                      {procedureGroups.map((group) => {
                        const entries = rows.filter(
                          (source) =>
                            source.reference.sourceKind === group.kind,
                        );
                        const headingId = `${tabsId}-${group.kind}-heading`;
                        return (
                          <section
                            key={group.kind}
                            className={css.procedureGroup}
                            aria-labelledby={headingId}
                          >
                            <div className={css.procedureIntroduction}>
                              <h3 id={headingId}>{group.title}</h3>
                              <p>{group.description}</p>
                            </div>
                            {entries.length ? (
                              entries.map((source) => (
                                <ContentItem
                                  key={exactKey(source.reference)}
                                  source={source}
                                  onPreview={onPreview}
                                  onPrepare={prepareContent}
                                />
                              ))
                            ) : (
                              <p className={css.empty}>{group.empty}</p>
                            )}
                          </section>
                        );
                      })}
                    </div>
                  ) : (
                    rows.map((source) => (
                      <ContentItem
                        key={exactKey(source.reference)}
                        source={source}
                        onPreview={onPreview}
                        onPrepare={prepareContent}
                      />
                    ))
                  )}
                  {section !== 'procedures' &&
                    !rows.length &&
                    !(section === 'requirements' && publishedRules.length) && (
                      <p className={css.empty}>
                        {
                          {
                            requirements: '暂无已生效的执行要求。',
                            procedures: '暂无已生效的执行流程。',
                            references: '暂无已引用的参考资料。',
                          }[section]
                        }
                      </p>
                    )}
                </>
              )}
            </TabsContent>
          ))}
        </Tabs>
      </section>
    </div>
  );
}

function ContentItem({
  source,
  onPreview,
  onPrepare,
}: {
  source: EmployeeResolvedContent;
  onPreview: (reference: ReferenceSelection) => void;
  onPrepare?: (source: EmployeeResolvedContent) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const procedure =
    source.reference.sourceKind === 'procedure' ||
    source.reference.sourceKind === 'workflow';
  if (!source.available)
    return (
      <article className={css.item}>
        <h4>内容暂不可用</h4>
        <p className={css.hint}>来源已变更或当前无权访问，请联系维护人核对。</p>
      </article>
    );
  return (
    <article className={css.item}>
      <header>
        <div className={css.itemHeading}>
          <h4>
            {source.referenceFile && !procedure ? (
              <Button
                variant="outline"
                className={css.file}
                type="button"
                onClick={() => onPreview(source.referenceFile!)}
              >
                {source.title}
              </Button>
            ) : (
              source.title
            )}
          </h4>
          <div className={procedure ? css.procedureMetadata : undefined}>
            {procedure && (
              <span className={css.procedureStatus}>
                {source.reference.sourceKind === 'workflow'
                  ? '已绑定'
                  : '已生效'}
                {source.referenceFile
                  ? ` · v${source.referenceFile.revision}`
                  : ''}
              </span>
            )}
            <ContentSourceBadge
              scope={source.ownership?.scope ?? null}
              canMaintain={source.canMaintain}
            />
          </div>
        </div>
        {onPrepare &&
          source.canMaintain &&
          source.ownership?.scope === 'personal' && (
            <Button
              variant="outline"
              type="button"
              aria-label={`AI调整${source.title}`}
              onClick={() => onPrepare(source)}
            >
              <IconSparkleRegular size={16} />
              AI 调整
            </Button>
          )}
      </header>
      <p className={procedure ? css.procedureBody : css.excerpt}>
        {source.body
          ? procedure
            ? source.body
            : source.body.slice(0, 240) + (source.body.length > 240 ? '…' : '')
          : '暂无内容说明。'}
      </p>
      {!procedure && (
        <details
          className={css.origin}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary>查看内容与来源</summary>
          {expanded && (
            <>
              <p className={css.fullText}>{source.body}</p>
              <dl>
                <dt>来源</dt>
                <dd>
                  {source.ownership
                    ? scopeNames[source.ownership.scope]
                    : '已有授权引用'}
                </dd>
                <dt>固定版本</dt>
                <dd>
                  {source.referenceFile
                    ? `v${source.referenceFile.revision} · `
                    : ''}
                  {source.reference.revisionId}
                </dd>
              </dl>
            </>
          )}
        </details>
      )}
    </article>
  );
}
