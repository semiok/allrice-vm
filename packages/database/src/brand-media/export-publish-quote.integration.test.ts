import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Contracts from '@allrice/contracts';
import {
  brandMediaRelease,
  makeObjectKey,
  type BrandMediaArticle,
  type BrandMediaPublicationChange,
  type DEntryIdentity,
  BrandMediaPublicationSchema,
  transitionBrandMediaPublication,
} from '@allrice/contracts';
import { createFileArchive } from '@allrice/file-archives';

vi.mock('@allrice/contracts', async (original) => ({
  ...(await original<typeof Contracts>()),
  brandMediaPluginPublished: true,
}));
import * as dbClient from '../core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
  runtimeTaskFixture,
} from '../runtime.fixture.ts';
import { authenticateSession, createSession } from '../identity.ts';
import { createChatSession } from '../workspace/service.ts';
import { requireDEntryNativeIdentity } from '../d-entry.ts';
import {
  addEmployeeInstanceModule,
  BrandMediaError,
  commandBrandMediaUser,
  exportBrandMediaArticle,
} from './server-wiring.ts';
import {
  brandMediaAiDeliveryPrefix,
  brandMediaAiObject,
} from './account-root.ts';
import { accountRunRootScope } from '../d-entry-native-execution.ts';
import { businessDeliverablePredicate } from '../organization-dashboard.ts';
import {
  captureWorkbenchFileReference,
  quotableWorkbenchFileIds,
  readWorkbenchDeliverables,
  uploadWorkbenchFile,
} from '../workbench-files.ts';
import {
  listReferencePublications,
  publishReference,
  ReferenceLibraryError,
} from '../reference-library.ts';
import {
  claimReferenceProcessing,
  finishReferenceProcessing,
} from '../reference-processing.ts';
import {
  readReferenceInputSelection,
  readReferenceSelection,
  ReferenceRuntimeError,
  retrieveReferenceKnowledgeInTransaction,
} from '../reference-runtime.ts';
import { prepareReferenceImage } from '../reference-image-read.ts';
import { prepareReferenceArchive } from '../reference-archive-read.ts';
import { referenceReadPin } from '../reference-search.ts';
import { DataAccessError } from '../data.ts';
import type { ReferenceImageExecution } from '../reference-image-read.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const jpegBytes = readFileSync(
  new URL('../fixtures/reference-image.jpg', import.meta.url),
);
const sha = (bytes: Buffer | Uint8Array | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;

const schedule = {
  plannedAt: '2026-12-28T10:00:00.000Z',
  timezone: 'Asia/Shanghai',
};

type Fixture = Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

suite(
  'BrandMedia deliverable publish & non-text deliverable quoting (Bug 1 & Bug 2)',
  () => {
    let f: Fixture;
    let aiPosition = 0;

    beforeAll(async () => {
      f = await createRuntimeFixtureDatabase();
    }, 120000);

    afterAll(async () => {
      await f?.close();
    }, 30000);

    async function setupActor() {
      const base = await runtimeTaskFixture(f.db);
      const [instance] = await f.db<{ id: string }[]>`
        insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
        select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
        from allrice_employee_assignments where user_id=${base.context.actor.id}
        returning id`;
      const login = await createSession(base.context.actor.id);
      const context = (await authenticateSession(login.token, {
        organizationId: base.context.organizationId,
        workspaceId: base.context.workspaceId!,
      }))!;
      const [existingPolicyRow] = await f.db<
        {
          value: {
            selections?: { organizationId: string; personId: string }[];
          };
        }[]
      >`
        select value from allrice_settings
        where scope_type='system' and scope_id is null and key='d_entry_rollout_policy'`;
      const prevSelections = Array.isArray(existingPolicyRow?.value?.selections)
        ? existingPolicyRow.value.selections
        : [];
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          ...prevSelections,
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
          employeeInstanceId: instance!.id,
        },
        { executionGeneration: '4.0' },
      );
      const identity: DEntryIdentity = await requireDEntryNativeIdentity(
        context,
        {
          workspaceId: context.workspaceId!,
          employeeInstanceId: instance!.id,
          threadId: thread.id,
        },
      );
      const { binding } = await addEmployeeInstanceModule(
        context,
        {
          workspaceId: context.workspaceId!,
          instanceId: instance!.id,
          release: brandMediaRelease,
          requestId: randomUUID(),
        },
        f.db,
        { identity, signal: new AbortController().signal },
      );
      return {
        base,
        context,
        instanceId: instance!.id,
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
          instanceId: instance!.id,
        },
      };
    }

    type Actor = Awaited<ReturnType<typeof setupActor>>;

    async function createScheduledArticle(
      actor: Actor,
      title = '冬季新品发布稿',
    ) {
      const topicId = randomUUID();
      await f.db`insert into allrice_brand_media_topics
        (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id)
        values (${topicId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${actor.instanceId},
          '{"title":"冬季新品","summary":"面向老客户"}','介绍新品',${actor.base.task.runId})`;
      const articleId = randomUUID();
      await f.db`insert into allrice_brand_media_articles
        (id,organization_id,workspace_id,owner_id,instance_id,topic_id,title)
        values (${articleId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${actor.instanceId},${topicId},${title})`;
      return { articleId, topicId };
    }

    async function applyPublication(
      articleId: string,
      expectedRevision: number,
      change: BrandMediaPublicationChange,
    ) {
      const [row] =
        await f.db`select * from allrice_brand_media_articles where id=${articleId}`;
      const current = BrandMediaPublicationSchema.parse({
        state: row!.state,
        schedule: row!.planned_at
          ? {
              plannedAt: row!.planned_at.toISOString(),
              timezone: row!.timezone,
            }
          : null,
        links:
          row!.state === 'published'
            ? { wechat: row!.wechat_url, xiaohongshu: row!.xiaohongshu_url }
            : null,
      });
      const next = transitionBrandMediaPublication(current, change);
      await f.db`update allrice_brand_media_articles set state=${next.state},
        planned_at=${next.schedule?.plannedAt ?? null},timezone=${next.schedule?.timezone ?? null},
        wechat_url=${next.links?.wechat ?? null},xiaohongshu_url=${next.links?.xiaohongshu ?? null},revision=revision+1
        where id=${articleId} and revision=${expectedRevision}`;
    }

    async function seedAiDelivery(
      actor: Actor,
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
      actor: Actor,
      bytes: Buffer,
      mediaType: 'image/png' | 'image/jpeg',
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
          mediaType,
          sizeBytes: bytes.byteLength,
          immutable: true,
          deletedAt: null,
          retentionUntil: null,
        },
        new Blob([new Uint8Array(bytes)]).stream(),
      );
      await f.db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
        values(${objectId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${key},'uploads',${mediaType},${bytes.byteLength},${checksum},'private','ready',true)`;
      return { objectId, checksum };
    }

    function imageExecution(
      toolName:
        | 'workspace.reference.read_image'
        | 'workspace.reference.archive_list' = 'workspace.reference.read_image',
      mediaType: 'image/png' | 'image/jpeg' = 'image/png',
    ): ReferenceImageExecution {
      return {
        storage: runtimeFixtureStorage(f.db)!,
        call: {
          id: randomUUID(),
          name: toolName,
          nativeSessionId: 'native-session-1',
        },
        native: {
          deadlineAt: Date.now() + 30_000,
          route: vi.fn(async () => ({ supported: true as const })),
          save: vi.fn(async (input) => ({
            image: {
              attachmentId: `sha256:${'f'.repeat(64)}` as const,
              mediaType: input.mediaType ?? mediaType,
              bytes: input.data.byteLength,
              width: 1,
              height: 1,
              name: input.name,
            },
          })),
        },
      };
    }

    it('Bug 1: publishes BrandMedia exported .md, .png and .jpeg deliverables to enterprise materials and verifies ready capabilities', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { articleId } = await createScheduledArticle(actor);

        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('# 冬季新品发布\n\n面向老客户的限时上新活动。', 'utf8'),
          { body: null, references: [] },
        );
        const coverOpId = randomUUID();
        const aiCover = await seedAiDelivery(
          actor,
          'png',
          pngBytes,
          { body: aiBody, references: [] },
          { operationId: coverOpId, articleId },
        );
        const bodyJpeg = await seedUploadedImage(
          actor,
          jpegBytes,
          'image/jpeg',
        );

        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            images=${f.db.json([
              { source: 'generated', operationId: coverOpId, file: aiCover },
              { source: 'uploaded', origin: 'upload', file: bodyJpeg },
            ])},
            revision=revision+1
          where id=${articleId}`;
        await applyPublication(articleId, 2, { action: 'schedule', schedule });

        const exported = await exportBrandMediaArticle(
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
        expect(exported.deliverable.mediaType).toBe('text/markdown');
        expect(exported.images).toHaveLength(2);
        const exportedPng = exported.images.find(
          (img) => img.mediaType === 'image/png',
        )!;
        const exportedJpeg = exported.images.find(
          (img) => img.mediaType === 'image/jpeg',
        )!;
        expect(exportedPng).toBeTruthy();
        expect(exportedJpeg).toBeTruthy();

        const catalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          category: 'artifact',
        });
        const mdFile = catalog.files.find(
          (item) => item.objectId === exported.deliverable.objectId,
        );
        const pngFile = catalog.files.find(
          (item) => item.objectId === exportedPng.objectId,
        );
        const jpegFile = catalog.files.find(
          (item) => item.objectId === exportedJpeg.objectId,
        );
        expect(mdFile?.canPublishReference).toBe(true);
        expect(pngFile?.canPublishReference).toBe(true);
        expect(jpegFile?.canPublishReference).toBe(true);

        // Bug 2 projection: all three exported files are quotable
        const quotable = quotableWorkbenchFileIds(catalog.files);
        expect(quotable).toContain(exported.deliverable.objectId);
        expect(quotable).toContain(exportedPng.objectId);
        expect(quotable).toContain(exportedJpeg.objectId);

        // Publish exported .md as enterprise material and complete full-text processing
        const mdPub = await publishReference(
          actor.context,
          {
            origin: 'file',
            workspaceId: actor.scope.workspaceId,
            objectId: exported.deliverable.objectId,
            requestId: randomUUID(),
            purpose: '冬季新品发布文案',
            audience: { scope: 'company', departmentIds: [] },
          },
          storage,
        );
        const mdJob = await claimReferenceProcessing();
        expect(mdJob?.revisionId).toBe(mdPub.revisionId);
        await finishReferenceProcessing(
          mdJob!,
          [
            {
              content: '冬季新品发布 面向老客户的限时上新活动。',
              start: 0,
              end: 20,
            },
          ],
          {
            text: '冬季新品发布 面向老客户的限时上新活动。',
            kind: 'text',
            warnings: [],
            units: [{ label: '正文', start: 0, end: 20 }],
          },
        );
        const [mdListed] = await listReferencePublications(
          actor.context,
          actor.scope.workspaceId,
          mdPub.sourceId,
        );
        expect(mdListed).toMatchObject({
          processing: 'ready',
          fullTextReady: true,
          canReference: true,
          readCapabilities: { text: true, image: false, archive: false },
        });

        // Publish exported .png and .jpeg as enterprise materials -> immediately ready!
        for (const [imgExport, expectedType] of [
          [exportedPng, 'image/png'],
          [exportedJpeg, 'image/jpeg'],
        ] as const) {
          const pub = await publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: imgExport.objectId,
              requestId: randomUUID(),
              purpose: '冬季新品视觉素材',
              audience: { scope: 'company', departmentIds: [] },
            },
            storage,
          );
          const [listed] = await listReferencePublications(
            actor.context,
            actor.scope.workspaceId,
            pub.sourceId,
          );
          expect(listed).toMatchObject({
            mediaType: expectedType,
            processing: 'ready',
            fullTextReady: false,
            canReference: true,
            readCapabilities: { text: false, image: true, archive: false },
          });
          // Background text worker must NOT claim or downgrade ready images
          expect(await claimReferenceProcessing(true)).toBeNull();
          const selected = await readReferenceInputSelection(
            actor.context,
            actor.scope.workspaceId,
            pub.revisionId,
          );
          expect(selected.readCapabilities).toEqual({
            text: false,
            image: true,
            archive: false,
          });
          const prepared = await prepareReferenceImage(
            actor.context,
            referenceReadPin(listed!),
            imageExecution('workspace.reference.read_image', expectedType),
            new AbortController().signal,
          );
          expect(prepared.image.mediaType).toBe(expectedType);
          const textHits = await f.db.begin((tx) =>
            retrieveReferenceKnowledgeInTransaction(
              {
                context: actor.context,
                selections: [selected.selection],
                query: '冬季新品',
                mode: 'explicit',
              },
              tx,
            ),
          );
          expect(textHits).toEqual([]);
        }
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('Bug 1 security: rejects forged exports, tampered versions, non-export receipts, AI internal drafts, cross-instance, cross-user, cross-tenant, and read-only callers', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupActor();
        const outsider = await setupActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const { articleId } = await createScheduledArticle(
          actor,
          '安全边界校验稿',
        );
        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('合法正文内容', 'utf8'),
          { body: null, references: [] },
        );
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)}, revision=revision+1
          where id=${articleId}`;
        await applyPublication(articleId, 2, { action: 'schedule', schedule });

        const exported = await exportBrandMediaArticle(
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

        // 1. AI internal draft (brand-media:ai-delivery:) is hidden from deliverables and rejected by publishReference
        const initialCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          category: 'artifact',
        });
        expect(
          initialCatalog.files.some((f) => f.objectId === aiBody.objectId),
        ).toBe(false);
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: aiBody.objectId,
              requestId: randomUUID(),
              purpose: '尝试偷发AI草稿',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toThrow();

        // Helper to insert a forged category='exports' deliverable version
        async function seedForgedExport(fileName: string) {
          const objectId = randomUUID();
          const versionId = randomUUID();
          const bytes = Buffer.from(`forged:${fileName}`, 'utf8');
          const checksum = sha(bytes);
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
              mediaType: 'text/markdown',
              sizeBytes: bytes.byteLength,
              immutable: true,
              deletedAt: null,
              retentionUntil: null,
            },
            new Blob([new Uint8Array(bytes)]).stream(),
          );
          await f.db`insert into allrice_storage_objects
            (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,state,immutable)
            values(${objectId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${key},'exports','text/markdown',${bytes.byteLength},${checksum},'private','ready',true)`;
          await f.db`insert into allrice_deliverable_versions
            (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
            values(${versionId},${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${objectId},${versionId},1,${actor.threadId},${fileName},'markdown')`;
          return { objectId, versionId, checksum };
        }

        // 2. Forged export without audit/request receipt
        const forgedNoReceipt = await seedForgedExport('forged-no-receipt.md');

        // 3. Forged export with reserve audit but NO committed allrice_brand_content_requests row
        const forgedAuditOnly = await seedForgedExport('forged-audit-only.md');
        await f.db`insert into allrice_audit_events
          (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'artifact.native_delivery.reserve','storage_object',${forgedAuditOnly.objectId},'allowed','brand_media_article_export',
            ${f.db.json({
              brandMediaExportRequestKey: `brand-media:${randomUUID()}`,
              brandMediaExportInputDigest: sha('missing'),
              brandMediaExportInstanceId: actor.instanceId,
            })})`;

        // 4. Forged export whose reserve audit points to a real NON-export BrandMedia request (article.publication)
        const nonExportReqId = randomUUID();
        await commandBrandMediaUser(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 3,
            requestId: nonExportReqId,
            operation: 'article.publication',
            change: {
              action: 'publish',
              links: {
                wechat: 'https://mp.weixin.qq.com/s/security-check',
                xiaohongshu: null,
              },
            },
          },
          f.db,
          actor.access,
        );
        const [nonExportReq] = await f.db<
          { request_id: string; input_digest: string }[]
        >`
          select request_id, input_digest from allrice_brand_content_requests
          where organization_id=${actor.context.organizationId}
            and workspace_id=${actor.scope.workspaceId}
            and owner_id=${actor.context.actor.id}
            and instance_id=${actor.instanceId}
            and request_id=${`brand-media:${nonExportReqId}`}`;
        expect(nonExportReq).toBeTruthy();
        const forgedNonExport = await seedForgedExport('forged-non-export.md');
        await f.db`insert into allrice_audit_events
          (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
          values(${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},'artifact.native_delivery.reserve','storage_object',${forgedNonExport.objectId},'allowed','brand_media_article_export',
            ${f.db.json({
              brandMediaExportRequestKey: nonExportReq!.request_id,
              brandMediaExportInputDigest: nonExportReq!.input_digest,
              brandMediaExportInstanceId: actor.instanceId,
            })})`;

        const forgedCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          category: 'artifact',
        });
        for (const forged of [
          forgedNoReceipt,
          forgedAuditOnly,
          forgedNonExport,
        ]) {
          const item = forgedCatalog.files.find(
            (entry) => entry.objectId === forged.objectId,
          );
          expect(item?.canPublishReference).toBe(false);
          await expect(
            publishReference(
              actor.context,
              {
                origin: 'file',
                workspaceId: actor.scope.workspaceId,
                objectId: forged.objectId,
                requestId: randomUUID(),
                purpose: '伪造导出',
                audience: { scope: 'personal', departmentIds: [] },
              },
              storage,
            ),
          ).rejects.toBeInstanceOf(ReferenceLibraryError);
        }

        // 5. Cross-tenant caller cannot publish owner's legitimate export
        await expect(
          publishReference(
            outsider.context,
            {
              origin: 'file',
              workspaceId: outsider.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '跨租户发布',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toThrow();

        // 6. Same-tenant different user cannot publish owner's legitimate export
        const colleagueId = randomUUID();
        await f.db`insert into allrice_users(id,email,display_name,password_hash,status)
          values(${colleagueId},${`colleague-${colleagueId}@test.local`},'Colleague','hash','active')`;
        await f.db`insert into allrice_memberships(id,user_id,organization_id,workspace_id,role,active)
          values(${randomUUID()},${colleagueId},${actor.context.organizationId},${actor.scope.workspaceId},'member',true)`;
        const colleagueLogin = await createSession(colleagueId);
        const colleagueCtx = (await authenticateSession(colleagueLogin.token, {
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
        }))!;
        await expect(
          publishReference(
            colleagueCtx,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '同租户他人发布',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toThrow();

        // 6b. Read-only member (viewer role -> writable=false) cannot publish own exported file
        await f.db`update allrice_memberships
          set role='viewer'
          where organization_id=${actor.context.organizationId}
            and user_id=${actor.context.actor.id}
            and active`;
        const readonlyCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          objectId: exported.deliverable.objectId,
        });
        expect(readonlyCatalog.files[0]?.canPublishReference).toBe(false);
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '只读成员发布',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toBeInstanceOf(DataAccessError);
        await f.db`update allrice_memberships
          set role='admin'
          where organization_id=${actor.context.organizationId}
            and user_id=${actor.context.actor.id}
            and active`;

        // 7. Tampering with file_name, version, or cross-session mismatch invalidates the legitimate export
        const originalFileName = exported.deliverable.fileName;
        await f.db`update allrice_deliverable_versions
          set file_name='tampered.md' where id=${exported.deliverable.versionId}`;
        const tamperedNameCatalog = await readWorkbenchDeliverables(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            objectId: exported.deliverable.objectId,
          },
        );
        expect(tamperedNameCatalog.files[0]?.canPublishReference).toBe(false);
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '篡改文件名后发布',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toBeInstanceOf(ReferenceLibraryError);
        await f.db`update allrice_deliverable_versions
          set file_name=${originalFileName} where id=${exported.deliverable.versionId}`;

        // Cross-session mismatch (reassigning session_id to another 4.0 session breaks receipt.sessionId match)
        const otherSession = await createChatSession(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            employeeInstanceId: actor.instanceId,
            title: '其他会话',
          },
          { executionGeneration: '4.0' },
        );
        await f.db`update allrice_deliverable_versions
          set session_id=${otherSession.id} where id=${exported.deliverable.versionId}`;
        const wrongSessionCatalog = await readWorkbenchDeliverables(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            objectId: exported.deliverable.objectId,
          },
        );
        expect(wrongSessionCatalog.files[0]?.canPublishReference).toBe(false);
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '跨会话伪造',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toBeInstanceOf(ReferenceLibraryError);
        await f.db`update allrice_deliverable_versions
          set session_id=${actor.threadId} where id=${exported.deliverable.versionId}`;

        // 8. Expired export object cannot be published
        await f.db`update allrice_storage_objects
          set retention_until=created_at + interval '1 microsecond'
          where id=${exported.deliverable.objectId}`;
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exported.deliverable.objectId,
              requestId: randomUUID(),
              purpose: '已删除文件发布',
              audience: { scope: 'personal', departmentIds: [] },
            },
            storage,
          ),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('Bug 2: captures BrandMedia exported .png and unreferenced .png/.jpeg/.zip/.pdf/.docx into ready quotes while keeping corrupt/unsupported files blocked and revocable', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupActor();
        const storage = runtimeFixtureStorage(f.db)!;

        // Export a BrandMedia article with a .png cover
        const { articleId } = await createScheduledArticle(
          actor,
          '图片引用实测稿',
        );
        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('用于验证图片引用闭环的正文', 'utf8'),
          { body: null, references: [] },
        );
        const coverOpId = randomUUID();
        const aiCover = await seedAiDelivery(
          actor,
          'png',
          pngBytes,
          { body: aiBody, references: [] },
          { operationId: coverOpId, articleId },
        );
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            images=${f.db.json([
              { source: 'generated', operationId: coverOpId, file: aiCover },
            ])},
            revision=revision+1
          where id=${articleId}`;
        await applyPublication(articleId, 2, { action: 'schedule', schedule });
        const exported = await exportBrandMediaArticle(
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
        const exportedPng = exported.images[0]!;

        // 1. Capture BrandMedia exported .png -> immediately ready with image capability
        const capturedExportPng = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          exportedPng.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedExportPng).toMatchObject({
          processing: 'ready',
          fullTextReady: false,
          canReference: true,
          readCapabilities: { text: false, image: true, archive: false },
        });
        expect(await claimReferenceProcessing(true)).toBeNull();
        const selectedExportPng = await readReferenceInputSelection(
          actor.context,
          actor.scope.workspaceId,
          capturedExportPng.revisionId,
        );
        expect(selectedExportPng.readCapabilities).toEqual({
          text: false,
          image: true,
          archive: false,
        });
        const preparedExportPng = await prepareReferenceImage(
          actor.context,
          referenceReadPin(capturedExportPng),
          imageExecution('workspace.reference.read_image', 'image/png'),
          new AbortController().signal,
        );
        expect(preparedExportPng.image.mediaType).toBe('image/png');
        const emptyTextHits = await f.db.begin((tx) =>
          retrieveReferenceKnowledgeInTransaction(
            {
              context: actor.context,
              selections: [selectedExportPng.selection],
              query: '图片',
              mode: 'explicit',
            },
            tx,
          ),
        );
        expect(emptyTextHits).toEqual([]);

        // Expiring the original exported .png immediately revokes bound reference reads
        await f.db`update allrice_storage_objects
          set retention_until=created_at + interval '1 microsecond'
          where id=${exportedPng.objectId}`;
        await expect(
          readReferenceInputSelection(
            actor.context,
            actor.scope.workspaceId,
            capturedExportPng.revisionId,
          ),
        ).rejects.toThrow();

        // 2. Unreferenced uploads: .png, .jpeg, .zip, .pdf, .docx, fake .png, .webp, .bin
        const zipBytes = await createFileArchive([
          { path: 'notes/readme.txt', bytes: Buffer.from('归档内的说明文字') },
        ]);
        const docxZipBytes = await createFileArchive([
          { path: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
          { path: 'word/document.xml', bytes: Buffer.from('<w:document/>') },
        ]);
        const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n');
        const fakePngBytes = Buffer.from('not-a-real-png-header');

        const uploadedPng = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'diagram.png',
            mediaType: 'image/png',
            contentBase64: pngBytes.toString('base64'),
          },
          storage,
        );
        const uploadedZip = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'evidence.zip',
            mediaType: 'application/zip',
            contentBase64: Buffer.from(zipBytes).toString('base64'),
          },
          storage,
        );
        const uploadedPdf = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'report.pdf',
            mediaType: 'application/pdf',
            contentBase64: pdfBytes.toString('base64'),
          },
          storage,
        );
        const uploadedDocx = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'proposal.docx',
            mediaType:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            contentBase64: Buffer.from(docxZipBytes).toString('base64'),
          },
          storage,
        );
        const uploadedFakePng = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'corrupt.png',
            mediaType: 'image/png',
            contentBase64: fakePngBytes.toString('base64'),
          },
          storage,
        );
        const uploadedWebp = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'photo.webp',
            mediaType: 'image/webp',
            contentBase64: Buffer.from('RIFFxxxxWEBP').toString('base64'),
          },
          storage,
        );
        const uploadedBin = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'data.bin',
            mediaType: 'application/octet-stream',
            contentBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
          },
          storage,
        );

        const uploadsCatalog = await readWorkbenchDeliverables(actor.context, {
          workspaceId: actor.scope.workspaceId,
          category: 'upload',
        });
        const quotableIds = quotableWorkbenchFileIds(uploadsCatalog.files);
        expect(quotableIds).toContain(uploadedPng.objectId);
        expect(quotableIds).toContain(uploadedZip.objectId);
        expect(quotableIds).toContain(uploadedPdf.objectId);
        expect(quotableIds).toContain(uploadedDocx.objectId);
        expect(quotableIds).not.toContain(uploadedWebp.objectId);
        expect(quotableIds).not.toContain(uploadedBin.objectId);

        // Uploaded .png -> immediately ready
        const capturedPng = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedPng.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedPng).toMatchObject({
          processing: 'ready',
          canReference: true,
          readCapabilities: { text: false, image: true, archive: false },
        });

        // Uploaded .zip -> immediately ready with archive capability and archive_list works
        const capturedZip = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedZip.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedZip).toMatchObject({
          processing: 'ready',
          canReference: true,
          readCapabilities: { text: false, image: false, archive: true },
        });
        const listedArchive = await prepareReferenceArchive(
          actor.context,
          'workspace.reference.archive_list',
          referenceReadPin(capturedZip),
          imageExecution('workspace.reference.archive_list'),
          new AbortController().signal,
          async () => {},
        );
        expect(listedArchive.readKind).toBe('archive_directory');
        expect(JSON.stringify(listedArchive.value)).toContain(
          'notes/readme.txt',
        );

        // Uploaded .pdf and .docx -> saved (NOT falsely treated as archive!), then text worker marks ready
        const capturedPdf = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedPdf.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedPdf.processing).toBe('saved');
        expect(capturedPdf.readCapabilities).toEqual({
          text: false,
          image: false,
          archive: false,
        });
        const capturedDocx = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedDocx.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedDocx.processing).toBe('saved');
        expect(capturedDocx.readCapabilities?.archive).toBe(false);

        for (const [revId, text] of [
          [capturedPdf.revisionId, 'PDF 报告全文内容'],
          [capturedDocx.revisionId, 'DOCX 方案全文内容'],
        ] as const) {
          const job = await claimReferenceProcessing();
          expect(job?.revisionId).toBe(revId);
          await finishReferenceProcessing(
            job!,
            [{ content: text, start: 0, end: text.length }],
            {
              text,
              kind: 'text',
              warnings: [],
              units: [{ label: '正文', start: 0, end: text.length }],
            },
          );
          const selected = await readReferenceInputSelection(
            actor.context,
            actor.scope.workspaceId,
            revId,
          );
          expect(selected.readCapabilities).toEqual({
            text: true,
            image: false,
            archive: false,
          });
        }

        // Corrupt/fake .png must NOT become ready (and drain its pending job so later tests see a clean queue)
        const capturedFakePng = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedFakePng.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedFakePng.processing).toBe('saved');
        expect(capturedFakePng.canReference).toBe(false);
        expect(capturedFakePng.readCapabilities).toEqual({
          text: false,
          image: false,
          archive: false,
        });
        await f.db`update allrice_knowledge_processing
          set state='unsupported', updated_at=clock_timestamp()
          where revision_id=${capturedFakePng.revisionId}`;
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('D1 & D4.7: keeps readWorkbenchDeliverables O(1) SQL across 1 vs 8 BrandMedia exports and uses index lookups for export provenance', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupActor();
        const storage = runtimeFixtureStorage(f.db)!;
        const exportedVersionIds: string[] = [];

        const sqlCounts: number[] = [];
        for (const count of [1, 8]) {
          while (exportedVersionIds.length < count) {
            const { articleId } = await createScheduledArticle(
              actor,
              `批量导出稿件-${exportedVersionIds.length + 1}`,
            );
            const aiBody = await seedAiDelivery(
              actor,
              'text',
              Buffer.from(`批量正文 ${exportedVersionIds.length + 1}`, 'utf8'),
              { body: null, references: [] },
            );
            await f.db`update allrice_brand_media_articles
              set body_file=${f.db.json(aiBody)}, revision=revision+1
              where id=${articleId}`;
            await applyPublication(articleId, 2, {
              action: 'schedule',
              schedule,
            });
            const exported = await exportBrandMediaArticle(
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
            exportedVersionIds.push(exported.deliverable.versionId);
          }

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

          spy.mockReturnValue(wrapSql(f.db));
          const catalog = await readWorkbenchDeliverables(actor.context, {
            workspaceId: actor.scope.workspaceId,
            category: 'artifact',
          });
          spy.mockReturnValue(f.db);
          expect(catalog.files).toHaveLength(count);
          expect(catalog.files.every((file) => file.canPublishReference)).toBe(
            true,
          );
          sqlCounts.push(sqlCount);
        }

        // Exact O(1) SQL count independent of deliverable count (1 vs 8)
        expect(sqlCounts[0]).toBe(sqlCounts[1]);
        expect(sqlCounts[1]!).toBeLessThanOrEqual(20);

        // Seed representative table volume (500 rows spread over time) + ANALYZE so planner uses real index scans (D4.7)
        await f.db`
          insert into allrice_audit_events
            (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata,occurred_at)
          select ${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},
            'artifact.native_delivery.reserve','storage_object',gen_random_uuid(),'allowed','brand_media_article_export',
            jsonb_build_object(
              'brandMediaExportRequestKey','brand-media:' || gen_random_uuid()::text,
              'brandMediaExportInputDigest','sha256:' || repeat('0',64),
              'brandMediaExportInstanceId',${actor.instanceId}::text
            ),
            clock_timestamp() - (g || ' minutes')::interval
          from generate_series(5,504) as g`;
        await f.db`
          insert into allrice_brand_content_requests
            (organization_id,workspace_id,owner_id,instance_id,request_id,authority,input_digest,response)
          select ${actor.context.organizationId},${actor.scope.workspaceId},${actor.context.actor.id},${actor.instanceId},
            'brand-media:' || gen_random_uuid()::text,'user','sha256:' || repeat('1',64),'{}'::jsonb
          from generate_series(1,500)`;
        await f.db`analyze allrice_audit_events, allrice_brand_content_requests, allrice_deliverable_versions, allrice_storage_objects, allrice_chat_sessions, allrice_workbench_artifacts, allrice_runs, allrice_run_events, allrice_d_entry_business_run_origins`;
        const planRows = await f.db<{ 'QUERY PLAN': string }[]>`
          explain (analyze, buffers)
          select dv.id,dv.object_id,dv.series_id,dv.session_id,dv.file_name,dv.format,
            o.media_type,o.size_bytes,o.checksum,
            t.execution_generation as generation,b.run_id is not null as account_attributed,
            r.execution_spec as native_prompt,e.payload as native_attempt,
            bcr.response as brand_media_export_record
          from allrice_deliverable_versions dv
          join allrice_storage_objects o on o.id=dv.object_id
            and o.organization_id=dv.organization_id
            and o.workspace_id=dv.workspace_id
            and o.owner_id=dv.owner_id
          join allrice_chat_sessions t on t.id=dv.session_id
            and t.organization_id=dv.organization_id
            and t.workspace_id=dv.workspace_id
            and t.owner_id=dv.owner_id
          left join allrice_workbench_artifacts a on a.version_id=dv.id
            and a.organization_id=dv.organization_id
            and a.workspace_id=dv.workspace_id
            and a.owner_id=dv.owner_id
          left join allrice_runs r on t.execution_generation='4.0' and r.id=a.run_id
            and r.organization_id=dv.organization_id and r.workspace_id=dv.workspace_id
            and r.owner_id=dv.owner_id and r.visibility='private'
          left join allrice_run_events e on e.run_id=r.id and e.organization_id=r.organization_id
            and e.workspace_id=r.workspace_id and e.id::text=a.provenance->>'stepId'
            and e.event_type='step.started'
          left join allrice_d_entry_business_run_origins b on b.run_id=r.id
          left join lateral (
            select bme.metadata->>'brandMediaExportRequestKey' as request_key,
              bme.metadata->>'brandMediaExportInputDigest' as input_digest
            from allrice_audit_events bme
            where t.execution_generation='4.0'
              and a.version_id is null
              and dv.version=1
              and o.category='exports'
              and o.immutable
              and bme.organization_id=dv.organization_id
              and bme.workspace_id=dv.workspace_id
              and bme.actor_id=dv.owner_id
              and bme.resource_type='storage_object'
              and bme.resource_id=o.id
              and bme.action='artifact.native_delivery.reserve'
              and bme.decision='allowed'
              and bme.reason='brand_media_article_export'
              and bme.occurred_at>=o.created_at - interval '1 minute'
              and bme.occurred_at<=o.created_at + interval '1 minute'
              and bme.metadata->>'brandMediaExportInstanceId'=coalesce(t.employee_instance_id,t.employee_assignment_id)::text
              and bme.metadata->>'brandMediaExportRequestKey' like 'brand-media:%'
            order by bme.occurred_at desc, bme.id desc limit 1
          ) bme on true
          left join lateral (
            select bcr.response
            from allrice_brand_content_requests bcr
            where bme.request_key is not null
              and bcr.organization_id=dv.organization_id
              and bcr.workspace_id=dv.workspace_id
              and bcr.owner_id=dv.owner_id
              and bcr.instance_id=coalesce(t.employee_instance_id,t.employee_assignment_id)
              and bcr.request_id=bme.request_key
              and bcr.input_digest=bme.input_digest
              and bcr.authority='user'
              and bcr.response ? 'receipt'
              and bcr.response ? 'frozenSources'
            limit 1
          ) bcr on true
          where dv.id = any(${exportedVersionIds}::uuid[])
            and dv.organization_id=${actor.context.organizationId}
            and dv.workspace_id=${actor.scope.workspaceId}
            and dv.owner_id=${actor.context.actor.id}
            and dv.platform_test_run_id is null
            and o.state='ready' and o.deleted_at is null
            and (o.retention_until is null or o.retention_until>clock_timestamp())
            and ${businessDeliverablePredicate(f.db)}
            and (
              (t.execution_generation='3.x' and exists(
                select 1 from allrice_employee_runs er where er.organization_id=dv.organization_id
                  and er.workspace_id=dv.workspace_id and er.owner_id=dv.owner_id
                  and er.session_id=dv.session_id and (a.run_id is null or a.run_id=er.run_id)
              ))
              or (t.execution_generation='4.0' and e.id is not null
                and a.kind='file' and a.request_id like 'dsh-delivery:%'
                and a.provenance->>'kind'='tool_result' and a.provenance->>'runId'=r.id::text
                and r.execution_spec->>'threadId'=t.id::text
                and r.execution_spec->>'personId'=t.owner_id::text
                and r.execution_spec->>'employeeInstanceId'=coalesce(t.employee_instance_id,t.employee_assignment_id)::text
                and ((b.run_id is null and t.d_entry_native_root is not null
                  and r.execution_spec->>'vmId'=t.d_entry_native_root#>>'{host,binding,vmId}'
                  and r.execution_spec->>'rootSessionId'=t.d_entry_native_root->>'nativeSessionId'
                  and (r.execution_spec->>'forkedFromNativeSessionId') is not distinct from (t.d_entry_native_root->>'forkedFromNativeSessionId'))
                  or ${accountRunRootScope(f.db, true)}
                )
              )
              or (t.execution_generation='4.0'
                and a.version_id is null
                and dv.version=1
                and o.category='exports'
                and o.immutable
                and not ${brandMediaAiObject(f.db, 'o')}
                and bcr.response is not null
              )
            )
          order by dv.id`;
        const plan = planRows.map((r) => r['QUERY PLAN']).join('\n');
        expect(plan).toContain('allrice_audit_tenant_time');
        expect(plan).toContain('allrice_brand_content_requests_pkey');
        expect(plan).toContain('request_id =');
        expect(plan).not.toContain('Seq Scan on allrice_audit_events');
        expect(plan).not.toContain(
          'Seq Scan on allrice_brand_content_requests',
        );
      } finally {
        spy.mockRestore();
      }
    }, 120000);

    it('P1-1 & P2-2: exports articles pinning bound .png/.zip references, enforces quote-original & cross-user isolation, recovers lost-ack publishReference, and handles concurrent capture replays', async () => {
      const spy = vi.spyOn(dbClient, 'getDatabase').mockReturnValue(f.db);
      try {
        const actor = await setupActor();
        const outsider = await setupActor();
        const storage = runtimeFixtureStorage(f.db)!;

        // Upload a .png and a .zip and capture them as bound workbench references
        const uploadedPng = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'bound-ref.png',
            mediaType: 'image/png',
            contentBase64: pngBytes.toString('base64'),
          },
          storage,
        );
        const zipBytes = await createFileArchive([
          { path: 'brief/spec.txt', bytes: Buffer.from('归档规范') },
        ]);
        const uploadedZip = await uploadWorkbenchFile(
          actor.context,
          {
            workspaceId: actor.scope.workspaceId,
            requestId: randomUUID(),
            fileName: 'bound-ref.zip',
            mediaType: 'application/zip',
            contentBase64: Buffer.from(zipBytes).toString('base64'),
          },
          storage,
        );

        // Concurrent/replayed captureWorkbenchFileReference with the same requestId converges cleanly to ready
        const captureReqId = randomUUID();
        const [capA, capB] = await Promise.all([
          captureWorkbenchFileReference(
            actor.context,
            actor.scope.workspaceId,
            uploadedPng.objectId,
            captureReqId,
            storage,
          ),
          captureWorkbenchFileReference(
            actor.context,
            actor.scope.workspaceId,
            uploadedPng.objectId,
            captureReqId,
            storage,
          ),
        ]);
        expect(capA.revisionId).toBe(capB.revisionId);
        expect(capA).toMatchObject({
          processing: 'ready',
          canReference: true,
          readCapabilities: { text: false, image: true, archive: false },
        });
        expect(capB).toMatchObject({
          processing: 'ready',
          canReference: true,
          readCapabilities: { text: false, image: true, archive: false },
        });
        const capturedZip = await captureWorkbenchFileReference(
          actor.context,
          actor.scope.workspaceId,
          uploadedZip.objectId,
          randomUUID(),
          storage,
        );
        expect(capturedZip).toMatchObject({
          processing: 'ready',
          canReference: true,
          readCapabilities: { text: false, image: false, archive: true },
        });
        expect(await claimReferenceProcessing(true)).toBeNull();

        // Bound non-publication .png/.zip MUST be rejected by publication-only 'quote-original' gate
        await expect(
          readReferenceSelection(
            actor.context,
            capA.revisionId,
            f.db,
            false,
            undefined,
            'quote-original',
          ),
        ).rejects.toBeInstanceOf(ReferenceRuntimeError);
        await expect(
          readReferenceSelection(
            actor.context,
            capturedZip.revisionId,
            f.db,
            false,
            undefined,
            'quote-original',
          ),
        ).rejects.toBeInstanceOf(ReferenceRuntimeError);

        // Same-tenant colleague and cross-tenant outsider cannot read owner's bound .png/.zip
        const colleagueId = randomUUID();
        await f.db`insert into allrice_users(id,email,display_name,password_hash,status)
          values(${colleagueId},${`colleague-b2-${colleagueId}@test.local`},'Colleague B2','hash','active')`;
        await f.db`insert into allrice_memberships(id,user_id,organization_id,workspace_id,role,active)
          values(${randomUUID()},${colleagueId},${actor.context.organizationId},${actor.scope.workspaceId},'member',true)`;
        const colleagueLogin = await createSession(colleagueId);
        const colleagueCtx = (await authenticateSession(colleagueLogin.token, {
          organizationId: actor.context.organizationId,
          workspaceId: actor.scope.workspaceId,
        }))!;
        for (const unauthorized of [colleagueCtx, outsider.context]) {
          await expect(
            prepareReferenceImage(
              unauthorized,
              referenceReadPin(capA),
              imageExecution('workspace.reference.read_image', 'image/png'),
              new AbortController().signal,
            ),
          ).rejects.toThrow();
          await expect(
            prepareReferenceArchive(
              unauthorized,
              'workspace.reference.archive_list',
              referenceReadPin(capturedZip),
              imageExecution('workspace.reference.archive_list'),
              new AbortController().signal,
              async () => {},
            ),
          ).rejects.toThrow();
        }

        // P1-1: Bind policy to the captured sources and pin BOTH bound .png and .zip to a BrandMedia article
        await f.db`update allrice_workbench_file_policies
          set reference_enabled=true, reference_source_id=${capA.sourceId}, revision=revision+1
          where object_id=${uploadedPng.objectId}`;
        await f.db`update allrice_workbench_file_policies
          set reference_enabled=true, reference_source_id=${capturedZip.sourceId}, revision=revision+1
          where object_id=${uploadedZip.objectId}`;
        const { articleId } = await createScheduledArticle(
          actor,
          '绑定图片归档参考稿',
        );
        const aiBody = await seedAiDelivery(
          actor,
          'text',
          Buffer.from('带绑定图片与归档参考的正文', 'utf8'),
          { body: null, references: [] },
        );
        const coverOpId = randomUUID();
        const aiCover = await seedAiDelivery(
          actor,
          'png',
          pngBytes,
          { body: aiBody, references: [] },
          { operationId: coverOpId, articleId },
        );
        await f.db`update allrice_brand_media_articles
          set body_file=${f.db.json(aiBody)},
            images=${f.db.json([{ source: 'generated', operationId: coverOpId, file: aiCover }])},
            revision=revision+1
          where id=${articleId}`;
        await commandBrandMediaUser(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 2,
            requestId: randomUUID(),
            operation: 'article.references',
            references: [
              {
                origin: 'reference',
                sourceId: capA.sourceId,
                revisionId: capA.revisionId,
              },
              {
                origin: 'reference',
                sourceId: capturedZip.sourceId,
                revisionId: capturedZip.revisionId,
              },
            ],
          },
          f.db,
          actor.access,
        );
        await applyPublication(articleId, 3, { action: 'schedule', schedule });

        const exportReqId = randomUUID();
        const exported = await exportBrandMediaArticle(
          actor.context,
          {
            ...actor.scope,
            articleId,
            expectedRevision: 4,
            requestId: exportReqId,
          },
          storage,
          actor.access,
          f.db,
        );
        expect(exported.replayed).toBe(false);
        expect(exported.images).toHaveLength(1);

        // Expiring the bound .png origin fails closed on BOTH replay and fresh export!
        await f.db`update allrice_storage_objects
          set retention_until=created_at + interval '1 microsecond'
          where id=${uploadedPng.objectId}`;
        for (const reqId of [exportReqId, randomUUID()]) {
          await expect(
            exportBrandMediaArticle(
              actor.context,
              {
                ...actor.scope,
                articleId,
                expectedRevision: 4,
                requestId: reqId,
              },
              storage,
              actor.access,
              f.db,
            ),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof BrandMediaError &&
              err.code === 'source_unavailable',
          );
        }

        // P2-2: Lost-ack recovery on publishReference for a BrandMedia exported .png
        // storage.put succeeds then throws; original expires; replay still finishes & marks processing='ready'
        const exportedPng = exported.images[0]!;
        const pubReqId = randomUUID();
        const origPut = storage.put.bind(storage);
        let lostAckTriggered = false;
        const flakyStorage = {
          get: storage.get.bind(storage),
          delete: storage.delete.bind(storage),
          exists: storage.exists.bind(storage),
          put: async (
            object: Parameters<typeof storage.put>[0],
            content: Parameters<typeof storage.put>[1],
          ) => {
            await origPut(object, content);
            if (!lostAckTriggered) {
              lostAckTriggered = true;
              throw new Error('simulated lost put acknowledgement');
            }
          },
        };
        await expect(
          publishReference(
            actor.context,
            {
              origin: 'file',
              workspaceId: actor.scope.workspaceId,
              objectId: exportedPng.objectId,
              requestId: pubReqId,
              purpose: '丢回执恢复验证图',
              audience: { scope: 'company', departmentIds: [] },
            },
            flakyStorage,
          ),
        ).rejects.toThrow('simulated lost put acknowledgement');
        await f.db`update allrice_storage_objects
          set retention_until=created_at + interval '1 microsecond'
          where id=${exportedPng.objectId}`;
        const recovered = await publishReference(
          actor.context,
          {
            origin: 'file',
            workspaceId: actor.scope.workspaceId,
            objectId: exportedPng.objectId,
            requestId: pubReqId,
            purpose: '丢回执恢复验证图',
            audience: { scope: 'company', departmentIds: [] },
          },
          storage,
        );
        const [recoveredListed] = await listReferencePublications(
          actor.context,
          actor.scope.workspaceId,
          recovered.sourceId,
        );
        expect(recoveredListed).toMatchObject({
          processing: 'ready',
          fullTextReady: false,
          canReference: true,
          readCapabilities: { text: false, image: true, archive: false },
        });
        expect(await claimReferenceProcessing(true)).toBeNull();
      } finally {
        spy.mockRestore();
      }
    }, 120000);
  },
);
