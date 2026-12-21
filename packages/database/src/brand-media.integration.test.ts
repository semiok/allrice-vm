import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BrandMediaPublicationSchema,
  BrandMediaUserCommandSchema,
  brandMediaRelease,
  makeObjectKey,
  platformFileMaximumBytes,
  transitionBrandMediaPublication,
  type BrandMediaArticle,
  type BrandMediaPublicationChange,
  type BrandMediaTopic,
  type DEntryIdentity,
} from '@allrice/contracts';
import { DataAccessError } from './data.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';
import * as dbClient from './core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
  runtimeTaskFixture,
} from './runtime.fixture.ts';
import { authenticateSession, createSession } from './identity.ts';
import { createChatSession } from './workspace/service.ts';
import { requireDEntryNativeIdentity } from './d-entry.ts';
import {
  addEmployeeInstanceModule,
  assertPinnedBrandMediaSources,
  commandBrandMediaUser,
  exportBrandMediaArticle,
  renderBrandMediaExportMarkdown,
  sanitizeBrandMediaExportStem,
  setEmployeeInstanceModuleEnabled,
} from './brand-media/server-wiring.ts';
import { sweepDEntryNativeDeliveryReservations } from './d-entry-native-delivery.ts';
import { brandMediaAiDeliveryPrefix } from './brand-media/account-root.ts';
import {
  captureWorkbenchFileReference,
  readPersonalWorkbenchFile,
  readWorkbenchDeliverables,
  uploadWorkbenchFile,
} from './workbench-files.ts';
import {
  listWorkbenchArtifacts,
  readArtifactBytes,
} from './artifact-review.ts';
import { publishReference } from './reference-library.ts';
import {
  claimReferenceProcessing,
  finishReferenceProcessing,
} from './reference-processing.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
type Fixture = Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
type Owner = Awaited<ReturnType<typeof owner>>;
let f: Fixture;
async function owner(db: Fixture['db']) {
  const base = await runtimeTaskFixture(db);
  const [instance] = await db<
    { id: string }[]
  >`insert into allrice_employee_instances
    (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
    select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
    from allrice_employee_assignments where user_id=${base.context.actor.id}
    returning id`;
  return { ...base, instanceId: instance!.id };
}
async function topic(a: Owner) {
  const id = randomUUID();
  await f.db`insert into allrice_brand_media_topics
    (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id)
    values (${id},${a.context.organizationId},${a.context.workspaceId!},${a.context.actor.id},${a.instanceId},
      '{"title":"冬季新品","summary":"面向老客户"}','介绍新品',${a.task.runId})`;
  return id;
}
async function article(a: Owner, topicId?: string) {
  const id = randomUUID();
  topicId ??= await topic(a);
  await f.db`insert into allrice_brand_media_articles
    (id,organization_id,workspace_id,owner_id,instance_id,topic_id,title)
    values (${id},${a.context.organizationId},${a.context.workspaceId!},${a.context.actor.id},${a.instanceId},${topicId},'冬季新品')`;
  return { id, topicId };
}
// Exercise the public data contract and actual persistence constraints. P1 has
// no HTTP/Worker implementation; this fixture is not an authorization service.
async function publication(
  id: string,
  expectedRevision: number,
  change: BrandMediaPublicationChange,
) {
  const [row] =
    await f.db`select * from allrice_brand_media_articles where id=${id}`;
  const current = BrandMediaPublicationSchema.parse({
    state: row!.state,
    schedule: row!.planned_at
      ? { plannedAt: row!.planned_at.toISOString(), timezone: row!.timezone }
      : null,
    links:
      row!.state === 'published'
        ? { wechat: row!.wechat_url, xiaohongshu: row!.xiaohongshu_url }
        : null,
  });
  const next = transitionBrandMediaPublication(current, change);
  return f.db`update allrice_brand_media_articles set state=${next.state},
    planned_at=${next.schedule?.plannedAt ?? null},timezone=${next.schedule?.timezone ?? null},
    wechat_url=${next.links?.wechat ?? null},xiaohongshu_url=${next.links?.xiaohongshu ?? null},revision=revision+1
    where id=${id} and revision=${expectedRevision} returning *`;
}
const schedule = {
  plannedAt: '2026-11-24T20:00:00+08:00',
  timezone: 'Asia/Shanghai',
};
const links = { wechat: null, xiaohongshu: null };

suite('MET-224 s1.3 business storage contract', () => {
  let a: Owner;
  let b: Owner;
  beforeAll(async () => {
    f = await createRuntimeFixtureDatabase();
    a = await owner(f.db);
    b = await owner(f.db);
  }, 120000);
  afterAll(async () => {
    await f?.close();
  }, 30000);

  it('“开始写，排周二晚上，标记已发布，刚才点错了” persists the three states and correction', async () => {
    const { id } = await article(a);
    const [draft] =
      await f.db`select state,body_file,revision from allrice_brand_media_articles where id=${id}`;
    expect(draft).toEqual({ state: 'draft', body_file: null, revision: 1 });
    const command = BrandMediaUserCommandSchema.parse({
      workspaceId: a.context.workspaceId,
      instanceId: a.instanceId,
      requestId: randomUUID(),
      articleId: id,
      expectedRevision: 1,
      operation: 'article.publication',
      change: { action: 'schedule', schedule },
    });
    if (command.operation !== 'article.publication')
      throw Error('Wrong fixture command');
    const [planned] = await publication(
      id,
      command.expectedRevision,
      command.change,
    );
    expect(planned!.state).toBe('scheduled');
    expect(planned!.planned_at.toISOString()).toBe('2026-11-24T12:00:00.000Z');
    const [sent] = await publication(id, 2, {
      action: 'publish',
      links: { ...links, wechat: 'https://mp.weixin.qq.com/s/example' },
    });
    expect(sent!.state).toBe('published');
    expect(sent!.planned_at).toEqual(planned!.planned_at);
    const [corrected] = await publication(id, 3, { action: 'unpublish' });
    expect(corrected).toMatchObject({
      state: 'scheduled',
      wechat_url: null,
      xiaohongshu_url: null,
      revision: 4,
    });
    expect(corrected!.planned_at).toEqual(sent!.planned_at);
    const [cancelled] = await publication(id, 4, { action: 'unschedule' });
    expect(cancelled).toMatchObject({
      state: 'draft',
      planned_at: null,
      timezone: null,
      revision: 5,
    });
  });

  it('starts each topic at most once and the topic FK prevents deleting an in-use topic', async () => {
    const first = await article(a);
    await expect(article(a, first.topicId)).rejects.toMatchObject({
      code: '23505',
    });
    await expect(
      f.db`delete from allrice_brand_media_topics where id=${first.topicId}`,
    ).rejects.toMatchObject({ code: '23503' });
    const [count] =
      await f.db`select count(*)::int n from allrice_brand_media_topics t
      where id=${first.topicId} and not exists(select 1 from allrice_brand_media_articles a where a.topic_id=t.id)`;
    expect(count!.n).toBe(0);
  });

  it('rejects cross-company topics and a source Run from another workspace', async () => {
    const t = await topic(a);
    await expect(article(b, t)).rejects.toMatchObject({ code: '23503' });
    await expect(
      f.db`update allrice_brand_media_topics set source_run_id=${b.task.runId} where id=${t}`,
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects a topic from another employee instance even with the same owner', async () => {
    const t = await topic(a);
    const instance = randomUUID();
    await f.db`insert into allrice_employee_instances
      (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,creation_request_id,creation_input)
      select ${instance},organization_id,workspace_id,owner_id,assignment_id,'custom',creation_version_id,${randomUUID()},'{}'
      from allrice_employee_instances where id=${a.instanceId}`;
    await expect(
      article({ ...a, instanceId: instance }, t),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects forged scope and keeps article identity fixed after creation', async () => {
    const { id } = await article(a);
    await expect(
      f.db`update allrice_brand_media_articles set owner_id=${b.context.actor.id},revision=revision+1 where id=${id}`,
    ).rejects.toThrow('brand_media_article_identity_immutable');
    await expect(
      f.db`update allrice_brand_media_topics set instance_id=${b.instanceId} where id=${await topic(a)}`,
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('preserves the winning content against late CAS writes and invalid revision increments', async () => {
    const { id } = await article(a);
    const winning =
      await f.db`update allrice_brand_media_articles set title='用户的新标题',revision=revision+1 where id=${id} and revision=1 returning id`;
    expect(winning).toHaveLength(1);
    const late =
      await f.db`update allrice_brand_media_articles set title='迟到结果',revision=revision+1 where id=${id} and revision=1 returning id`;
    expect(late).toHaveLength(0);
    await expect(
      f.db`update allrice_brand_media_articles set title='没有修订号' where id=${id}`,
    ).rejects.toThrow('brand_media_revision_conflict');
    const [saved] =
      await f.db`select title,revision from allrice_brand_media_articles where id=${id}`;
    expect(saved).toEqual({ title: '用户的新标题', revision: 2 });
  });

  it('keeps published content read-only, including a combined correction and content edit', async () => {
    const { id } = await article(a);
    await publication(id, 1, { action: 'schedule', schedule });
    await publication(id, 2, { action: 'publish', links });
    await expect(
      f.db`update allrice_brand_media_articles set title='偷偷改字',revision=revision+1 where id=${id}`,
    ).rejects.toThrow('brand_media_invalid_transition');
    await expect(
      f.db`delete from allrice_brand_media_articles where id=${id}`,
    ).rejects.toThrow('brand_media_published_readonly');
    await expect(
      f.db`update allrice_brand_media_articles set state='scheduled',title='混合改字',revision=revision+1 where id=${id}`,
    ).rejects.toThrow('brand_media_published_readonly');
    await publication(id, 3, { action: 'unpublish' });
    await f.db`update allrice_brand_media_articles set title='纠正后再改',revision=revision+1 where id=${id}`;
  });

  it('rejects skipped progress and preserves the scheduled time when publishing', async () => {
    const { id } = await article(a);
    await expect(
      f.db`update allrice_brand_media_articles set state='published',planned_at=${schedule.plannedAt},timezone=${schedule.timezone},revision=revision+1 where id=${id}`,
    ).rejects.toThrow('brand_media_invalid_transition');
    await publication(id, 1, { action: 'schedule', schedule });
    await expect(
      f.db`update allrice_brand_media_articles set state='published',planned_at=planned_at+interval '1 hour',revision=revision+1 where id=${id}`,
    ).rejects.toThrow('brand_media_publication_uses_schedule');
    await expect(
      f.db`update allrice_brand_media_articles set state='draft',revision=revision+1 where id=${id}`,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      f.db`update allrice_brand_media_articles set wechat_url='https://example.test',revision=revision+1 where id=${id}`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('removing an article and its topic preserves the original deliverable and source Run', async () => {
    const saved = await a.artifact(a.task.runId, '保留这份交付成果');
    const [object] =
      await f.db`select object_id from allrice_deliverable_versions where id=${saved.artifactId}`;
    const { id, topicId } = await article(a);
    const file = {
      objectId: object!.object_id,
      versionId: saved.artifactId,
      checksum: saved.digest,
    };
    await f.db`update allrice_brand_media_articles set body_file=${f.db.json(file)},revision=revision+1 where id=${id}`;
    await f.db.begin(async (tx) => {
      await tx`delete from allrice_brand_media_articles where id=${id}`;
      await tx`delete from allrice_brand_media_topics where id=${topicId}`;
    });
    const [counts] = await f.db`select
      (select count(*)::int from allrice_workbench_artifacts where version_id=${saved.artifactId}) artifacts,
      (select count(*)::int from allrice_storage_objects where id=${object!.object_id} and state='ready') objects,
      (select count(*)::int from allrice_runs where id=${a.task.runId}) runs`;
    expect(counts).toEqual({ artifacts: 1, objects: 1, runs: 1 });
  });

  it('applies the additive migration after existing deliverables without rewriting them', async () => {
    const previous = await createRuntimeFixtureDatabase({
      throughMigration: '0239_workbench_file_favorites.sql',
    });
    try {
      const directory = new URL('../migrations/', import.meta.url);
      for (const name of (await readdir(directory))
        .filter(
          (name) =>
            name > '0239_workbench_file_favorites.sql' &&
            name < '0245_brand_media_contract.sql' &&
            name.endsWith('.sql'),
        )
        .sort())
        await previous.db.begin(async (tx) => {
          await tx.unsafe(await readFile(new URL(name, directory), 'utf8'));
        });
      const actor = await owner(previous.db);
      const saved = await actor.artifact(actor.task.runId, '迁移前已交付');
      const before =
        await previous.db`select to_jsonb(a) row from allrice_workbench_artifacts a where version_id=${saved.artifactId}`;
      await previous.db.begin(async (tx) => {
        await tx.unsafe(
          await readFile(
            new URL('0245_brand_media_contract.sql', directory),
            'utf8',
          ),
        );
      });
      expect(
        await previous.db`select to_jsonb(a) row from allrice_workbench_artifacts a where version_id=${saved.artifactId}`,
      ).toEqual(before);
      expect(
        await previous.db`select * from allrice_brand_media_articles`,
      ).toEqual([]);
      expect(
        await previous.db`select * from allrice_brand_media_topics`,
      ).toEqual([]);
    } finally {
      await previous.close();
    }
  }, 120000);

  describe('explicit export to deliverables (AI isolation, ACL, idempotency, quota, O(1) SQL)', () => {
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      'base64',
    );
    const sha = (bytes: Buffer | string) =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;
    let aiPosition = 0;

    async function setupWorkspaceActor() {
      const base = await owner(f.db);
      const login = await createSession(base.context.actor.id);
      const context = (await authenticateSession(login.token, {
        organizationId: base.context.organizationId,
        workspaceId: base.context.workspaceId!,
      }))!;
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          {
            organizationId: context.organizationId,
            personId: context.actor.id,
          },
        ],
      };
      await f.db`insert into allrice_settings(scope_type,key,value)
        values('system','d_entry_rollout_policy',${f.db.json(policy)})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      const thread = await createChatSession(
        context,
        {
          workspaceId: context.workspaceId!,
          employeeInstanceId: base.instanceId,
        },
        { executionGeneration: '4.0' },
      );
      const identity: DEntryIdentity = await requireDEntryNativeIdentity(
        context,
        {
          workspaceId: context.workspaceId!,
          employeeInstanceId: base.instanceId,
          threadId: thread.id,
        },
      );
      const { binding } = await addEmployeeInstanceModule(
        context,
        {
          workspaceId: context.workspaceId!,
          instanceId: base.instanceId,
          release: brandMediaRelease,
          requestId: randomUUID(),
        },
        f.db,
        { identity, signal: new AbortController().signal },
      );
      return {
        base,
        context,
        threadId: thread.id,
        identity,
        bindingRevision: binding.revision,
        access: {
          identity,
          bindingRevision: binding.revision,
          signal: new AbortController().signal,
        },
        scope: {
          workspaceId: context.workspaceId!,
          instanceId: base.instanceId,
        },
      };
    }

    async function seedAiDelivery(
      actor: Awaited<ReturnType<typeof setupWorkspaceActor>>,
      kind: 'text' | 'png',
      bytes: Buffer,
      sources: {
        body: { objectId: string; versionId: string; checksum: string } | null;
        references: BrandMediaArticle['references'];
      },
      extra?: { operationId?: string; articleId?: string },
    ) {
      const storage = runtimeFixtureStorage(f.db)!;
      const aiRunId = randomUUID();
      const objectId = randomUUID();
      const versionId = randomUUID();
      const checksum = sha(bytes);
      const mediaType = kind === 'png' ? 'image/png' : 'text/plain';
      const key = makeObjectKey({
        organizationId: actor.context.organizationId,
        workspaceId: actor.scope.workspaceId,
        ownerId: actor.context.actor.id,
        category: 'exports',
        objectId,
      });
      await storage.put(
        {
          id: objectId,
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          key,
          checksum,
          mediaType,
          sizeBytes: bytes.byteLength,
          immutable: true,
          deletedAt: null,
          retentionUntil: null,
        },
        new Blob([new Uint8Array(bytes)]).stream(),
      );
      await f.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,visibility,execution_spec)
        values(${aiRunId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'succeeded','private','{}'::jsonb)`;
      await f.db`insert into allrice_d_entry_task_quotas(person_id)
        values(${actor.context.actor.id}) on conflict do nothing`;
      const ticket = {
        identity: actor.identity,
        bindingRevision: actor.bindingRevision,
        input:
          kind === 'png'
            ? {
                operation: 'image',
                articleId: extra?.articleId ?? randomUUID(),
                expectedRevision: 1,
                description: '暖光手账桌面',
                requestId: randomUUID(),
              }
            : {
                operation: 'draft',
                topicId: randomUUID(),
                expectedRevision: 1,
                instructions: '',
                requestId: randomUUID(),
              },
        sources,
      };
      const position = ++aiPosition;
      await f.db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state)
        values(${aiRunId},${position},${position},${actor.context.actor.id},${actor.context.organizationId},${actor.scope.workspaceId},${actor.scope.instanceId},${actor.threadId},${randomUUID()},'native-ai-session','prompt',${randomUUID()},${actor.context.sessionId!},${f.db.json({ brandMediaAi: ticket })},'succeeded')`;
      await f.db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
        values(${objectId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${key},'exports',${mediaType},${bytes.byteLength},${checksum},'private','ready',true)`;
      await f.db`insert into allrice_deliverable_versions
        (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
        values(${versionId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${objectId},${versionId},1,${actor.threadId},${kind === 'png' ? 'AI配图.png' : 'AI稿件.txt'},${kind})`;
      const aiRequestId = `${brandMediaAiDeliveryPrefix}${aiRunId}:${kind}`;
      await f.db`insert into allrice_workbench_artifacts
        (version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,request_id,request_digest)
        values(${versionId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${aiRunId},'file',${f.db.json({ kind: 'tool_result', runId: aiRunId, operationId: null, stepId: aiRunId })},${aiRequestId},${checksum})`;
      if (kind === 'png' && extra?.operationId) {
        await f.db`insert into allrice_image_operations
          (id,organization_id,workspace_id,owner_id,run_id,session_id,call_id,input_digest,operation,work_model,image_model,status,result)
          values(${extra.operationId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${aiRunId},${actor.threadId},'brand-media:ai-image',${checksum},'generate','gpt','gpt-image','succeeded',${f.db.json({ modelContent: JSON.stringify({ objectId, artifactId: versionId, checksum }) })})`;
      }
      return { objectId, versionId, checksum };
    }

    async function seedUploadedImage(
      actor: Awaited<ReturnType<typeof setupWorkspaceActor>>,
      bytes: Buffer = pngBytes,
    ) {
      const storage = runtimeFixtureStorage(f.db)!;
      const objectId = randomUUID();
      const checksum = sha(bytes);
      const key = makeObjectKey({
        organizationId: actor.context.organizationId,
        workspaceId: actor.scope.workspaceId,
        ownerId: actor.context.actor.id,
        category: 'uploads',
        objectId,
      });
      await storage.put(
        {
          id: objectId,
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          key,
          checksum,
          mediaType: 'image/png',
          sizeBytes: bytes.byteLength,
          immutable: true,
          deletedAt: null,
          retentionUntil: null,
        },
        new Blob([new Uint8Array(bytes)]).stream(),
      );
      await f.db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
        values(${objectId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${key},'uploads','image/png',${bytes.byteLength},${checksum},'private','ready',true)`;
      return { objectId, checksum };
    }

    it.for(['upload', 'reference'] as const)(
      'pins 0, 1, 8 and 50 %s AI inputs without a per-source query or connection',
      async (kind) => {
        const useDatabase = vi
          .spyOn(dbClient, 'getDatabase')
          .mockReturnValue(f.db);
        try {
          const actor = await setupWorkspaceActor();
          const { context, scope } = actor;
          const target = {
            ...scope,
            organizationId: context.organizationId,
            ownerId: context.actor.id,
          };
          const pins: Extract<
            BrandMediaTopic['references'][number],
            { origin: 'reference' | 'upload' }
          >[] = [];
          const storage = runtimeFixtureStorage(f.db)!;
          const text = '已核定的参考资料';
          for (let index = 0; index < 50; index++) {
            if (kind === 'upload') {
              pins.push({
                origin: 'upload',
                file: await seedUploadedImage(actor),
              });
              continue;
            }
            const ref = await publishReference(
              context,
              {
                workspaceId: scope.workspaceId,
                requestId: randomUUID(),
                origin: 'upload',
                fileName: `品牌资料-${index}.txt`,
                mediaType: 'text/plain',
                contentBase64: Buffer.from(text).toString('base64'),
                audience: { scope: 'personal', departmentIds: [] },
              },
              storage,
            );
            const claim = await claimReferenceProcessing();
            if (!claim) throw Error('Missing published reference processing');
            await finishReferenceProcessing(
              claim,
              [{ content: text, start: 0, end: text.length }],
              {
                text,
                kind: 'text',
                warnings: [],
                units: [{ label: '正文', start: 0, end: text.length }],
              },
            );
            pins.push({
              origin: 'reference',
              sourceId: ref.sourceId,
              revisionId: ref.revisionId,
            });
          }
          const published = new Set(
            pins.flatMap((pin) =>
              pin.origin === 'reference' ? [pin.revisionId] : [],
            ),
          );
          let fingerprints: string[] = [];
          let connections = new Set<number>();
          const traced = dbClient.createDedicatedDatabase({
            options: {
              ...f.db.options,
              debug(connection, sql) {
                connections.add(connection);
                fingerprints.push(sql);
              },
            },
          });
          try {
            let baseline: string[] | undefined;
            for (const size of [0, 1, 8, 50]) {
              fingerprints = [];
              connections = new Set();
              const started = performance.now();
              const locks = await traced.begin(async (tx) => {
                await assertPinnedBrandMediaSources(
                  tx,
                  context,
                  target,
                  pins.slice(0, size),
                  published,
                );
                const [locks] = await tx<{ depth: number; waiting: number }[]>`
              select count(*) filter(where granted)::int depth,
                count(*) filter(where not granted)::int waiting
              from pg_locks where pid=pg_backend_pid()`;
                return locks!;
              });
              expect(connections.size).toBe(1);
              expect(locks.waiting).toBe(0);
              if (size === 0) {
                expect(fingerprints).not.toContainEqual(
                  expect.stringContaining('allrice_storage_objects'),
                );
              } else {
                expect(fingerprints).toContainEqual(
                  expect.stringContaining(
                    kind === 'upload' ? 'o.id=any(' : 'r.id=any(',
                  ),
                );
                baseline ??= fingerprints;
                expect(fingerprints).toEqual(baseline);
              }
              console.info('[U5-C] AI source pin budget', {
                kind,
                size,
                sqlCount: fingerprints.length,
                connections: connections.size,
                lockDepth: locks.depth,
                elapsedMs: Math.round(performance.now() - started),
              });
            }
            const last = pins.at(-1)!;
            const mismatched =
              last.origin === 'reference'
                ? { ...last, sourceId: randomUUID() }
                : {
                    ...last,
                    file: {
                      ...last.file,
                      checksum: 'sha256:' + '0'.repeat(64),
                    },
                  };
            await expect(
              traced.begin((tx) =>
                assertPinnedBrandMediaSources(
                  tx,
                  context,
                  target,
                  [...pins.slice(0, -1), mismatched],
                  published,
                ),
              ),
            ).rejects.toMatchObject(
              kind === 'upload'
                ? { code: 'source_unavailable' }
                : { name: 'Error' },
            );
          } finally {
            await traced.end();
          }
        } finally {
          useDatabase.mockRestore();
        }
      },
    );

    it('sanitizes filenames cleanly and renders deterministic Markdown', () => {
      expect(
        sanitizeBrandMediaExportStem('  ../冬日:品牌/新品*?指南\\`code`  '),
      ).toBe('冬日 品牌 新品 指南 code');
      expect(sanitizeBrandMediaExportStem('...///...')).toBe('品牌自媒体稿件');
      const md = renderBrandMediaExportMarkdown(
        {
          id: randomUUID(),
          workspaceId: randomUUID(),
          instanceId: randomUUID(),
          topicId: randomUUID(),
          revision: 3,
          title: '冬季新品\n副标题',
          requirements: '',
          body: null,
          references: [],
          images: [],
          publication: {
            state: 'published',
            schedule,
            links: {
              wechat: 'https://mp.weixin.qq.com/s/demo',
              xiaohongshu: null,
            },
          },
          createdAt: '2026-11-16T00:00:00Z',
          updatedAt: '2026-11-16T00:00:00Z',
        },
        '# 冬季新品 副标题\n\n这是第一段正文。',
        [
          {
            fileName: '冬季新品-封面图.png',
            role: 'cover',
            source: 'generated',
          },
        ],
      );
      expect(md).toContain('# 冬季新品 副标题');
      expect(md).not.toContain('# 冬季新品\n副标题');
      expect(md).not.toContain('# 冬季新品 副标题\n\n# 冬季新品 副标题');
      expect(md).toContain('微信公众号：https://mp.weixin.qq.com/s/demo');
      expect(md).toContain('这是第一段正文。');
      expect(md).toContain('冬季新品-封面图.png');
    });

    it('exports AI-isolated body and images to visible chat deliverables while keeping brand-media:ai-delivery drafts hidden', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupWorkspaceActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { id: articleId } = await article(actor.base);
        const bodyBytes = Buffer.from(
          '今年冬天，纸间小岛准备了一批限量手账新品。\n\n欢迎到店体验。',
          'utf8',
        );
        const aiBody = await seedAiDelivery(actor, 'text', bodyBytes, {
          body: null,
          references: [],
        });
        const imageOpId = randomUUID();
        const aiImage = await seedAiDelivery(
          actor,
          'png',
          pngBytes,
          { body: aiBody, references: [] },
          { operationId: imageOpId, articleId },
        );
        const uploadedImg = await seedUploadedImage(actor);

        await f.db`update allrice_brand_media_articles
          set title='冬日/新品:发布*指南',
            body_file=${f.db.json(aiBody)},
            images=${f.db.json([
              { source: 'generated', operationId: imageOpId, file: aiImage },
              { source: 'uploaded', origin: 'upload', file: uploadedImg },
            ])},
            revision=revision+1
          where id=${articleId}`;
        await publication(articleId, 2, { action: 'schedule', schedule });
        await publication(articleId, 3, {
          action: 'publish',
          links: {
            wechat: 'https://mp.weixin.qq.com/s/winter',
            xiaohongshu: null,
          },
        });

        // Before export: AI-isolated body & image MUST NOT appear in deliverables.
        const beforeCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          employeeInstanceId: actor.scope.instanceId,
          category: 'artifact',
        });
        expect(beforeCatalog.files).toHaveLength(0);
        const beforeArtifacts = await listWorkbenchArtifacts(
          actor.context,
          actor.threadId,
          undefined,
          f.db,
        );
        expect(beforeArtifacts.artifacts).toHaveLength(0);

        // Explicit export
        const requestId = randomUUID();
        const exported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 4,
            requestId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(exported.replayed).toBe(false);
        expect(exported.sessionId).toBe(actor.threadId);
        expect(exported.deliverable.fileName).toBe('冬日 新品 发布 指南.md');
        expect(exported.deliverable.format).toBe('markdown');
        expect(exported.images).toHaveLength(2);
        expect(exported.images[0]!.role).toBe('cover');
        expect(exported.images[0]!.fileName).toBe(
          '冬日 新品 发布 指南-封面图.png',
        );
        expect(exported.images[1]!.role).toBe('image');
        expect(exported.images[1]!.fileName).toBe(
          '冬日 新品 发布 指南-配图1.png',
        );

        // After export: visible in chat deliverables & personal workbench, readable & downloadable!
        const afterCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          employeeInstanceId: actor.scope.instanceId,
          category: 'artifact',
        });
        const catalogIds = afterCatalog.files.map((item) => item.objectId);
        expect(catalogIds).toContain(exported.deliverable.objectId);
        expect(catalogIds).toContain(exported.images[0]!.objectId);
        expect(catalogIds).toContain(exported.images[1]!.objectId);
        // Original AI-delivery drafts STAY hidden!
        expect(catalogIds).not.toContain(aiBody.objectId);
        expect(catalogIds).not.toContain(aiImage.objectId);

        const afterArtifacts = await listWorkbenchArtifacts(
          actor.context,
          actor.threadId,
          undefined,
          f.db,
        );
        expect(afterArtifacts.artifacts.map((item) => item.object.id)).toEqual(
          expect.arrayContaining([
            exported.deliverable.objectId,
            exported.images[0]!.objectId,
            exported.images[1]!.objectId,
          ]),
        );
        expect(
          afterArtifacts.artifacts.map((item) => item.object.id),
        ).not.toContain(aiBody.objectId);

        // Verify exported Markdown content & download access
        const personalMd = await readPersonalWorkbenchFile(
          actor.context,
          exported.deliverable.objectId,
        );
        const downloadedMd = (
          await readArtifactBytes(storage, personalMd.object)
        ).toString('utf8');
        expect(downloadedMd).toContain('# 冬日/新品:发布*指南');
        expect(downloadedMd).toContain(
          '今年冬天，纸间小岛准备了一批限量手账新品。',
        );
        expect(downloadedMd).toContain('https://mp.weixin.qq.com/s/winter');
        expect(downloadedMd).toContain('冬日 新品 发布 指南-封面图.png');
        expect(downloadedMd).toContain('冬日 新品 发布 指南-配图1.png');

        // Idempotent replay produces zero duplicate rows
        const [beforeVersionCount] = await f.db<{ count: number }[]>`
          select count(*)::int as count from allrice_deliverable_versions
          where session_id=${actor.threadId}`;
        const replayed = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 4,
            requestId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(replayed).toEqual({ ...exported, replayed: true });
        const [afterVersionCount] = await f.db<{ count: number }[]>`
          select count(*)::int as count from allrice_deliverable_versions
          where session_id=${actor.threadId}`;
        expect(afterVersionCount!.count).toBe(beforeVersionCount!.count);

        // Reusing requestId with different revision rejects as request_conflict
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 5,
              requestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'request_conflict' });

        // Second explicit export with new requestId allocates deduplicated filenames
        const second = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 4,
            requestId: randomUUID(),
          },
          storage,
          actor.access,
          f.db,
        );
        expect(second.replayed).toBe(false);
        expect(second.deliverable.fileName).toBe('冬日 新品 发布 指南（2）.md');

        // Audit recorded once per fresh export
        const audits = await f.db<{ action: string }[]>`
          select action from allrice_audit_events
          where organization_id=${actor.context.organizationId}
            and workspace_id=${actor.scope.workspaceId}
            and action='brand.media.article.export'`;
        expect(audits).toHaveLength(2);
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('fails closed for draft, missing body, read-only member, quota exceeded, and revoked source ACLs', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupWorkspaceActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { id: articleId } = await article(actor.base);
        const bodyBytes = Buffer.from('可导出的正文内容。', 'utf8');
        const aiBody = await seedAiDelivery(actor, 'text', bodyBytes, {
          body: null,
          references: [],
        });

        // 1. Draft article rejected
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({
          code: 'export_requires_scheduled_or_published',
        });

        // 2. Scheduled without body rejected
        await publication(articleId, 1, { action: 'schedule', schedule });
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 2,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'body_required' });

        // Attach body & reference
        const refSaved = await publishReference(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            origin: 'upload',
            fileName: '品牌手册.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('参考资料内容').toString('base64'),
            audience: { scope: 'personal', departmentIds: [] },
          },
          storage,
        );
        const claim = await claimReferenceProcessing();
        await finishReferenceProcessing(
          claim!,
          [{ content: '参考资料内容', start: 0, end: 6 }],
          {
            text: '参考资料内容',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 6 }],
          },
        );
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: refSaved.sourceId, revisionId: refSaved.revisionId }])},
            revision=revision+1
          where id=${articleId}`;

        // 3. Stale revision rejected
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 2,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'version_conflict' });

        // 4. Quota exceeded rejected with zero deliverables created
        await f.db`insert into allrice_storage_quotas(organization_id,workspace_id,limit_bytes)
          values(${actor.context.organizationId},${actor.scope.workspaceId},10)
          on conflict(organization_id,workspace_id) do update set limit_bytes=10`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'quota_exceeded' });
        await f.db`delete from allrice_storage_quotas
          where organization_id=${actor.context.organizationId} and workspace_id=${actor.scope.workspaceId}`;

        // 5. Read-only workspace membership rejected
        await f.db`update allrice_memberships set role='viewer'
          where organization_id=${actor.context.organizationId} and user_id=${actor.context.actor.id}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authority_denied' });
        await f.db`update allrice_memberships set role='admin'
          where organization_id=${actor.context.organizationId} and user_id=${actor.context.actor.id}`;

        // 6. Revoked knowledge reference fails closed
        await f.db`update allrice_knowledge_sources set status='archived'
          where id=${refSaved.sourceId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_unavailable' });

        // Zero visible deliverables created across all rejected attempts
        const visible = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          employeeInstanceId: actor.scope.instanceId,
          category: 'artifact',
        });
        expect(visible.files).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('keeps export SQL count O(1) across 0, 1, and 8 attached images', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const counts: number[] = [];
        for (const imageCount of [0, 1, 8]) {
          const actor = await setupWorkspaceActor();
          const storage = runtimeFixtureStorage(f.db)!;
          const { id: articleId } = await article(actor.base);
          const aiBody = await seedAiDelivery(
            actor,
            'text',
            Buffer.from(`O(1) 导出测试正文 (${imageCount} 图)`, 'utf8'),
            { body: null, references: [] },
          );
          const images = [];
          for (let i = 0; i < imageCount; i++) {
            const uploaded = await seedUploadedImage(
              actor,
              Buffer.concat([pngBytes, Buffer.from([i])]),
            );
            images.push({
              source: 'uploaded' as const,
              origin: 'upload' as const,
              file: uploaded,
            });
          }
          await f.db`update allrice_brand_media_articles
            set body_file=${f.db.json(aiBody)}, images=${f.db.json(images)}, revision=revision+1
            where id=${articleId}`;
          await publication(articleId, 2, { action: 'schedule', schedule });

          let sqlCount = 0;
          const wrapSql = <T extends object>(target: T): T =>
            new Proxy(target, {
              apply(fn, thisArg, args) {
                const res = Reflect.apply(
                  fn as (...a: unknown[]) => unknown,
                  thisArg,
                  args,
                );
                if (
                  args[0]?.raw &&
                  res &&
                  typeof (res as { execute?: unknown }).execute === 'function'
                ) {
                  const query = res as {
                    then: (...a: unknown[]) => unknown;
                  };
                  const originalThen = query.then.bind(query);
                  let counted = false;
                  query.then = (...thenArgs: unknown[]) => {
                    if (!counted) {
                      counted = true;
                      sqlCount++;
                    }
                    return originalThen(...thenArgs);
                  };
                }
                return res;
              },
              get(obj, prop, receiver) {
                if (prop === 'begin') {
                  return (...beginArgs: unknown[]) => {
                    const cbIndex = beginArgs.length - 1;
                    const cb = beginArgs[cbIndex] as (tx: object) => unknown;
                    const nextArgs = [...beginArgs];
                    nextArgs[cbIndex] = (tx: object) => cb(wrapSql(tx));
                    return (
                      obj as unknown as {
                        begin: (...a: unknown[]) => unknown;
                      }
                    ).begin(...nextArgs);
                  };
                }
                const value = Reflect.get(obj, prop, receiver);
                return typeof value === 'function' ? value.bind(obj) : value;
              },
            });

          const result = await exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            wrapSql(f.db),
          );
          expect(result.images).toHaveLength(imageCount);
          counts.push(sqlCount);
        }
        // 1 image vs 8 images execute the exact same constant O(1) number of SQL queries
        // across the 3 short transactions (snapshot + reserve + promote).
        expect(counts[1]).toBe(counts[2]);
        expect(counts[0]).toBeLessThanOrEqual(counts[1]!);
        expect(counts[2]!).toBeLessThanOrEqual(130);
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('supports deep (>8) AI rewrite lineage in O(1) SQL, rejects cycles, transitive revocation, and conflicting reference sourceIds fail-closed', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupWorkspaceActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { id: articleId } = await article(actor.base);
        const rootRef = await publishReference(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            origin: 'upload',
            fileName: '深层血缘企业参考.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('深层血缘机密资料').toString('base64'),
            audience: { scope: 'personal', departmentIds: [] },
          },
          storage,
        );
        const rootClaim = await claimReferenceProcessing();
        await finishReferenceProcessing(
          rootClaim!,
          [{ content: '深层血缘机密资料', start: 0, end: 8 }],
          {
            text: '深层血缘机密资料',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 8 }],
          },
        );

        // Build a 10-step AI rewrite chain (depth > 8) anchored on rootRef.
        let prev = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('第 1 版正文', 'utf8'),
          {
            body: null,
            references: [
              {
                origin: 'reference',
                sourceId: rootRef.sourceId,
                revisionId: rootRef.revisionId,
              },
            ],
          },
        );
        for (let step = 2; step <= 10; step++) {
          prev = await seedAiDelivery(
            actor,
            'text',
            Buffer.from(`第 ${step} 版正文`, 'utf8'),
            { body: prev, references: [] },
          );
        }
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(prev)}, revision=revision+1 where id=${articleId}`;
        await publication(articleId, 2, { action: 'schedule', schedule });

        // Depth-10 export succeeds cleanly without hitting any wave cap!
        const deepReqId = randomUUID();
        const ok = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: deepReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(ok.replayed).toBe(false);

        // Archiving the transitive rootRef 10 hops down fails closed on BOTH
        // fresh export AND idempotent replay of deepReqId!
        await f.db`update allrice_knowledge_sources
          set status='archived'
          where id=${rootRef.sourceId}`;
        for (const reqId of [deepReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'source_unavailable' });
        }

        // Cyclic AI lineage (A -> B -> A) fails closed with authorization_denied
        const cycleArticle = await article(actor.base);
        const nodeA = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('环路节点 A', 'utf8'),
          { body: null, references: [] },
        );
        const nodeB = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('环路节点 B', 'utf8'),
          { body: nodeA, references: [] },
        );
        // Point nodeA's ticket back to nodeB to create a cycle A -> B -> A
        await f.db`update allrice_d_entry_task_queue q
          set input=jsonb_set(q.input, '{brandMediaAi,sources,body}', ${f.db.json(nodeB)})
          from allrice_workbench_artifacts a
          where a.version_id=${nodeA.versionId} and q.id=a.run_id`;
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(nodeA)}, revision=revision+1 where id=${cycleArticle.id}`;
        await publication(cycleArticle.id, 2, { action: 'schedule', schedule });
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: cycleArticle.id,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });

        // Conflicting sourceId for the same revisionId across article vs topic fails closed
        const refArticle = await article(actor.base);
        const refBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('冲突引用正文', 'utf8'),
          { body: null, references: [] },
        );
        const revId = randomUUID();
        const badSourceId = randomUUID();
        const otherSourceId = randomUUID();
        await f.db`update allrice_brand_media_topics t
          set reference_pins=${f.db.json([{ origin: 'reference', sourceId: otherSourceId, revisionId: revId }])}
          from allrice_brand_media_articles a
          where a.id=${refArticle.id} and t.id=a.topic_id`;
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(refBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: badSourceId, revisionId: revId }])},
            revision=revision+1
          where id=${refArticle.id}`;
        await publication(refArticle.id, 2, { action: 'schedule', schedule });
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: refArticle.id,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_reference_invalid' });
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('enforces frozen-source replay ACLs, non-poisoning retry after failure/abort, concurrent same-requestId dedup, and cross-scope isolation', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupWorkspaceActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { id: articleId } = await article(actor.base);
        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('冻结来源与并发幂等正文', 'utf8'),
          { body: null, references: [] },
        );
        const secretRef = await publishReference(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            origin: 'upload',
            fileName: '重放隔离机密资料.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('冻结来源机密内容').toString('base64'),
            audience: { scope: 'personal', departmentIds: [] },
          },
          storage,
        );
        const secretClaim = await claimReferenceProcessing();
        await finishReferenceProcessing(
          secretClaim!,
          [{ content: '冻结来源机密内容', start: 0, end: 8 }],
          {
            text: '冻结来源机密内容',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 8 }],
          },
        );
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: secretRef.sourceId, revisionId: secretRef.revisionId }])},
            revision=revision+1
          where id=${articleId}`;
        await publication(articleId, 2, { action: 'schedule', schedule });

        // 1. Transient Phase 4 storage error cleans up pending objects AND does NOT poison requestId!
        const retryRequestId = randomUUID();
        let failFirstPut = true;
        const flakyStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (
            object: Parameters<typeof storage.put>[0],
            stream: Parameters<typeof storage.put>[1],
          ) => {
            if (failFirstPut) {
              failFirstPut = false;
              throw new Error('transient object storage outage');
            }
            return storage.put(object, stream);
          },
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            flakyStorage,
            actor.access,
            f.db,
          ),
        ).rejects.toThrow('transient object storage outage');
        const pendingAfterFail = await f.db`
          select id from allrice_storage_objects
          where workspace_id=${actor.scope.workspaceId} and category='exports' and state='pending'`;
        expect(pendingAfterFail).toHaveLength(0);

        // Retrying the EXACT SAME requestId now succeeds cleanly!
        const recovered = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: retryRequestId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(recovered.replayed).toBe(false);

        // 2. Portal credential expiry during I/O (`assertLive`) fails closed and cleans up pending rows
        let liveCalls = 0;
        const expiringAccess = {
          ...actor.access,
          assertLive() {
            liveCalls++;
            if (liveCalls >= 4)
              throw new DataAccessError('authentication_required');
          },
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            expiringAccess,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authentication_required' });
        const pendingAfterExpire = await f.db`
          select id from allrice_storage_objects
          where workspace_id=${actor.scope.workspaceId} and category='exports' and state='pending'`;
        expect(pendingAfterExpire).toHaveLength(0);

        // 3. Gated 2-way concurrent same-requestId export WITH an attached image
        //    under TIGHT 1.5x remaining quota (P1-1 + P1-2):
        //    Attempt A pauses inside Phase 4 storage.put until winner B commits Phase 5
        //    and tombstones A's 2 rows to state='deleted'; A then writes BOTH physical
        //    files AFTER B's storage.delete ran, reaches Phase 5 existingReceipt,
        //    replays B's receipt AND deletes BOTH late-written physical files!
        const raceImg = await seedUploadedImage(actor);
        const raceArticle = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            images=${f.db.json([{ origin: 'upload', source: 'uploaded', file: raceImg }])},
            revision=revision+1
          where id=${raceArticle.id}`;
        await publication(raceArticle.id, 2, { action: 'schedule', schedule });
        const raceBaseline = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: raceArticle.id,
            expectedRevision: 3,
            requestId: randomUUID(),
          },
          storage,
          actor.access,
          f.db,
        );
        const raceExactBytes =
          raceBaseline.deliverable.sizeBytes +
          raceBaseline.images.reduce((sum, img) => sum + img.sizeBytes, 0);
        const [usedRow] = await f.db<{ used: string }[]>`
          select coalesce(sum(size_bytes) filter (where state<>'deleted'), 0)::text as used
          from allrice_storage_objects
          where organization_id=${actor.context.organizationId} and workspace_id=${actor.scope.workspaceId}`;
        const tightLimit =
          BigInt(usedRow!.used) + BigInt(Math.floor(raceExactBytes * 1.5));
        await f.db`insert into allrice_storage_quotas(organization_id,workspace_id,limit_bytes)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${tightLimit.toString()})
          on conflict(organization_id,workspace_id) do update set limit_bytes=excluded.limit_bytes`;
        const concurrentReqId = randomUUID();
        const delayedLoserObjects: Parameters<typeof storage.put>[0][] = [];
        let loserReachedPut!: () => void;
        let releaseLoserPut!: () => void;
        const waitForLoserPut = new Promise<void>(
          (resolve) => (loserReachedPut = resolve),
        );
        const waitForWinnerCommit = new Promise<void>(
          (resolve) => (releaseLoserPut = resolve),
        );
        const gatedLoserStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (
            object: Parameters<typeof storage.put>[0],
            content: Parameters<typeof storage.put>[1],
          ) => {
            delayedLoserObjects.push(object);
            if (delayedLoserObjects.length === 1) {
              loserReachedPut();
              await waitForWinnerCommit;
            }
            return storage.put(object, content);
          },
        };
        const loserPromise = exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: raceArticle.id,
            expectedRevision: 3,
            requestId: concurrentReqId,
          },
          gatedLoserStorage,
          actor.access,
          f.db,
        );
        await Promise.race([waitForLoserPut, loserPromise]);
        const winnerResult = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: raceArticle.id,
            expectedRevision: 3,
            requestId: concurrentReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(winnerResult.replayed).toBe(false);
        expect(winnerResult.images).toHaveLength(1);
        // Release loser AFTER winner already committed & tombstoned loser's pending rows
        releaseLoserPut();
        const loserResult = await loserPromise;
        expect(loserResult.replayed).toBe(true);
        expect(loserResult.deliverable).toEqual(winnerResult.deliverable);
        expect(loserResult.images).toEqual(winnerResult.images);
        expect(delayedLoserObjects).toHaveLength(2);
        for (const orphanObj of delayedLoserObjects) {
          expect(await storage.exists(orphanObj)).toBe(false);
        }
        const pendingAfterRace = await f.db`
          select id from allrice_storage_objects
          where workspace_id=${actor.scope.workspaceId} and category='exports' and state='pending'`;
        expect(pendingAfterRace).toHaveLength(0);

        // 3a. Delayed loser Phase-4 ERROR after winner tombstoned rows:
        //     abandonAttemptPending still deletes late-written file #1 from physical storage (P1-1)
        await f.db`delete from allrice_storage_quotas
          where organization_id=${actor.context.organizationId} and workspace_id=${actor.scope.workspaceId}`;
        const errRaceReqId = randomUUID();
        const errLoserObjects: Parameters<typeof storage.put>[0][] = [];
        let errLoserReachedPut!: () => void;
        let releaseErrLoserPut!: () => void;
        const waitErrLoserPut = new Promise<void>(
          (resolve) => (errLoserReachedPut = resolve),
        );
        const waitErrWinnerCommit = new Promise<void>(
          (resolve) => (releaseErrLoserPut = resolve),
        );
        const gatedFailingLoserStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (
            object: Parameters<typeof storage.put>[0],
            content: Parameters<typeof storage.put>[1],
          ) => {
            errLoserObjects.push(object);
            if (errLoserObjects.length === 1) {
              errLoserReachedPut();
              await waitErrWinnerCommit;
              return storage.put(object, content);
            }
            throw new Error('simulated mid-upload storage failure');
          },
        };
        const errLoserPromise = exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: raceArticle.id,
            expectedRevision: 3,
            requestId: errRaceReqId,
          },
          gatedFailingLoserStorage,
          actor.access,
          f.db,
        );
        await Promise.race([waitErrLoserPut, errLoserPromise]);
        const errWinner = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: raceArticle.id,
            expectedRevision: 3,
            requestId: errRaceReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(errWinner.replayed).toBe(false);
        releaseErrLoserPut();
        await expect(errLoserPromise).rejects.toThrow(
          'simulated mid-upload storage failure',
        );
        expect(errLoserObjects).toHaveLength(2);
        for (const orphanObj of errLoserObjects) {
          expect(await storage.exists(orphanObj)).toBe(false);
        }

        // 3b. Crash-orphaned pending reservation under tight 1.5x quota (Phase 5 reclaim)
        //     + No-quota workspace (limit_bytes IS NULL) hitting MAX_INFLIGHT=2 cap throws
        //       EmployeeAccessBusyError (NOT 413 quota_exceeded), and aging orphans >2min
        //       triggers automatic Phase 3 reclamation including physical storage delete (P1-3)
        const [usedBeforeOrphan] = await f.db<{ used: string }[]>`
          select coalesce(sum(size_bytes) filter (where state<>'deleted'), 0)::text as used
          from allrice_storage_objects
          where organization_id=${actor.context.organizationId} and workspace_id=${actor.scope.workspaceId}`;
        const orphanLimit =
          BigInt(usedBeforeOrphan!.used) +
          BigInt(Math.floor(recovered.deliverable.sizeBytes * 1.5));
        await f.db`insert into allrice_storage_quotas(organization_id,workspace_id,limit_bytes)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${orphanLimit.toString()})
          on conflict(organization_id,workspace_id) do update set limit_bytes=excluded.limit_bytes`;
        const orphanReqId = randomUUID();
        let capturedReserveMeta: unknown = null;
        let capturedOrphanId: string | null = null;
        const crashAfterReserveStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (object: Parameters<typeof storage.put>[0]) => {
            capturedOrphanId = object.id;
            const [audit] = await f.db<{ metadata: unknown }[]>`
              select metadata from allrice_audit_events
              where resource_id=${object.id} and action='artifact.native_delivery.reserve'`;
            capturedReserveMeta = audit?.metadata ?? null;
            throw new Error('simulated process crash');
          },
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: orphanReqId,
            },
            crashAfterReserveStorage,
            actor.access,
            f.db,
          ),
        ).rejects.toThrow('simulated process crash');
        expect(capturedOrphanId).toBeTruthy();
        expect(capturedReserveMeta).toBeTruthy();
        const sigkillOrphanId = randomUUID();
        const sigkillOrphanKey = makeObjectKey({
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          category: 'exports',
          objectId: sigkillOrphanId,
        });
        await f.db`insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
          values(${sigkillOrphanId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${sigkillOrphanKey},'exports','text/markdown',${recovered.deliverable.sizeBytes},${recovered.deliverable.checksum},'private','pending',true)`;
        await f.db`insert into allrice_audit_events
          (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'artifact.native_delivery.reserve','storage_object',${sigkillOrphanId},'allowed','brand_media_article_export',${f.db.json(capturedReserveMeta as Record<string, string>)})`;

        const orphanRecovered = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: orphanReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(orphanRecovered.replayed).toBe(false);
        const [orphanRow] = await f.db<{ state: string }[]>`
          select state from allrice_storage_objects where id=${sigkillOrphanId}`;
        expect(orphanRow?.state).toBe('deleted');
        await f.db`delete from allrice_storage_quotas
          where organization_id=${actor.context.organizationId} and workspace_id=${actor.scope.workspaceId}`;

        // No-quota workspace: 2 fresh pending sets for busyReqId -> 3rd hits EmployeeAccessBusyError (NOT quota_exceeded)
        const busyReqId = randomUUID();
        let busyReserveMeta: unknown = null;
        const captureBusyMetaStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (object: Parameters<typeof storage.put>[0]) => {
            const [audit] = await f.db<{ metadata: unknown }[]>`
              select metadata from allrice_audit_events
              where resource_id=${object.id} and action='artifact.native_delivery.reserve'`;
            busyReserveMeta = audit?.metadata ?? null;
            throw new Error('capture-meta');
          },
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: busyReqId,
            },
            captureBusyMetaStorage,
            actor.access,
            f.db,
          ),
        ).rejects.toThrow('capture-meta');
        expect(busyReserveMeta).toBeTruthy();
        const staleOrphanObjs: Parameters<typeof storage.put>[0][] = [];
        for (let i = 0; i < 2; i++) {
          const orphanId = randomUUID();
          const orphanKey = makeObjectKey({
            organizationId: actor.context.organizationId,
            workspaceId: actor.scope.workspaceId,
            ownerId: actor.context.actor.id,
            category: 'exports',
            objectId: orphanId,
          });
          const orphanBytes = Buffer.from(`stale-orphan-${i}`, 'utf8');
          const orphanObj: Parameters<typeof storage.put>[0] = {
            id: orphanId,
            organizationId: actor.context.organizationId,
            workspaceId: actor.scope.workspaceId,
            ownerId: actor.context.actor.id,
            key: orphanKey,
            mediaType: 'text/markdown',
            sizeBytes: orphanBytes.length,
            checksum: sha(orphanBytes),
            retentionUntil: null,
            deletedAt: null,
            immutable: true,
          };
          await storage.put(
            orphanObj,
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(orphanBytes);
                controller.close();
              },
            }),
          );
          staleOrphanObjs.push(orphanObj);
          await f.db`insert into allrice_storage_objects
            (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
            values(${orphanId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${orphanKey},'exports','text/markdown',${orphanBytes.length},${orphanObj.checksum},'private','pending',true)`;
          await f.db`insert into allrice_audit_events
            (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
            values(${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'artifact.native_delivery.reserve','storage_object',${orphanId},'allowed','brand_media_article_export',${f.db.json(busyReserveMeta as Record<string, string>)})`;
        }
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: busyReqId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toBeInstanceOf(EmployeeAccessBusyError);

        // Age both orphans past 2-minute threshold -> Phase 3 auto-reclaims DB + physical bytes!
        const staleIds = staleOrphanObjs.map((item) => item.id);
        await f.db`update allrice_storage_objects
          set created_at=clock_timestamp() - interval '3 minutes'
          where id=any(${staleIds}::uuid[])`;
        await f.db`update allrice_audit_events
          set occurred_at=clock_timestamp() - interval '3 minutes'
          where resource_id=any(${staleIds}::uuid[]) and action='artifact.native_delivery.reserve'`;
        const reclaimedBusy = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: busyReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(reclaimedBusy.replayed).toBe(false);
        for (const staleObj of staleOrphanObjs) {
          expect(await storage.exists(staleObj)).toBe(false);
          const [row] = await f.db<{ state: string }[]>`
            select state from allrice_storage_objects where id=${staleObj.id}`;
          expect(row?.state).toBe('deleted');
        }

        // 3c. Real PG row-lock contention on allrice_brand_media_articles FOR UPDATE:
        //     transient lock retries 55P03 and succeeds; aborted caller exits cleanly with 0 pending rows
        let lockAcquired!: () => void;
        let releaseRowLock!: () => void;
        const waitLockAcquired = new Promise<void>(
          (resolve) => (lockAcquired = resolve),
        );
        const waitLockRelease = new Promise<void>(
          (resolve) => (releaseRowLock = resolve),
        );
        const holder = f.db.begin(async (tx) => {
          await tx`select id from allrice_brand_media_articles where id=${articleId} for update`;
          lockAcquired();
          await waitLockRelease;
        });
        await waitLockAcquired;
        const contendedExport = exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: randomUUID(),
          },
          storage,
          actor.access,
          f.db,
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        releaseRowLock();
        await holder;
        const contendedResult = await contendedExport;
        expect(contendedResult.replayed).toBe(false);

        // Lock held while caller aborts -> fails promptly without hanging or leaking pending rows
        let abortLockAcquired!: () => void;
        let releaseAbortLock!: () => void;
        const waitAbortLock = new Promise<void>(
          (resolve) => (abortLockAcquired = resolve),
        );
        const waitAbortLockRelease = new Promise<void>(
          (resolve) => (releaseAbortLock = resolve),
        );
        const abortHolder = f.db.begin(async (tx) => {
          await tx`select id from allrice_brand_media_articles where id=${articleId} for update`;
          abortLockAcquired();
          await waitAbortLockRelease;
        });
        await waitAbortLock;
        const abortCtrl = new AbortController();
        setTimeout(() => abortCtrl.abort(new Error('caller_cancelled')), 80);
        try {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId,
                expectedRevision: 3,
                requestId: randomUUID(),
              },
              storage,
              { ...actor.access, signal: abortCtrl.signal },
              f.db,
            ),
          ).rejects.toThrow();
        } finally {
          releaseAbortLock();
          await abortHolder;
        }
        const pendingAfterAbortLock = await f.db`
          select id from allrice_storage_objects
          where workspace_id=${actor.scope.workspaceId} and category='exports' and state='pending'`;
        expect(pendingAfterAbortLock).toHaveLength(0);

        // 3d. Large (>9 MB) non-exported reference pin + uppercase upload UUID (P1-2 & P2-1)
        const largeRefObjId = randomUUID();
        const largeRefKey = makeObjectKey({
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          category: 'uploads',
          objectId: largeRefObjId,
        });
        const largeRefChecksum = sha(Buffer.from('large-ref-placeholder'));
        await f.db`insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
          values(${largeRefObjId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${largeRefKey},'uploads','application/pdf',${12 * 1024 * 1024},${largeRefChecksum},'private','ready',true)`;
        const upperImg = await seedUploadedImage(actor);
        const edgeArticle = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'upload', file: { objectId: largeRefObjId.toUpperCase(), checksum: largeRefChecksum } }])},
            images=${f.db.json([{ origin: 'upload', source: 'uploaded', file: { objectId: upperImg.objectId.toUpperCase(), checksum: upperImg.checksum } }])},
            revision=revision+1
          where id=${edgeArticle.id}`;
        await publication(edgeArticle.id, 2, { action: 'schedule', schedule });
        const edgeExported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: edgeArticle.id,
            expectedRevision: 3,
            requestId: randomUUID(),
          },
          storage,
          actor.access,
          f.db,
        );
        expect(edgeExported.images).toHaveLength(1);

        // 3c. Corrupted non-string image_operations modelContent fails closed with source_changed (not TypeError)
        const corruptOpId = randomUUID();
        const corruptImg = await seedAiDelivery(
          actor,
          'png',
          pngBytes,
          { body: aiBody, references: [] },
          { operationId: corruptOpId, articleId: edgeArticle.id },
        );
        await f.db`update allrice_image_operations
          set result=${f.db.json({ modelContent: JSON.stringify({ objectId: 12345, checksum: corruptImg.checksum }) })}
          where id=${corruptOpId}`;
        await f.db`update allrice_brand_media_articles
          set images=${f.db.json([{ source: 'generated', operationId: corruptOpId, file: corruptImg }])},
            revision=revision+1
          where id=${edgeArticle.id}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: edgeArticle.id,
              expectedRevision: 4,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_changed' });

        // 4. Target deliverable expiry / policy denial / version deletion on idempotent replay
        //    AND frozen-source replay ACL (all using the EXACT existing retryRequestId!)
        await f.db`update allrice_storage_objects
          set created_at=clock_timestamp() - interval '10 seconds',
            retention_until=clock_timestamp() - interval '1 second'
          where id=${recovered.deliverable.objectId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_unavailable' });
        await f.db`update allrice_storage_objects
          set retention_until=null where id=${recovered.deliverable.objectId}`;

        // Policy owned by another user denies replay of exported deliverable (403 authorization_denied)
        const otherUserId = randomUUID();
        await f.db`insert into allrice_users(id,email,display_name,password_hash,status)
          values(${otherUserId},${`policy-${otherUserId}@test.local`},'Other Policy Owner','hash','active')`;
        await f.db`insert into allrice_workbench_file_policies
          (object_id,organization_id,workspace_id,owner_id,file_name,scope)
          values(${recovered.deliverable.objectId},${actor.context.organizationId},${actor.scope.workspaceId},${otherUserId},'denied.md','personal')`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await f.db`delete from allrice_workbench_file_policies
          where object_id=${recovered.deliverable.objectId}`;

        // Deleting the exported deliverable_version row rejects replay fail-closed
        await f.db`delete from allrice_deliverable_versions
          where id=${reclaimedBusy.deliverable.versionId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: busyReqId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_unavailable' });

        // 4b. Archived-session & revoked-binding fail closed on BOTH replay (retryRequestId) and fresh request
        await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${actor.threadId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await f.db`update allrice_chat_sessions set archived_at=null where id=${actor.threadId}`;

        await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp() where instance_id=${actor.scope.instanceId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'module_unavailable' });
        await f.db`update allrice_employee_module_bindings set revoked_at=null where instance_id=${actor.scope.instanceId}`;

        // 4c. Frozen-source replay ACL (P0-1): article unschedules, removes secretRef,
        //     and enterprise source is archived -> replaying retryRequestId MUST still fail closed!
        await publication(articleId, 3, { action: 'unschedule' });
        await f.db`update allrice_brand_media_articles
          set reference_pins='[]'::jsonb, revision=revision+1 where id=${articleId}`;
        await f.db`update allrice_knowledge_sources
          set status='archived'
          where id=${secretRef.sourceId}`;
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId,
              expectedRevision: 3,
              requestId: retryRequestId,
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'source_unavailable' });

        // 5. Cross-actor / cross-workspace isolation on BOTH replay (retryRequestId) and fresh request
        const outsider = await setupWorkspaceActor();
        for (const reqId of [retryRequestId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              outsider.context,
              {
                ...actor.scope,
                articleId,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              outsider.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
        }
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('exercises real concurrent BrandMedia commands, invalid/oversized payloads, uppercase threadId, thread isolation, and sweeper cleanup', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupWorkspaceActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const schedule = {
          plannedAt: '2026-12-28T10:00:00.000Z',
          timezone: 'Asia/Shanghai',
        };
        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('真实并发与边界测试正文', 'utf8'),
          { body: null, references: [] },
        );

        // 1. Real concurrent commandBrandMediaUser racing with exportBrandMediaArticle:
        //    covers unschedule, publish, article.references, and article.delete (which locks
        //    articles FOR UPDATE -> topics FOR UPDATE and removes both) with zero deadlocks
        const extraRefImg = await seedUploadedImage(actor);
        for (const makeCmd of [
          (artId: string) => ({
            ...actor.scope,
            operation: 'article.publication' as const,
            articleId: artId,
            expectedRevision: 3,
            change: { action: 'unschedule' as const },
            requestId: randomUUID(),
          }),
          (artId: string) => ({
            ...actor.scope,
            operation: 'article.publication' as const,
            articleId: artId,
            expectedRevision: 3,
            change: {
              action: 'publish' as const,
              links: {
                wechat: 'https://mp.weixin.qq.com/s/concurrent-post',
                xiaohongshu: null,
              },
            },
            requestId: randomUUID(),
          }),
          (artId: string) => ({
            ...actor.scope,
            operation: 'article.references' as const,
            articleId: artId,
            expectedRevision: 3,
            references: [{ origin: 'upload' as const, file: extraRefImg }],
            requestId: randomUUID(),
          }),
          (artId: string) => ({
            ...actor.scope,
            operation: 'article.delete' as const,
            articleId: artId,
            expectedRevision: 3,
            requestId: randomUUID(),
          }),
        ]) {
          const raceArt = await article(actor.base);
          await f.db`update allrice_brand_media_articles
            set body_file=${f.db.json(aiBody)}, revision=revision+1 where id=${raceArt.id}`;
          await publication(raceArt.id, 2, { action: 'schedule', schedule });
          const [cmdOutcome, expOutcome] = await Promise.allSettled([
            commandBrandMediaUser(
              actor.context,
              makeCmd(raceArt.id),
              f.db,
              actor.access,
            ),
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: raceArt.id,
                expectedRevision: 3,
                requestId: randomUUID(),
              },
              storage,
              actor.access,
              f.db,
            ),
          ]);
          expect(cmdOutcome.status).toBe('fulfilled');
          if (expOutcome.status === 'rejected') {
            expect(expOutcome.reason).toMatchObject({
              code: expect.stringMatching(
                /^(version_conflict|source_changed|export_requires_scheduled_or_published|not_found)$/,
              ),
            });
          } else {
            expect(expOutcome.value.articleRevision).toBe(3);
          }
        }
        const pendingAfterCmdRace = await f.db`
          select id from allrice_storage_objects
          where workspace_id=${actor.scope.workspaceId} and category='exports' and state='pending'`;
        expect(pendingAfterCmdRace).toHaveLength(0);

        // 1b. Phase 5 reclaimed-reservation behavior (P2-1):
        //     Attempt 1 pauses in Phase 4, its pending rows are aged >2 min, Attempt 2
        //     reclaims them in Phase 3 then fails uncommitted in Phase 4; when Attempt 1
        //     resumes into Phase 5 it throws retryable EmployeeAccessBusyError (NOT
        //     request_conflict) AND still deletes its physical bytes!
        const reclaimArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)}, revision=revision+1 where id=${reclaimArt.id}`;
        await publication(reclaimArt.id, 2, { action: 'schedule', schedule });
        const reclaimReqId = randomUUID();
        let slowObj!: Parameters<typeof storage.put>[0];
        let slowEnteredPut!: () => void;
        let releaseSlowPut!: () => void;
        const waitSlowPut = new Promise<void>(
          (resolve) => (slowEnteredPut = resolve),
        );
        const waitSlowRelease = new Promise<void>(
          (resolve) => (releaseSlowPut = resolve),
        );
        const slowStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (
            object: Parameters<typeof storage.put>[0],
            content: Parameters<typeof storage.put>[1],
          ) => {
            slowObj = object;
            slowEnteredPut();
            await waitSlowRelease;
            return storage.put(object, content);
          },
        };
        const slowAttempt = exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: reclaimArt.id,
            expectedRevision: 3,
            requestId: reclaimReqId,
          },
          slowStorage,
          actor.access,
          f.db,
        );
        await Promise.race([waitSlowPut, slowAttempt]);
        // Age Attempt 1's pending row & reserve audit past the 2-minute threshold
        await f.db`update allrice_storage_objects
          set created_at=clock_timestamp() - interval '3 minutes',
            updated_at=clock_timestamp() - interval '3 minutes'
          where id=${slowObj.id}`;
        await f.db`update allrice_audit_events
          set occurred_at=clock_timestamp() - interval '3 minutes'
          where resource_id=${slowObj.id} and action='artifact.native_delivery.reserve'`;
        // Attempt 2 enters Phase 3 (reclaims Attempt 1's row) then fails in Phase 4 without committing
        const failingReclaimStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async () => {
            throw new Error('attempt2-phase4-failed');
          },
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: reclaimArt.id,
              expectedRevision: 3,
              requestId: reclaimReqId,
            },
            failingReclaimStorage,
            actor.access,
            f.db,
          ),
        ).rejects.toThrow('attempt2-phase4-failed');
        // Now release Attempt 1 -> enters Phase 5, sees its row tombstoned -> throws EmployeeAccessBusyError & deletes physical bytes
        releaseSlowPut();
        await expect(slowAttempt).rejects.toBeInstanceOf(
          EmployeeAccessBusyError,
        );
        expect(await storage.exists(slowObj)).toBe(false);

        // 2. body_text_unavailable: invalid UTF-8 bytes, NUL byte (\u0000), and non-text/* mediaType
        const invalidUtf8Body = await seedAiDelivery(
          actor,
          'text',
          Buffer.from([0xff, 0xfe, 0x80]),
          { body: null, references: [] },
        );
        const nulBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('含零字节\u0000正文', 'utf8'),
          { body: null, references: [] },
        );
        const binaryBody = await seedAiDelivery(
          actor,
          'png',
          Buffer.from('not-text-payload', 'utf8'),
          { body: null, references: [] },
        );
        for (const badBody of [invalidUtf8Body, nulBody, binaryBody]) {
          const badArt = await article(actor.base);
          await f.db`update allrice_brand_media_articles
            set body_file=${f.db.json(badBody)}, revision=revision+1 where id=${badArt.id}`;
          await publication(badArt.id, 2, { action: 'schedule', schedule });
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: badArt.id,
                expectedRevision: 3,
                requestId: randomUUID(),
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'body_text_unavailable' });
        }

        // 3. export_file_too_large: (a) source image > 9 MB; (b) rendered Markdown > 9 MB
        const oversizeImgId = randomUUID();
        const oversizeImgKey = makeObjectKey({
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          category: 'uploads',
          objectId: oversizeImgId,
        });
        const oversizeImgChecksum = sha(Buffer.from('oversize-img-meta'));
        await f.db`insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
          values(${oversizeImgId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${oversizeImgKey},'uploads','image/png',${platformFileMaximumBytes + 1},${oversizeImgChecksum},'private','ready',true)`;
        const bigImgArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            images=${f.db.json([{ origin: 'upload', source: 'uploaded', file: { objectId: oversizeImgId, checksum: oversizeImgChecksum } }])},
            revision=revision+1
          where id=${bigImgArt.id}`;
        await publication(bigImgArt.id, 2, { action: 'schedule', schedule });
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: bigImgArt.id,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'export_file_too_large' });

        // Body right at platformFileMaximumBytes -> rendered Markdown (with `# title`) exceeds limit
        const maxBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.alloc(platformFileMaximumBytes, 'a'),
          { body: null, references: [] },
        );
        const bigMdArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(maxBody)}, revision=revision+1 where id=${bigMdArt.id}`;
        await publication(bigMdArt.id, 2, { action: 'schedule', schedule });
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: bigMdArt.id,
              expectedRevision: 3,
              requestId: randomUUID(),
            },
            storage,
            actor.access,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'export_file_too_large' });

        // 4. Uppercase threadId fresh export + idempotent replay succeeds, while a DIFFERENT
        //    active 4.0 chat_session for the same employee cannot replay the same requestId
        const threadArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)}, revision=revision+1 where id=${threadArt.id}`;
        await publication(threadArt.id, 2, { action: 'schedule', schedule });
        const upperAccess = {
          ...actor.access,
          identity: {
            ...actor.access.identity,
            threadId: actor.threadId.toUpperCase(),
          },
        };
        const upperReqId = randomUUID();
        const firstUpper = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: threadArt.id,
            expectedRevision: 3,
            requestId: upperReqId,
          },
          storage,
          upperAccess,
          f.db,
        );
        expect(firstUpper.replayed).toBe(false);
        expect(firstUpper.sessionId).toBe(actor.threadId.toLowerCase());
        const replayedUpper = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: threadArt.id,
            expectedRevision: 3,
            requestId: upperReqId,
          },
          storage,
          upperAccess,
          f.db,
        );
        expect(replayedUpper.replayed).toBe(true);
        expect(replayedUpper.deliverable).toEqual(firstUpper.deliverable);

        // Second active 4.0 session for the SAME employee cannot replay upperReqId
        const otherSession = await createChatSession(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            employeeInstanceId: actor.scope.instanceId,
            title: '第二活跃会话',
          },
          { executionGeneration: '4.0' },
        );
        const otherThreadAccess = {
          ...actor.access,
          identity: await requireDEntryNativeIdentity(actor.context, {
            workspaceId: actor.scope.workspaceId,
            employeeInstanceId: actor.scope.instanceId,
            threadId: otherSession.id,
          }),
        };
        await expect(
          exportBrandMediaArticle(
            actor.context,
            {
              ...actor.scope,
              articleId: threadArt.id,
              expectedRevision: 3,
              requestId: upperReqId,
            },
            storage,
            otherThreadAccess,
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'request_conflict' });

        // 5. End-to-end sweepDEntryNativeDeliveryReservations cleans expired BrandMedia export pending/tombstone
        const sweepId = randomUUID();
        const sweepKey = makeObjectKey({
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          category: 'exports',
          objectId: sweepId,
        });
        const sweepBytes = Buffer.from('expired-brand-media-export', 'utf8');
        const sweepObj: Parameters<typeof storage.put>[0] = {
          id: sweepId,
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          key: sweepKey,
          mediaType: 'text/markdown',
          sizeBytes: sweepBytes.length,
          checksum: sha(sweepBytes),
          retentionUntil: null,
          deletedAt: null,
          immutable: true,
        };
        await storage.put(
          sweepObj,
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(sweepBytes);
              controller.close();
            },
          }),
        );
        await f.db`insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable,created_at,updated_at)
          values(${sweepId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${sweepKey},'exports','text/markdown',${sweepBytes.length},${sweepObj.checksum},'private','pending',true,clock_timestamp() - interval '2 hours',clock_timestamp() - interval '2 hours')`;
        await f.db`insert into allrice_audit_events
          (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'artifact.native_delivery.reserve','storage_object',${sweepId},'allowed','brand_media_article_export',${f.db.json({ brandMediaExportRequestKey: `brand-media:${randomUUID()}` })})`;

        // Sweep #1 transitions expired pending -> deleted
        await sweepDEntryNativeDeliveryReservations(
          storage,
          new AbortController().signal,
          f.db,
        );
        const [sweptRow] = await f.db<{ state: string }[]>`
          select state from allrice_storage_objects where id=${sweepId}`;
        expect(sweptRow?.state).toBe('deleted');

        // Age tombstone past 5-minute grace window -> Sweep #2 removes physical bytes & logs swept audit
        await f.db`update allrice_storage_objects
          set deleted_at=clock_timestamp() - interval '10 minutes'
          where id=${sweepId}`;
        await sweepDEntryNativeDeliveryReservations(
          storage,
          new AbortController().signal,
          f.db,
        );
        expect(await storage.exists(sweepObj)).toBe(false);
        const sweptAudit = await f.db`
          select id from allrice_audit_events
          where resource_id=${sweepId} and action='artifact.native_delivery.swept'`;
        expect(sweptAudit).toHaveLength(1);

        // 6. Department-scoped published enterprise reference audience tightening / department
        //    archival & bound workbench reference origin file expiration fail closed on BOTH
        //    fresh export AND idempotent replay (P2-4)
        const deptId = randomUUID();
        const deptReq = randomUUID();
        await f.db`insert into allrice_departments(id,organization_id,name,create_request_id,create_name)
          values(${deptId},${actor.context.organizationId},'品牌内容部',${deptReq},'品牌内容部')`;
        await f.db`insert into allrice_organization_people(organization_id,user_id,display_name,department_id)
          values(${actor.context.organizationId},${actor.context.actor.id},'Dept Member',${deptId})
          on conflict(organization_id,user_id) do update set department_id=excluded.department_id`;
        const deptRef = await publishReference(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            origin: 'upload',
            fileName: '部门发布指南.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('部门机密规范').toString('base64'),
            audience: { scope: 'departments', departmentIds: [deptId] },
          },
          storage,
        );
        const deptJob = await claimReferenceProcessing();
        await finishReferenceProcessing(
          deptJob!,
          [{ content: '部门机密规范', start: 0, end: 6 }],
          {
            text: '部门机密规范',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 6 }],
          },
        );
        // Transfer policy ownership to a colleague in the same org so actor's access
        // depends strictly on department audience (not personal ownership)
        const colleagueId = randomUUID();
        await f.db`insert into allrice_users(id,email,display_name,password_hash,status)
          values(${colleagueId},${`dept-owner-${colleagueId}@test.local`},'Dept Publisher','hash','active')`;
        await f.db`update allrice_workbench_file_policies
          set owner_id=${colleagueId}
          where reference_source_id=${deptRef.sourceId}`;
        const deptArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: deptRef.sourceId, revisionId: deptRef.revisionId }])},
            revision=revision+1
          where id=${deptArt.id}`;
        await publication(deptArt.id, 2, { action: 'schedule', schedule });
        const deptExportReqId = randomUUID();
        const deptExported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: deptArt.id,
            expectedRevision: 3,
            requestId: deptExportReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(deptExported.replayed).toBe(false);
        // Archiving the department revokes read capability on BOTH fresh export and replay!
        await f.db`update allrice_departments set archived_at=clock_timestamp() where id=${deptId}`;
        for (const reqId of [deptExportReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: deptArt.id,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'source_unavailable' });
        }

        // Bound workbench reference (publication_kind IS NULL via uploadWorkbenchFile +
        // captureWorkbenchFileReference): genuinely exercises readDeliverableReferenceAccess!
        // Covers (a) policy reference_enabled=false & owner change -> source_unavailable,
        // (b) origin soft-delete (state='deleted', retention_until IS NULL) -> source_unavailable,
        // and (c) origin retention_until expiry -> authorization_denied on BOTH fresh export & replay!
        const boundUpload = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: '绑定工作台原件.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('绑定工作台来源内容').toString('base64'),
          },
          storage,
        );
        const boundRef = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          boundUpload.objectId,
          randomUUID(),
          storage,
        );
        const [boundSrcRow] = await f.db<{ publication_kind: string | null }[]>`
          select publication_kind from allrice_knowledge_sources where id=${boundRef.sourceId}`;
        expect(boundSrcRow?.publication_kind).toBeNull();
        await f.db`update allrice_workbench_file_policies
          set reference_enabled=true, reference_source_id=${boundRef.sourceId}, revision=revision+1
          where object_id=${boundUpload.objectId}`;
        const boundJob = await claimReferenceProcessing();
        await finishReferenceProcessing(
          boundJob!,
          [{ content: '绑定工作台来源内容', start: 0, end: 9 }],
          {
            text: '绑定工作台来源内容',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 9 }],
          },
        );
        const boundArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: boundRef.sourceId, revisionId: boundRef.revisionId }])},
            revision=revision+1
          where id=${boundArt.id}`;
        await publication(boundArt.id, 2, { action: 'schedule', schedule });
        const boundExportReqId = randomUUID();
        const boundExported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: boundArt.id,
            expectedRevision: 3,
            requestId: boundExportReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(boundExported.replayed).toBe(false);

        // (a) Policy owner transfer revokes read access via readDeliverableReferenceAccess
        await f.db`update allrice_workbench_file_policies
          set owner_id=${colleagueId} where object_id=${boundUpload.objectId}`;
        for (const reqId of [boundExportReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: boundArt.id,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'source_unavailable' });
        }
        await f.db`update allrice_workbench_file_policies
          set owner_id=${actor.context.actor.id} where object_id=${boundUpload.objectId}`;

        // (b) Expire bound origin retention_until -> fails closed on BOTH fresh export & replay
        //     via readDeliverableReferenceAccess (source_unavailable)
        await f.db`update allrice_storage_objects
          set created_at=clock_timestamp() - interval '10 seconds',
            retention_until=clock_timestamp() - interval '1 second'
          where id=${boundUpload.objectId}`;
        for (const reqId of [boundExportReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: boundArt.id,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'source_unavailable' });
        }

        // (c) Soft-deleting a non-immutable bound origin (state='deleted', retention_until IS NULL)
        //     revokes BOTH fresh export & replay via readDeliverableReferenceAccess (source_unavailable)
        const mutableOrigin = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: '可软删绑定原件.txt',
            mediaType: 'text/plain',
            contentBase64: Buffer.from('可软删原件内容').toString('base64'),
          },
          storage,
        );
        const mutableRef = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          mutableOrigin.objectId,
          randomUUID(),
          storage,
        );
        await f.db`update allrice_workbench_file_policies
          set reference_enabled=true, reference_source_id=${mutableRef.sourceId}, revision=revision+1
          where object_id=${mutableOrigin.objectId}`;
        const mutableJob = await claimReferenceProcessing();
        await finishReferenceProcessing(
          mutableJob!,
          [{ content: '可软删原件内容', start: 0, end: 7 }],
          {
            text: '可软删原件内容',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 7 }],
          },
        );
        const mutableArt = await article(actor.base);
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            reference_pins=${f.db.json([{ origin: 'reference', sourceId: mutableRef.sourceId, revisionId: mutableRef.revisionId }])},
            revision=revision+1
          where id=${mutableArt.id}`;
        await publication(mutableArt.id, 2, { action: 'schedule', schedule });
        const mutableExportReqId = randomUUID();
        const mutableExported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId: mutableArt.id,
            expectedRevision: 3,
            requestId: mutableExportReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(mutableExported.replayed).toBe(false);
        // Disable immutable trigger only via session_replication_role? No — use a non-immutable row
        // or test directly with an object created with immutable=false so PG trigger stays untouched!
        const nonImmId = randomUUID();
        const nonImmKey = makeObjectKey({
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
          ownerId: actor.context.actor.id,
          category: 'uploads',
          objectId: nonImmId,
        });
        const nonImmBytes = Buffer.from('软删测试原件', 'utf8');
        await f.db`insert into allrice_storage_objects
          (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
          values(${nonImmId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${nonImmKey},'uploads','text/plain',${nonImmBytes.length},${sha(nonImmBytes)},'private','ready',false)`;
        await f.db`insert into allrice_workbench_file_policies
          (object_id,organization_id,workspace_id,owner_id,file_name,scope,reference_source_id,reference_enabled)
          values(${nonImmId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'软删原件.txt','personal',null,false)`;
        await f.db`update allrice_workbench_reference_bindings
          set origin_object_id=${nonImmId} where source_id=${mutableRef.sourceId}`;
        await f.db`update allrice_storage_objects
          set state='deleted', deleted_at=clock_timestamp()
          where id=${nonImmId}`;
        for (const reqId of [mutableExportReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId: mutableArt.id,
                expectedRevision: 3,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toMatchObject({ code: 'source_unavailable' });
        }

        // 7. Real concurrent setEmployeeInstanceModuleEnabled <-> exportBrandMediaArticle
        //    with BOTH same requestId and different requestId (P2-2):
        //    verifies zero PostgreSQL 40P01 deadlocks, zero leaked pending objects, and fail-closed after disable
        for (const shareRequestId of [true, false]) {
          const raceActor = await setupWorkspaceActor();
          const raceBody = await seedAiDelivery(
            raceActor,
            'text',
            Buffer.from('模块启停并发导出测试正文', 'utf8'),
            { body: null, references: [] },
          );
          const raceArt = await article(raceActor.base);
          await f.db`update allrice_brand_media_articles
            set body_file=${f.db.json(raceBody)}, revision=revision+1 where id=${raceArt.id}`;
          await publication(raceArt.id, 2, { action: 'schedule', schedule });
          const sharedReqId = randomUUID();
          const [toggleOutcome, exportOutcome] = await Promise.allSettled([
            setEmployeeInstanceModuleEnabled(
              raceActor.context,
              {
                ...raceActor.scope,
                release: brandMediaRelease,
                enabled: false,
                expectedRevision: raceActor.bindingRevision,
                requestId: sharedReqId,
              },
              {
                identity: raceActor.identity,
                signal: raceActor.access.signal,
              },
              f.db,
            ),
            exportBrandMediaArticle(
              raceActor.context,
              {
                ...raceActor.scope,
                articleId: raceArt.id,
                expectedRevision: 3,
                requestId: shareRequestId ? sharedReqId : randomUUID(),
              },
              storage,
              raceActor.access,
              f.db,
            ),
          ]);
          for (const outcome of [toggleOutcome, exportOutcome]) {
            if (outcome.status === 'rejected') {
              const pgCode =
                outcome.reason &&
                typeof outcome.reason === 'object' &&
                'code' in outcome.reason
                  ? (outcome.reason as { code?: unknown }).code
                  : undefined;
              expect(pgCode).not.toBe('40P01');
            }
          }
          // At least one operation succeeded (when sharing requestId, the winner claims the idempotency slot)
          expect(
            toggleOutcome.status === 'fulfilled' ||
              exportOutcome.status === 'fulfilled',
          ).toBe(true);
          if (toggleOutcome.status === 'fulfilled') {
            await expect(
              exportBrandMediaArticle(
                raceActor.context,
                {
                  ...raceActor.scope,
                  articleId: raceArt.id,
                  expectedRevision: 3,
                  requestId: randomUUID(),
                },
                storage,
                raceActor.access,
                f.db,
              ),
            ).rejects.toMatchObject({ code: 'module_unavailable' });
          }
          const pendingAfterToggle = await f.db`
            select id from allrice_storage_objects
            where workspace_id=${raceActor.scope.workspaceId} and category='exports' and state='pending'`;
          expect(pendingAfterToggle).toHaveLength(0);
        }
      } finally {
        spy.mockRestore();
      }
    }, 120000);
  });
});
