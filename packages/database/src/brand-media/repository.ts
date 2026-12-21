import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type postgres from 'postgres';
import {
  BrandMediaArticleSchema,
  BrandMediaImagesSchema,
  BrandMediaWorkspaceTopicSchema,
  transitionBrandMediaPublication,
  type BrandMediaArticle,
  type BrandMediaArticleSubmission,
  type BrandMediaReadInput,
  type BrandMediaTopic,
  type BrandMediaWorkspaceTopic,
  type BrandMediaWorkspaceCommand,
  type BrandMediaWorkspaceMutationResult,
  type BrandMediaWorkspaceReadResult,
} from '@allrice/contracts';
import { brandMediaFail as fail } from './errors.ts';

// Business ownership stops at these two tables. Core identity, references,
// deliverables, idempotency and audit are only reached through server-wiring.
export type BrandMediaScope = {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  instanceId: string;
};
type Tx = postgres.TransactionSql;
type TopicRow = {
  id: string;
  workspace_id: string;
  instance_id: string;
  revision: number;
  candidate: BrandMediaTopic['candidate'];
  direction: string;
  reference_pins: BrandMediaTopic['references'];
  source_run_id: string | null;
  publication_platform: string | null;
  created_at_iso: string;
  updated_at: Date;
};
type ArticleRow = Omit<
  TopicRow,
  'candidate' | 'direction' | 'source_run_id' | 'publication_platform'
> & {
  topic_id: string;
  title: string;
  requirements: string;
  body_file: BrandMediaArticle['body'];
  images: BrandMediaArticle['images'];
  state: 'draft' | 'scheduled' | 'published';
  planned_at: Date | null;
  planned_at_iso: string | null;
  timezone: string | null;
  wechat_url: string | null;
  xiaohongshu_url: string | null;
};
const record = (row: TopicRow | ArticleRow) => ({
  id: row.id,
  workspaceId: row.workspace_id,
  instanceId: row.instance_id,
  revision: row.revision,
  // Preserve PG microseconds for the public (createdAt,id) cursor. A JS Date
  // alone truncates precision and skips records on the next page.
  createdAt: row.created_at_iso,
  updatedAt: row.updated_at.toISOString(),
});
const topicDto = (row: TopicRow) =>
  BrandMediaWorkspaceTopicSchema.parse({
    ...record(row),
    candidate: row.candidate,
    direction: row.direction,
    references: row.reference_pins,
    sourceRunId: row.source_run_id,
    ...(row.source_run_id === null && {
      publicationPlatform: row.publication_platform,
    }),
  });
const articleDto = (row: ArticleRow) =>
  BrandMediaArticleSchema.parse({
    ...record(row),
    topicId: row.topic_id,
    title: row.title,
    requirements: row.requirements,
    body: row.body_file,
    references: row.reference_pins,
    images: row.images,
    publication: {
      state: row.state,
      schedule:
        row.state === 'draft'
          ? null
          : { plannedAt: row.planned_at_iso!, timezone: row.timezone },
      links:
        row.state === 'published'
          ? { wechat: row.wechat_url, xiaohongshu: row.xiaohongshu_url }
          : null,
    },
  });
const scopeWhere = (tx: Tx, scope: BrandMediaScope) => tx`
  organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
  and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}`;
const createdAt = (tx: Tx) => tx`
  to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_iso`;
const articleTimes = (tx: Tx) => tx`${createdAt(tx)},
  to_char(planned_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as planned_at_iso`;
type RecordPredicate = ReturnType<typeof scopeWhere>;

function sameReferencePins(
  current: BrandMediaArticle['references'],
  requested: BrandMediaArticle['references'],
) {
  if (current.length !== requested.length) return false;
  const unmatched = [...requested];
  for (const pin of current) {
    const index = unmatched.findIndex((item) => isDeepStrictEqual(item, pin));
    if (index === -1) return false;
    unmatched.splice(index, 1);
  }
  return true;
}
export async function readTopic(
  tx: Tx,
  scope: BrandMediaScope,
  id: string,
  lock: boolean | 'update-nowait' = true,
) {
  const [row] = await tx<
    TopicRow[]
  >`select *,${createdAt(tx)} from allrice_brand_media_topics
    where ${scopeWhere(tx, scope)} and id=${id}
    ${lock === 'update-nowait' ? tx`order by id for update nowait` : lock ? tx`for update` : tx``}`;
  if (!row) fail('not_found');
  return topicDto(row);
}
export async function readArticle(
  tx: Tx,
  scope: BrandMediaScope,
  id: string,
  lock: boolean | 'share' | 'update-nowait',
  predicate?: RecordPredicate,
) {
  const [row] = await tx<
    ArticleRow[]
  >`select *,${articleTimes(tx)} from allrice_brand_media_articles
    where ${scopeWhere(tx, scope)} and id=${id}
      ${predicate ? tx`and (${predicate})` : tx``}
      ${lock === 'share' ? tx`for share` : lock === 'update-nowait' ? tx`order by id for update nowait` : lock ? tx`for update` : tx``}`;
  if (!row) fail('not_found');
  return articleDto(row);
}
/** Exact linked input remains readable after a topic leaves the unstarted list. */
export async function readBrandMediaWritingSource(
  tx: Tx,
  scope: BrandMediaScope,
  articleId: string,
) {
  const article = await readArticle(tx, scope, articleId, false);
  const topic = await readTopic(tx, scope, article.topicId, false);
  return {
    brief: {
      candidate: topic.candidate,
      direction: topic.direction,
      requirements: article.requirements,
    },
    topicReferences: topic.references,
  };
}
const assertRevision = (actual: number, expected: number) => {
  if (actual !== expected) fail('version_conflict');
};
const pageSize = 100;
type Cursor = { createdAt: string; id: string };
async function visiblePage<
  Row extends Pick<TopicRow, 'id' | 'created_at_iso'>,
  Item extends Cursor,
>(
  load: (before: Cursor | undefined) => Promise<Row[]>,
  parse: (row: Row) => Item,
  initial: Cursor | undefined,
  canRead: ((item: Item) => Promise<boolean>) | undefined,
) {
  const items: Item[] = [];
  let before = initial;
  for (;;) {
    const rows = await load(before);
    for (const row of rows) {
      if (items.length === pageSize) {
        const last = items[pageSize - 1]!;
        return {
          items,
          nextCursor: { createdAt: last.createdAt, id: last.id },
        };
      }
      const item = parse(row);
      if (!canRead || (await canRead(item))) items.push(item);
    }
    const last = rows.at(-1);
    if (!last || rows.length <= pageSize) return { items, nextCursor: null };
    before = { createdAt: last.created_at_iso, id: last.id };
  }
}

export async function readBrandMediaRecords(
  tx: Tx,
  scope: BrandMediaScope,
  input: BrandMediaReadInput,
  includeManualTopics = false,
  options: {
    topicPredicate?: RecordPredicate;
    articlePredicate?: RecordPredicate;
    canReadTopic?: (topic: BrandMediaWorkspaceTopic) => Promise<boolean>;
    canReadArticle?: (article: BrandMediaArticle) => Promise<boolean>;
  } = {},
): Promise<BrandMediaWorkspaceReadResult> {
  const allowedArticle = options.articlePredicate
    ? tx`and (${options.articlePredicate})`
    : tx``;
  if (input.view === 'article')
    return {
      view: 'article',
      article: await readArticle(
        tx,
        scope,
        input.articleId,
        false,
        options.articlePredicate,
      ),
    };
  if (input.view === 'calendar') {
    // PostgreSQL resolves both local midnights independently across DST. No
    // list cap or client-side filtering can drop the 202nd article of a month.
    const rows = await readBrandMediaCalendarRows(
      tx,
      scope,
      input,
      allowedArticle,
    );
    const items: BrandMediaArticle[] = [];
    for (const row of rows) {
      const article = articleDto(row);
      if (!options.canReadArticle || (await options.canReadArticle(article)))
        items.push(article);
    }
    return { view: 'calendar', items };
  }
  // Bind as text before the PG timestamp cast: postgres.js otherwise selects
  // its Date serializer for timestamptz parameters and truncates microseconds.
  const cursor = (before: Cursor | undefined) =>
    before
      ? tx`and (created_at,id)<(${before.createdAt}::text::timestamptz,${before.id}::uuid)`
      : tx``;
  if (input.view === 'topics') {
    const page = await visiblePage(
      (before) =>
        tx<TopicRow[]>`select *,${createdAt(tx)} from allrice_brand_media_topics
        where ${scopeWhere(tx, scope)} ${cursor(before)}
          ${includeManualTopics ? tx`` : tx`and source_run_id is not null`}
          ${options.topicPredicate ? tx`and (${options.topicPredicate})` : tx``}
          and not exists(select 1 from allrice_brand_media_articles a where a.topic_id=allrice_brand_media_topics.id)
        order by created_at desc,id desc limit ${pageSize + 1}`,
      topicDto,
      input.cursor,
      options.canReadTopic,
    );
    return {
      view: 'topics',
      ...page,
    };
  }
  const page = await visiblePage(
    (before) =>
      tx<
        ArticleRow[]
      >`select *,${articleTimes(tx)} from allrice_brand_media_articles
      where ${scopeWhere(tx, scope)} ${cursor(before)} ${allowedArticle}
        ${input.state ? tx`and state=${input.state}` : tx``}
      order by created_at desc,id desc limit ${pageSize + 1}`,
    articleDto,
    input.cursor,
    options.canReadArticle,
  );
  return {
    view: 'articles',
    ...page,
  };
}

type CalendarMonth = Pick<
  Extract<BrandMediaReadInput, { view: 'calendar' }>,
  'month' | 'timezone'
>;

function calendarPeriod(tx: Tx, input: CalendarMonth) {
  return tx`state in ('scheduled','published')
      and planned_at >= (${input.month + '-01'}::timestamp at time zone ${input.timezone})
      and planned_at < ((${input.month + '-01'}::timestamp + interval '1 month') at time zone ${input.timezone})`;
}

export function readBrandMediaCalendarRows(
  tx: Tx,
  scope: BrandMediaScope,
  input: CalendarMonth,
  allowedArticle = tx``,
) {
  return tx<
    ArticleRow[]
  >`select *,${articleTimes(tx)} from allrice_brand_media_articles
    where ${scopeWhere(tx, scope)} ${allowedArticle} and ${calendarPeriod(tx, input)}
    order by planned_at,id`;
}

export async function* iterateBrandMediaCalendarIds(
  tx: Tx,
  scope: BrandMediaScope,
  input: CalendarMonth,
  signal: AbortSignal,
) {
  // Keep the exact timestamp for the tie-breaker across pages, including PG
  // microseconds. The caller stops once the first page of visible rows is full.
  type Cursor = { id: string; planned: string };
  let cursor: Cursor | undefined;
  const pageSize = 16;
  for (;;) {
    signal.throwIfAborted();
    const rows: Cursor[] = await tx<Cursor[]>`
      select id, planned_at::text as planned from allrice_brand_media_articles
      where ${scopeWhere(tx, scope)} and ${calendarPeriod(tx, input)}
        ${cursor ? tx`and (planned_at,id)>(${cursor.planned}::text::timestamptz,${cursor.id}::uuid)` : tx``}
      order by planned_at,id limit ${pageSize}`;
    for (const row of rows) yield row.id;
    if (rows.length < pageSize) return;
    cursor = rows.at(-1);
  }
}

export async function applyBrandMediaUserCommand(
  tx: Tx,
  scope: BrandMediaScope,
  action: BrandMediaWorkspaceCommand,
  keepUnchangedReferenceVersion = false,
): Promise<BrandMediaWorkspaceMutationResult> {
  if (action.operation === 'topic.add') {
    const id = randomUUID();
    const direction =
      action.sourceRunId === null ? action.candidate.summary : action.direction;
    const references = action.sourceRunId === null ? [] : action.references;
    const platform =
      action.sourceRunId === null ? action.publicationPlatform : null;
    await tx`insert into allrice_brand_media_topics
      (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,reference_pins,source_run_id,publication_platform)
      values(${id},${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.instanceId},
        ${tx.json(action.candidate)},${direction},${tx.json(references)},${action.sourceRunId},${platform})`;
    return { kind: 'topic', topic: await readTopic(tx, scope, id) };
  }
  if (
    action.operation === 'topic.delete' ||
    action.operation === 'article.start'
  ) {
    const topic = await readTopic(tx, scope, action.topicId);
    assertRevision(topic.revision, action.expectedRevision);
    const [used] = await tx`select id from allrice_brand_media_articles
      where ${scopeWhere(tx, scope)} and topic_id=${topic.id}`;
    if (used) fail('invalid_state');
    if (action.operation === 'topic.delete') {
      const removed = await tx`delete from allrice_brand_media_topics
        where ${scopeWhere(tx, scope)} and id=${topic.id} and revision=${action.expectedRevision}`;
      if (removed.count !== 1) fail('version_conflict');
      return { kind: 'deleted', id: topic.id };
    }
    const id = randomUUID();
    await tx`insert into allrice_brand_media_articles
      (id,organization_id,workspace_id,owner_id,instance_id,topic_id,title,requirements,reference_pins)
      values(${id},${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.instanceId},
        ${topic.id},${topic.candidate.title},${action.requirements},${tx.json(action.references)})`;
    return { kind: 'article', article: await readArticle(tx, scope, id, true) };
  }
  // Discover the relationship without holding an article lock. Both
  // publication readers and deletion pin the topic before its article.
  const topic =
    action.operation === 'article.delete'
      ? await readTopic(
          tx,
          scope,
          (await readArticle(tx, scope, action.articleId, false)).topicId,
          'update-nowait',
        )
      : null;
  const article = await readArticle(
    tx,
    scope,
    action.articleId,
    topic ? 'update-nowait' : true,
  );
  assertRevision(article.revision, action.expectedRevision);
  if (
    article.publication.state === 'published' &&
    !(
      action.operation === 'article.publication' &&
      action.change.action === 'unpublish'
    )
  )
    fail('invalid_state');
  if (action.operation === 'article.delete') {
    if (topic?.id !== article.topicId) fail('version_conflict');
    const removed = await tx`delete from allrice_brand_media_articles
      where ${scopeWhere(tx, scope)} and id=${article.id} and revision=${action.expectedRevision}`;
    if (removed.count !== 1) fail('version_conflict');
    const removedTopic = await tx`delete from allrice_brand_media_topics
      where ${scopeWhere(tx, scope)} and id=${topic.id} and revision=${topic.revision}`;
    if (removedTopic.count !== 1) fail('version_conflict');
    return { kind: 'deleted', id: article.id };
  }
  let publication = article.publication,
    references = article.references,
    images = article.images;
  if (action.operation === 'article.publication') {
    try {
      publication = transitionBrandMediaPublication(publication, action.change);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'brand_media_invalid_transition'
      )
        fail('invalid_state');
      throw error;
    }
  } else if (action.operation === 'article.references') {
    if (
      keepUnchangedReferenceVersion &&
      sameReferencePins(article.references, action.references)
    )
      return { kind: 'article', article };
    references = action.references;
  } else if (action.operation === 'article.image.add')
    images = BrandMediaImagesSchema.parse([...images, action.image]);
  else {
    const matches = (image: BrandMediaArticle['images'][number]) =>
      'upload' in action
        ? 'origin' in image &&
          image.origin === 'upload' &&
          image.file.objectId === action.upload.objectId &&
          image.file.checksum === action.upload.checksum
        : 'versionId' in image.file &&
          image.file.versionId === action.versionId;
    if (!images.some(matches)) fail('source_reference_invalid');
    images = images.filter((image) => !matches(image));
  }
  // The same text cast preserves an existing schedule on publish/correction.
  const updated = await tx`update allrice_brand_media_articles set
    reference_pins=${tx.json(references)},images=${tx.json(images)},state=${publication.state},
    planned_at=${publication.schedule?.plannedAt ?? null}::text::timestamptz,timezone=${publication.schedule?.timezone ?? null},
    wechat_url=${publication.links?.wechat ?? null},xiaohongshu_url=${publication.links?.xiaohongshu ?? null},
    revision=revision+1,updated_at=clock_timestamp()
    where ${scopeWhere(tx, scope)} and id=${article.id} and revision=${action.expectedRevision}`;
  if (updated.count !== 1) fail('version_conflict');
  return {
    kind: 'article',
    article: await readArticle(tx, scope, article.id, true),
  };
}

/** Only the Worker adapter calls this port. Browser commands never accept body.
 * The exact original revision is compared; no read-latest-and-overwrite path. */
export async function submitBrandMediaArticleRecord(
  tx: Tx,
  scope: BrandMediaScope,
  input: BrandMediaArticleSubmission,
) {
  const article = await readArticle(tx, scope, input.articleId, true);
  assertRevision(article.revision, input.expectedRevision);
  if (article.publication.state === 'published') fail('invalid_state');
  const updated =
    await tx`update allrice_brand_media_articles set title=${input.title},body_file=${tx.json(input.body)},
    revision=revision+1,updated_at=clock_timestamp()
    where ${scopeWhere(tx, scope)} and id=${input.articleId} and revision=${input.expectedRevision}`;
  if (updated.count !== 1) fail('version_conflict');
  return readArticle(tx, scope, input.articleId, true);
}
