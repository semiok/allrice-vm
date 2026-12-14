import { StatusNotice, BackButton, Badge } from '@allrice/ui/workbench';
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
} from 'react';
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconInfoOutlineRegular,
  IconPlusOutlineRegular,
  Input,
  Tag,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  BrandMediaPublishedLinksInputSchema,
  BrandMediaPublicationPlatformSchema,
  platformFileMaximumBytes,
  type BrandMediaAiInput,
  type BrandMediaAiRun,
  type BrandMediaArticle,
  type BrandMediaPublication,
  type BrandMediaReadInput,
  type BrandMediaWorkspaceTopic,
  type ReferenceRevision,
} from '@allrice/contracts';
import { DshTextarea } from '../../../apps/web/components/dsh-textarea';
import { SelectField } from '../../../apps/web/components/select-field';
import {
  BrandMediaAiHistory,
  BrandMediaAiStatus,
  brandMediaAiActive,
  brandMediaAiArticle,
  useBrandMediaAiRuns,
  useBrandMediaArticleReceipts,
  type BrandMediaAiChange,
} from './employee-brand-media-ai';
import { fileToBase64 } from '../../../apps/web/app/chatflow/chatflow-utils';
import {
  localDate,
  localSchedule,
  naturalWeeks,
  shiftMonth,
} from '../../../apps/web/app/chatflow/brand-media/calendar';
import {
  BrandMediaFiles,
  BrandMediaReadError,
  brandMediaSourceDenied,
  saveBrandMediaFile,
  useBrandMediaFileAccess,
} from './employee-brand-media-files';
import {
  createEmployeeBrandMediaClient,
  EmployeeBrandMediaRequestError,
} from './employee-brand-media-client';
import {
  EmployeePluginUnavailableError,
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';
import {
  BrandMediaEnterprisePicker,
  BrandMediaSavedReference,
  BrandMediaSelectedReferences,
} from './employee-brand-media-references';
import {
  brandMediaInitialCalendar,
  brandMediaReadGroups,
  deniedArticleGroups,
  createBrandMediaReads,
  type BrandMediaPanel,
  type BrandMediaReadGroup,
} from './employee-brand-media-reads';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import {
  BrandMediaButton as Button,
  BrandMediaDialog,
  BrandMediaTabs,
  useBrandMediaComposition,
} from './employee-brand-media-controls';
import css from './employee-brand-media.module.css';

const tabs = [
  {
    value: 'calendar',
    label: '排期表',
    id: 'brand-calendar-tab',
    panelId: 'brand-calendar',
  },
  {
    value: 'topics',
    label: '选题库',
    id: 'brand-topics-tab',
    panelId: 'brand-topics',
  },
  {
    value: 'articles',
    label: '文章库',
    id: 'brand-articles-tab',
    panelId: 'brand-articles',
  },
] as const;
type Tab = (typeof tabs)[number]['value'];
type CollectionView = Tab | 'article';
type CollectionPosition = {
  cursorKey: string;
  scrollTop: number;
  articleListTop: number;
  height: number;
  bodyHeight?: number;
  detailActionsHeight?: number;
  countDigits?: number[];
  rows?: number[];
};
type RewriteDrafts = ReadonlyMap<string, { instructions: string }>;
type PublicationState = BrandMediaPublication['state'];
const names = {
  draft: '草稿',
  scheduled: '已排期',
  published: '已发布',
} as const;
const tones = {
  draft: 'info',
  scheduled: 'warning',
  published: 'success',
} as const;
const platforms = { wechat: '微信公众号', xiaohongshu: '小红书' } as const;
type PublicationPlatform = keyof typeof platforms;
const filters = ['all', 'draft', 'scheduled', 'published'] as const;
const uploadLabels = { reference: '参考资料', image: '配图' } as const;
type UploadKind = keyof typeof uploadLabels;
type Cursor = Extract<BrandMediaReadInput, { view: 'articles' }>['cursor'];
type AiDialog = Extract<
  BrandMediaAiInput,
  { operation: 'topics' | 'draft' | 'image' }
>;
type Operation =
  | { kind: 'help' }
  | {
      kind: 'ai';
      input: AiDialog;
      article?: BrandMediaArticle;
      title?: string;
      referenceSource?: 'enterprise' | 'upload';
      savedReferences?: BrandMediaArticle['references'];
      materials?: ReferenceRevision[];
      file?: File;
    }
  | {
      kind: 'add-topic';
      title: string;
      summary: string;
      platform: PublicationPlatform;
      requestId: string;
    }
  | { kind: 'topic'; topic: BrandMediaWorkspaceTopic; requestId: string }
  | {
      kind: 'schedule';
      article: BrandMediaArticle;
      value: string;
      requestId: string;
    }
  | {
      kind: 'unschedule';
      article: BrandMediaArticle;
      fromCalendar?: boolean;
      requestId: string;
    }
  | {
      kind: 'publish';
      article: BrandMediaArticle;
      wechat: string;
      xiaohongshu: string;
      requestId: string;
    }
  | {
      kind: 'unpublish';
      article: BrandMediaArticle;
      requestId: string;
    }
  | {
      kind: 'export';
      article: BrandMediaArticle;
      requestId: string;
    }
  | {
      kind: 'upload';
      article: BrandMediaArticle;
      media: UploadKind;
      manualOnly?: boolean;
      referenceSource?: 'enterprise' | 'upload';
      materials?: ReferenceRevision[];
      file?: File;
      requestId: string;
    };

function referenceKey(pin: BrandMediaArticle['references'][number]) {
  return pin.origin === 'reference'
    ? 'reference:' + pin.sourceId
    : 'file:' + pin.file.objectId;
}

function combineReferences(
  saved: BrandMediaArticle['references'],
  added: BrandMediaArticle['references'],
) {
  const distinct = new Map(saved.map((pin) => [referenceKey(pin), pin]));
  for (const pin of added) distinct.set(referenceKey(pin), pin);
  return [...distinct.values()];
}

export type BrandMediaUploadRetry = {
  pending?: { fingerprint: string; requestId: string };
};

type ConflictProbe =
  | {
      token: number;
      articleId: string;
      reason?: string;
      status: 'loading';
    }
  | {
      token: number;
      articleId: string;
      reason?: string;
      status: 'loaded';
      article: BrandMediaArticle | null;
    }
  | {
      token: number;
      articleId: string;
      reason?: string;
      status: 'failed';
    };

function terminalConflictMessage(fresh: BrandMediaArticle | null) {
  if (!fresh) {
    return '文章已被删除，当前操作不再适用，请关闭弹窗查看最新列表。';
  }
  if (fresh.publication.state === 'draft') {
    return '文章已更新为草稿，当前操作不再适用，请关闭弹窗查看最新状态。';
  }
  if (fresh.publication.state === 'scheduled') {
    return '文章已更新为已排期，当前操作不再适用，请关闭弹窗查看最新状态。';
  }
  if (fresh.publication.state === 'published') {
    return '文章已更新为已发布，当前操作不再适用，请关闭弹窗查看最新状态。';
  }
  return '文章状态或正文已更新，当前操作不再适用，请关闭弹窗查看最新状态。';
}

function message(error: unknown) {
  return error instanceof Error
    ? error.message
    : '品牌自媒体请求失败，请重试。';
}

function withoutRewriteDraft(drafts: RewriteDrafts, articleId: string) {
  if (!drafts.has(articleId)) return drafts;
  const rest = new Map(drafts);
  rest.delete(articleId);
  return rest;
}

function CollectionPending({
  rows,
  children,
}: {
  rows?: number[];
  children: ReactNode;
}) {
  return (
    <div className={css['pending-collection']}>
      <p role="status" className={css['collection-status']}>
        <TextShimmer active>{children}</TextShimmer>
      </p>
      <div aria-hidden="true">
        {(rows?.length ? rows : [undefined, undefined, undefined]).map(
          (height, index) => (
            <div
              key={index}
              className={css['pending-row']}
              style={{ blockSize: height }}
            >
              <span />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function useRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  unavailable: () => void,
  signal: AbortSignal,
) {
  const [record, setRecord] = useState<{
    load: typeof load;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    const lifetime = new AbortController();
    const current = AbortSignal.any([signal, lifetime.signal]);
    void load(current).then(
      (data) => {
        if (!current.aborted) setRecord({ load, data });
      },
      (error: unknown) => {
        if (current.aborted) return;
        if (error instanceof EmployeePluginUnavailableError) unavailable();
        else setRecord({ load, error: message(error) });
      },
    );
    return () => lifetime.abort();
  }, [load, signal, unavailable]);
  return record?.load === load ? record : undefined;
}

function scheduledTime(publication: BrandMediaPublication, timezone: string) {
  if (!publication.schedule) return '';
  const date = new Date(publication.schedule.plannedAt);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return localDate(date, timezone) + 'T' + time;
}

function validatePublishedLink(raw: string): {
  value: string | null;
  error: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: '' };
  const parsed =
    BrandMediaPublishedLinksInputSchema.shape.wechat.safeParse(trimmed);
  if (!parsed.success) {
    return {
      value: null,
      error: '请输入以 http:// 或 https:// 开头的有效链接（不可包含空格）。',
    };
  }
  return { value: parsed.data, error: '' };
}

function formatScheduledSummary(
  publication: BrandMediaPublication,
  timezone: string,
) {
  if (!publication.schedule) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(publication.schedule.plannedAt));
}

function compactDay(day: string) {
  return day.slice(5).split('-').map(Number).join('/');
}

function PublicationTag({ state }: { state: PublicationState }) {
  return (
    <Tag className={css['publication-tag']} tone={tones[state]}>
      {names[state]}
    </Tag>
  );
}

function PublicationLinks({
  publication,
}: {
  publication: BrandMediaPublication;
}) {
  if (publication.state !== 'published') return null;
  return Object.entries(platforms).map(([platform, label]) => {
    const href = publication.links?.[platform as PublicationPlatform];
    return href ? (
      <a
        key={platform}
        className={css['platform-link']}
        data-platform={platform}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {label} ↗
      </a>
    ) : null;
  });
}

function BrandCalendar({
  records,
  month,
  now,
  timezone,
  setMonth,
  openArticle,
  unschedule,
  rowsRef,
  pendingRows,
  pending,
}: {
  records?: BrandMediaArticle[];
  month: string;
  now: string;
  timezone: string;
  setMonth: (month: string) => void;
  openArticle: (id: string) => void;
  unschedule: (article: BrandMediaArticle) => void;
  rowsRef: React.Ref<HTMLDivElement>;
  pendingRows?: number[];
  pending: boolean;
}) {
  const endOfMonth = new Date(shiftMonth(month, 1) + '-01T00:00:00Z');
  endOfMonth.setUTCDate(0);
  const lastDay = endOfMonth.toISOString().slice(0, 10);
  return (
    <>
      <div className={css['month-bar']}>
        <div className={css.actions}>
          <Button
            size="sm"
            aria-label="上个月"
            icon={<IconChevronLeftOutlineRegular size={16} />}
            onClick={() => setMonth(shiftMonth(month, -1))}
          />
          <strong>
            {month.slice(0, 4)} 年 {Number(month.slice(5))} 月
          </strong>
          <Button
            size="sm"
            aria-label="下个月"
            icon={<IconChevronRightOutlineRegular size={16} />}
            onClick={() => setMonth(shiftMonth(month, 1))}
          />
          <Button size="sm" onClick={() => setMonth(now)}>
            返回本月
          </Button>
        </div>
      </div>
      <div ref={rowsRef} data-read-pending={pending}>
        {pending && (
          <CollectionPending rows={pendingRows}>
            正在读取排期…
          </CollectionPending>
        )}
        {records &&
          naturalWeeks(month).map(({ start, end }, index) => {
            const today = localDate(new Date(), timezone);
            const current = today >= start && today <= end;
            const first = start < month + '-01' ? month + '-01' : start;
            const last = end > lastDay ? lastDay : end;
            const scheduled = records.flatMap((article) => {
              const time = scheduledTime(article.publication, timezone);
              return time.slice(0, 10) >= start && time.slice(0, 10) <= end
                ? [{ article, time }]
                : [];
            });
            return (
              <div className={css.week} key={start}>
                <div className={css['week-date']} data-current={current}>
                  <strong>
                    第 {index + 1} 周{current && ' · 本周'}
                  </strong>
                  <small>
                    {compactDay(first)}
                    {first === last ? '' : ' – ' + compactDay(last)}
                  </small>
                </div>
                <div>
                  {scheduled.length ? (
                    scheduled.map(({ article, time }) => {
                      const titleId = `brand-calendar-article-${article.id}`;
                      return (
                        <article
                          className={css['calendar-card']}
                          aria-label={article.title}
                          key={article.id}
                        >
                          <small>
                            {Number(time.slice(8, 10))} 日 {time.slice(11)}
                          </small>
                          <Button
                            id={titleId}
                            className={css['record-button']}
                            onClick={() => openArticle(article.id)}
                          >
                            {article.title}
                          </Button>
                          <span className={css.actions}>
                            <PublicationTag state={article.publication.state} />
                            <PublicationLinks
                              publication={article.publication}
                            />
                            {article.publication.state === 'scheduled' && (
                              <Button
                                size="sm"
                                variant="outline"
                                aria-describedby={titleId}
                                data-brand-media-return={`calendar-unschedule-${article.id}`}
                                onClick={() => unschedule(article)}
                              >
                                取消排期
                              </Button>
                            )}
                          </span>
                        </article>
                      );
                    })
                  ) : (
                    <p className={css.empty}>这周没有排期</p>
                  )}
                </div>
              </div>
            );
          })}
      </div>
    </>
  );
}

function ArticleDetail({
  article,
  timezone,
  panel,
  client,
  fileAccess: access,
  sourceDenied,
  onBack,
  schedule,
  unschedule,
  publish,
  unpublish,
  exportDeliverable,
  upload,
  addImage,
  instructions,
  setInstructions,
  rewrite,
  aiRuns,
  articleReceipts,
  imageRun,
  aiEnabled,
  aiStatus,
  pendingBodyHeight,
  dialogOpen,
}: {
  article: BrandMediaArticle;
  timezone: string;
  panel: EmployeePluginPanel;
  client: ReturnType<typeof createEmployeeBrandMediaClient>;
  fileAccess: ReturnType<typeof useBrandMediaFileAccess>;
  sourceDenied: (cause: unknown) => void;
  onBack: () => void;
  schedule: () => void;
  unschedule: () => void;
  publish: () => void;
  unpublish: () => void;
  exportDeliverable: () => void;
  upload: (media: UploadKind, manualOnly?: boolean) => void;
  addImage: () => void;
  instructions: string;
  setInstructions(instructions: string): void;
  rewrite: (instructions: string) => Promise<void>;
  aiRuns: BrandMediaAiRun[];
  articleReceipts: ReturnType<typeof useBrandMediaArticleReceipts>;
  imageRun: BrandMediaAiRun | undefined;
  aiEnabled: boolean;
  aiStatus: (run: BrandMediaAiRun | undefined) => ReactNode;
  pendingBodyHeight?: number;
  dialogOpen: boolean;
}) {
  const { objectId, checksum } = article.body ?? {};
  const { denied, epoch } = article.body
    ? access.snapshot(article.body)
    : { denied: false, epoch: 0 };
  const { read } = access;
  const loadBody = useCallback(
    async (signal: AbortSignal) => {
      if (!objectId || !checksum || denied) return null;
      const file = { objectId, checksum };
      return read(file, epoch, async () => {
        await client.fileInfo(file, signal);
        return client.previewFile(objectId, undefined, signal);
      });
    },
    [checksum, client, denied, epoch, objectId, read],
  );
  const bodyResult = useRead(loadBody, panel.returnToChat, panel.signal);
  const body = bodyResult?.data;
  const bodyPending = Boolean(objectId && !denied && !bodyResult);
  const [copied, setCopied] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [fileError, setFileError] = useState('');
  const loadedDraft = aiRuns.find(({ input }) => input.operation === 'draft');
  const title = useRef<HTMLHeadingElement>(null);
  const dialogOpenRef = useRef(dialogOpen);
  dialogOpenRef.current = dialogOpen;
  useEffect(() => {
    if (
      dialogOpenRef.current ||
      !title.current ||
      title.current.closest('[aria-hidden="true"]') ||
      title.current.ownerDocument.querySelector('[data-brand-media-dialog]')
    ) {
      return;
    }
    title.current.focus({ preventScroll: true });
  }, [article.id]);
  const writable = article.publication.state !== 'published';
  async function copyBody() {
    const file = article.body;
    if (!file) return;
    const { epoch } = access.snapshot(file);
    setCopied(false);
    setFileError('');
    let text: string;
    try {
      text = await access.read(
        file,
        epoch,
        async () => {
          await client.fileInfo(file);
          return (await client.downloadFile(file.objectId)).text();
        },
        true,
      );
      panel.signal.throwIfAborted();
      access.verify(file, epoch);
    } catch {
      if (!panel.signal.aborted) {
        setFileError('无法读取稿件正文，请核对资料权限。');
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      if (!panel.signal.aborted) setFileError('复制正文失败，请重试。');
    }
  }
  async function downloadImages() {
    setDownloading(true);
    setFileError('');
    try {
      for (const { file } of article.images) {
        const { epoch } = access.snapshot(file);
        const { fileName, data } = await access.read(
          file,
          epoch,
          async () => {
            const { fileName } = await client.fileInfo(file);
            return { fileName, data: await client.downloadFile(file.objectId) };
          },
          true,
        );
        panel.signal.throwIfAborted();
        access.verify(file, epoch);
        saveBrandMediaFile(data, fileName);
      }
    } catch {
      if (!panel.signal.aborted) setFileError('部分配图未能下载，请重试。');
    } finally {
      setDownloading(false);
    }
  }
  return (
    <article className={css['article-detail']}>
      <div className={css['detail-actions']} data-brand-media-detail-actions>
        <BackButton
          className={css['mobile-back']}
          startIcon={<IconChevronLeftOutlineRegular size={16} />}
          onClick={onBack}
        >
          文章库
        </BackButton>
        <PublicationTag state={article.publication.state} />
        <small>版本 {article.revision}</small>
        {article.publication.schedule && (
          <small>
            排期 {formatScheduledSummary(article.publication, timezone)}
          </small>
        )}
        <PublicationLinks publication={article.publication} />
        <span className={css['article-tools']}>
          {article.body && (
            <Button size="sm" variant="outline" onClick={() => void copyBody()}>
              {copied ? '已复制' : '复制正文'}
            </Button>
          )}
          {(article.publication.state === 'scheduled' ||
            article.publication.state === 'published') && (
            <Button
              size="sm"
              variant={
                article.publication.state === 'published'
                  ? 'primary'
                  : 'outline'
              }
              data-brand-media-return="export"
              onClick={exportDeliverable}
            >
              导出为交付成果
            </Button>
          )}
          {article.publication.state === 'draft' && (
            <Button
              size="sm"
              variant="primary"
              data-brand-media-return="schedule"
              onClick={schedule}
            >
              排期
            </Button>
          )}
          {article.publication.state === 'scheduled' && (
            <>
              <Button
                size="sm"
                variant="outline"
                data-brand-media-return="schedule"
                onClick={schedule}
              >
                排期
              </Button>
              <Button
                size="sm"
                variant="outline"
                data-brand-media-return="unschedule"
                onClick={unschedule}
              >
                取消排期
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-brand-media-return="publish"
                onClick={publish}
              >
                标记已发布
              </Button>
            </>
          )}
          {article.publication.state === 'published' && (
            <Button
              size="sm"
              variant="outline"
              data-brand-media-return="unpublish"
              onClick={unpublish}
            >
              撤回发布
            </Button>
          )}
        </span>
      </div>
      <div
        className={css['article-body']}
        data-brand-media-article-body
        style={{ minBlockSize: bodyPending ? pendingBodyHeight : undefined }}
      >
        <h2 ref={title} tabIndex={-1} data-brand-media-article-heading="">
          {article.title}
        </h2>
        {body?.kind === 'text' ? (
          <p>{body.text}</p>
        ) : bodyPending ? (
          <p role="status" className={css['article-read-status']}>
            <TextShimmer active>正在读取正文…</TextShimmer>
          </p>
        ) : (
          <StatusNotice>
            {article.body ? '可在下方打开稿件正文。' : '还没有正文。'}
          </StatusNotice>
        )}
      </div>
      <div className={`${css['section-bar']} ${css['file-header']}`}>
        <h2>配图 {article.images.length} 张</h2>
        <span className={css.actions}>
          {writable && (
            <Button
              size="sm"
              variant="outline"
              icon={<IconPlusOutlineRegular size={16} />}
              data-brand-media-return="image"
              disabled={imageRun && brandMediaAiActive(imageRun)}
              onClick={
                aiEnabled && imageRun?.state !== 'uncertain'
                  ? addImage
                  : () => upload('image', imageRun?.state === 'uncertain')
              }
            >
              加配图
            </Button>
          )}
          {article.images.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={downloading}
              onClick={() => void downloadImages()}
            >
              下载全部
            </Button>
          )}
        </span>
      </div>
      {fileError && <BrandMediaReadError message={fileError} />}
      {aiStatus(imageRun)}
      <BrandMediaFiles
        article={article}
        client={client}
        panel={panel}
        access={access}
      />
      {writable && (
        <div className={css['reference-actions']}>
          <Button
            size="sm"
            variant="outline"
            data-brand-media-return="reference"
            onClick={() => upload('reference')}
          >
            添加参考资料
          </Button>
        </div>
      )}
      {writable && aiEnabled && (
        <form
          className={css['rewrite-form']}
          onSubmit={async (event) => {
            event.preventDefault();
            if (rewriting || !instructions.trim()) return;
            setRewriting(true);
            try {
              await rewrite(instructions.trim());
            } finally {
              setRewriting(false);
            }
          }}
        >
          <Input
            aria-label="改稿要求"
            data-brand-media-rewrite
            value={instructions}
            maxLength={8000}
            placeholder={
              article.body
                ? '让 Rice 改 · 开头再短一点'
                : '让 Rice 起草 · 加上活动安排'
            }
            onChange={(event) => setInstructions(event.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            type="submit"
            disabled={
              !instructions.trim() ||
              rewriting ||
              aiRuns.some(
                (run) =>
                  run.input.operation === 'rewrite' && brandMediaAiActive(run),
              )
            }
          >
            {article.body ? 'AI 改稿' : 'AI 撰稿'}
          </Button>
        </form>
      )}
      {aiStatus(aiRuns.find(({ input }) => input.operation === 'rewrite'))}
      {aiStatus(
        loadedDraft ??
          articleReceipts.runs?.find(
            ({ input }) => input.operation === 'draft',
          ),
      )}
      {articleReceipts.failed && (
        <BrandMediaReadError
          message="生成回执暂时无法读取。"
          retry={articleReceipts.retry}
        />
      )}
      {aiEnabled && (
        <BrandMediaAiHistory
          articleId={article.id}
          client={client}
          unavailable={panel.returnToChat}
          sourceDenied={sourceDenied}
        />
      )}
    </article>
  );
}

function BrandMediaHeader({
  tab,
  onTab,
  onBack,
  onHelp,
}: {
  tab: Tab;
  onTab?(tab: Tab): void;
  onBack(): void;
  onHelp?(): void;
}) {
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    header.current
      ?.querySelector<HTMLButtonElement>('[data-brand-media-back]')
      ?.focus({ preventScroll: true });
  }, []);
  return (
    <header ref={header} className={css['surface-header']}>
      <BackButton
        data-brand-media-back
        startIcon={<IconChevronLeftOutlineRegular size={16} />}
        onClick={onBack}
      >
        返回聊天
      </BackButton>
      <h1>
        <span className={css['brand-icon']} aria-hidden="true">
          文
        </span>
        品牌自媒体
      </h1>
      <BrandMediaTabs
        items={tabs}
        value={tab}
        onChange={(next) => onTab?.(next)}
        disabled={!onTab}
        label="品牌自媒体工作区"
        navigation
      />
      {onHelp && (
        <Button
          size="sm"
          variant="outline"
          className={css.help}
          icon={<IconInfoOutlineRegular size={16} />}
          onClick={onHelp}
        >
          使用说明
        </Button>
      )}
    </header>
  );
}

/** Public main-area shell. The pending navigation owner supplies its cancel
 * action before a business grant exists. */
export function EmployeeBrandMediaOpening({ onBack }: { onBack(): void }) {
  return (
    <main
      className={css.surface}
      aria-label="品牌自媒体工作区"
      data-employee-brand-media-opening
    >
      <BrandMediaHeader tab="calendar" onBack={onBack} />
      <BrandMediaLoading />
    </main>
  );
}

function BrandMediaLoading() {
  return (
    <p className={css.empty} role="status">
      <TextShimmer active>正在打开品牌自媒体…</TextShimmer>
    </p>
  );
}

type WorkspaceProps = {
  panel: BrandMediaPanel;
  uploadRetry: BrandMediaUploadRetry;
  loginSessionId?: string;
};
const workspaceLifetimes = new WeakMap<AbortSignal, number>();
let nextWorkspaceLifetime = 0;

export function EmployeeBrandMediaWorkspace(props: WorkspaceProps) {
  const { panel } = props;
  const signal = useMemo(
    () =>
      panel.queries
        ? AbortSignal.any([panel.signal, panel.queries.signal])
        : panel.signal,
    [panel.signal, panel.queries],
  );
  const scopedPanel = useMemo(
    () => (signal === panel.signal ? panel : { ...panel, signal }),
    [panel, signal],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      signal.addEventListener('abort', listener, { once: true });
      return () => signal.removeEventListener('abort', listener);
    },
    [signal],
  );
  const open = useCallback(() => !signal.aborted, [signal]);
  const current = useSyncExternalStore(subscribe, open, open);
  if (!current) return null;
  if (!workspaceLifetimes.has(signal))
    workspaceLifetimes.set(signal, ++nextWorkspaceLifetime);
  return (
    <BrandMediaWorkspaceContent
      key={workspaceLifetimes.get(signal)}
      {...props}
      panel={scopedPanel}
    />
  );
}

function BrandMediaWorkspaceContent({
  panel,
  uploadRetry,
  loginSessionId,
}: WorkspaceProps) {
  const client = useMemo(
    () => createEmployeeBrandMediaClient({ ...panel, loginSessionId }),
    [panel, loginSessionId],
  );
  const [initialCalendar] = useState(
    () => panel.brandMediaBootstrap?.calendar ?? brandMediaInitialCalendar(),
  );
  const { month: initialMonth, timezone } = initialCalendar;
  const now = localDate(new Date(), timezone).slice(0, 7);
  const reads = useMemo(
    () => createBrandMediaReads(client, panel),
    [client, panel],
  );
  const fileAccess = useBrandMediaFileAccess(panel.signal, panel.returnToChat);
  const [tab, setTab] = useState<Tab>('calendar');
  const [month, setMonth] = useState(initialMonth);
  const [filter, setFilter] = useState<(typeof filters)[number]>('all');
  const [cursor, setCursor] = useState<Cursor>();
  const tabCursors = useRef<Partial<Record<Tab, Cursor>>>({});
  type ArticleView = { id: string; lifetime: AbortController };
  const [visibleArticle, setVisibleArticle] = useState<ArticleView>();
  const [deniedArticle, setDeniedArticle] = useState<{
    view: ArticleView;
    message: string;
  }>();
  const activeArticle = useRef<ArticleView | undefined>(undefined);
  const selected = visibleArticle?.id;
  function setSelected(id: string | undefined, retry = false) {
    if (!retry && activeArticle.current?.id === id) return;
    activeArticle.current?.lifetime.abort();
    const view = id ? { id, lifetime: new AbortController() } : undefined;
    activeArticle.current = view;
    setVisibleArticle(view);
    setDeniedArticle(undefined);
  }
  const articlePanel = useMemo(
    () =>
      visibleArticle
        ? {
            ...panel,
            signal: AbortSignal.any([
              panel.signal,
              visibleArticle.lifetime.signal,
            ]),
          }
        : panel,
    [visibleArticle, panel],
  );
  const articleClient = useMemo(
    () => createEmployeeBrandMediaClient({ ...articlePanel, loginSessionId }),
    [articlePanel, loginSessionId],
  );
  const [rewriteDrafts, setRewriteDrafts] = useState<RewriteDrafts>(
    () => new Map(),
  );
  const [revision, setRevision] = useState<Record<BrandMediaReadGroup, number>>(
    {
      context: 0,
      calendar: 0,
      topics: 0,
      articles: 0,
      article: 0,
    },
  );
  const [operation, setOperation] = useState<Operation>();
  const [busy, setBusy] = useState(false);
  const [needsRevision, setNeedsRevision] = useState(false);
  const [conflictProbe, setConflictProbe] = useState<ConflictProbe>();
  const conflictTokenRef = useRef(0);
  const conflictProbeAbortRef = useRef<AbortController | undefined>(undefined);
  const resetConflictProbe = useCallback(() => {
    conflictTokenRef.current += 1;
    conflictProbeAbortRef.current?.abort();
    conflictProbeAbortRef.current = undefined;
    setConflictProbe(undefined);
  }, []);
  useEffect(() => () => conflictProbeAbortRef.current?.abort(), []);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [savedTopic, setSavedTopic] = useState<BrandMediaWorkspaceTopic>();
  const [entered, setEntered] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const surface = useRef<HTMLElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const collectionRows = useRef<HTMLDivElement>(null);
  const articleList = useRef<HTMLDivElement>(null);
  const view: CollectionView = tab === 'articles' && selected ? 'article' : tab;
  const cursorKey = JSON.stringify([
    tab === 'articles' ? filter : null,
    cursor ?? null,
  ]);
  const displayedCursorKey = useRef(cursorKey);
  const [positions, setPositions] = useState<
    Partial<Record<CollectionView, CollectionPosition>>
  >({});
  const lastView = useRef<CollectionView>(view);
  const composition = useBrandMediaComposition();
  const focusArticle = useRef<HTMLElement | null>(null);
  const pendingTopicFocus = useRef<string | undefined>(undefined);
  const pendingTransitionFocus = useRef<
    'article' | 'calendar' | 'list' | undefined
  >(undefined);
  const inFlight = useRef(false);
  const topicFormId = useId();
  const publishFormId = useId();
  const publishWechatErrorId = useId();
  const publishXhsErrorId = useId();

  const rememberPosition = useCallback(() => {
    const scroller = scrollArea.current;
    const rows = collectionRows.current;
    if (!scroller || !rows) return;
    const view = scroller.dataset.brandMediaView as CollectionView;
    const geometry = {
      cursorKey: displayedCursorKey.current,
      scrollTop: scroller.scrollTop,
      articleListTop: articleList.current?.scrollTop ?? 0,
      height: scroller.scrollHeight,
      bodyHeight: scroller
        .querySelector('[data-brand-media-article-body]')
        ?.getBoundingClientRect().height,
      detailActionsHeight: scroller
        .querySelector('[data-brand-media-detail-actions]')
        ?.getBoundingClientRect().height,
    };
    // Capture geometry only. Pending views never render a prior read's records.
    const sizes =
      rows.dataset.readPending === 'false'
        ? Array.from(rows.children, (row) => row.getBoundingClientRect().height)
        : undefined;
    const digits = articleList.current
      ? Array.from(
          articleList.current.querySelectorAll('[data-brand-media-count]'),
          (node) => node.textContent?.length ?? 0,
        )
      : [];
    setPositions((current) => ({
      ...current,
      [view]: {
        ...geometry,
        rows: sizes ?? current[view]?.rows,
        countDigits: digits.length ? digits : current[view]?.countDigits,
      },
    }));
  }, []);

  useLayoutEffect(() => {
    displayedCursorKey.current = cursorKey;
    if (lastView.current === view) return;
    lastView.current = view;
    const position = positions[view];
    const articles = positions.articles;
    const samePage = position?.cursorKey === cursorKey;
    if (scrollArea.current)
      scrollArea.current.scrollTop =
        view === 'article' || !samePage ? 0 : position.scrollTop;
    if (articleList.current)
      articleList.current.scrollTop =
        (samePage ? position.articleListTop : undefined) ??
        (articles?.cursorKey === cursorKey ? articles.articleListTop : 0);
  }, [view, positions, cursorKey]);

  const refresh = useCallback(
    (
      groups: readonly BrandMediaReadGroup[],
      articleIds?: ReadonlySet<string>,
    ) => {
      void reads
        .invalidate(groups, articleIds)
        .then(() => {
          if (panel.signal.aborted || panel.queries?.signal.aborted) return;
          rememberPosition();
          setRevision((current) => {
            const next = { ...current };
            for (const group of groups) {
              if (
                group !== 'article' ||
                !articleIds ||
                articleIds.has(activeArticle.current?.id ?? '')
              )
                next[group]++;
            }
            return next;
          });
        })
        .catch(() => {
          if (!panel.signal.aborted && !panel.queries?.signal.aborted)
            panel.returnToChat();
        });
    },
    [reads, panel, rememberPosition],
  );
  const reload = useCallback(() => refresh(brandMediaReadGroups), [refresh]);
  const refreshAi = useCallback(
    (records: readonly BrandMediaAiChange[]) => {
      setSavedTopic((topic) =>
        topic &&
        records.some(
          ({ input }) =>
            input.operation === 'draft' && input.topicId === topic.id,
        )
          ? undefined
          : topic,
      );
      const groups = new Set<BrandMediaReadGroup>();
      const articleIds = new Set<string>();
      for (const { input, articleId } of records) {
        const { operation } = input;
        if (operation === 'topics' || operation === 'draft')
          groups.add('topics');
        if (operation !== 'topics')
          for (const group of ['articles', 'calendar'] as const)
            groups.add(group);
        if ('articleId' in input) articleIds.add(input.articleId);
        if (articleId) articleIds.add(articleId);
      }
      if (articleIds.size) groups.add('article');
      if (groups.size) refresh([...groups], articleIds);
    },
    [refresh],
  );
  const ai = useBrandMediaAiRuns(
    client,
    panel.signal,
    Boolean(loginSessionId),
    panel.returnToChat,
    refreshAi,
    (run) =>
      panel.write((target) =>
        run(createEmployeeBrandMediaClient({ ...target, loginSessionId })),
      ),
  );
  const denyArticle = useCallback(
    (cause: unknown) => {
      if (
        !visibleArticle ||
        activeArticle.current !== visibleArticle ||
        articlePanel.signal.aborted
      )
        return;
      visibleArticle.lifetime.abort();
      // Retire this resource key before any retry can join an older request.
      refresh(deniedArticleGroups, new Set([visibleArticle.id]));
      setDeniedArticle({ view: visibleArticle, message: message(cause) });
      setError('');
      setNeedsRevision(false);
      resetConflictProbe();
      setRewriteDrafts((current) =>
        withoutRewriteDraft(current, visibleArticle.id),
      );
      setOperation((current) =>
        current &&
        'article' in current &&
        current.article?.id === visibleArticle.id
          ? undefined
          : current,
      );
    },
    [articlePanel.signal, refresh, resetConflictProbe, visibleArticle],
  );
  const observedImage = ai.runs.find(
    ({ input }) => input.operation === 'image' && input.articleId === selected,
  );
  const articleReceipts = useBrandMediaArticleReceipts(
    articleClient,
    articlePanel.signal,
    loginSessionId ? selected : undefined,
    panel.returnToChat,
    denyArticle,
    ai.reconcile,
    observedImage && observedImage.id + ':' + observedImage.state,
  );
  const imageRun = articleReceipts.runs
    ? articleReceipts.runs.find(({ input }) => input.operation === 'image')
    : observedImage;
  function canGenerateImage(articleId: string, requestId?: string) {
    const unknown = ai.unknownImages.get(articleId)?.requestId;
    return (
      selected === articleId &&
      (!unknown || unknown === requestId) &&
      Boolean(articleReceipts.runs) &&
      (!imageRun ||
        (imageRun.state !== 'uncertain' && !brandMediaAiActive(imageRun)))
    );
  }
  async function startAi(input: BrandMediaAiInput) {
    const accepted = await ai.start(input);
    if (!accepted && input.operation === 'image' && !panel.signal.aborted)
      articleReceipts.retry();
    return accepted;
  }
  const loadContext = useCallback(
    (signal: AbortSignal) => reads.context(signal),
    [reads, revision.context],
  );
  const collectionRevision = revision[tab];
  const loadCollection = useMemo(
    () => (signal: AbortSignal) =>
      reads.read(
        tab === 'calendar'
          ? { view: tab, month, timezone }
          : tab === 'topics'
            ? { view: tab, cursor }
            : {
                view: tab,
                state: filter === 'all' ? undefined : filter,
                cursor,
              },
        signal,
      ),
    [reads, cursor, filter, month, tab, timezone, collectionRevision],
  );
  const loadArticle = useMemo(
    () => async (signal: AbortSignal) => {
      if (!selected) return null;
      const active = AbortSignal.any([signal, articlePanel.signal]);
      try {
        return await reads.read(
          { view: 'article', articleId: selected },
          active,
        );
      } catch (cause) {
        if (!active.aborted && brandMediaSourceDenied(cause))
          denyArticle(cause);
        throw cause;
      }
    },
    [reads, selected, revision.article, articlePanel.signal, denyArticle],
  );
  const context = useRead(loadContext, panel.returnToChat, panel.signal);
  const collection = useRead(loadCollection, panel.returnToChat, panel.signal);
  const detail = useRead(loadArticle, panel.returnToChat, articlePanel.signal);
  const article =
    !articlePanel.signal.aborted && detail?.data?.view === 'article'
      ? detail.data.article
      : undefined;
  const list = collection?.data;
  useEffect(() => {
    if (context?.data && list) setEntered(true);
  }, [context, list]);
  const topicList = list?.view === 'topics' ? list : undefined;
  // A confirmed write receipt lets the user proceed when unrelated old
  // references make the refreshed collection unavailable.
  const topics =
    topicList?.items ??
    (collection?.error && savedTopic && !cursor ? [savedTopic] : undefined);

  const resolveOperationFocus = useCallback((trigger: HTMLElement | null) => {
    const root = surface.current;
    const created = root?.querySelector<HTMLElement>(
      '[data-brand-media-created-topic]',
    );
    if (pendingTopicFocus.current && created) {
      pendingTopicFocus.current = undefined;
      return created;
    }
    if (pendingTransitionFocus.current === 'article') {
      const heading = root?.querySelector<HTMLElement>(
        '[data-brand-media-article-heading]',
      );
      if (heading?.isConnected) return heading;
    }
    if (pendingTransitionFocus.current === 'calendar') {
      const activeTab = root?.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]',
      );
      if (activeTab?.isConnected) return activeTab;
    }
    if (pendingTransitionFocus.current === 'list') {
      const listControl =
        root?.querySelector<HTMLElement>('[data-brand-media-filter]') ??
        root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (listControl?.isConnected) return listControl;
    }
    if (trigger?.isConnected) return trigger;
    const control = trigger?.dataset.brandMediaReturn;
    return (
      (control
        ? root?.querySelector<HTMLElement>(
            `[data-brand-media-return="${CSS.escape(control)}"]`,
          )
        : undefined) ??
      root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
      null
    );
  }, []);

  useEffect(() => {
    if (operation || !pendingTransitionFocus.current) return;
    const targetKind = pendingTransitionFocus.current;
    const frame = requestAnimationFrame(() => {
      if (panel.signal.aborted) return;
      const root = surface.current;
      const target =
        targetKind === 'article'
          ? (root?.querySelector<HTMLElement>(
              '[data-brand-media-article-heading]',
            ) ??
            root?.querySelector<HTMLElement>(
              '[role="tab"][aria-selected="true"]',
            ))
          : targetKind === 'list'
            ? (root?.querySelector<HTMLElement>('[data-brand-media-filter]') ??
              root?.querySelector<HTMLElement>(
                '[role="tab"][aria-selected="true"]',
              ))
            : root?.querySelector<HTMLElement>(
                '[role="tab"][aria-selected="true"]',
              );
      const active = document.activeElement;
      if (
        target?.isConnected &&
        (!active || active === document.body || !active.isConnected)
      ) {
        target.focus({ preventScroll: true });
      }
      pendingTransitionFocus.current = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [operation, article?.revision, list, tab, panel.signal]);

  useEffect(() => {
    const button = surface.current?.querySelector<HTMLButtonElement>(
      '[data-brand-media-created-topic]',
    );
    if (
      !savedTopic ||
      pendingTopicFocus.current !== savedTopic.id ||
      operation ||
      tab !== 'topics' ||
      !collection
    )
      return;
    const frame = requestAnimationFrame(() => {
      if (pendingTopicFocus.current !== savedTopic.id) return;
      pendingTopicFocus.current = undefined;
      if (
        !panel.signal.aborted &&
        button?.isConnected &&
        (document.activeElement === document.body ||
          document.activeElement?.hasAttribute('data-brand-media-new-topic'))
      )
        button.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [operation, panel.signal, savedTopic, tab, collection]);

  function changeTab(next: Tab) {
    rememberPosition();
    tabCursors.current[tab] = cursor;
    setTab(next);
    setSelected(undefined);
    setCursor(tabCursors.current[next]);
    setNotice('');
    setSavedTopic(undefined);
    pendingTopicFocus.current = undefined;
  }

  function openArticle(id: string, trigger?: HTMLElement) {
    rememberPosition();
    if (trigger) focusArticle.current = trigger;
    if (tab !== 'articles') {
      tabCursors.current[tab] = cursor;
      setCursor(tabCursors.current.articles);
      setTab('articles');
    }
    setSelected(id);
  }

  function changeCursor(next?: Cursor) {
    rememberPosition();
    if (next !== cursor) {
      if (scrollArea.current) scrollArea.current.scrollTop = 0;
      if (articleList.current) articleList.current.scrollTop = 0;
    }
    setCursor(next);
  }

  function markDeletedConflict(
    targetArticle: BrandMediaArticle,
    reason?: string,
  ) {
    conflictProbeAbortRef.current?.abort();
    conflictProbeAbortRef.current = undefined;
    const token = ++conflictTokenRef.current;
    setNeedsRevision(true);
    setConflictProbe({
      token,
      articleId: targetArticle.id,
      reason,
      status: 'loaded',
      article: null,
    });
    refresh(['articles', 'calendar'], new Set([targetArticle.id]));
  }

  function probeConflict(targetArticle: BrandMediaArticle, reason?: string) {
    conflictProbeAbortRef.current?.abort();
    const controller = new AbortController();
    conflictProbeAbortRef.current = controller;
    const activeSignal = AbortSignal.any([panel.signal, controller.signal]);
    const token = ++conflictTokenRef.current;
    setNeedsRevision(true);
    setConflictProbe({
      token,
      articleId: targetArticle.id,
      reason,
      status: 'loading',
    });
    void (async () => {
      try {
        await reads.invalidate(
          ['article', 'articles', 'calendar'],
          new Set([targetArticle.id]),
        );
        if (activeSignal.aborted || conflictTokenRef.current !== token) return;
        const result = await reads.read(
          { view: 'article', articleId: targetArticle.id },
          activeSignal,
        );
        if (activeSignal.aborted || conflictTokenRef.current !== token) return;
        const fresh = result.view === 'article' ? result.article : null;
        setConflictProbe({
          token,
          articleId: targetArticle.id,
          reason,
          status: 'loaded',
          article: fresh,
        });
        rememberPosition();
        setRevision((current) => ({
          ...current,
          articles: current.articles + 1,
          calendar: current.calendar + 1,
          ...(activeArticle.current?.id === targetArticle.id
            ? { article: current.article + 1 }
            : {}),
        }));
      } catch (cause) {
        if (activeSignal.aborted || conflictTokenRef.current !== token) return;
        if (cause instanceof EmployeePluginUnavailableError) {
          panel.returnToChat();
          return;
        }
        // Check 404 BEFORE brandMediaSourceDenied (which also includes 404) so
        // concurrently deleted articles enter the explicit deleted terminal state
        // and refresh the list/calendar instead of leaving stale rows behind.
        if (
          cause instanceof EmployeeBrandMediaRequestError &&
          cause.status === 404
        ) {
          setConflictProbe({
            token,
            articleId: targetArticle.id,
            reason,
            status: 'loaded',
            article: null,
          });
          rememberPosition();
          setRevision((current) => ({
            ...current,
            articles: current.articles + 1,
            calendar: current.calendar + 1,
          }));
          return;
        }
        if (brandMediaSourceDenied(cause)) {
          if (activeArticle.current?.id === targetArticle.id) {
            denyArticle(cause);
          } else {
            resetConflictProbe();
            setNeedsRevision(false);
            setOperation(undefined);
            setError(message(cause));
            refresh(['articles', 'calendar']);
          }
          return;
        }
        setConflictProbe({
          token,
          articleId: targetArticle.id,
          reason,
          status: 'failed',
        });
      }
    })();
  }

  function openOperation(next: Operation) {
    if (!operation) {
      pendingTopicFocus.current = undefined;
      pendingTransitionFocus.current = undefined;
    }
    setError('');
    setNeedsRevision(false);
    resetConflictProbe();
    setOperation(next);
  }

  function closeOperation() {
    if (inFlight.current) return;
    const deletedSelectedId =
      conflictProbe?.status === 'loaded' &&
      conflictProbe.article === null &&
      activeArticle.current?.id === conflictProbe.articleId
        ? conflictProbe.articleId
        : undefined;
    if (deletedSelectedId) {
      pendingTransitionFocus.current = 'list';
      setSelected(undefined);
      refresh(['article'], new Set([deletedSelectedId]));
    }
    setError('');
    setNeedsRevision(false);
    resetConflictProbe();
    setOperation(undefined);
  }

  function selectAiMaterials(materials: ReferenceRevision[]) {
    if (operation?.kind !== 'ai') return;
    setOperation({
      ...operation,
      materials,
      input: { ...operation.input, requestId: crypto.randomUUID() },
    });
  }

  async function uploadAsset(
    active: ReturnType<typeof createEmployeeBrandMediaClient>,
    target: EmployeePluginWriteTarget,
    key: string,
    file: File | undefined,
    media: UploadKind,
  ) {
    if (!file || file.size < 1 || file.size > platformFileMaximumBytes)
      throw Error('请选择不超过 9 MB 的非空文件。');
    if (media === 'image' && !['image/png', 'image/jpeg'].includes(file.type))
      throw Error('请选择 PNG 或 JPEG 配图。');
    const checksum =
      'sha256:' +
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest('SHA-256', await file.arrayBuffer()),
        ),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
    target.signal.throwIfAborted();
    const mediaType = file.type || 'application/octet-stream';
    const fingerprint = JSON.stringify({
      scope: target.scope,
      grant: target.grant,
      key,
      media,
      fileName: file.name,
      mediaType,
      checksum,
    });
    const upload =
      uploadRetry.pending?.fingerprint === fingerprint
        ? uploadRetry.pending
        : { fingerprint, requestId: crypto.randomUUID() };
    uploadRetry.pending = upload;
    const contentBase64 = await fileToBase64(file);
    target.signal.throwIfAborted();
    const { objectId } = await active
      .upload({
        requestId: upload.requestId,
        fileName: file.name,
        mediaType,
        contentBase64,
      })
      .catch((error: unknown) => {
        if (
          error instanceof EmployeeBrandMediaRequestError &&
          error.status === 410 &&
          uploadRetry.pending === upload
        )
          delete uploadRetry.pending;
        throw error;
      });
    return { pin: { objectId, checksum }, upload };
  }

  async function pinMaterials(
    active: typeof client,
    owner: Extract<Operation, { kind: 'ai' | 'upload' }>,
    materials: ReferenceRevision[],
  ) {
    const settled = await Promise.allSettled(
      materials.map(active.pinEnterpriseMaterial),
    );
    const denied = new Set<string>();
    const pins: BrandMediaArticle['references'] = [];
    let failed: PromiseRejectedResult | undefined;
    settled.forEach((result, index) => {
      if (result.status === 'fulfilled') pins.push(result.value);
      else {
        failed ??= result;
        if (brandMediaSourceDenied(result.reason))
          denied.add(materials[index]!.revisionId);
      }
    });
    if (denied.size && !panel.signal.aborted) {
      setOperation((current) => {
        const sameRequest =
          owner.kind === 'ai'
            ? current?.kind === 'ai' &&
              current.input.requestId === owner.input.requestId
            : current?.kind === 'upload' &&
              current.requestId === owner.requestId;
        if (!sameRequest || !current || !('materials' in current))
          return current;
        return {
          ...current,
          materials: current.materials?.filter(
            ({ revisionId }) => !denied.has(revisionId),
          ),
        };
      });
    }
    if (failed) throw failed.reason as unknown;
    return pins;
  }

  async function submit() {
    if (
      !operation ||
      operation.kind === 'help' ||
      inFlight.current ||
      needsRevision ||
      invalid
    )
      return;
    const submittedView =
      'article' in operation && operation.article
        ? activeArticle.current
        : undefined;
    const ownsView = () =>
      !submittedView ||
      (activeArticle.current === submittedView &&
        !submittedView.lifetime.signal.aborted);
    inFlight.current = true;
    setBusy(true);
    setError('');
    if (operation.kind === 'ai') {
      try {
        let input = operation.input;
        let submittedUpload: BrandMediaUploadRetry['pending'];
        if (input.operation !== 'image') {
          const added: BrandMediaArticle['references'] = await pinMaterials(
            client,
            operation,
            operation.materials ?? [],
          );
          if (operation.file) {
            const key = input.operation === 'draft' ? input.topicId : 'topics';
            const { pin, upload } = await panel.write((target) =>
              uploadAsset(
                createEmployeeBrandMediaClient({ ...target, loginSessionId }),
                target,
                key,
                operation.file,
                'reference',
              ),
            );
            added.push({ origin: 'upload', file: pin });
            submittedUpload = upload;
          }
          if (input.operation === 'draft' || added.length)
            input = {
              ...input,
              references: combineReferences(
                operation.savedReferences ?? [],
                added,
              ),
            };
        }
        if (await startAi(input)) {
          if (submittedUpload && uploadRetry.pending === submittedUpload)
            delete uploadRetry.pending;
          if (ownsView()) setOperation(undefined);
        }
      } catch (error) {
        if (!panel.signal.aborted && ownsView()) setError(message(error));
      } finally {
        inFlight.current = false;
        if (!panel.signal.aborted) setBusy(false);
      }
      return;
    }
    if (operation.kind === 'export') {
      try {
        const exported = await panel.write((target) => {
          const active = createEmployeeBrandMediaClient({
            ...target,
            loginSessionId,
          });
          return active.exportDeliverable({
            articleId: operation.article.id,
            expectedRevision: operation.article.revision,
            requestId: operation.requestId,
          });
        });
        panel.signal.throwIfAborted();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('allrice:workbench-files-changed'));
        }
        if (!ownsView()) return;
        const imageSuffix =
          exported.images.length > 0
            ? `及 ${exported.images.length} 张配图`
            : '';
        setNotice(
          `已导出为交付成果：${exported.deliverable.fileName}${imageSuffix}，可在对话「交付成果」和个人文件台查看下载。`,
        );
        setOperation(undefined);
      } catch (error) {
        if (!panel.signal.aborted) {
          if (ownsView()) setError(message(error));
          if (
            error instanceof EmployeeBrandMediaRequestError &&
            error.status === 404
          ) {
            if (ownsView()) {
              markDeletedConflict(operation.article, error.reason);
            } else {
              refresh(
                ['articles', 'calendar'],
                submittedView ? new Set([submittedView.id]) : undefined,
              );
            }
          } else if (
            error instanceof EmployeeBrandMediaRequestError &&
            error.status === 409 &&
            !error.retryable
          ) {
            if (ownsView()) {
              probeConflict(operation.article, error.reason);
            } else {
              refresh(
                ['article', 'articles', 'calendar'],
                submittedView ? new Set([submittedView.id]) : undefined,
              );
            }
          }
        }
      } finally {
        inFlight.current = false;
        if (!panel.signal.aborted) setBusy(false);
      }
      return;
    }
    let submittedUpload: BrandMediaUploadRetry['pending'];
    try {
      const { result } = await panel.write(async (target) => {
        const active = createEmployeeBrandMediaClient({
          ...target,
          loginSessionId,
        });
        const { requestId } = operation;
        if (operation.kind === 'add-topic')
          return active.command({
            operation: 'topic.add',
            candidate: {
              title: operation.title.trim(),
              summary: operation.summary.trim(),
            },
            sourceRunId: null,
            publicationPlatform: operation.platform,
            requestId,
          });
        if (operation.kind === 'topic') {
          const {
            id: topicId,
            revision: expectedRevision,
            references,
          } = operation.topic;
          return active.command({
            operation: 'article.start',
            topicId,
            expectedRevision,
            references,
            requirements:
              operation.topic.sourceRunId === null
                ? `目标栏目：${platforms[operation.topic.publicationPlatform]}`
                : '',
            requestId,
          });
        }
        const { article, kind } = operation;
        const identity = {
          articleId: article.id,
          expectedRevision: article.revision,
          requestId,
        };
        if (kind === 'schedule')
          return active.command({
            ...identity,
            operation: 'article.publication',
            change: {
              action: 'schedule',
              schedule:
                article.publication.schedule &&
                operation.value === scheduledTime(article.publication, timezone)
                  ? article.publication.schedule
                  : localSchedule(operation.value, timezone),
            },
          });
        if (kind === 'unschedule')
          return active.command({
            ...identity,
            operation: 'article.publication',
            change: { action: 'unschedule' },
          });
        if (kind === 'publish') {
          const wechat = validatePublishedLink(operation.wechat);
          const xiaohongshu = validatePublishedLink(operation.xiaohongshu);
          if (wechat.error) throw Error(wechat.error);
          if (xiaohongshu.error) throw Error(xiaohongshu.error);
          return active.command({
            ...identity,
            operation: 'article.publication',
            change: {
              action: 'publish',
              links: {
                wechat: wechat.value,
                xiaohongshu: xiaohongshu.value,
              },
            },
          });
        }
        if (kind === 'unpublish')
          return active.command({
            ...identity,
            operation: 'article.publication',
            change: { action: 'unpublish' },
          });
        if (
          operation.media === 'reference' &&
          operation.referenceSource !== 'upload'
        ) {
          const references = await pinMaterials(
            active,
            operation,
            operation.materials ?? [],
          );
          return active.command({
            ...identity,
            operation: 'article.references',
            references: combineReferences(article.references, references),
          });
        }
        const { media } = operation;
        const { pin, upload } = await uploadAsset(
          active,
          target,
          article.id,
          operation.file,
          media,
        );
        submittedUpload = upload;
        const attached =
          media === 'image'
            ? article.images.some(({ file }) => file.objectId === pin.objectId)
            : article.references.some(
                (item) =>
                  item.origin === 'upload' &&
                  item.file.objectId === pin.objectId,
              );
        if (attached)
          return {
            result: { kind: 'article' as const, article },
            replayed: true,
          };
        if (media === 'image')
          return active.command({
            ...identity,
            operation: 'article.image.add',
            image: { origin: 'upload', source: 'uploaded', file: pin },
          });
        return active.command({
          ...identity,
          operation: 'article.references',
          references: [...article.references, { origin: 'upload', file: pin }],
        });
      });
      if (submittedUpload && uploadRetry.pending === submittedUpload)
        delete uploadRetry.pending;
      panel.signal.throwIfAborted();
      if (result.kind === 'article') {
        if (
          operation.kind === 'unschedule' ||
          operation.kind === 'publish' ||
          operation.kind === 'unpublish'
        ) {
          pendingTransitionFocus.current =
            operation.kind === 'unschedule' && operation.fromCalendar
              ? 'calendar'
              : 'article';
        }
        refresh(
          operation.kind === 'topic'
            ? ['topics', 'articles', 'article', 'calendar']
            : ['articles', 'article', 'calendar'],
          new Set([result.article.id]),
        );
        if (!ownsView()) return;
        setSavedTopic(undefined);
        if (!(operation.kind === 'unschedule' && operation.fromCalendar))
          openArticle(result.article.id);
      }
      if (result.kind === 'topic' && operation.kind === 'add-topic') {
        await reads.invalidate(['topics']);
        panel.signal.throwIfAborted();
        panel.queries?.signal.throwIfAborted();
        pendingTopicFocus.current = result.topic.id;
        setSavedTopic(result.topic);
        changeCursor();
        setRevision((value) => ({ ...value, topics: value.topics + 1 }));
      }
      setNotice(
        operation.kind === 'add-topic'
          ? '选题已保存。'
          : operation.kind === 'topic'
            ? '稿件草稿已建立。'
            : operation.kind === 'schedule'
              ? '排期已保存。'
              : operation.kind === 'unschedule'
                ? '排期已取消，文章已退回草稿。'
                : operation.kind === 'publish'
                  ? '已标记为已发布。'
                  : operation.kind === 'unpublish'
                    ? '已撤回发布，文章回到已排期状态。'
                    : uploadLabels[operation.media] + '已添加。',
      );
      setOperation(undefined);
    } catch (error) {
      if (!panel.signal.aborted) {
        if (ownsView()) setError(message(error));
        if (
          error instanceof EmployeeBrandMediaRequestError &&
          error.status === 404
        ) {
          if (
            operation.kind !== 'add-topic' &&
            operation.kind !== 'topic' &&
            ownsView()
          ) {
            markDeletedConflict(operation.article, error.reason);
          } else {
            refresh(
              operation.kind === 'topic'
                ? ['topics']
                : ['articles', 'calendar'],
              submittedView ? new Set([submittedView.id]) : undefined,
            );
          }
        } else if (
          error instanceof EmployeeBrandMediaRequestError &&
          error.status === 409 &&
          !error.retryable
        ) {
          if (
            operation.kind !== 'add-topic' &&
            operation.kind !== 'topic' &&
            ownsView()
          ) {
            probeConflict(operation.article, error.reason);
          } else {
            if (operation.kind !== 'add-topic' && ownsView())
              setNeedsRevision(true);
            refresh(
              operation.kind === 'topic'
                ? ['topics']
                : ['article', 'articles', 'calendar'],
              submittedView ? new Set([submittedView.id]) : undefined,
            );
          }
        }
      }
    } finally {
      inFlight.current = false;
      if (!panel.signal.aborted) setBusy(false);
    }
  }

  const manualTopic = operation?.kind === 'add-topic' ? operation : undefined;
  const publishOp = operation?.kind === 'publish' ? operation : undefined;
  const publishWechatCheck = publishOp
    ? validatePublishedLink(publishOp.wechat)
    : undefined;
  const publishXhsCheck = publishOp
    ? validatePublishedLink(publishOp.xiaohongshu)
    : undefined;
  const retryingImage =
    operation?.kind === 'ai' &&
    operation.input.operation === 'image' &&
    ai.unknownImages.get(operation.input.articleId)?.requestId ===
      operation.input.requestId;
  const imageNeedsRevision =
    !retryingImage &&
    operation?.kind === 'ai' &&
    operation.input.operation === 'image' &&
    article?.id === operation.input.articleId &&
    article.revision !== operation.input.expectedRevision;
  const operationTitle = manualTopic
    ? '新建选题'
    : operation?.kind === 'topic'
      ? '从选题创建稿件'
      : operation?.kind === 'schedule'
        ? '修改排期'
        : operation?.kind === 'unschedule'
          ? '取消排期'
          : operation?.kind === 'publish'
            ? '标记已发布'
            : operation?.kind === 'unpublish'
              ? '撤回发布'
              : operation?.kind === 'export'
                ? '导出为交付成果'
                : operation?.kind === 'ai'
                  ? {
                      topics: 'AI 生成选题',
                      draft: 'AI 撰稿',
                      image: '加配图',
                    }[operation.input.operation]
                  : operation?.kind === 'upload'
                    ? operation.media === 'image'
                      ? '加配图'
                      : '添加参考资料'
                    : '使用说明';
  const action = manualTopic
    ? '保存选题'
    : operation?.kind === 'topic'
      ? '创建稿件'
      : operation?.kind === 'ai'
        ? retryingImage
          ? '重试原请求'
          : '开始生成'
        : operation?.kind === 'schedule'
          ? '保存排期'
          : operation?.kind === 'unschedule'
            ? '确认取消排期'
            : operation?.kind === 'publish'
              ? '确认已发布'
              : operation?.kind === 'unpublish'
                ? '确认撤回发布'
                : operation?.kind === 'export'
                  ? '确认导出'
                  : '添加';
  const busyAction = operation?.kind === 'export' ? '正在导出…' : '正在保存…';
  const invalid =
    (manualTopic &&
      (!manualTopic.title.trim() || !manualTopic.summary.trim())) ||
    (operation?.kind === 'schedule' && !operation.value) ||
    (publishOp &&
      Boolean(publishWechatCheck?.error || publishXhsCheck?.error)) ||
    (operation?.kind === 'export' && !operation.article.body) ||
    (operation?.kind === 'upload' &&
      (operation.media === 'reference' && operation.referenceSource !== 'upload'
        ? !operation.materials?.length
        : !operation.file)) ||
    (operation?.kind === 'ai' &&
      (operation.input.operation === 'topics'
        ? !operation.input.direction.trim()
        : operation.input.operation === 'image' &&
          (imageNeedsRevision ||
            !operation.input.description.trim() ||
            !canGenerateImage(
              operation.input.articleId,
              operation.input.requestId,
            ))));
  const hasActiveConflictProbe = Boolean(
    operation &&
    'article' in operation &&
    operation.article &&
    conflictProbe &&
    conflictProbe.articleId === operation.article.id,
  );
  // Once a conflict probe is active for this dialog's article, treat it as the
  // sole source of truth: return undefined while loading/failed so stale
  // background article state never flashes an outdated「按最新版本继续」button
  // or hides「重新读取最新版本」.
  const refreshedArticle =
    operation && 'article' in operation && operation.article
      ? hasActiveConflictProbe
        ? conflictProbe?.status === 'loaded'
          ? (conflictProbe.article ?? undefined)
          : undefined
        : article?.id === operation.article.id
          ? article
          : operation.kind === 'unschedule' &&
              operation.fromCalendar &&
              list?.view === 'calendar'
            ? list.items.find((item) => item.id === operation.article.id)
            : undefined
      : undefined;
  const latestArticle =
    operation &&
    refreshedArticle &&
    'article' in operation &&
    operation.article &&
    refreshedArticle.id === operation.article.id &&
    refreshedArticle.revision !== operation.article.revision &&
    (operation.kind === 'schedule' ||
    operation.kind === 'upload' ||
    (operation.kind === 'ai' && operation.input.operation === 'image')
      ? refreshedArticle.publication.state !== 'published'
      : operation.kind === 'unschedule' || operation.kind === 'publish'
        ? refreshedArticle.publication.state === 'scheduled'
        : operation.kind === 'unpublish'
          ? refreshedArticle.publication.state === 'published'
          : operation.kind === 'export'
            ? (refreshedArticle.publication.state === 'scheduled' ||
                refreshedArticle.publication.state === 'published') &&
              Boolean(refreshedArticle.body)
            : false)
      ? refreshedArticle
      : undefined;
  const conflictRefreshFailed = Boolean(
    operation &&
    'article' in operation &&
    operation.article &&
    conflictProbe?.status === 'failed' &&
    conflictProbe.articleId === operation.article.id,
  );

  useEffect(() => {
    if (
      !needsRevision ||
      !operation ||
      !('article' in operation) ||
      !operation.article ||
      conflictProbe?.status !== 'loaded' ||
      conflictProbe.articleId !== operation.article.id
    ) {
      return;
    }
    const fresh = conflictProbe.article;
    if (fresh && fresh.revision === operation.article.revision) {
      // Same revision -> non-version 409; release lock. Only rotate requestId
      // when the server explicitly signaled request_conflict so other retries
      // (e.g. body_text_unavailable) preserve idempotency.
      setNeedsRevision(false);
      setConflictProbe(undefined);
      if (
        conflictProbe.reason === 'request_conflict' &&
        (operation.kind === 'schedule' ||
          operation.kind === 'unschedule' ||
          operation.kind === 'publish' ||
          operation.kind === 'unpublish' ||
          operation.kind === 'export' ||
          operation.kind === 'upload')
      ) {
        setOperation({ ...operation, requestId: crypto.randomUUID() });
      }
      return;
    }
    if (!latestArticle) {
      setError(terminalConflictMessage(fresh));
    }
  }, [needsRevision, operation, conflictProbe, latestArticle]);

  // Keep keyboard focus inside the open dialog and move focus directly to newly
  // surfaced recovery buttons (adopt / retry refresh) instead of leaving it on
  // the close button or document.body.
  useEffect(() => {
    if (!operation || busy) return;
    const dialog = surface.current?.ownerDocument.querySelector<HTMLElement>(
      '[data-brand-media-dialog]',
    );
    if (!dialog) return;
    const active = surface.current?.ownerDocument.activeElement;
    const inTextControl =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement;
    const recoveryTarget =
      dialog.querySelector<HTMLElement>(
        '[data-brand-media-adopt-revision]:not([disabled])',
      ) ??
      dialog.querySelector<HTMLElement>(
        '[data-brand-media-conflict-retry]:not([disabled])',
      );
    if (recoveryTarget && !inTextControl && active !== recoveryTarget) {
      recoveryTarget.focus({ preventScroll: true });
      return;
    }
    if (active instanceof Element && dialog.contains(active)) return;
    const target =
      dialog.querySelector<HTMLElement>(
        '[data-modal-autofocus]:not([disabled])',
      ) ?? dialog.querySelector<HTMLElement>('button:not([disabled])');
    target?.focus({ preventScroll: true });
  }, [
    operation,
    busy,
    needsRevision,
    conflictRefreshFailed,
    latestArticle,
    error,
  ]);

  function retryConflictRefresh() {
    if (!operation || !('article' in operation) || !operation.article) return;
    probeConflict(operation.article, conflictProbe?.reason);
  }

  function adoptRevision() {
    if (!operation || !latestArticle) return;
    const requestId = crypto.randomUUID();
    if (operation.kind === 'ai' && operation.input.operation === 'image')
      setOperation({
        ...operation,
        article: latestArticle,
        input: {
          ...operation.input,
          expectedRevision: latestArticle.revision,
          requestId,
        },
      });
    else if (
      operation.kind === 'schedule' ||
      operation.kind === 'unschedule' ||
      operation.kind === 'publish' ||
      operation.kind === 'unpublish' ||
      operation.kind === 'export' ||
      operation.kind === 'upload'
    )
      setOperation({ ...operation, article: latestArticle, requestId });
    setError('');
    setNeedsRevision(false);
    resetConflictProbe();
  }

  function editTopic(
    fields: Partial<
      Pick<NonNullable<typeof manualTopic>, 'title' | 'summary' | 'platform'>
    >,
  ) {
    if (!manualTopic) return;
    setOperation({ ...manualTopic, ...fields, requestId: crypto.randomUUID() });
  }

  const topicActions = (
    <div className={`${css.actions} ${css['topic-actions']}`}>
      {loginSessionId && (
        <Button
          size="sm"
          variant="outline"
          data-brand-media-new-topic
          disabled={busy}
          onClick={() =>
            openOperation({
              kind: 'add-topic',
              title: '',
              summary: '',
              platform: 'wechat',
              requestId: crypto.randomUUID(),
            })
          }
        >
          新建选题
        </Button>
      )}
      {loginSessionId && (
        <Button
          size="sm"
          variant="primary"
          icon={<IconPlusOutlineRegular size={16} />}
          disabled={
            busy ||
            ai.runs.some(
              (run) =>
                run.input.operation === 'topics' && brandMediaAiActive(run),
            )
          }
          onClick={() =>
            openOperation({
              kind: 'ai',
              input: {
                operation: 'topics',
                requestId: crypto.randomUUID(),
                direction: '为当前品牌提出一组可发布的选题。',
              },
            })
          }
        >
          AI 生成选题
        </Button>
      )}
    </div>
  );
  const latestAiRuns = Array.from(
    ai.runs.reduce((latest, run) => {
      const { input } = run;
      const target =
        'articleId' in input
          ? input.articleId
          : 'topicId' in input
            ? input.topicId
            : '';
      const key = input.operation + ':' + target;
      if (!latest.has(key)) latest.set(key, run);
      return latest;
    }, new Map<string, BrandMediaAiRun>()),
    ([, run]) => run,
  );
  function aiStatus(run: BrandMediaAiRun | undefined, inArticle = false) {
    if (!run) return null;
    const writable = article && article.publication.state !== 'published';
    const canRetry =
      run.input.operation === 'image'
        ? writable &&
          canGenerateImage(run.input.articleId) &&
          imageRun?.id === run.id
        : run.input.operation !== 'rewrite' ||
          (writable && article.id === run.input.articleId);
    return (
      <BrandMediaAiStatus
        key={run.id}
        run={run}
        cancel={() => void ai.cancel(run.id)}
        retry={
          canRetry
            ? () => {
                const { input } = run;
                if (
                  input.operation === 'image' &&
                  article &&
                  input.expectedRevision !== article.revision
                ) {
                  openOperation({
                    kind: 'ai',
                    article,
                    input: {
                      ...input,
                      expectedRevision: article.revision,
                      requestId: crypto.randomUUID(),
                    },
                  });
                } else if (
                  input.operation === 'rewrite' &&
                  article &&
                  input.expectedRevision !== article.revision
                ) {
                  setRewriteDrafts((current) =>
                    current.get(article.id)?.instructions.trim()
                      ? current
                      : new Map(current).set(article.id, {
                          instructions: input.instructions,
                        }),
                  );
                  surface.current
                    ?.querySelector<HTMLElement>('[data-brand-media-rewrite]')
                    ?.focus();
                } else {
                  void startAi({ ...input, requestId: crypto.randomUUID() });
                }
              }
            : undefined
        }
        open={
          !inArticle && run.articleId && run.input.operation === 'draft'
            ? () => openArticle(run.articleId!)
            : undefined
        }
      >
        {inArticle &&
          article &&
          run.state === 'conflict' &&
          (run.input.operation === 'draft' ||
            run.input.operation === 'rewrite') &&
          brandMediaAiArticle(run) === article.id && (
            <BrandMediaAiHistory
              articleId={article.id}
              client={articleClient}
              runId={run.id}
              unavailable={panel.returnToChat}
              sourceDenied={denyArticle}
            />
          )}
      </BrandMediaAiStatus>
    );
  }

  const opening =
    !entered &&
    !context?.error &&
    !collection?.error &&
    (!context?.data || !list);
  const collectionPending = !collection;
  const articlePending = Boolean(selected && !detail && !deniedArticle);
  const position =
    positions[view] ?? (view === 'article' ? positions.articles : undefined);

  const content = (
    <>
      {tab === 'topics' && (
        <div className={css['section-bar']}>
          <small>{topics ? topics.length + ' 个选题' : '选题'}</small>
          {topicActions}
        </div>
      )}
      {ai.error && !operation && (
        <BrandMediaReadError message={ai.error} retry={ai.refresh} />
      )}
      {latestAiRuns
        .filter(
          ({ input }) =>
            (tab === 'topics' && input.operation === 'topics') ||
            ((tab === 'topics' || (tab === 'articles' && !selected)) &&
              input.operation === 'draft'),
        )
        .map((run) => aiStatus(run))}
      {(context?.error || collection?.error) && (
        <BrandMediaReadError
          message={context?.error ?? collection?.error ?? ''}
          retry={reload}
        />
      )}
      {notice && (
        <p className={css.notice} role="status">
          {notice}
        </p>
      )}
      {!operation && error && <BrandMediaReadError message={error} />}
      {tab === 'calendar' && (
        <BrandCalendar
          records={list?.view === 'calendar' ? list.items : undefined}
          month={month}
          now={now}
          timezone={timezone}
          setMonth={(next) => {
            if (month === next) return;
            rememberPosition();
            setMonth(next);
          }}
          openArticle={openArticle}
          unschedule={(targetArticle) =>
            openOperation({
              kind: 'unschedule',
              article: targetArticle,
              fromCalendar: true,
              requestId: crypto.randomUUID(),
            })
          }
          rowsRef={collectionRows}
          pendingRows={position?.rows}
          pending={collectionPending}
        />
      )}
      {tab === 'topics' && (
        <div ref={collectionRows} data-read-pending={collectionPending}>
          {collectionPending && (
            <CollectionPending rows={position?.rows}>
              正在读取选题…
            </CollectionPending>
          )}
          {topics &&
            (topics.length ? (
              topics.map((topic) => (
                <article
                  key={topic.id}
                  aria-label={topic.candidate.title}
                  className={`${css['topic-row']} ${css['section-bar']}`}
                >
                  <div>
                    <strong>{topic.candidate.title}</strong>
                    <p>{topic.candidate.summary}</p>
                    {topic.sourceRunId === null && (
                      <small>{platforms[topic.publicationPlatform]}</small>
                    )}
                  </div>
                  <span className={css.actions}>
                    {loginSessionId && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={ai.runs.some(
                          (run) =>
                            run.input.operation === 'draft' &&
                            run.input.topicId === topic.id &&
                            brandMediaAiActive(run),
                        )}
                        onClick={() =>
                          openOperation({
                            kind: 'ai',
                            title: topic.candidate.title,
                            savedReferences: topic.references,
                            input: {
                              operation: 'draft',
                              topicId: topic.id,
                              expectedRevision: topic.revision,
                              instructions: '',
                              requestId: crypto.randomUUID(),
                            },
                          })
                        }
                      >
                        AI 撰稿
                      </Button>
                    )}
                    <Button
                      size="sm"
                      data-brand-media-created-topic={
                        savedTopic?.id === topic.id ? '' : undefined
                      }
                      variant="outline"
                      onClick={() =>
                        openOperation({
                          kind: 'topic',
                          topic,
                          requestId: crypto.randomUUID(),
                        })
                      }
                    >
                      创建稿件
                    </Button>
                  </span>
                </article>
              ))
            ) : (
              <div className={`${css.empty} ${css['topic-empty']}`}>
                <strong>还没有选题</strong>
                {loginSessionId && (
                  <StatusNotice>
                    让 AI 起草一组选题，或保存你自己的想法。
                  </StatusNotice>
                )}
              </div>
            ))}
          {topicList?.nextCursor && (
            <Button
              onClick={() => changeCursor(topicList.nextCursor ?? undefined)}
            >
              下一页
            </Button>
          )}
        </div>
      )}
      {tab === 'topics' && cursor && (
        <Button onClick={() => changeCursor()}>返回第一页</Button>
      )}
      {tab === 'articles' && (
        <div
          className={`${css['article-workspace']} ${selected ? css['has-detail'] : ''}`}
        >
          <div ref={articleList} className={css['article-list']}>
            <div className={`${css['section-bar']} ${css.channels}`}>
              {filters.map((value, index) => {
                const counts = list?.view === 'articles' && list.counts;
                const count =
                  counts &&
                  (value === 'all'
                    ? counts.draft + counts.scheduled + counts.published
                    : counts[value]);
                return (
                  <Button
                    data-brand-media-filter={filter === value ? '' : undefined}
                    size="sm"
                    variant={filter === value ? 'installed' : 'outline'}
                    aria-pressed={filter === value}
                    key={value}
                    onClick={() => {
                      rememberPosition();
                      setFilter(value);
                      setCursor(undefined);
                      setSelected(undefined);
                    }}
                  >
                    {value === 'all' ? '全部' : names[value]}
                    {typeof count === 'number' ? (
                      <span
                        className={css['filter-count']}
                        data-brand-media-count
                      >
                        {count}
                      </span>
                    ) : position?.countDigits?.[index] ? (
                      <span
                        className={css['filter-count-placeholder']}
                        data-brand-media-count
                        aria-hidden="true"
                      >
                        {'0'.repeat(position.countDigits[index])}
                      </span>
                    ) : null}
                  </Button>
                );
              })}
            </div>
            <div ref={collectionRows} data-read-pending={collectionPending}>
              {collectionPending && (
                <CollectionPending rows={position?.rows}>
                  正在读取文章…
                </CollectionPending>
              )}
              {list?.view === 'articles' && (
                <>
                  {list.items.length ? (
                    list.items.map((item) => (
                      <div
                        className={css['article-row']}
                        key={item.id}
                        data-selected={selected === item.id}
                      >
                        <Button
                          className={css['record-button']}
                          aria-pressed={selected === item.id}
                          onClick={(event) =>
                            openArticle(item.id, event.currentTarget)
                          }
                        >
                          {item.title}
                        </Button>
                        <PublicationTag state={item.publication.state} />
                        <small>
                          {new Intl.DateTimeFormat('zh-CN', {
                            month: 'numeric',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                            timeZone: timezone,
                          }).format(
                            new Date(
                              item.publication.schedule?.plannedAt ??
                                item.updatedAt,
                            ),
                          )}
                        </small>
                      </div>
                    ))
                  ) : (
                    <p className={css.empty}>还没有文章。</p>
                  )}
                  {cursor && (
                    <Button onClick={() => changeCursor()}>返回第一页</Button>
                  )}
                  {list.nextCursor && (
                    <Button
                      onClick={() => changeCursor(list.nextCursor ?? undefined)}
                    >
                      下一页
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
          {selected && !article && (
            <div className={css['article-detail']}>
              <div
                className={css['detail-actions']}
                data-brand-media-detail-actions
                style={{
                  minBlockSize: articlePending
                    ? position?.detailActionsHeight
                    : undefined,
                }}
              >
                <BackButton
                  startIcon={<IconChevronLeftOutlineRegular size={16} />}
                  className={css['mobile-back']}
                  onClick={() => setSelected(undefined)}
                >
                  文章库
                </BackButton>
              </div>
              {deniedArticle && deniedArticle.view === visibleArticle ? (
                <BrandMediaReadError
                  message={deniedArticle.message}
                  retry={() => setSelected(selected, true)}
                />
              ) : detail?.error ? (
                <BrandMediaReadError message={detail.error} retry={reload} />
              ) : (
                <>
                  <div
                    className={css['article-body']}
                    data-brand-media-article-body
                    style={{ minBlockSize: position?.bodyHeight }}
                  >
                    <p role="status" className={css['article-read-status']}>
                      <TextShimmer active>正在读取稿件…</TextShimmer>
                    </p>
                  </div>
                  {position?.bodyHeight !== undefined && (
                    <div
                      className={css['pending-row']}
                      data-brand-media-detail-placeholder
                      aria-hidden="true"
                    >
                      <span />
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {article && (
            <ArticleDetail
              key={article.id}
              dialogOpen={Boolean(operation)}
              pendingBodyHeight={position?.bodyHeight}
              article={article}
              timezone={timezone}
              client={articleClient}
              panel={articlePanel}
              fileAccess={fileAccess}
              sourceDenied={denyArticle}
              aiEnabled={Boolean(loginSessionId)}
              aiRuns={latestAiRuns.filter(
                (run) => brandMediaAiArticle(run) === article.id,
              )}
              aiStatus={(run) => aiStatus(run, true)}
              articleReceipts={articleReceipts}
              imageRun={imageRun}
              instructions={rewriteDrafts.get(article.id)?.instructions ?? ''}
              setInstructions={(instructions) =>
                setRewriteDrafts((current) =>
                  instructions
                    ? new Map(current).set(article.id, { instructions })
                    : withoutRewriteDraft(current, article.id),
                )
              }
              rewrite={async (instructions) => {
                const submitted = rewriteDrafts.get(article.id);
                const accepted = await ai.start({
                  operation: 'rewrite',
                  articleId: article.id,
                  expectedRevision: article.revision,
                  instructions,
                  requestId: crypto.randomUUID(),
                });
                if (accepted)
                  setRewriteDrafts((current) =>
                    current.get(article.id) === submitted
                      ? withoutRewriteDraft(current, article.id)
                      : current,
                  );
              }}
              addImage={() =>
                openOperation({
                  kind: 'ai',
                  article,
                  input: ai.unknownImages.get(article.id) ?? {
                    operation: 'image',
                    articleId: article.id,
                    expectedRevision: article.revision,
                    description: '',
                    requestId: crypto.randomUUID(),
                  },
                })
              }
              onBack={() => {
                setSelected(undefined);
                requestAnimationFrame(() => {
                  const previous = focusArticle.current;
                  (previous?.isConnected
                    ? previous
                    : surface.current?.querySelector<HTMLButtonElement>(
                        '[data-brand-media-filter]',
                      )
                  )?.focus({ preventScroll: true });
                });
              }}
              schedule={() =>
                openOperation({
                  kind: 'schedule',
                  article,
                  value: scheduledTime(article.publication, timezone),
                  requestId: crypto.randomUUID(),
                })
              }
              unschedule={() =>
                openOperation({
                  kind: 'unschedule',
                  article,
                  requestId: crypto.randomUUID(),
                })
              }
              publish={() =>
                openOperation({
                  kind: 'publish',
                  article,
                  wechat: '',
                  xiaohongshu: '',
                  requestId: crypto.randomUUID(),
                })
              }
              unpublish={() =>
                openOperation({
                  kind: 'unpublish',
                  article,
                  requestId: crypto.randomUUID(),
                })
              }
              exportDeliverable={() =>
                openOperation({
                  kind: 'export',
                  article,
                  requestId: crypto.randomUUID(),
                })
              }
              upload={(media, manualOnly) =>
                openOperation({
                  kind: 'upload',
                  article,
                  media,
                  manualOnly,
                  requestId: crypto.randomUUID(),
                })
              }
            />
          )}
        </div>
      )}
    </>
  );

  return (
    <main
      ref={surface}
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' && event.key !== 'Enter') return;
        const composing = composition.current?.guards(event.nativeEvent);
        if (composing) {
          event.stopPropagation();
          if (event.key === 'Enter') event.preventDefault();
        } else if (event.key === 'Escape' && event.repeat) {
          event.stopPropagation();
          event.preventDefault();
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        const hasDialog = Boolean(
          operation ||
          event.currentTarget.ownerDocument.querySelector(
            '[data-brand-media-dialog]',
          ),
        );
        if (!hasDialog) return;
        event.stopPropagation();
        if (
          operation &&
          !busy &&
          !event.defaultPrevented &&
          !event.repeat &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          !composition.current?.guards(event.nativeEvent) &&
          !(
            event.target instanceof Element &&
            event.target.closest('[role="dialog"]')
          )
        ) {
          event.preventDefault();
          closeOperation();
        }
      }}
      className={css.surface}
      aria-label="品牌自媒体工作区"
      data-employee-brand-media={opening ? undefined : ''}
      data-employee-brand-media-opening={opening ? '' : undefined}
      data-employee-brand-media-ready={context?.data && list ? '' : undefined}
      data-employee-brand-media-thread={panel.scope.threadId}
    >
      <BrandMediaHeader
        tab={tab}
        onTab={opening ? undefined : changeTab}
        onBack={() => panel.returnToChat()}
        onHelp={opening ? undefined : () => openOperation({ kind: 'help' })}
      />
      {opening ? (
        <BrandMediaLoading />
      ) : (
        <div
          ref={scrollArea}
          className={css['scroll-area']}
          data-brand-media-tab={tab}
          data-brand-media-view={view}
          id={'brand-' + tab}
          role="tabpanel"
          aria-labelledby={'brand-' + tab + '-tab'}
        >
          <div
            style={{
              minBlockSize:
                collectionPending || articlePending
                  ? position?.height
                  : undefined,
            }}
          >
            {content}
          </div>
        </div>
      )}
      {operation && (
        <BrandMediaDialog
          busy={busy}
          title={operationTitle}
          closeLabel={
            operation.kind === 'help' ? '关闭使用说明' : '关闭' + operationTitle
          }
          onClose={closeOperation}
          resolveReturnFocus={resolveOperationFocus}
          footer={
            operation.kind === 'help' ? (
              <Button data-modal-autofocus onClick={closeOperation}>
                关闭
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={closeOperation}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  data-modal-autofocus={
                    operation.kind === 'topic' ||
                    operation.kind === 'unschedule' ||
                    operation.kind === 'unpublish' ||
                    operation.kind === 'export'
                      ? true
                      : undefined
                  }
                  disabled={busy || invalid || needsRevision}
                  type={manualTopic || publishOp ? 'submit' : 'button'}
                  form={
                    manualTopic
                      ? topicFormId
                      : publishOp
                        ? publishFormId
                        : undefined
                  }
                  onClick={
                    manualTopic || publishOp ? undefined : () => void submit()
                  }
                >
                  {busy ? busyAction : action}
                </Button>
              </>
            )
          }
        >
          {operation.kind === 'help' && (
            <>
              <p>
                在选题库整理想法，从选题创建稿件，再到排期表安排发布。AI
                生成的结果会保存到当前工作区。
              </p>
              {context?.data && (
                <>
                  <p>
                    品牌{' '}
                    {context.data.brands.map(({ name }) => name).join(' · ') ||
                      '暂无品牌'}
                    {context.data.truncated &&
                      `（仅显示最近 ${context.data.brands.length} 个）`}
                  </p>
                  <p>
                    栏目{' '}
                    {context.data.publicationPlatforms
                      .map((key) => platforms[key])
                      .join(' · ')}
                  </p>
                </>
              )}
            </>
          )}
          {operation.kind === 'ai' && (
            <>
              <AiFields
                input={operation.input}
                title={operation.title}
                disabled={busy}
                lockInput={retryingImage}
                onChange={(input) => setOperation({ ...operation, input })}
                upload={
                  operation.article &&
                  (() =>
                    openOperation({
                      kind: 'upload',
                      article: operation.article!,
                      media: 'image',
                      requestId: crypto.randomUUID(),
                    }))
                }
              />
              {operation.input.operation !== 'image' && (
                <div className={css['reference-picker']}>
                  <div className={css['dialog-tabs']}>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-expanded={!!operation.referenceSource}
                      onClick={() =>
                        setOperation({
                          ...operation,
                          referenceSource: operation.referenceSource
                            ? undefined
                            : 'enterprise',
                        })
                      }
                    >
                      添加参考资料
                    </Button>
                  </div>
                  {(operation.savedReferences ?? [])
                    .filter(
                      (pin) =>
                        pin.origin !== 'reference' ||
                        !operation.materials?.some(
                          ({ sourceId }) => sourceId === pin.sourceId,
                        ),
                    )
                    .map((reference) => (
                      <BrandMediaSavedReference
                        key={referenceKey(reference)}
                        client={client}
                        reference={reference}
                        disabled={busy}
                        remove={() =>
                          setOperation({
                            ...operation,
                            savedReferences: operation.savedReferences?.filter(
                              (pin) => pin !== reference,
                            ),
                            input: {
                              ...operation.input,
                              requestId: crypto.randomUUID(),
                            },
                          })
                        }
                      />
                    ))}
                  <BrandMediaSelectedReferences
                    selected={operation.materials ?? []}
                    disabled={busy}
                    onChange={selectAiMaterials}
                  />
                  {operation.file && (
                    <span className={css['reference-chip']}>
                      <Badge>{operation.file.name}</Badge>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          setOperation({
                            ...operation,
                            file: undefined,
                            input: {
                              ...operation.input,
                              requestId: crypto.randomUUID(),
                            },
                          })
                        }
                      >
                        移除上传文件
                      </Button>
                    </span>
                  )}
                  {operation.referenceSource && (
                    <>
                      <BrandMediaTabs
                        label="AI 参考资料来源"
                        disabled={busy}
                        value={operation.referenceSource}
                        onChange={(referenceSource) =>
                          setOperation({ ...operation, referenceSource })
                        }
                        items={[
                          {
                            value: 'enterprise',
                            label: '从企业资料选',
                            id: 'brand-ai-enterprise-tab',
                            panelId: 'brand-ai-enterprise',
                          },
                          {
                            value: 'upload',
                            label: '上传文件',
                            id: 'brand-ai-upload-tab',
                            panelId: 'brand-ai-upload',
                          },
                        ]}
                      />
                      {operation.referenceSource === 'enterprise' ? (
                        <div
                          role="tabpanel"
                          id="brand-ai-enterprise"
                          aria-labelledby="brand-ai-enterprise-tab"
                        >
                          <BrandMediaEnterprisePicker
                            client={client}
                            selected={operation.materials ?? []}
                            disabled={busy}
                            showSelected={false}
                            onChange={selectAiMaterials}
                          />
                        </div>
                      ) : (
                        <div
                          role="tabpanel"
                          id="brand-ai-upload"
                          aria-labelledby="brand-ai-upload-tab"
                        >
                          <input
                            ref={picker}
                            type="file"
                            hidden
                            onChange={(event) =>
                              setOperation({
                                ...operation,
                                file: event.target.files?.[0],
                                input: {
                                  ...operation.input,
                                  requestId: crypto.randomUUID(),
                                },
                              })
                            }
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => picker.current?.click()}
                          >
                            选择文件
                          </Button>
                          <small>文件将保存到你的交付成果。</small>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </>
          )}
          {manualTopic && (
            <form
              id={topicFormId}
              className={css['topic-fields']}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <label className={css.field}>
                选题标题
                <Input
                  data-modal-autofocus
                  maxLength={240}
                  value={manualTopic.title}
                  disabled={busy}
                  onChange={(event) => editTopic({ title: event.target.value })}
                />
              </label>
              <label className={css.field}>
                核心摘要 / 角度
                <DshTextarea
                  rows={4}
                  maxLength={2000}
                  value={manualTopic.summary}
                  disabled={busy}
                  onChange={(event) =>
                    editTopic({ summary: event.target.value })
                  }
                />
              </label>
              <label className={css.field}>
                目标栏目
                <SelectField
                  value={manualTopic.platform}
                  disabled={busy}
                  onChange={(event) =>
                    editTopic({
                      platform: BrandMediaPublicationPlatformSchema.parse(
                        event.target.value,
                      ),
                    })
                  }
                >
                  {BrandMediaPublicationPlatformSchema.options.map(
                    (platform) => (
                      <option key={platform} value={platform}>
                        {platforms[platform]}
                      </option>
                    ),
                  )}
                </SelectField>
              </label>
            </form>
          )}
          {operation.kind === 'topic' && (
            <p className={css.wrap}>{operation.topic.candidate.title}</p>
          )}
          {operation.kind === 'schedule' && (
            <label className={css.field}>
              发布时间
              <Input
                data-modal-autofocus
                type="datetime-local"
                aria-label="发布时间"
                value={operation.value}
                disabled={busy || needsRevision}
                onChange={(event) =>
                  setOperation({
                    ...operation,
                    value: event.target.value,
                    requestId: crypto.randomUUID(),
                  })
                }
              />
            </label>
          )}
          {operation.kind === 'unschedule' && (
            <>
              <p className={css.wrap}>
                <strong>{operation.article.title}</strong>
              </p>
              <p>
                取消排期后，文章将退回草稿状态并从排期表移除；正文、配图和参考资料都会保留，可随时重新排期。
              </p>
            </>
          )}
          {publishOp && (
            <form
              id={publishFormId}
              noValidate
              className={css['topic-fields']}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <p className={css.wrap}>
                <strong>{publishOp.article.title}</strong>
              </p>
              <small>
                两个平台的外部链接均可选填，留空也可直接登记已发布；填写时仅支持
                http:// 或 https:// 链接。
              </small>
              <label className={css.field}>
                微信公众号链接（选填）
                <Input
                  data-modal-autofocus
                  type="url"
                  maxLength={2048}
                  placeholder="https://mp.weixin.qq.com/s/..."
                  value={publishOp.wechat}
                  disabled={busy || needsRevision}
                  aria-invalid={Boolean(publishWechatCheck?.error)}
                  aria-describedby={
                    publishWechatCheck?.error ? publishWechatErrorId : undefined
                  }
                  onChange={(event) =>
                    setOperation({
                      ...publishOp,
                      wechat: event.target.value,
                      requestId: crypto.randomUUID(),
                    })
                  }
                />
                <span
                  id={publishWechatErrorId}
                  className={css['field-error']}
                  aria-live="polite"
                >
                  {publishWechatCheck?.error ?? ''}
                </span>
              </label>
              <label className={css.field}>
                小红书链接（选填）
                <Input
                  type="url"
                  maxLength={2048}
                  placeholder="https://www.xiaohongshu.com/explore/..."
                  value={publishOp.xiaohongshu}
                  disabled={busy || needsRevision}
                  aria-invalid={Boolean(publishXhsCheck?.error)}
                  aria-describedby={
                    publishXhsCheck?.error ? publishXhsErrorId : undefined
                  }
                  onChange={(event) =>
                    setOperation({
                      ...publishOp,
                      xiaohongshu: event.target.value,
                      requestId: crypto.randomUUID(),
                    })
                  }
                />
                <span
                  id={publishXhsErrorId}
                  className={css['field-error']}
                  aria-live="polite"
                >
                  {publishXhsCheck?.error ?? ''}
                </span>
              </label>
            </form>
          )}
          {operation.kind === 'unpublish' && (
            <>
              <p className={css.wrap}>
                <strong>{operation.article.title}</strong>
              </p>
              <p>
                撤回发布后，文章将退回已排期状态并清空已登记的外部平台链接，原排期时间、正文和配图都会保留。
              </p>
            </>
          )}
          {operation.kind === 'export' && (
            <>
              <p className={css.wrap}>
                <strong>{operation.article.title}</strong>
              </p>
              {operation.article.body ? (
                <p>
                  将把当前文章正文导出为 Markdown 交付文档
                  {operation.article.images.length > 0
                    ? `，并同步导出 ${operation.article.images.length} 张配图`
                    : ''}
                  ，保存到当前对话的「交付成果」和个人文件台，方便查阅与下载。
                </p>
              ) : (
                <BrandMediaReadError message="文章暂无正文，请先生成正文后再导出为交付成果。" />
              )}
            </>
          )}
          {operation.kind === 'upload' && (
            <>
              {operation.media === 'reference' && (
                <BrandMediaTabs
                  label="参考资料来源"
                  disabled={busy}
                  value={operation.referenceSource ?? 'enterprise'}
                  onChange={(referenceSource) =>
                    setOperation({ ...operation, referenceSource })
                  }
                  items={[
                    {
                      value: 'enterprise',
                      label: '从企业资料选',
                      id: 'brand-reference-enterprise-tab',
                      panelId: 'brand-reference-enterprise',
                    },
                    {
                      value: 'upload',
                      label: '上传文件',
                      id: 'brand-reference-upload-tab',
                      panelId: 'brand-reference-upload',
                    },
                  ]}
                />
              )}
              {operation.media === 'reference' &&
              operation.referenceSource !== 'upload' ? (
                <div
                  role="tabpanel"
                  id="brand-reference-enterprise"
                  aria-labelledby="brand-reference-enterprise-tab"
                >
                  <BrandMediaEnterprisePicker
                    client={client}
                    selected={operation.materials ?? []}
                    disabled={busy}
                    onChange={(materials) =>
                      setOperation({
                        ...operation,
                        materials,
                        requestId: crypto.randomUUID(),
                      })
                    }
                  />
                </div>
              ) : (
                <div
                  {...(operation.media === 'reference' && {
                    role: 'tabpanel',
                    id: 'brand-reference-upload',
                    'aria-labelledby': 'brand-reference-upload-tab',
                  })}
                >
                  {operation.media === 'image' &&
                    loginSessionId &&
                    !operation.manualOnly &&
                    canGenerateImage(operation.article.id) && (
                      <div className={css['dialog-tabs']}>
                        <Button
                          size="sm"
                          onClick={() =>
                            openOperation({
                              kind: 'ai',
                              article: operation.article,
                              input: {
                                operation: 'image',
                                articleId: operation.article.id,
                                expectedRevision: operation.article.revision,
                                description: '',
                                requestId: crypto.randomUUID(),
                              },
                            })
                          }
                        >
                          让 Rice 生成
                        </Button>
                        <Button size="sm" aria-pressed="true">
                          自己上传
                        </Button>
                      </div>
                    )}
                  <input
                    ref={picker}
                    hidden
                    type="file"
                    accept={
                      operation.media === 'image'
                        ? 'image/png,image/jpeg'
                        : undefined
                    }
                    onChange={(event) =>
                      setOperation({
                        ...operation,
                        file: event.target.files?.[0],
                        requestId: crypto.randomUUID(),
                      })
                    }
                  />
                  <Button
                    data-modal-autofocus
                    variant="outline"
                    disabled={busy}
                    onClick={() => picker.current?.click()}
                  >
                    选择文件
                  </Button>
                  {operation.file && (
                    <p className={css.wrap}>{operation.file.name}</p>
                  )}
                </div>
              )}
            </>
          )}
          {(error || (operation.kind === 'ai' && ai.error)) && (
            <BrandMediaReadError message={error || ai.error} />
          )}
          {(needsRevision || imageNeedsRevision) && latestArticle && (
            <Button
              variant="outline"
              data-brand-media-adopt-revision=""
              onClick={adoptRevision}
            >
              按最新版本继续
            </Button>
          )}
          {needsRevision && conflictRefreshFailed && !latestArticle && (
            <Button
              variant="outline"
              data-brand-media-conflict-retry=""
              onClick={retryConflictRefresh}
            >
              重新读取最新版本
            </Button>
          )}
        </BrandMediaDialog>
      )}
    </main>
  );
}

function AiFields({
  input,
  title,
  disabled,
  lockInput,
  onChange,
  upload,
}: {
  input: AiDialog;
  title?: string;
  disabled: boolean;
  lockInput: boolean;
  onChange: (input: AiDialog) => void;
  upload?: () => void;
}) {
  const value =
    input.operation === 'topics'
      ? input.direction
      : input.operation === 'image'
        ? input.description
        : input.instructions;
  const label =
    input.operation === 'topics'
      ? '选题方向'
      : input.operation === 'image'
        ? '画面描述'
        : '写作要求（可选）';
  return (
    <div className={css['topic-fields']}>
      {title && <strong>{title}</strong>}
      {upload && (
        <div className={css['dialog-tabs']}>
          <Button size="sm" aria-pressed="true">
            让 Rice 生成
          </Button>
          <Button size="sm" disabled={disabled} onClick={upload}>
            自己上传
          </Button>
        </div>
      )}
      <label className={css.field}>
        {label}
        <DshTextarea
          data-modal-autofocus
          rows={4}
          value={value}
          maxLength={input.operation === 'image' ? 4000 : 8000}
          disabled={disabled || lockInput}
          onChange={(event) => {
            const value = event.target.value;
            const requestId = crypto.randomUUID();
            onChange(
              input.operation === 'topics'
                ? { ...input, direction: value, requestId }
                : input.operation === 'image'
                  ? { ...input, description: value, requestId }
                  : { ...input, instructions: value, requestId },
            );
          }}
        />
      </label>
    </div>
  );
}
