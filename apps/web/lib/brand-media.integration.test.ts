/** Actual HTTP handlers, login/session/membership checks and PostgreSQL in a
 * migrated random schema. Only Next's cookie transport is substituted. No
 * model, Worker loop, Dev account or external publication is involved. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  BrandMediaReadResultSchema,
  BrandMediaWorkspaceMutationResultSchema,
  BrandMediaWorkspaceReadResultSchema,
  EmployeeDefinitionSchema,
  allRiceToolManifest,
  brandMediaModule,
  brandMediaConversationSelector,
  brandMediaRelease,
  brandMediaSkillId,
  brandMediaModuleV010,
  brandMediaModuleV020,
  brandMediaTools,
  brandMediaUsage,
  cloudProjectCapabilityId,
  EmployeeExecutionSnapshotSchema,
  EmployeeExecutionSnapshotV1Schema,
  BrandMediaCandidatesResultSchema,
  BrandMediaArticleResultSchema,
  type StoragePort,
  type RunSnapshot,
  makeObjectKey,
  type BrandMediaArticle,
  type BrandMediaMutationResult,
  type BrandMediaReadResult,
  type BrandMediaTopic,
  type BrandMediaWorkspaceBootstrapResult,
} from '@allrice/contracts';
import * as client from '../../../packages/database/src/core/client.ts';
import * as buildIdentity from '../../../packages/database/src/service-build-identity.ts';
import { readApplicationBuiltinModules } from '../../../packages/database/src/builtin-modules.ts';
import { requireDEntryNativeIdentity } from '../../../packages/database/src/d-entry.ts';
import { closeDEntryAuthorityFeeds } from '../../../packages/database/src/d-entry-authority.ts';
import { sweepDEntryNativeDeliveryReservations } from '../../../packages/database/src/d-entry-native-delivery.ts';
import { mutateBrandContent } from '../../../packages/database/src/brand-content/service.ts';
import { readDEntryReleasePolicy } from '../../../packages/database/src/d-entry-release-policy.ts';
import { seedLegacy3xRolloutPolicy } from '../../../packages/database/src/d-entry-release-policy.fixture.ts';
import {
  createStorageMetadata,
  markStorageReady,
  abandonStorageMetadata,
  DataAccessError,
} from '../../../packages/database/src/data.ts';
import { createReadPathProbe } from '../../../packages/database/src/read-path-probe.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
  runtimeTaskFixture,
} from '../../../packages/database/src/runtime.fixture.ts';
import {
  authenticateSession,
  createSession,
} from '../../../packages/database/src/identity.ts';
import {
  createEmployeeInstance,
  ensureGeneralEmployeeInstance,
  getEmployeeInstance,
} from '../../../packages/database/src/employees/employee-instances.ts';
import { isBaseRiceInstance } from '../../../packages/database/src/employees/employee-instance-policy.ts';
import { createEmployeeAdministrationFixture } from '../../../packages/database/src/employee-administration.fixture.ts';
import { approveSyntheticCurrentEmployeeExecution } from '../../../packages/database/src/current-execution.fixture.ts';
import {
  savePlatformEmployeeDraft,
  assignPublishedPlatformEmployeeToWorkspace,
} from '../../../packages/database/src/employees/platform-employees.ts';
import {
  createChatSession,
  sendChatMessage,
  getEmployeeWorkspace,
} from '../../../packages/database/src/workspace/service.ts';
import {
  EmployeeModuleError,
  requireEmployeeModuleBinding,
} from '../../../packages/database/src/employees/employee-module-bindings.ts';
import { employeeManifestChecksum } from '../../../packages/database/src/employees/employee-config.ts';
import {
  assertEmployeeContentContext,
  prepareEmployeeContentContext,
  readBrandMediaConversationHistory,
  EmployeeRuntimeContentError,
} from '../../../packages/database/src/employees/employee-runtime-content.ts';
import { acquireConversationRuntime } from '../../../packages/database/src/conversation/conversation-runtime.ts';
import { updateQueuedMessage } from '../../../packages/database/src/conversation/queued-messages.ts';
import { resolveEmployeeExecution } from '../../../packages/database/src/employees/employeehub.ts';
import { updateUserPreferences } from '../../../packages/database/src/user-preferences.ts';
import {
  publishReference,
  changeReferencePublication,
} from '../../../packages/database/src/reference-library.ts';
import {
  claimReferenceProcessing,
  finishReferenceProcessing,
} from '../../../packages/database/src/reference-processing.ts';
import {
  commandBrandMediaUser,
  readBrandMedia,
  readBrandMediaRuns,
  publishDEntryBrandMediaBootstrap,
  publishDEntryBrandMediaLoginReceipt,
  assertDEntryBrandMediaCutoverAdmission,
  freezeBrandMediaModule,
  assertFrozenBrandMediaModule,
  readAccountBrandMediaGrant,
  authorizeAccountBrandMediaHistory,
} from '../../../packages/database/src/brand-media/server-wiring.ts';
import { applyBrandMediaUserCommand } from '../../../packages/database/src/brand-media/repository.ts';
import { assertDEntryCutoverOpen } from '../../../packages/database/src/d-entry-account-cutover.ts';
import { employeeChatUuid } from '../../../packages/database/src/employees/employee-chat-authority.ts';
import {
  startClaimedJob,
  cancelRun,
  getRun,
  maintainQueue,
  completeJob,
  failJob,
} from '../../../packages/database/src/execution/queue.ts';
import * as runtimeQueue from '../../../packages/database/src/execution/queue.ts';
import { readFrozenSkillResource } from '../../../packages/database/src/skill-bundles.ts';
import * as runtimeStorage from './storage/runtime';
import * as uploadHttp from '../app/api/v1/workbench/files/route';
import * as imagePreviewHttp from '../app/api/v1/workbench/files/[id]/preview/route';
import * as imageDownloadHttp from '../app/api/v1/workbench/files/[id]/download/route';
import * as workbenchFileHttp from '../app/api/v1/workbench/files/[id]/route';
import * as catalog from '../app/api/v1/employee-instances/[id]/modules/route';
import * as business from '../app/api/v1/employee-instances/[id]/brand-media/route';
import { POST as accountControl } from '../app/api/v1/d-entry/account/[operation]/route';
import * as nativeBusiness from '../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/route';
import * as nativeContext from '../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/context/route';
import * as nativeEvents from '../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/events/route';
import * as nativeExport from '../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/export/route';
import * as nativeUpload from '../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/files/route';
import { readWorkbenchDeliverables } from '../../../packages/database/src/workbench-files.ts';
import * as sessionListHttp from '../app/api/v1/sessions/route';

const jpeg =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAgAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAgACAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A/Neiiiv1A/Oz/9k=';
const browser = vi.hoisted(() => ({ token: '' }));
const imageProvider = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock('../../worker/src/codex-image-broker.ts', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestCodexImage: imageProvider.generate,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (key: string) =>
      key === 'allrice_session' && browser.token
        ? { value: browser.token }
        : undefined,
  }),
}));
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
type Fixture = Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
type Actor = Awaited<ReturnType<typeof actor>>;
let f: Fixture;

async function actor() {
  const base = await runtimeTaskFixture(f.db),
    currentVersionId = randomUUID();
  const [assignment] = await f.db<
    { id: string; employee_version_id: string; manifest: unknown }[]
  >`
    select a.id,a.employee_version_id,v.manifest from allrice_employee_assignments a
    join allrice_employee_versions v on v.id=a.employee_version_id where a.user_id=${base.context.actor.id}`;
  const manifest = EmployeeDefinitionSchema.parse(assignment!.manifest);
  // Preserve the historical fixture publication. A separate valid publication
  // supports the real frozen configuration resolver in the installation test.
  await f.db`insert into allrice_employee_versions
    (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
    select ${currentVersionId},organization_id,workspace_id,employee_id,version+1,name,model,system_prompt,capabilities,
      ${employeeManifestChecksum(manifest)},manifest,provider_snapshot
    from allrice_employee_versions where id=${assignment!.employee_version_id}`;
  await f.db`update allrice_employee_assignments set employee_version_id=${currentVersionId} where id=${assignment!.id}`;
  await ensureGeneralEmployeeInstance(f.db, assignment!.id);
  const login = await createSession(base.context.actor.id);
  const context = (await authenticateSession(login.token, {
    organizationId: base.context.organizationId,
    workspaceId: base.context.workspaceId!,
  }))!;
  if (!context) throw Error('Fixture requires a real login');
  const um = randomUUID(),
    am = randomUUID();
  await f.db`insert into allrice_messages(id,organization_id,workspace_id,owner_id,session_id,role,content,status)
    values(${um},${context.organizationId},${context.workspaceId!},${context.actor.id},${base.task.chatSessionId},'user','{"text":"给这条选题开始写","citations":[]}','completed'),
      (${am},${context.organizationId},${context.workspaceId!},${context.actor.id},${base.task.chatSessionId},'assistant','{"text":"合成候选","citations":[]}','completed')`;
  await f.db`insert into allrice_employee_runs
    (run_id,organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,session_id,user_message_id,assistant_message_id,provider_snapshot,prompt_snapshot)
    values(${base.task.runId},${context.organizationId},${context.workspaceId!},${context.actor.id},${assignment!.id},
      ${currentVersionId},${base.task.chatSessionId},${um},${am},${f.db.json(manifest.provider)},
      ${f.db.json({ systemPrompt: 'Synthetic frozen prompt', conversation: [], memories: [], userRequest: '合成候选' })})`;
  return {
    base,
    context,
    token: login.token,
    assignmentId: assignment!.id,
    scope: { workspaceId: context.workspaceId!, instanceId: assignment!.id },
    manifest,
    currentVersionId,
  };
}
function request(
  a: Actor,
  path: 'modules' | 'brand-media',
  input?: unknown,
  query = '',
  target = a.scope.instanceId,
) {
  browser.token = a.token;
  return new Request(
    `https://example.test/api/v1/employee-instances/${target}/${path}${query}`,
    {
      method: input === undefined ? 'GET' : 'POST',
      headers: {
        host: 'example.test',
        origin: 'https://example.test',
        'Content-Type': 'application/json',
        'x-allrice-organization-id': a.context.organizationId,
        'x-allrice-workspace-id': a.scope.workspaceId,
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    },
  );
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });
function installInput(a: Actor, requestId = randomUUID()) {
  return { ...a.scope, release: brandMediaRelease, requestId };
}
async function install(a: Actor, input = installInput(a)) {
  const response = await catalog.POST(
    request(a, 'modules', input),
    params(a.scope.instanceId),
  );
  expect(response.status).toBe(200);
  return response.json();
}
async function command(a: Actor, input: object, expectedStatus = 200) {
  const response = await business.POST(
    request(a, 'brand-media', {
      ...a.scope,
      requestId: randomUUID(),
      ...input,
    }),
    params(a.scope.instanceId),
  );
  expect(response.status).toBe(expectedStatus);
  return response.json() as Promise<{
    result: BrandMediaMutationResult;
    replayed: boolean;
  }>;
}
async function read(
  a: Actor,
  query: Record<string, string>,
  expectedStatus = 200,
): Promise<BrandMediaReadResult> {
  const response = await business.GET(
    request(a, 'brand-media', undefined, '?' + new URLSearchParams(query)),
    params(a.scope.instanceId),
  );
  expect(response.status).toBe(expectedStatus);
  const body = await response.json();
  return expectedStatus === 200 ? BrandMediaReadResultSchema.parse(body) : body;
}
const topicInput = (a: Actor) => ({
  operation: 'topic.add',
  requestId: randomUUID(),
  candidate: { title: '冬季新品', summary: '面向老客户的新品故事' },
  direction: '引用已选择的资料，说明产品规格',
  references: [] as BrandMediaTopic['references'],
  sourceRunId: a.base.task.runId,
});
async function topic(a: Actor, patch: object = {}) {
  const response = await command(a, { ...topicInput(a), ...patch });
  if (response.result.kind !== 'topic') throw Error('Expected topic');
  return response.result.topic;
}
async function draft(a: Actor, references: BrandMediaTopic['references'] = []) {
  const selected = await topic(a, { references });
  const response = await command(a, {
    operation: 'article.start',
    topicId: selected.id,
    expectedRevision: selected.revision,
    requirements: '写一篇纯文本草稿',
    references,
  });
  if (response.result.kind !== 'article') throw Error('Expected draft');
  return response.result.article;
}
async function articleRead(a: Actor, id: string) {
  const result = await read(a, { view: 'article', articleId: id });
  if (result.view !== 'article') throw Error('Expected article');
  return result.article;
}
async function publication(
  a: Actor,
  article: BrandMediaArticle,
  change: object,
) {
  const response = await command(a, {
    operation: 'article.publication',
    articleId: article.id,
    expectedRevision: article.revision,
    change,
  });
  if (response.result.kind !== 'article') throw Error('Expected article');
  return response.result.article;
}
async function file(a: Actor) {
  const artifact = await a.base.artifact(
    a.base.task.runId,
    '合成正文与不可变文件',
  );
  const [version] = await f.db<
    { object_id: string }[]
  >`select object_id from allrice_deliverable_versions where id=${artifact.artifactId}`;
  return {
    objectId: version!.object_id,
    versionId: artifact.artifactId,
    checksum: artifact.digest,
  };
}
async function pictureFile(a: Actor) {
  const imageId = randomUUID(),
    versionId = randomUUID();
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    'base64',
  );
  const checksum = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const key = makeObjectKey({
    organizationId: a.context.organizationId,
    workspaceId: a.scope.workspaceId,
    ownerId: a.context.actor.id,
    category: 'artifacts',
    objectId: imageId,
  });
  const imageFile = { objectId: imageId, versionId, checksum };
  await runtimeFixtureStorage(f.db)!.put(
    {
      id: imageId,
      organizationId: a.context.organizationId,
      workspaceId: a.scope.workspaceId,
      ownerId: a.context.actor.id,
      key,
      checksum,
      mediaType: 'image/png',
      sizeBytes: bytes.length,
      immutable: true,
      deletedAt: null,
      retentionUntil: null,
    },
    new Blob([bytes]).stream(),
  );
  // The file authority uses the real immutable delivery/session records.
  // No image operation or provider is invoked by this synthetic fixture.
  await f.db`insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,state,immutable)
  values(${imageId},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${key},'artifacts','image/png',${bytes.length},${checksum},'ready',true)`;
  await f.db`insert into allrice_deliverable_versions(id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
  values(${versionId},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${imageId},${randomUUID()},1,${a.base.task.chatSessionId},'合成封面.png','png')`;
  await f.db`insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,request_id,request_digest)
  values(${versionId},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${a.base.task.runId},'file',
    ${f.db.json({ kind: 'tool_result', runId: a.base.task.runId, operationId: null, stepId: null })},${randomUUID()},${imageFile.checksum})`;
  return imageFile;
}
async function reference(a: Actor) {
  const text = '合成产品规格：A5，48张。';
  const saved = await publishReference(
    a.context,
    {
      workspaceId: a.scope.workspaceId,
      requestId: randomUUID(),
      origin: 'upload',
      fileName: '规格.txt',
      mediaType: 'text/plain',
      contentBase64: Buffer.from(text).toString('base64'),
      audience: { scope: 'personal', departmentIds: [] },
    },
    runtimeFixtureStorage(f.db)!,
  );
  const claim = await claimReferenceProcessing();
  expect(claim?.revisionId).toBe(saved.revisionId);
  await finishReferenceProcessing(
    claim!,
    [{ content: text, start: 0, end: text.length }],
    {
      text,
      kind: 'text',
      warnings: [],
      units: [{ label: '正文', start: 0, end: text.length }],
    },
  );
  return {
    origin: 'reference' as const,
    sourceId: saved.sourceId,
    revisionId: saved.revisionId,
  };
}
async function filePolicyCase(kind: 'pin' | 'body' | 'image' | 'replay') {
  const a = await actor(),
    b = await actor();
  await install(a);
  const pinned = kind === 'image' ? await pictureFile(a) : await file(a);
  await f.db`insert into allrice_workbench_file_policies
    (object_id,organization_id,workspace_id,owner_id,file_name,scope)
    values(${pinned.objectId},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},'当前文件权限','personal')`;
  let input: object;
  if (kind === 'pin')
    input = {
      ...topicInput(a),
      references: [{ origin: 'file', file: pinned }],
    };
  else {
    const article = await draft(a);
    if (kind === 'image')
      input = {
        operation: 'article.image.add',
        requestId: randomUUID(),
        articleId: article.id,
        expectedRevision: article.revision,
        image: { file: pinned, source: 'uploaded' },
      };
    else {
      await f.db`update allrice_brand_media_articles set body_file=${f.db.json(pinned)},revision=revision+1
        where id=${article.id} and revision=${article.revision}`;
      input = {
        operation: 'article.publication',
        requestId: randomUUID(),
        articleId: article.id,
        expectedRevision: article.revision + 1,
        change: { action: 'schedule', schedule },
      };
      // No file in this input: replay must validate the retained response body.
      if (kind === 'replay') await command(a, input);
    }
  }
  return { a, b, pinned, input };
}
async function expectBlocked(waiter: number, blocker: number) {
  await expect
    .poll(async () => {
      const [row] =
        await f.db`select ${blocker}::int=any(pg_blocking_pids(${waiter}::int)) blocked`;
      return row!.blocked;
    })
    .toBe(true);
}
async function businessState(a: Actor) {
  return Promise.all([
    f.db`select * from allrice_brand_media_topics where instance_id=${a.scope.instanceId} order by id`,
    f.db`select * from allrice_brand_media_articles where instance_id=${a.scope.instanceId} order by id`,
    f.db`select * from allrice_brand_content_requests where instance_id=${a.scope.instanceId} order by request_id`,
  ]);
}
const schedule = {
  plannedAt: '2026-11-24T20:00:00+08:00',
  timezone: 'Asia/Shanghai',
};

suite(
  'MET-224 P2 human module and business API, real session and persistence',
  () => {
    beforeAll(async () => {
      approveSyntheticCurrentEmployeeExecution();
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
      vi.stubEnv('ALLRICE_WORKBENCH_ENABLED', '1');
      f = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(f.db);
      vi.spyOn(runtimeStorage, 'getStorageAdapter').mockReturnValue(
        runtimeFixtureStorage(f.db),
      );
      await seedLegacy3xRolloutPolicy(f.db);
    }, 120000);
    beforeEach(async () => {
      await seedLegacy3xRolloutPolicy(f.db);
    });
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      browser.token = '';
      await f?.close();
    }, 30000);

    it('creates ordinary compose-smoke sessions for both a member and its platform administrator', async () => {
      const member = await actor();
      const admin = await actor();
      const email = 'phase0-smoke@example.com';
      const platformEmails = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
      await f.db`update allrice_users set email=${email} where id=${admin.context.actor.id}`;
      await f.db`update allrice_memberships set workspace_id=null,role='member'
        where user_id in (${member.context.actor.id},${admin.context.actor.id})`;
      process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = email;
      try {
        for (const a of [member, admin]) {
          expect(
            await f.db`select 1 from allrice_employee_module_bindings
              where instance_id=${a.scope.instanceId} and module_id=${brandMediaRelease.moduleId}`,
          ).toHaveLength(0);
          browser.token = a.token;
          const origin = 'http://127.0.0.1:18080';
          const response = await sessionListHttp.POST(
            new Request(origin + '/api/v1/sessions', {
              method: 'POST',
              headers: {
                host: new URL(origin).host,
                origin,
                'content-type': 'application/json',
                'x-allrice-organization-id': a.context.organizationId,
                'x-allrice-workspace-id': a.scope.workspaceId,
              },
              body: JSON.stringify({
                workspaceId: a.scope.workspaceId,
                title: 'Persistent smoke session',
              }),
            }),
          );
          const payload = await response.json();
          expect(response.status, JSON.stringify(payload)).toBe(201);
          expect(payload.session).toMatchObject({
            organizationId: a.context.organizationId,
            workspaceId: a.scope.workspaceId,
            ownerId: a.context.actor.id,
          });
        }
      } finally {
        if (platformEmails === undefined)
          delete process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
        else process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = platformEmails;
      }
    });

    it('reads application builtins with real Cookie/current scope, without adding bindings or admitting a default-off execution', async () => {
      const a = await actor();
      const before = await f.db`select
        (select count(*)::int from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}) bindings,
        (select count(*)::int from allrice_employee_runs) runs,
        (select count(*)::int from allrice_chat_sessions) threads`;
      const policy = await readApplicationBuiltinModules('web');
      const response = await catalog.GET(
        request(
          a,
          'modules',
          undefined,
          '?enabled=false&sourceSha=browser-claim',
        ),
        params(a.scope.instanceId),
      );
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.modules[0]).toMatchObject({
        binding: null,
        available: true,
        enabled: false,
      });
      expect(result.applicationModules).toEqual(policy);
      expect(result.applicationModules.builtinModules).toEqual({
        deliverables: true,
        'enterprise-materials': true,
        'employee-memory': true,
        capabilities: true,
      });
      expect(result.applicationModules.applicationBuild?.sourceSha).not.toBe(
        'browser-claim',
      );
      expect((await readDEntryReleasePolicy()).defaultGeneration).toBe('3.x');
      await expect(
        requireDEntryNativeIdentity(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(
        await f.db`select
        (select count(*)::int from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}) bindings,
        (select count(*)::int from allrice_employee_runs) runs,
        (select count(*)::int from allrice_chat_sessions) threads`,
      ).toEqual(before);
    });

    it('keeps BrandMedia writes idempotent and ends the live grant when its PG binding is revoked', async () => {
      const a = await actor();
      const { binding } = await install(a);
      const article = await draft(a);
      const brand = await mutateBrandContent(a.context, {
        ...a.scope,
        operation: 'context.save',
        requestId: randomUUID(),
        expectedRevision: 0,
        name: '纸间小岛',
        content: {
          audience: '手账用户',
          tone: '亲切',
          requirements: '以实际商品为准',
          facts: [{ id: 'source', text: '用户已确认品牌名称' }],
        },
      });
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          {
            organizationId: a.context.organizationId,
            personId: a.context.actor.id,
          },
        ],
      };
      await f.db`insert into allrice_settings(scope_type,key,value) values('system','d_entry_rollout_policy',${f.db.json(policy)})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      browser.token = a.token;
      const legacySession = await sessionListHttp.POST(
        new Request('https://example.test/api/v1/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspaceId: a.scope.workspaceId }),
        }),
      );
      expect(legacySession.status).toBe(403);
      const selection = {
        workspaceId: a.scope.workspaceId,
        employeeInstanceId: a.scope.instanceId,
      };
      const thread = await createChatSession(a.context, selection, {
        executionGeneration: '4.0',
      });
      const identity = await requireDEntryNativeIdentity(a.context, {
        ...selection,
        threadId: thread.id,
      });
      const route = {
        params: Promise.resolve({
          panelEmployeeInstanceId: selection.employeeInstanceId,
        }),
      };
      function nativeRequest(
        path = '',
        input?: object,
        signal?: AbortSignal,
        login: { token: string; expected?: string } = {
          token: a.token,
          expected: a.context.sessionId,
        },
      ) {
        browser.token = login.token;
        const query = new URLSearchParams({
          workspaceId: selection.workspaceId,
          threadId: thread.id,
        });
        return new Request(
          `https://example.test/api/v1/d-entry/panels/${selection.employeeInstanceId}/brand-media/workspace${path}?${query}`,
          {
            headers: {
              origin: 'https://example.test',
              'content-type': 'application/json',
              'x-allrice-organization-id': a.context.organizationId,
              'x-allrice-workspace-id': selection.workspaceId,
              'x-allrice-expected-viewer-id': a.context.actor.id,
              ...(login.expected && {
                'x-allrice-expected-session-id': login.expected,
              }),
              'x-allrice-module-binding-revision': String(binding.revision),
              'x-allrice-employee-revision': String(identity.employeeRevision),
              'x-allrice-employee-version-id': identity.employeeVersionId,
            },
            method: input ? 'POST' : 'GET',
            body: input && JSON.stringify(input),
            signal,
          },
        );
      }
      const workspace = await nativeContext.GET(
        nativeRequest('/context'),
        route,
      );
      expect(workspace.status).toBe(200);
      expect(await workspace.json()).toEqual({
        brands: [{ id: brand.result.brandId, name: '纸间小岛' }],
        publicationPlatforms: ['wechat', 'xiaohongshu'],
        truncated: false,
      });
      const readTopics = () => {
        const request = nativeRequest();
        const url = new URL(request.url);
        url.searchParams.set('view', 'topics');
        return nativeBusiness.GET(
          new Request(url, { headers: request.headers }),
          route,
        );
      };
      const platformEmail = `platform-${randomUUID()}@example.test`;
      const platformSetting = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
      const [viewer] =
        await f.db`select email from allrice_users where id=${a.context.actor.id}`;
      const access = {
        identity,
        bindingRevision: binding.revision,
        signal: new AbortController().signal,
      };
      const platformFeed = new AbortController();
      const platformDeadline = AbortSignal.timeout(4_000);
      const platformDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = process.env.ALLRICE_TEST_DATABASE_URL!;
      try {
        const events = await nativeEvents.GET(
          nativeRequest(
            '/events',
            undefined,
            AbortSignal.any([platformFeed.signal, platformDeadline]),
          ),
          route,
        );
        expect(events.status).toBe(200);
        const reader = events.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'event: ready',
        );
        process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = platformEmail;
        await f.db`update allrice_users set email=${platformEmail} where id=${a.context.actor.id}`;
        expect(await reader.read()).toEqual({ done: true, value: undefined });
        expect(platformDeadline.aborted).toBe(false);
        await expect(
          readBrandMedia(
            a.context,
            { ...a.scope, view: 'topics' },
            undefined,
            access,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await expect(
          commandBrandMediaUser(
            a.context,
            { ...a.scope, ...topicInput(a) },
            undefined,
            access,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
      } finally {
        platformFeed.abort();
        await closeDEntryAuthorityFeeds();
        if (platformDatabaseUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = platformDatabaseUrl;
        await f.db`update allrice_users set email=${viewer!.email} where id=${a.context.actor.id}`;
        if (platformSetting === undefined)
          delete process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
        else process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = platformSetting;
      }
      const staleGeneration = await business.POST(
        request(a, 'brand-media', {
          ...a.scope,
          operation: 'candidates',
          requestId: randomUUID(),
          direction: '合成品牌测试',
          references: [],
        }),
        params(a.scope.instanceId),
      );
      expect(staleGeneration.status).toBe(403);
      expect(
        await f.db`select id from allrice_chat_sessions
        where owner_id=${a.context.actor.id} and title='品牌自媒体'`,
      ).toHaveLength(0);
      const manual = {
        requestId: randomUUID(),
        operation: 'topic.add',
        candidate: { title: '手填选题', summary: '用实际场景讲清选题角度。' },
        sourceRunId: null,
        publicationPlatform: 'xiaohongshu',
      };
      const saveManual = (input = manual) =>
        nativeBusiness.POST(nativeRequest('', input), route);
      await expect(
        commandBrandMediaUser(a.context, { ...a.scope, ...manual }),
      ).rejects.toMatchObject({ name: 'ZodError' });
      const otherLogin = await createSession(a.context.actor.id);
      for (const expected of [a.context.sessionId, undefined]) {
        const staleSave = await nativeBusiness.POST(
          nativeRequest('', manual, undefined, {
            token: otherLogin.token,
            expected,
          }),
          route,
        );
        expect(staleSave.status).toBe(403);
      }
      expect(
        await f.db`select id from allrice_brand_media_topics
        where instance_id=${a.scope.instanceId} and source_run_id is null`,
      ).toHaveLength(0);
      const beforeManualRuns =
        await f.db`select count(*)::int as count from allrice_runs`;
      const manualResponse = await saveManual();
      expect(manualResponse.status).toBe(200);
      const manualReceipt = await manualResponse.json();
      expect(manualReceipt).toMatchObject({
        replayed: false,
        result: {
          kind: 'topic',
          topic: {
            candidate: manual.candidate,
            sourceRunId: null,
            publicationPlatform: 'xiaohongshu',
          },
        },
      });
      expect(await (await saveManual()).json()).toEqual({
        ...manualReceipt,
        replayed: true,
      });
      expect(
        (await saveManual({ ...manual, publicationPlatform: 'wechat' })).status,
      ).toBe(409);
      expect(
        await f.db`select count(*)::int as count from allrice_runs`,
      ).toEqual(beforeManualRuns);
      const manualTopic = manualReceipt.result.topic;
      expect(
        await f.db`select source_run_id,publication_platform from allrice_brand_media_topics where id=${manualTopic.id}`,
      ).toEqual([{ source_run_id: null, publication_platform: 'xiaohongshu' }]);
      const manualList = await readTopics();
      expect(manualList.status).toBe(200);
      expect(
        BrandMediaWorkspaceReadResultSchema.parse(await manualList.json()),
      ).toMatchObject({ view: 'topics', items: [manualTopic] });
      expect(
        await f.db`select decision,reason from allrice_audit_events
        where resource_id=${a.scope.instanceId} and action='brand.media.topic.add'
          and metadata->>'requestId'=${manual.requestId}`,
      ).toEqual([{ decision: 'recorded', reason: 'human_business_action' }]);
      const manualArticle = await nativeBusiness.POST(
        nativeRequest('', {
          requestId: randomUUID(),
          operation: 'article.start',
          topicId: manualTopic.id,
          expectedRevision: manualTopic.revision,
          references: [],
          requirements: '目标栏目：小红书',
        }),
        route,
      );
      expect(manualArticle.status).toBe(200);
      const manualRecord = BrandMediaWorkspaceMutationResultSchema.parse(
        (await manualArticle.json()).result,
      );
      if (manualRecord.kind !== 'article') throw Error('Expected manual draft');
      expect(manualRecord.article).toMatchObject({
        topicId: manualTopic.id,
        title: manual.candidate.title,
        requirements: '目标栏目：小红书',
      });
      const pins = [await reference(a), await reference(a)];
      const fileUpdate = {
        operation: 'article.references',
        articleId: manualRecord.article.id,
        expectedRevision: manualRecord.article.revision,
        references: pins,
        requestId: randomUUID(),
      };
      const attached = await nativeBusiness.POST(
        nativeRequest('', fileUpdate),
        route,
      );
      expect(attached.status).toBe(200);
      const withPins = BrandMediaWorkspaceMutationResultSchema.parse(
        (await attached.json()).result,
      );
      if (withPins.kind !== 'article') throw Error('Expected draft with pins');
      expect(withPins.article.references).toEqual(pins);
      expect(withPins.article.revision).toBe(fileUpdate.expectedRevision + 1);
      const reordered = await nativeBusiness.POST(
        nativeRequest('', {
          ...fileUpdate,
          references: pins.toReversed(),
          expectedRevision: withPins.article.revision,
          requestId: randomUUID(),
        }),
        route,
      );
      expect(reordered.status).toBe(200);
      expect(await reordered.json()).toMatchObject({ result: withPins });
      const replacement = await reference(a);
      expect(replacement.sourceId).not.toBe(pins[1]!.sourceId);
      const updatedPins = [pins[0]!, replacement];
      const replaced = await nativeBusiness.POST(
        nativeRequest('', {
          ...fileUpdate,
          references: updatedPins,
          expectedRevision: withPins.article.revision,
          requestId: randomUUID(),
        }),
        route,
      );
      expect(replaced.status).toBe(200);
      const verify = nativeRequest();
      const articleUrl = new URL(verify.url);
      articleUrl.searchParams.set('view', 'article');
      articleUrl.searchParams.set('articleId', withPins.article.id);
      const reread = await nativeBusiness.GET(
        new Request(articleUrl, { headers: verify.headers }),
        route,
      );
      expect(reread.status).toBe(200);
      expect(await reread.json()).toMatchObject({
        view: 'article',
        article: {
          id: withPins.article.id,
          references: updatedPins,
          revision: withPins.article.revision + 1,
        },
      });
      const withdrawn = await reference(a);
      const createdTopic = await nativeBusiness.POST(
        nativeRequest('', {
          ...topicInput(a),
          references: [withdrawn],
        }),
        route,
      );
      expect(createdTopic.status).toBe(200);
      const savedTopic = await createdTopic.json();
      if (savedTopic.result.kind !== 'topic') throw Error('Expected a topic');
      const { topic } = savedTopic.result;
      const grantedRead = await readTopics();
      expect(grantedRead.status).toBe(200);
      expect(await grantedRead.json()).toMatchObject({
        view: 'topics',
        items: [{ id: topic.id, sourceRunId: a.base.task.runId }],
      });
      // Reproduce the public probe's partial fixture with current headers:
      // it had a core Run but no employee Run or owning source session.
      const orphanRun = randomUUID();
      const orphanTopic = randomUUID();
      await f.db.begin(async (tx) => {
        await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
          values (${orphanRun},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},'succeeded','{}','{}')`;
        await tx`insert into allrice_brand_media_topics
          (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id)
          values (${orphanTopic},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${a.scope.instanceId},
            '{"title":"Orphan topic","summary":"Synthetic only"}','Missing employee Run',${orphanRun})`;
      });
      const orphanRead = await readTopics();
      expect(orphanRead.status).toBe(409);
      const orphanError = await orphanRead.json();
      expect(orphanError).toMatchObject({ error: { code: 'CONFLICT' } });
      expect(orphanError).not.toHaveProperty('items');
      await f.db`delete from allrice_brand_media_topics where id=${orphanTopic}`;
      expect((await readTopics()).status).toBe(200);
      const [policyRow] =
        await f.db`select revision from allrice_workbench_file_policies
        where reference_source_id=${withdrawn.sourceId}`;
      await changeReferencePublication(a.context, withdrawn.sourceId, {
        workspaceId: a.scope.workspaceId,
        requestId: randomUUID(),
        action: 'delete',
        expectedRevision: policyRow!.revision,
      });
      const start = {
        operation: 'article.start',
        topicId: topic.id,
        expectedRevision: topic.revision,
        requestId: randomUUID(),
        requirements: '检查原选题的固定资料权限',
        references: [],
      };
      const rejectedRead = await readTopics();
      expect(rejectedRead.status).toBe(409);
      expect(await rejectedRead.json()).not.toHaveProperty('items');
      const blockedDraft = await nativeBusiness.POST(
        nativeRequest('', start),
        route,
      );
      expect(blockedDraft.status).toBe(409);
      await command(a, start, 403);
      expect(
        await f.db`select id from allrice_brand_media_articles where topic_id=${topic.id}`,
      ).toHaveLength(0);
      const bytes = Buffer.from('已确认的私有参考资料。', 'utf8');
      const uploadInput = {
        requestId: randomUUID(),
        fileName: '品牌参考.txt',
        mediaType: 'text/plain',
        contentBase64: bytes.toString('base64'),
      };
      const storage = runtimeFixtureStorage(f.db);
      const historical = await createStorageMetadata(a.context, {
        id: randomUUID(),
        workspaceId: selection.workspaceId,
        category: 'uploads',
        mediaType: uploadInput.mediaType,
        sizeBytes: bytes.length,
        checksum: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        visibility: 'private',
        retentionUntil: null,
        immutable: true,
      });
      await storage.put(historical.object, new Blob([bytes]).stream());
      await markStorageReady(a.context, historical.object.id);
      const historicalUrl = new URL(nativeRequest().url);
      historicalUrl.pathname = `/api/v1/workbench/files/${historical.object.id}`;
      const historicalResponse = await workbenchFileHttp.GET(
        new Request(historicalUrl, { headers: nativeRequest().headers }),
        { params: Promise.resolve({ id: historical.object.id }) },
      );
      expect(historicalResponse.status).toBe(200);
      expect(await historicalResponse.json()).toMatchObject({
        viewerId: a.context.actor.id,
        objectId: historical.object.id,
        checksum: historical.object.checksum,
      });
      const transient = vi
        .spyOn(storage, 'put')
        .mockRejectedValueOnce(new Error('Synthetic storage rejection'));
      try {
        expect(
          (await nativeUpload.POST(nativeRequest('/files', uploadInput), route))
            .status,
        ).toBe(500);
      } finally {
        transient.mockRestore();
      }
      const expiredUpload = { ...uploadInput, requestId: randomUUID() };
      const failedCopy = vi
        .spyOn(storage, 'put')
        .mockRejectedValueOnce(new Error('Synthetic storage rejection'));
      try {
        expect(
          (
            await nativeUpload.POST(
              nativeRequest('/files', expiredUpload),
              route,
            )
          ).status,
        ).toBe(500);
      } finally {
        failedCopy.mockRestore();
      }
      await f.db`update allrice_storage_objects set created_at=clock_timestamp()-interval '2 hours',
        updated_at=clock_timestamp()-interval '2 hours' where id=(
          select object_id from allrice_workbench_file_policies where upload_request_id=${expiredUpload.requestId})`;
      await sweepDEntryNativeDeliveryReservations(
        storage,
        AbortSignal.timeout(4_000),
        f.db,
      );
      const expired = await nativeUpload.POST(
        nativeRequest('/files', expiredUpload),
        route,
      );
      expect(expired.status).toBe(410);
      expect(await expired.json()).toMatchObject({
        error: { code: 'RESOURCE_NOT_FOUND' },
      });
      const cancelled = new AbortController();
      const uploadBytes = storage.put.bind(storage);
      const disconnect = vi
        .spyOn(storage, 'put')
        .mockImplementationOnce(async (file, stream) => {
          await uploadBytes(file, stream);
          cancelled.abort();
        });
      try {
        const cancelledResponse = await nativeUpload.POST(
          nativeRequest('/files', uploadInput, cancelled.signal),
          route,
        );
        expect(cancelledResponse.ok).toBe(false);
        expect(disconnect).toHaveBeenCalledOnce();
      } finally {
        disconnect.mockRestore();
      }
      const upload = await nativeUpload.POST(
        nativeRequest('/files', uploadInput),
        route,
      );
      expect(upload.status).toBe(200);
      const { objectId } = await upload.json();
      const fileRoute = { params: Promise.resolve({ id: objectId }) };
      const fileRequest = (action: 'preview' | 'download') =>
        new Request(
          `https://example.test/api/v1/workbench/files/${objectId}/${action}?workspaceId=${selection.workspaceId}`,
          { headers: nativeRequest().headers },
        );
      const preview = await imagePreviewHttp.GET(
        fileRequest('preview'),
        fileRoute,
      );
      expect(preview.status).toBe(200);
      expect(await preview.text()).toContain(bytes.toString());
      const download = await imageDownloadHttp.GET(
        fileRequest('download'),
        fileRoute,
      );
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      const attachment = await nativeBusiness.POST(
        nativeRequest('', {
          operation: 'article.references',
          articleId: article.id,
          expectedRevision: article.revision,
          requestId: randomUUID(),
          references: [
            {
              origin: 'upload',
              file: {
                objectId,
                checksum: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
              },
            },
          ],
        }),
        route,
      );
      expect(attachment.status).toBe(200);
      const input = {
        operation: 'article.publication',
        articleId: article.id,
        expectedRevision: article.revision + 1,
        requestId: randomUUID(),
        change: { action: 'schedule', schedule },
      };
      const first = await nativeBusiness.POST(nativeRequest('', input), route);
      expect(first.status).toBe(200);
      const saved = await first.json();
      expect(saved).toMatchObject({
        replayed: false,
        result: {
          kind: 'article',
          article: {
            revision: article.revision + 2,
            publication: { state: 'scheduled' },
          },
        },
      });
      const retry = await nativeBusiness.POST(nativeRequest('', input), route);
      expect(await retry.json()).toEqual({ ...saved, replayed: true });

      const stop = new AbortController();
      const deadline = AbortSignal.timeout(4_000);
      const databaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = process.env.ALLRICE_TEST_DATABASE_URL!;
      try {
        const response = await nativeEvents.GET(
          nativeRequest(
            '/events',
            undefined,
            AbortSignal.any([stop.signal, deadline]),
          ),
          route,
        );
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
          'event: ready',
        );
        const put = storage.put.bind(storage);
        const interrupted = { ...uploadInput, requestId: randomUUID() };
        const copy = vi
          .spyOn(storage, 'put')
          .mockImplementationOnce(async (file, bytes) => {
            await put(file, bytes);
            await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1
              where instance_id=${a.scope.instanceId} and module_id=${brandMediaRelease.moduleId}`;
          });
        const erase = storage.delete.bind(storage);
        const remove = vi
          .spyOn(storage, 'delete')
          .mockRejectedValueOnce(
            new Error('Synthetic storage delete rejection'),
          )
          .mockRejectedValueOnce(
            new Error('Synthetic storage delete rejection'),
          );
        try {
          const rejected = await nativeUpload.POST(
            nativeRequest('/files', interrupted),
            route,
          );
          expect(rejected.status).toBe(500);
          expect(copy).toHaveBeenCalledOnce();
          expect(remove).toHaveBeenCalledTimes(2);
          const object = copy.mock.calls[0]![0];
          expect(await storage.exists(object)).toBe(true);
          expect(
            await f.db`select o.state from allrice_storage_objects o
              join allrice_workbench_file_policies p on p.object_id=o.id
              where p.owner_id=${a.context.actor.id} and p.upload_request_id=${interrupted.requestId}`,
          ).toEqual([{ state: 'deleted' }]);
          await f.db`update allrice_storage_objects set deleted_at=clock_timestamp()-interval '6 minutes',
            updated_at=clock_timestamp()-interval '6 minutes' where id=${object.id}`;
          let releaseDeletes!: () => void;
          const bothDeleting = new Promise<void>((resolve) => {
            releaseDeletes = resolve;
          });
          let deleting = 0;
          const deleteTogether: typeof storage.delete = async (file) => {
            if (file.id === object.id) {
              deleting += 1;
              if (deleting === 2) releaseDeletes();
              await bothDeleting;
            }
            await erase(file);
          };
          remove.mockImplementation(deleteTogether);
          await Promise.all([
            sweepDEntryNativeDeliveryReservations(storage, stop.signal, f.db),
            sweepDEntryNativeDeliveryReservations(storage, stop.signal, f.db),
          ]);
          remove.mockImplementation(erase);
          expect(deleting).toBe(2);
          expect(await storage.exists(object)).toBe(false);
          const sweepAudit =
            () => f.db`select action from allrice_audit_events where resource_id=${object.id}
            and action='workbench.file.upload.swept'`;
          expect(await sweepAudit()).toHaveLength(1);
          await put(object, new Blob([bytes]).stream());
          expect(await storage.exists(object)).toBe(true);
          await f.db`update allrice_storage_objects set updated_at=clock_timestamp()-interval '6 minutes' where id=${object.id}`;
          await Promise.all([
            sweepDEntryNativeDeliveryReservations(storage, stop.signal, f.db),
            sweepDEntryNativeDeliveryReservations(storage, stop.signal, f.db),
          ]);
          expect(await storage.exists(object)).toBe(false);
          expect(await sweepAudit()).toHaveLength(1);
        } finally {
          remove.mockRestore();
          copy.mockRestore();
        }
        expect(await reader.read()).toEqual({ done: true, value: undefined });
        expect(deadline.aborted).toBe(false);
        expect(
          (await nativeEvents.GET(nativeRequest('/events'), route)).status,
        ).toBe(403);
        expect(
          (await nativeContext.GET(nativeRequest('/context'), route)).status,
        ).toBe(403);
        expect(
          (await nativeBusiness.POST(nativeRequest('', input), route)).status,
        ).toBe(403);
        expect((await saveManual()).status).toBe(403);
        expect(
          (await saveManual({ ...manual, requestId: randomUUID() })).status,
        ).toBe(403);
        expect(
          (
            await nativeUpload.POST(
              nativeRequest('/files', {
                ...uploadInput,
                requestId: randomUUID(),
              }),
              route,
            )
          ).status,
        ).toBe(403);
      } finally {
        stop.abort();
        await closeDEntryAuthorityFeeds();
        if (databaseUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = databaseUrl;
        await f.db`delete from allrice_settings where scope_type='system' and key='d_entry_rollout_policy' and value->>'revision'=${policy.revision}`;
      }
    }, 15_000);

    it('does not expose application policy for another tenant employee or after current membership removal', async () => {
      const a = await actor(),
        other = await actor();
      const foreign = await catalog.GET(
        request(a, 'modules', undefined, '', other.scope.instanceId),
        params(other.scope.instanceId),
      );
      expect([403, 404]).toContain(foreign.status);
      expect(await foreign.json()).not.toHaveProperty('applicationModules');
      await f.db`update allrice_memberships set active=false
        where organization_id=${a.context.organizationId} and user_id=${a.context.actor.id}`;
      const removed = await catalog.GET(
        request(a, 'modules'),
        params(a.scope.instanceId),
      );
      expect([401, 403, 404]).toContain(removed.status);
      expect(await removed.json()).not.toHaveProperty('applicationModules');
    });

    it('projects the current ability to add for the same readable employee and leaves POST to its existing gate', async () => {
      const a = await actor();
      await f.db`update allrice_memberships set role='viewer'
        where organization_id=${a.context.organizationId} and user_id=${a.context.actor.id}`;
      const get = () =>
        catalog.GET(request(a, 'modules'), params(a.scope.instanceId));
      const readonly = await get();
      expect(readonly.status).toBe(200);
      expect((await readonly.json()).modules[0]).toMatchObject({
        binding: null,
        available: false,
        enabled: false,
      });
      const denied = await catalog.POST(
        request(a, 'modules', installInput(a)),
        params(a.scope.instanceId),
      );
      expect(denied.status).toBe(403);
      expect(
        await f.db`select instance_id from allrice_employee_module_bindings
          where instance_id=${a.scope.instanceId}`,
      ).toHaveLength(0);
      await f.db`update allrice_memberships set role='member'
        where organization_id=${a.context.organizationId} and user_id=${a.context.actor.id}`;
      const writable = await get();
      expect(writable.status).toBe(200);
      expect((await writable.json()).modules[0]).toMatchObject({
        binding: null,
        available: true,
        enabled: false,
      });
      const added = await install(a);
      expect((await (await get()).json()).modules[0]).toMatchObject({
        binding: added.binding,
        available: false,
        enabled: true,
      });
    });

    it('rechecks real membership after a pending build read and joins that read before refusing the late response', async () => {
      const a = await actor();
      let entered!: () => void, finish!: (value: null) => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const read = vi
        .spyOn(buildIdentity, 'readServiceBuildIdentity')
        .mockImplementationOnce(() => {
          entered();
          return new Promise<null>((resolve) => {
            finish = resolve;
          });
        });
      let settled = false;
      const response = catalog
        .GET(request(a, 'modules'), params(a.scope.instanceId))
        .finally(() => {
          settled = true;
        });
      try {
        await started;
        await f.db`update allrice_memberships set active=false
          where organization_id=${a.context.organizationId} and user_id=${a.context.actor.id}`;
        expect(settled).toBe(false);
        finish(null);
        const denied = await response;
        expect([401, 403, 404]).toContain(denied.status);
        expect(await denied.json()).not.toHaveProperty('applicationModules');
      } finally {
        finish(null);
        await response;
        read.mockRestore();
      }
    });

    it('“添加品牌自媒体，选入这个选题，开始写并排周二晚上，发布后改回排期” persists the human chain', async () => {
      const a = await actor();
      const before = await catalog.GET(
        request(a, 'modules'),
        params(a.scope.instanceId),
      );
      expect(before.headers.get('Cache-Control')).toBe('private, no-store');
      expect((await before.json()).modules[0]).toMatchObject({
        binding: null,
        available: true,
        enabled: false,
      });
      await read(a, { view: 'topics' }, 403);
      const added = await install(a);
      expect(added.binding).toMatchObject({
        ...a.scope,
        ownerId: a.context.actor.id,
        organizationId: a.context.organizationId,
        release: brandMediaRelease,
        revision: 1,
        revokedAt: null,
      });
      let article = await draft(a);
      expect(article.body).toBeNull();
      expect(await read(a, { view: 'topics' })).toMatchObject({ items: [] });
      article = await publication(a, article, { action: 'schedule', schedule });
      const plannedAt = article.publication.schedule!.plannedAt;
      article = await publication(a, article, {
        action: 'publish',
        links: {
          wechat: 'https://mp.weixin.qq.com/s/synthetic',
          xiaohongshu: null,
        },
      });
      expect(article.publication.state).toBe('published');
      article = await publication(a, article, { action: 'unpublish' });
      expect(article.publication).toEqual({
        state: 'scheduled',
        schedule: { ...schedule, plannedAt },
        links: null,
      });
      article = await publication(a, article, { action: 'unschedule' });
      expect(article.publication).toEqual({
        state: 'draft',
        schedule: null,
        links: null,
      });
      await command(a, {
        operation: 'article.delete',
        articleId: article.id,
        expectedRevision: article.revision,
      });
      expect(
        await f.db`select id from allrice_brand_media_articles where id=${article.id}`,
      ).toEqual([]);
      expect(
        await f.db`select id from allrice_brand_media_topics where id=${article.topicId}`,
      ).toEqual([]);
      const [evidence] = await f.db`select
      (select count(*)::int from allrice_brand_content_requests where instance_id=${a.scope.instanceId} and request_id like 'brand-media:%') requests,
      (select count(*)::int from allrice_audit_events where resource_id=${a.scope.instanceId} and action like 'brand.media.%') audit`;
      expect(evidence).toEqual({ requests: 8, audit: 8 });
    });

    it('permits existing general and new instances without changing their published configuration, frozen admission or native tool directory', async () => {
      const a = await actor();
      const [before] =
        await f.db`select manifest,capabilities,config_checksum from allrice_employee_versions where id=${a.currentVersionId}`;
      const frozen = {
        organizationId: a.context.organizationId,
        workspaceId: a.scope.workspaceId,
        ownerId: a.context.actor.id,
        runId: a.base.task.runId,
      };
      const admittedBefore = await resolveEmployeeExecution(frozen);
      const nativeModule = new URL(
        '../../worker/src/harness/dsh/native-tools.ts',
        import.meta.url,
      ).href;
      // Runtime import keeps Worker Node ambient types out of Next compilation
      // while exercising the real native directory selector with old config.
      const { selectDshNativeTools } = (await import(nativeModule)) as {
        selectDshNativeTools(names: readonly string[]): Promise<string[]>;
      };
      const nativeBefore = await selectDshNativeTools(
        a.manifest.capabilityBindings.toolNames,
      );
      await install(a);
      const instance = await createEmployeeInstance(a.context, {
        workspaceId: a.scope.workspaceId,
        assignmentId: a.assignmentId,
        requestId: randomUUID(),
        profile: { name: '新建写作员工' },
      });
      const newer = { ...a, scope: { ...a.scope, instanceId: instance.id } };
      const catalogBefore = await catalog.GET(
        request(newer, 'modules'),
        params(instance.id),
      );
      expect((await catalogBefore.json()).modules[0].binding).toBeNull();
      await install(newer);
      const [after] =
        await f.db`select manifest,capabilities,config_checksum from allrice_employee_versions where id=${a.currentVersionId}`;
      expect(after).toEqual(before);
      expect(await resolveEmployeeExecution(frozen)).toEqual(admittedBefore);
      const actualNative = await selectDshNativeTools(
        EmployeeDefinitionSchema.parse(after!.manifest).capabilityBindings
          .toolNames,
      );
      expect(actualNative).toEqual(nativeBefore);
      const known = new Set<string>(
        allRiceToolManifest.map((t) => t.canonicalName),
      );
      expect(actualNative.every((name) => known.has(name))).toBe(true);
      expect(brandMediaModule.tools).toEqual(
        brandMediaTools.map((tool) => tool.canonicalName),
      );
      expect(brandMediaModule.skills).toEqual(['brand-media']);
    });

    it('allows the real published platform Rice to self-add without preinstallation or changed capabilities', async () => {
      const a = await actor(),
        source = await createEmployeeAdministrationFixture(f.db);
      const [rice] = await f.db<
        { id: string }[]
      >`select id from allrice_platform_employees where employee_key='rice'`;
      expect(rice).toBeDefined();
      await savePlatformEmployeeDraft(rice!.id, {
        definition: {
          ...source.definition,
          key: 'rice',
          name: 'Platform Rice',
        },
      });
      await source.preview(rice!.id);
      expect((await source.publish(rice!.id)).valid).toBe(true);
      await assignPublishedPlatformEmployeeToWorkspace(
        'rice',
        a.scope.workspaceId,
      );
      const assigned = (
        await getEmployeeWorkspace(a.context, a.scope.workspaceId)
      ).employees.find((e) => e.employeeKey === 'default-assistant')!;
      expect(assigned).toBeDefined();
      await ensureGeneralEmployeeInstance(f.db, assigned.id);
      const instance = await getEmployeeInstance(a.context, assigned.id);
      expect(await isBaseRiceInstance(instance, f.db)).toBe(true);
      const target = {
        ...a,
        assignmentId: assigned.id,
        scope: { ...a.scope, instanceId: instance.id },
      };
      const [before] =
        await f.db`select manifest,capabilities,config_checksum from allrice_employee_versions where id=${instance.source.employeeVersionId}`;
      const entries = await catalog.GET(
        request(target, 'modules'),
        params(instance.id),
      );
      expect((await entries.json()).modules[0]).toMatchObject({
        binding: null,
        enabled: false,
        available: true,
      });
      const added = await install(target);
      expect(added.binding).toMatchObject({
        ...target.scope,
        release: brandMediaRelease,
        revision: 1,
      });
      expect(await read(target, { view: 'articles' })).toMatchObject({
        items: [],
        nextCursor: null,
      });
      const [after] =
        await f.db`select manifest,capabilities,config_checksum from allrice_employee_versions where id=${instance.source.employeeVersionId}`;
      expect(after).toEqual(before);
    });

    it('deduplicates simultaneous add and request replay into one full-scope binding and an existing ledger row', async () => {
      const a = await actor(),
        input = installInput(a);
      const [first, concurrent] = await Promise.all([
        install(a, input),
        install(a, input),
      ]);
      expect(concurrent.binding).toEqual(first.binding);
      expect([first.replayed, concurrent.replayed].sort()).toEqual([
        false,
        true,
      ]);
      expect((await install(a)).binding).toEqual(first.binding);
      const [count] =
        await f.db`select count(*)::int n from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}`;
      expect(count!.n).toBe(1);
      const [requests] =
        await f.db`select count(*)::int n from allrice_brand_content_requests
      where instance_id=${a.scope.instanceId} and request_id=${'brand-media:' + input.requestId}`;
      expect(requests!.n).toBe(1);
      await command(a, { ...topicInput(a), requestId: input.requestId }, 409);
      expect(
        await f.db`select id from allrice_brand_media_topics where instance_id=${a.scope.instanceId}`,
      ).toEqual([]);
    });

    it('rejects uninstalled access, name/version/digest substitutions and browser authorization facts without creating a binding', async () => {
      const a = await actor();
      await command(a, topicInput(a), 403);
      for (const release of [
        { ...brandMediaRelease, moduleId: '品牌自媒体' },
        { ...brandMediaRelease, contentVersion: '99.0.0' },
        { ...brandMediaRelease, digest: 'sha256:' + '0'.repeat(64) },
      ]) {
        const response = await catalog.POST(
          request(a, 'modules', { ...installInput(a), release }),
          params(a.scope.instanceId),
        );
        expect(response.status).toBe(409);
      }
      for (const injected of [
        { organizationId: a.context.organizationId },
        { actor: a.context.actor },
        { enabled: true },
        { authority: 'workflow' },
      ]) {
        const response = await catalog.POST(
          request(a, 'modules', { ...installInput(a), ...injected }),
          params(a.scope.instanceId),
        );
        expect(response.status).toBe(422);
      }
      expect(
        await f.db`select module_id from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}`,
      ).toEqual([]);
      await install(a);
      for (const injected of [
        { body: { text: '浏览器正文' } },
        { authority: 'workflow' },
        { actor: a.context.actor },
      ])
        await command(a, { ...topicInput(a), ...injected }, 422);
      await command(
        a,
        {
          operation: 'article.submit',
          articleId: randomUUID(),
          expectedRevision: 1,
          title: '浏览器不得提交',
          body: await file(a),
        },
        422,
      );
    });

    it('does not let another tenant, owner or instance borrow a binding or private article', async () => {
      const a = await actor(),
        b = await actor();
      await install(a);
      await install(b);
      const article = await draft(a);
      expect(
        (
          await business.GET(
            request(
              b,
              'brand-media',
              undefined,
              '?view=articles',
              a.scope.instanceId,
            ),
            params(a.scope.instanceId),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await catalog.POST(
            request(b, 'modules', {
              ...installInput(b),
              instanceId: a.scope.instanceId,
            }),
            params(a.scope.instanceId),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await business.POST(
            request(
              a,
              'brand-media',
              { ...a.scope, ...topicInput(a) },
              '',
              b.scope.instanceId,
            ),
            params(b.scope.instanceId),
          )
        ).status,
      ).toBe(403);
      await read(b, { view: 'article', articleId: article.id }, 404);
      await command(
        b,
        {
          operation: 'article.delete',
          articleId: article.id,
          expectedRevision: article.revision,
        },
        404,
      );
      const second = await createEmployeeInstance(a.context, {
        workspaceId: a.scope.workspaceId,
        assignmentId: a.assignmentId,
        requestId: randomUUID(),
        profile: { name: '同用户另一个员工' },
      });
      const other = { ...a, scope: { ...a.scope, instanceId: second.id } };
      await read(other, { view: 'articles' }, 403);
      await install(other);
      await read(other, { view: 'article', articleId: article.id }, 404);
      await command(
        other,
        {
          operation: 'article.delete',
          articleId: article.id,
          expectedRevision: article.revision,
        },
        404,
      );
      expect(
        (
          await business.GET(
            request(
              a,
              'brand-media',
              undefined,
              '?view=topics&workspaceId=' + b.scope.workspaceId,
            ),
            params(a.scope.instanceId),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await f.db`select revision from allrice_brand_media_articles where id=${article.id}`
        )[0]!.revision,
      ).toBe(1);
    });

    it('checks binding revocation/version and frozen revision again on cold reads and cached receipts', async () => {
      const a = await actor(),
        input = installInput(a);
      await install(a, input);
      const add = topicInput(a);
      await command(a, add);
      await f.db`update allrice_employee_module_bindings set revision=revision+1,revoked_at=clock_timestamp() where instance_id=${a.scope.instanceId}`;
      await read(a, { view: 'topics' }, 403);
      await command(a, add, 403);
      expect(
        (
          await catalog.POST(
            request(a, 'modules', input),
            params(a.scope.instanceId),
          )
        ).status,
      ).toBe(403);
      // A later explicit core revision is simulated; P2 offers no reactivation UI/API.
      await f.db`update allrice_employee_module_bindings set revision=revision+1,revoked_at=null,
      digest=${'sha256:' + 'f'.repeat(64)} where instance_id=${a.scope.instanceId}`;
      await read(a, { view: 'topics' }, 409);
      await command(a, add, 409);
      await expect(
        f.db.begin((tx) =>
          requireEmployeeModuleBinding(
            tx,
            {
              ...a.scope,
              organizationId: a.context.organizationId,
              ownerId: a.context.actor.id,
            },
            brandMediaRelease,
            1,
          ),
        ),
      ).rejects.toBeInstanceOf(EmployeeModuleError);
      const currentCatalog = await catalog.GET(
        request(a, 'modules'),
        params(a.scope.instanceId),
      );
      expect((await currentCatalog.json()).modules[0]).toMatchObject({
        enabled: false,
        available: false,
      });
    });

    it('checks real current login and membership before reading persisted records or replaying a request', async () => {
      const a = await actor();
      await install(a);
      const add = topicInput(a);
      await command(a, add);
      const cold = await readBrandMedia(
        a.context,
        { ...a.scope, view: 'topics' },
        f.db,
      );
      expect(cold.view === 'topics' && cold.items.length).toBe(1);
      await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${a.context.sessionId}`;
      await read(a, { view: 'topics' }, 401);
      await command(a, add, 401);
      await expect(
        readBrandMedia(a.context, { ...a.scope, view: 'topics' }, f.db),
      ).rejects.toMatchObject({ code: 'authority_denied' });
      const b = await actor();
      await install(b);
      const old = topicInput(b);
      await command(b, old);
      await f.db`update allrice_memberships set active=false where user_id=${b.context.actor.id}`;
      await read(b, { view: 'topics' }, 403);
      await command(b, old, 403);
    });

    it('does not authorize a source Run merely from its UUID, another tenant or another instance of the same owner', async () => {
      const a = await actor(),
        b = await actor();
      await install(a);
      await command(a, { ...topicInput(a), sourceRunId: randomUUID() }, 409);
      await command(
        a,
        { ...topicInput(a), sourceRunId: b.base.task.runId },
        409,
      );
      const second = await createEmployeeInstance(a.context, {
        workspaceId: a.scope.workspaceId,
        assignmentId: a.assignmentId,
        requestId: randomUUID(),
        profile: { name: '另一位写作者' },
      });
      const other = { ...a, scope: { ...a.scope, instanceId: second.id } };
      await install(other);
      await command(other, topicInput(other), 409);
      expect(
        await f.db`select id from allrice_brand_media_topics where owner_id=${a.context.actor.id}`,
      ).toEqual([]);
    });

    it('keeps one article per topic, prevents direct used-topic deletion and rejects changed request inputs', async () => {
      const a = await actor();
      await install(a);
      const add = topicInput(a),
        first = await command(a, add),
        replay = await command(a, add);
      expect(replay).toEqual({ ...first, replayed: true });
      await command(a, { ...add, direction: '请求ID不得复用于别的内容' }, 409);
      if (first.result.kind !== 'topic') throw Error('Expected topic');
      const selected = first.result.topic;
      const start = {
        operation: 'article.start',
        requestId: randomUUID(),
        topicId: selected.id,
        expectedRevision: selected.revision,
        requirements: '',
        references: [],
      };
      expect((await command(a, start)).result.kind).toBe('article');
      expect((await command(a, start)).replayed).toBe(true);
      await command(a, { ...start, requestId: randomUUID() }, 409);
      await command(
        a,
        {
          operation: 'topic.delete',
          topicId: selected.id,
          expectedRevision: selected.revision,
        },
        409,
      );
      expect(
        (
          await f.db`select count(*)::int n from allrice_brand_media_articles where topic_id=${selected.id}`
        )[0]!.n,
      ).toBe(1);
      const unused = await topic(a);
      await command(
        a,
        {
          operation: 'topic.delete',
          topicId: unused.id,
          expectedRevision: unused.revision + 1,
        },
        409,
      );
      await command(a, {
        operation: 'topic.delete',
        topicId: unused.id,
        expectedRevision: unused.revision,
      });
    });

    it('makes concurrent revisions compete atomically without overwriting the first committed result', async () => {
      const a = await actor();
      await install(a);
      const article = await draft(a);
      const commands = ['2026-11-24T12:00:00Z', '2026-11-25T12:00:00Z'].map(
        (plannedAt) => ({
          ...a.scope,
          requestId: randomUUID(),
          operation: 'article.publication',
          articleId: article.id,
          expectedRevision: 1,
          change: {
            action: 'schedule',
            schedule: { plannedAt, timezone: 'Asia/Shanghai' },
          },
        }),
      );
      const responses = await Promise.all(
        commands.map((input) =>
          business.POST(
            request(a, 'brand-media', input),
            params(a.scope.instanceId),
          ),
        ),
      );
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const [winner] =
        await f.db`select revision,planned_at from allrice_brand_media_articles where id=${article.id}`;
      expect(winner!.revision).toBe(2);
      const receipts = await Promise.all(responses.map((r) => r.json()));
      const saved =
        receipts[responses.findIndex((r) => r.status === 200)].result.article;
      expect(winner!.planned_at.toISOString()).toBe(
        new Date(saved.publication.schedule.plannedAt).toISOString(),
      );
      await command(
        a,
        {
          operation: 'article.references',
          articleId: article.id,
          expectedRevision: 1,
          references: [],
        },
        409,
      );
    });

    it('preserves microsecond schedule time through publish/correction and keeps published content read-only', async () => {
      const a = await actor();
      await install(a);
      let article = await draft(a);
      const body = await file(a);
      await f.db`update allrice_brand_media_articles set body_file=${f.db.json(body)},revision=revision+1 where id=${article.id} and revision=1`;
      article = await articleRead(a, article.id);
      const precise = {
        plannedAt: '2026-11-24T20:00:00.123456+08:00',
        timezone: 'Asia/Shanghai',
      };
      article = await publication(a, article, {
        action: 'schedule',
        schedule: precise,
      });
      expect(article.publication.schedule!.plannedAt).toBe(
        '2026-11-24T12:00:00.123456Z',
      );
      article = await publication(a, article, {
        action: 'publish',
        links: { wechat: null, xiaohongshu: null },
      });
      for (const input of [
        { operation: 'article.delete' },
        { operation: 'article.references', references: [] },
        {
          operation: 'article.publication',
          change: { action: 'schedule', schedule },
        },
        {
          operation: 'article.publication',
          change: {
            action: 'publish',
            links: { wechat: 'https://example.test/new', xiaohongshu: null },
          },
        },
      ])
        await command(
          a,
          {
            articleId: article.id,
            expectedRevision: article.revision,
            ...input,
          },
          409,
        );
      const corrected = await publication(a, article, { action: 'unpublish' });
      expect(corrected).toMatchObject({
        body,
        references: article.references,
        images: article.images,
        publication: {
          state: 'scheduled',
          schedule: article.publication.schedule,
          links: null,
        },
      });
      expect(corrected.publication.schedule!.plannedAt).toBe(
        '2026-11-24T12:00:00.123456Z',
      );
    });

    it('validates exact immutable delivery versions, checksums and current ACLs again on read and receipt replay', async () => {
      const a = await actor(),
        b = await actor();
      await install(a);
      const pinned = await file(a),
        foreign = await file(b);
      for (const invalid of [
        foreign,
        { ...pinned, versionId: randomUUID() },
        { ...pinned, checksum: 'sha256:' + '0'.repeat(64) },
      ])
        await command(
          a,
          { ...topicInput(a), references: [{ origin: 'file', file: invalid }] },
          409,
        );
      const input = {
        ...topicInput(a),
        references: [{ origin: 'file', file: pinned }],
      };
      const { result: saved } = await command(a, input);
      if (saved.kind !== 'topic') throw Error('Expected saved topic');
      await command(a, input);
      // Immutable bytes cannot be tombstoned in-place. Change the current file
      // ACL instead, so both read and cached replay must see that denial.
      await f.db`insert into allrice_workbench_file_policies
        (object_id,organization_id,workspace_id,owner_id,file_name,scope)
        values(${pinned.objectId},${a.context.organizationId},${a.scope.workspaceId},${b.context.actor.id},'已撤权文件.txt','personal')`;
      await command(a, input, 403);
      await read(a, { view: 'topics' }, 403);
      await f.db`insert into allrice_brand_media_topics
        (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id,created_at)
        select gen_random_uuid(),${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${a.scope.instanceId},
          jsonb_build_object('title','新选题'||n,'summary','固定分页夹具'),'分页来源',
          ${a.base.task.runId},now()+interval '1 day'+n*interval '1 microsecond'
        from generate_series(1,100) n`;
      const first = await read(a, { view: 'topics' });
      if (first.view !== 'topics' || !first.nextCursor)
        throw Error('Expected first topics page with a cursor');
      expect(first.items).toHaveLength(100);
      await read(
        a,
        { view: 'topics', cursor: JSON.stringify(first.nextCursor) },
        403,
      );
      await f.db`update allrice_brand_media_topics set candidate='{"title":"旧版不完整选题"}'
        where id=${saved.topic.id}`;
      await expect(read(a, { view: 'topics' })).resolves.toEqual(first);
      const [count] =
        await f.db`select count(*)::int n from allrice_brand_content_requests
      where instance_id=${a.scope.instanceId} and request_id=${'brand-media:' + input.requestId}`;
      expect(count!.n).toBe(1);
    });

    it('validates exact reference source/revision pairs and current permission after a publication is revoked', async () => {
      const a = await actor(),
        b = await actor();
      await install(a);
      const selected = await reference(a),
        foreign = await reference(b);
      await command(
        a,
        {
          ...topicInput(a),
          references: [{ ...selected, sourceId: randomUUID() }],
        },
        409,
      );
      await command(a, { ...topicInput(a), references: [foreign] }, 409);
      const input = { ...topicInput(a), references: [selected] };
      const saved = await command(a, input);
      if (saved.result.kind !== 'topic') throw Error('Expected a topic');
      await command(a, input);
      const [policy] =
        await f.db`select revision from allrice_workbench_file_policies where reference_source_id=${selected.sourceId}`;
      await changeReferencePublication(a.context, selected.sourceId, {
        workspaceId: a.scope.workspaceId,
        requestId: randomUUID(),
        action: 'delete',
        expectedRevision: policy!.revision,
      });
      await read(a, { view: 'topics' }, 409);
      await command(a, input, 409);
      await command(
        a,
        {
          operation: 'article.start',
          topicId: saved.result.topic.id,
          expectedRevision: saved.result.topic.revision,
          requirements: '核对已撤销的固定参考',
          references: [],
        },
        409,
      );
    });

    it('preserves deliverables when removing an image or deleting an article and rejects fabricated image generation receipts', async () => {
      const a = await actor();
      await install(a);
      let article = await draft(a);
      const imageFile = await pictureFile(a),
        imageId = imageFile.objectId,
        versionId = imageFile.versionId;
      const image = {
        file: { ...imageFile, objectId: imageId, versionId },
        source: 'uploaded',
      };
      const added = await command(a, {
        operation: 'article.image.add',
        articleId: article.id,
        expectedRevision: article.revision,
        image,
      });
      if (added.result.kind !== 'article') throw Error('Expected article');
      article = added.result.article;
      expect(article.images).toEqual([image]);
      await command(
        a,
        {
          operation: 'article.image.add',
          articleId: article.id,
          expectedRevision: article.revision,
          image: { ...image, source: 'generated', operationId: randomUUID() },
        },
        409,
      );
      const removed = await command(a, {
        operation: 'article.image.remove',
        articleId: article.id,
        expectedRevision: article.revision,
        versionId,
      });
      if (removed.result.kind !== 'article') throw Error('Expected article');
      article = removed.result.article;
      expect(article.images).toEqual([]);
      await command(a, {
        operation: 'article.delete',
        articleId: article.id,
        expectedRevision: article.revision,
      });
      expect(
        (
          await f.db`select deleted_at from allrice_storage_objects where id=${imageId}`
        )[0]!.deleted_at,
      ).toBeNull();
      expect(
        await f.db`select id from allrice_deliverable_versions where id=${versionId}`,
      ).toHaveLength(1);
    });

    it('reads a complete local DST month beyond 201 and paginates tied/sub-millisecond creation times without loss', async () => {
      const a = await actor();
      await install(a);
      await f.db`with topics as (
      insert into allrice_brand_media_topics
        (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id,created_at)
      select gen_random_uuid(),${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${a.scope.instanceId},
        jsonb_build_object('title','月排期'||n,'summary','合成月历'),'月历验收',${a.base.task.runId},
        '2026-11-10T12:00:00.123Z'::timestamptz+(n%103)*interval '1 microsecond'
      from generate_series(1,209) n returning id,candidate,created_at
    ) insert into allrice_brand_media_articles(id,organization_id,workspace_id,owner_id,instance_id,topic_id,title,created_at)
      select gen_random_uuid(),${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${a.scope.instanceId},id,candidate->>'title',created_at from topics`;
      await f.db`update allrice_brand_media_articles set state='scheduled',revision=revision+1,
      planned_at='2026-03-20T12:00:00Z',timezone='America/Los_Angeles' where instance_id=${a.scope.instanceId} and revision=1`;
      const edges = [
        '2026-03-01T07:59:59Z',
        '2026-03-01T08:00:00Z',
        '2026-04-01T06:59:59Z',
        '2026-04-01T07:00:00Z',
      ];
      const rows = await f.db<
        { id: string }[]
      >`select id from allrice_brand_media_articles where instance_id=${a.scope.instanceId} order by id limit 4`;
      for (let i = 0; i < edges.length; i++)
        await f.db`update allrice_brand_media_articles set planned_at=${edges[i]!},revision=revision+1
      where id=${rows[i]!.id} and revision=2`;
      const month = await read(a, {
        view: 'calendar',
        month: '2026-03',
        timezone: 'America/Los_Angeles',
      });
      if (month.view !== 'calendar') throw Error('Expected calendar');
      expect(month.items).toHaveLength(207);
      const ids = month.items.map((x) => x.id);
      expect(ids).toContain(rows[1]!.id);
      expect(ids).toContain(rows[2]!.id);
      expect(ids).not.toContain(rows[0]!.id);
      expect(ids).not.toContain(rows[3]!.id);
      let cursor: { createdAt: string; id: string } | null = null;
      const all: string[] = [],
        sizes: number[] = [];
      do {
        const page = await read(a, {
          view: 'articles',
          state: 'scheduled',
          ...(cursor ? { cursor: JSON.stringify(cursor) } : {}),
        });
        if (page.view !== 'articles') throw Error('Expected article page');
        all.push(...page.items.map((x) => x.id));
        sizes.push(page.items.length);
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(sizes).toEqual([100, 100, 9]);
      expect(new Set(all).size).toBe(209);
      const ordered = await f.db<
        { id: string }[]
      >`select id from allrice_brand_media_articles where instance_id=${a.scope.instanceId} order by created_at desc,id desc`;
      expect(all).toEqual(ordered.map((x) => x.id));
      expect(await read(a, { view: 'topics' })).toMatchObject({
        items: [],
        nextCursor: null,
      });
    });

    it('publishes the BrandMedia first view from one snapshot and pins its sources through delivery', async () => {
      const a = await actor();
      const { binding } = await install(a);
      const source = await reference(a);
      const article = await draft(a, [source]);
      await command(a, {
        operation: 'article.publication',
        requestId: randomUUID(),
        articleId: article.id,
        expectedRevision: article.revision,
        change: { action: 'schedule', schedule },
      });
      const brand = await mutateBrandContent(a.context, {
        ...a.scope,
        operation: 'context.save',
        requestId: randomUUID(),
        expectedRevision: 0,
        name: 'H3 合成品牌',
        content: {
          audience: '测试读者',
          tone: '清楚',
          requirements: '只用当前员工的品牌资料',
          facts: [{ id: 'h3', text: '合成品牌事实' }],
        },
      });
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          {
            organizationId: a.context.organizationId,
            personId: a.context.actor.id,
          },
        ],
      };
      await f.db`insert into allrice_settings(scope_type,key,value) values('system','d_entry_rollout_policy',${f.db.json(policy)})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      try {
        const selection = {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
        };
        const thread = await createChatSession(a.context, selection, {
          executionGeneration: '4.0',
        });
        const identity = await requireDEntryNativeIdentity(a.context, {
          ...selection,
          threadId: thread.id,
        });
        const calendar = {
          month: schedule.plannedAt.slice(0, 7),
          timezone: schedule.timezone,
        };
        const active = new AbortController().signal;
        const probe = createReadPathProbe(f.db);
        const root = {
          ...selection,
          threadId: thread.id,
          organizationId: identity.organizationId,
          personId: identity.personId,
          vmId: randomUUID(),
          nativeWorkspaceId: 'brand-media-fixture',
          nativeSessionId: 'brand-media-fixture-thread',
        };
        async function open(
          target = root,
          db = f.db,
          beforeWrite?: (check: () => void) => void,
        ) {
          let result: BrandMediaWorkspaceBootstrapResult | undefined;
          await publishDEntryBrandMediaBootstrap(
            a.context,
            target,
            calendar,
            active,
            async () => {},
            (snapshot, check) => {
              beforeWrite?.(check);
              check();
              result = snapshot;
            },
            db,
          );
          return result;
        }
        const first = performance.now();
        const snapshot = await open(root, probe.db);
        const firstMs = performance.now() - first;
        expect(snapshot).toMatchObject({
          identity,
          bindingRevision: binding.revision,
          context: {
            brands: [{ id: brand.result.brandId, name: 'H3 合成品牌' }],
          },
          calendar: {
            view: 'calendar',
            complete: true,
            items: [{ id: article.id, revision: article.revision + 1 }],
          },
        });
        expect(probe.transactions).toEqual([
          { index: 0, xid: expect.any(String) },
        ]);
        const scope = {
          ...a.scope,
          organizationId: identity.organizationId,
          ownerId: identity.personId,
        };
        const proof = {
          kind: 'article' as const,
          id: article.id,
          revision: article.revision + 1,
        };
        const history = () =>
          f.db.begin((tx) =>
            authorizeAccountBrandMediaHistory(
              tx,
              a.context,
              root,
              [proof],
              true,
            ),
          );
        const rolledBack = Error(
          'Keep the fixture article after checking deletion',
        );
        const remove = () =>
          f.db.begin(async (tx) => {
            await tx`set local statement_timeout = '800ms'`;
            const result = await applyBrandMediaUserCommand(tx, scope, {
              ...a.scope,
              operation: 'article.delete',
              requestId: randomUUID(),
              articleId: article.id,
              expectedRevision: proof.revision,
            });
            expect(result).toEqual({ kind: 'deleted', id: article.id });
            throw rolledBack;
          });
        async function recordLocks(run: () => Promise<unknown>) {
          const original = f.db.options.debug;
          const locks: string[] = [];
          f.db.options.debug = (_connection, sql) => {
            const relation =
              /\bfrom allrice_brand_media_(topics|articles)\s+where\b/i.exec(
                sql,
              )?.[1];
            if (relation && /\bfor (?:share|update)\b/i.test(sql)) {
              expect(sql).toMatch(/order by id\s+for (?:share|update) nowait/i);
              locks.push(relation);
            }
          };
          try {
            await run();
            return locks;
          } finally {
            f.db.options.debug = original;
          }
        }
        const bootstrapLocks = await recordLocks(open);
        const historyLocks = await recordLocks(async () => {
          expect(await history()).toMatchObject({ allowed: [proof] });
        });
        const deleteLocks = await recordLocks(async () => {
          await expect(remove()).rejects.toBe(rolledBack);
        });
        for (const locks of [bootstrapLocks, historyLocks, deleteLocks])
          expect(locks).toEqual(['topics', 'articles']);
        await f.db.begin(async (holder) => {
          await holder`select id from allrice_brand_media_topics where id=${article.topicId} for update`;
          for (const read of [open, history, remove]) {
            expect(
              await recordLocks(async () => {
                await expect(read()).rejects.toMatchObject({ code: '55P03' });
              }),
            ).toEqual(['topics']);
          }
        });
        console.info(
          '[brand-media-lock-order] isolated PostgreSQL',
          JSON.stringify({
            bootstrap: bootstrapLocks,
            history: historyLocks,
            delete: deleteLocks,
            contendedSqlState: '55P03',
          }),
        );
        const pinned = createReadPathProbe(f.db, {
          beforeCommit: async () => {
            // The archived reference cannot race across the output boundary.
            await expect(f.db`select id from allrice_knowledge_sources
            where id=${source.sourceId} for update nowait`).rejects.toMatchObject(
              { code: '55P03' },
            );
          },
        });
        let confirmDuringPublication: (() => void) | undefined;
        await open(root, pinned.db, (check) => {
          confirmDuringPublication = check;
        });
        expect(confirmDuringPublication).toThrow(DataAccessError);
        await expect(
          open(root, f.db, (check) => {
            const pastTransactionDeadline = performance.now() + 3000;
            const clock = vi
              .spyOn(performance, 'now')
              .mockReturnValue(pastTransactionDeadline);
            try {
              check();
            } finally {
              clock.mockRestore();
            }
          }),
        ).rejects.toMatchObject({ name: 'TimeoutError' });
        const samples: number[] = [];
        for (let i = 0; i < 20; i++) {
          const started = performance.now();
          expect(await open()).toEqual(snapshot);
          samples.push(performance.now() - started);
        }
        const ordered = samples.toSorted((a, b) => a - b);
        console.info(
          '[brand-media-bootstrap] isolated PostgreSQL',
          JSON.stringify({
            firstMs,
            warmCount: samples.length,
            p50Ms: ordered[9],
            p95Ms: ordered[18],
            samples,
          }),
        );
        async function scheduleManual(
          count: number,
          microseconds: number,
          references: BrandMediaTopic['references'],
        ) {
          const created = await f.db<{ id: string }[]>`with new_topics as (
            insert into allrice_brand_media_topics
              (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id,publication_platform)
            select gen_random_uuid(),${identity.organizationId},${identity.workspaceId},${identity.personId},${identity.employeeInstanceId},
              jsonb_build_object('title','H3 首屏 '||n,'summary','合成月历'),'合成月历',null,'wechat'
            from generate_series(1,${count}::int) n returning id,candidate
          ) insert into allrice_brand_media_articles
            (id,organization_id,workspace_id,owner_id,instance_id,topic_id,title,reference_pins)
            select gen_random_uuid(),${identity.organizationId},${identity.workspaceId},${identity.personId},${identity.employeeInstanceId},id,candidate->>'title',${f.db.json(references)}
            from new_topics returning id`;
          await f.db`update allrice_brand_media_articles set revision=revision+1,
            state='scheduled',planned_at=${schedule.plannedAt}::timestamptz-${microseconds}::int*interval '1 microsecond',timezone=${schedule.timezone}
            where id=any(${created.map(({ id }) => id)}::uuid[])`;
        }
        await scheduleManual(12, 3, []);
        const partial = await open();
        expect(partial?.calendar.complete).toBe(false);
        expect(partial?.calendar.items).toHaveLength(12);
        expect(partial?.calendar.items.map((item) => item.id)).not.toContain(
          article.id,
        );
        const [publication] = await f.db<{ revision: number }[]>`select revision
          from allrice_workbench_file_policies where reference_source_id=${source.sourceId}`;
        await changeReferencePublication(a.context, source.sourceId, {
          workspaceId: a.scope.workspaceId,
          requestId: randomUUID(),
          action: 'delete',
          expectedRevision: publication!.revision,
        });
        await f.db.begin(async (tx) => {
          await tx`select id from allrice_brand_media_articles where id=${article.id} for update`;
          expect((await open())?.calendar).toEqual(partial?.calendar);
        });
        await scheduleManual(6, 4, [source]);
        // Exit the first SQL page within tied microseconds and skip every
        // unavailable source. These records must not change the visible page.
        await f.db.begin(async (tx) => {
          await tx`select id from allrice_brand_media_articles where instance_id=${identity.employeeInstanceId}
            and planned_at=${schedule.plannedAt}::timestamptz-interval '4 microseconds' for update`;
          const filtered = await open();
          expect(filtered?.calendar).toEqual(partial?.calendar);
        });
        await expect(
          open({ ...root, personId: randomUUID() }),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await f.db`update allrice_employee_module_bindings set revoked_at=now(),revision=revision+1
          where organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
            and owner_id=${identity.personId} and instance_id=${identity.employeeInstanceId}
            and module_id=${brandMediaRelease.moduleId}`;
        await expect(open()).rejects.toMatchObject({
          code: 'module_unavailable',
        });
        const receipt = vi.fn();
        const withLoginHeld = createReadPathProbe(f.db, {
          beforeCommit: async () => {
            await expect(f.db`select id from allrice_sessions where id=${a.context.sessionId!}
            for update nowait`).rejects.toMatchObject({ code: '55P03' });
          },
        });
        await publishDEntryBrandMediaLoginReceipt(
          a.context,
          active,
          (assertLive) => {
            assertLive();
            receipt();
          },
          withLoginHeld.db,
        );
        expect(receipt).toHaveBeenCalledOnce();
        await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${a.context.sessionId}`;
        await expect(
          publishDEntryBrandMediaLoginReceipt(
            a.context,
            active,
            () => {
              receipt();
            },
            f.db,
          ),
        ).rejects.toMatchObject({ code: 'authentication_required' });
        expect(receipt).toHaveBeenCalledOnce();
      } finally {
        await f.db`delete from allrice_settings where scope_type='system'
          and key='d_entry_rollout_policy' and value->>'revision'=${policy.revision}`;
      }
    }, 30_000);

    it('bounds the BrandMedia cutover read while another connection holds an exclusive settings lock', async () => {
      const blocker = await f.db.reserve();
      const watchdog = new AbortController();
      let checking: Promise<void> | undefined;
      try {
        await blocker`begin`;
        await blocker`lock table allrice_settings in access exclusive mode`;
        checking = assertDEntryCutoverOpen(
          'account',
          new AbortController().signal,
        );
        const outcome = await Promise.race([
          checking.catch((error: unknown) => error),
          delay(3500, 'cutover read is still waiting', {
            signal: watchdog.signal,
          }),
        ]);
        expect(outcome).toMatchObject({ code: '55P03' });
      } finally {
        watchdog.abort();
        try {
          await blocker`rollback`;
        } finally {
          blocker.release();
          if (checking) await Promise.allSettled([checking]);
        }
      }
    }, 10_000);

    it('rejects a BrandMedia snapshot taken before the account cutover froze', async () => {
      const cutover = {
        cutoverId: randomUUID(),
        fence: 'isolated-brand-media-cutover',
        plan: 'a'.repeat(64),
        generation: '1',
      };
      const [marker] = await f.db<
        { id: string }[]
      >`insert into allrice_settings(scope_type,key,value)
        values('system','d_entry_account_cutover',${f.db.json({ ...cutover, state: 'new-open', activation: 'b'.repeat(64) })}) returning id`;
      try {
        const signal = new AbortController().signal;
        await assertDEntryCutoverOpen('account', signal);
        await expect(
          f.db.begin('isolation level repeatable read', async (tx) => {
            await tx`select value from allrice_settings where id=${marker!.id}`;
            await f.db`update allrice_settings set value=${f.db.json({ ...cutover, state: 'frozen' })}
            where id=${marker!.id}`;
            await assertDEntryBrandMediaCutoverAdmission(tx);
          }),
        ).rejects.toMatchObject({ code: '40001' });
        await expect(
          assertDEntryCutoverOpen('account', signal),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
      } finally {
        await f.db`delete from allrice_settings where id=${marker!.id}`;
      }
    });

    it('reads populated module/topic/article/reference/file paths without row locks while human writes still hold the binding gate', async () => {
      const a = await actor();
      await install(a);
      const pinned = await file(a),
        selected = await reference(a);
      const references: BrandMediaTopic['references'] = [
        { origin: 'file', file: pinned },
        selected,
      ];
      await topic(a, { references });
      const article = await draft(a, references);
      await f.db`update allrice_brand_media_articles set body_file=${f.db.json(pinned)},revision=revision+1
        where id=${article.id} and revision=1`;
      const lastSeen = new Date('2000-01-01T00:00:00.000Z');
      await f.db`update allrice_sessions set last_seen_at=${lastSeen}
        where id=${a.context.sessionId}`;
      const denialAudits = () =>
        f.db`select id from allrice_audit_events
          where actor_id=${a.context.actor.id} and action='tenant_context.select'
          order by id`;
      const beforeReads = await denialAudits();
      const reader = createReadPathProbe(f.db);
      const database = vi.mocked(client.getDatabase);
      database.mockReturnValue(reader.db);
      try {
        expect(
          (await catalog.GET(request(a, 'modules'), params(a.scope.instanceId)))
            .status,
        ).toBe(200);
        // The catalog checks the existing management scope before and after
        // its awaited application build read; neither check locks rows.
        expect(reader.transactions).toEqual([
          { index: 0, xid: null },
          { index: 1, xid: null },
        ]);
        const queries: Record<string, string>[] = [
          { view: 'topics' },
          { view: 'articles' },
          { view: 'article', articleId: article.id },
          { view: 'calendar', month: '2026-11', timezone: 'Asia/Shanghai' },
        ];
        for (const query of queries) {
          const before = reader.transactions.length;
          await read(a, query);
          expect(reader.transactions.slice(before)).toEqual([
            { index: before, xid: null },
          ]);
        }
        const denied = request(a, 'modules');
        denied.headers.set('x-allrice-workspace-id', randomUUID());
        expect(
          (await catalog.GET(denied, params(a.scope.instanceId))).status,
        ).toBe(403);
        const status = new Request(
          'https://example.test/api/v1/d-entry/account/status',
          { method: 'POST', headers: denied.headers },
        );
        expect(
          (
            await accountControl(status, {
              params: Promise.resolve({ operation: 'status' }),
            })
          ).status,
        ).toBe(403);
        reader.expectNoRowLocks();
        expect(reader.transactions).toHaveLength(6);
      } finally {
        database.mockReturnValue(f.db);
      }
      const [session] = await f.db<{ last_seen_at: Date }[]>`
        select last_seen_at from allrice_sessions where id=${a.context.sessionId}`;
      expect(session?.last_seen_at).toEqual(lastSeen);
      expect(await denialAudits()).toEqual(beforeReads);
      const writer = createReadPathProbe(f.db, {
        beforeCommit: async () => {
          await expect(
            f.db.begin(async (tx) => {
              await tx`select module_id from allrice_employee_module_bindings
            where organization_id=${a.context.organizationId} and workspace_id=${a.scope.workspaceId}
              and owner_id=${a.context.actor.id} and instance_id=${a.scope.instanceId}
              and module_id=${brandMediaRelease.moduleId} for update nowait`;
            }),
          ).rejects.toMatchObject({ code: '55P03' });
        },
      });
      database.mockReturnValue(writer.db);
      try {
        await command(a, topicInput(a));
        expect(writer.transactions.some((t) => t.xid !== null)).toBe(true);
      } finally {
        database.mockReturnValue(f.db);
      }
    });

    it.each(['pin', 'body', 'image', 'replay'] as const)(
      'holds the existing %s file policy through final validation and commit, then denies the revoked request',
      async (kind) => {
        const { a, b, pinned, input } = await filePolicyCase(kind);
        let revocation: Promise<void> | undefined;
        let revocationError: unknown;
        let revokeCommitted = false;
        const writer = createReadPathProbe(f.db, {
          beforeCommit: async (tx) => {
            const [writerPid] = await tx`select pg_backend_pid() pid`;
            let announce!: (pid: number) => void;
            const started = new Promise<number>((resolve) => {
              announce = resolve;
            });
            revocation = f.db
              .begin(async (other) => {
                const [pid] = await other`select pg_backend_pid() pid`;
                announce(pid!.pid);
                await other`update allrice_workbench_file_policies set owner_id=${b.context.actor.id},revision=revision+1
                where object_id=${pinned.objectId} and organization_id=${a.context.organizationId}
                  and workspace_id=${a.scope.workspaceId} and owner_id=${a.context.actor.id}`;
              })
              .then(
                () => {
                  revokeCommitted = true;
                },
                (error) => {
                  revocationError = error;
                },
              );
            await expectBlocked(await started, writerPid!.pid);
            expect(revokeCommitted).toBe(false);
          },
        });
        const database = vi.mocked(client.getDatabase);
        database.mockReturnValue(writer.db);
        let result;
        try {
          result = await command(a, input);
        } finally {
          database.mockReturnValue(f.db);
          await revocation;
        }
        expect(revocationError).toBeUndefined();
        expect(revokeCommitted).toBe(true);
        expect(result.replayed).toBe(kind === 'replay');
        const before = await businessState(a);
        await command(a, input, 403);
        expect(await businessState(a)).toEqual(before);
      },
    );

    it.each(['pin', 'body', 'image', 'replay'] as const)(
      'waits for an earlier %s policy revocation and rejects the pending write or replay without persistence',
      async (kind) => {
        const { a, b, pinned, input } = await filePolicyCase(kind);
        const before = await businessState(a);
        let announce!: (pid: number) => void;
        const started = new Promise<number>((resolve) => {
          announce = resolve;
        });
        const writer = createReadPathProbe(f.db, {
          afterStart: async (tx) => {
            const [pid] = await tx`select pg_backend_pid() pid`;
            announce(pid!.pid);
          },
        });
        const database = vi.mocked(client.getDatabase);
        let response: Promise<Response> | undefined;
        try {
          await f.db.begin(async (other) => {
            const [revokerPid] = await other`select pg_backend_pid() pid`;
            await other`update allrice_workbench_file_policies set owner_id=${b.context.actor.id},revision=revision+1
              where object_id=${pinned.objectId} and organization_id=${a.context.organizationId}
                and workspace_id=${a.scope.workspaceId} and owner_id=${a.context.actor.id}`;
            database.mockReturnValue(writer.db);
            response = business.POST(
              request(a, 'brand-media', { ...a.scope, ...input }),
              params(a.scope.instanceId),
            );
            await expectBlocked(
              await Promise.race([
                started,
                response.then(() => {
                  throw Error(
                    'request completed before entering its transaction',
                  );
                }),
              ]),
              revokerPid!.pid,
            );
          });
          expect((await response!).status).toBe(403);
        } finally {
          database.mockReturnValue(f.db);
          await response;
        }
        expect(await businessState(a)).toEqual(before);
      },
    );

    it('keeps core-table access out of the business repository', async () => {
      const repo = await readFile(
        new URL(
          '../../../packages/database/src/brand-media/repository.ts',
          import.meta.url,
        ),
        'utf8',
      );
      expect([...new Set(repo.match(/allrice_[a-z_]+/g))].sort()).toEqual([
        'allrice_brand_media_articles',
        'allrice_brand_media_topics',
      ]);
      const imports = [...repo.matchAll(/from ['"]([^'"]+)['"]/g)].map(
        (m) => m[1],
      );
      expect(imports).toEqual([
        'node:crypto',
        'node:util',
        'postgres',
        '@allrice/contracts',
        './errors.ts',
      ]);
    });

    it('serves current Run IDs beyond the first authorized session page without crossing login scope', async () => {
      const a = await generationActor();
      const sent = await generate(a);
      for (let n = 0; n < 31; n++)
        await createChatSession(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeAssignmentId: a.assignmentId,
          title: `Newer idle session ${n}`,
        });
      const list = async (owner: Actor, query = '') => {
        const authenticated = request(owner, 'modules');
        return sessionListHttp.GET(
          new Request(
            `https://example.test/api/v1/sessions?workspaceId=${a.scope.workspaceId}${query}`,
            { headers: authenticated.headers },
          ),
        );
      };
      const firstResponse = await list(a);
      expect(firstResponse.status).toBe(200);
      const first = await firstResponse.json();
      expect(first.sessions).toHaveLength(30);
      expect(
        first.sessions.some(
          (row: { id: string }) => row.id === sent.userMessage.sessionId,
        ),
      ).toBe(false);
      const deeperResponse = await list(
        a,
        `&cursor=${encodeURIComponent(first.nextCursor)}`,
      );
      expect(deeperResponse.status).toBe(200);
      expect((await deeperResponse.json()).sessions).toContainEqual(
        expect.objectContaining({
          id: sent.userMessage.sessionId,
          ownerId: a.context.actor.id,
          running: true,
          activeRunIds: [sent.run.id],
        }),
      );
      const cancellation = await cancelRun(
        a.context,
        a.scope.workspaceId,
        sent.run.id,
        {
          reason: 'Synthetic HTTP activity cleanup',
        },
      );
      expect(cancellation).toMatchObject({
        status: 'queued',
        cancelRequestedAt: expect.any(String),
      });
      const stoppingResponse = await list(
        a,
        `&cursor=${encodeURIComponent(first.nextCursor)}`,
      );
      expect(stoppingResponse.status).toBe(200);
      expect((await stoppingResponse.json()).sessions).toContainEqual(
        expect.objectContaining({
          id: sent.userMessage.sessionId,
          running: true,
          activeRunIds: [sent.run.id],
        }),
      );
      await maintainQueue();
      expect(
        await getRun(a.context, a.scope.workspaceId, sent.run.id),
      ).toMatchObject({
        status: 'canceled',
      });
      const terminalResponse = await list(
        a,
        `&employeeInstanceId=${a.scope.instanceId}`,
      );
      expect(terminalResponse.status).toBe(200);
      const terminal = await terminalResponse.json();
      // The employee page is still paginated; follow its cursor to the old row.
      const finalResponse = await list(
        a,
        `&employeeInstanceId=${a.scope.instanceId}&cursor=${encodeURIComponent(terminal.nextCursor)}`,
      );
      expect(finalResponse.status).toBe(200);
      expect([
        ...terminal.sessions,
        ...(await finalResponse.json()).sessions,
      ]).toContainEqual(
        expect.objectContaining({
          id: sent.userMessage.sessionId,
          running: false,
          activeRunIds: [],
        }),
      );
      const other = await actor();
      const denied = await list(other);
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.code).toBe('AUTHORIZATION_DENIED');
      browser.token = '';
      expect(
        (
          await sessionListHttp.GET(
            new Request(
              `https://example.test/api/v1/sessions?workspaceId=${a.scope.workspaceId}`,
            ),
          )
        ).status,
      ).toBe(401);
    });

    async function generationActor(
      tools = [
        'workspace.export.create',
        'workspace.skill.read',
        'workspace.document.read',
      ],
      denied: string[] = [],
    ) {
      const a = await actor(),
        versionId = randomUUID();
      const manifest = EmployeeDefinitionSchema.parse({
        ...a.manifest,
        capabilityBindings: {
          ...a.manifest.capabilityBindings,
          toolNames: tools,
        },
        securityPolicy: {
          ...a.manifest.securityPolicy,
          deniedCapabilities: denied,
        },
      });
      await f.db`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
        select ${versionId},organization_id,workspace_id,employee_id,version+1,name,model,system_prompt,capabilities,
          ${employeeManifestChecksum(manifest)},${f.db.json(manifest)},provider_snapshot from allrice_employee_versions where id=${a.currentVersionId}`;
      await f.db`update allrice_employee_assignments set employee_version_id=${versionId} where id=${a.assignmentId}`;
      a.manifest = manifest;
      a.currentVersionId = versionId;
      await install(a);
      return a;
    }
    const candidateIntent = (a: Actor, patch: object = {}) => ({
      ...a.scope,
      requestId: randomUUID(),
      operation: 'candidates',
      direction: '参考已选资料，想几个新品选题',
      references: [],
      ...patch,
    });
    async function generate(
      a: Actor,
      input: Record<string, unknown> = candidateIntent(a),
      status = 200,
    ) {
      const response = await business.POST(
        request(a, 'brand-media', input),
        params(a.scope.instanceId),
      );
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(status);
      return result as {
        run: RunSnapshot;
        userMessage: { id: string; sessionId: string };
        created: boolean;
        delivery: string;
        fallbackRunId: string | null;
        error?: { code: string; message: string };
      };
    }
    it('denies legacy BrandMedia writes and generation after a qualified employee becomes a platform administrator', async () => {
      const a = await generationActor();
      const allowed = await generate(a);
      expect(allowed.created).toBe(true);
      const [owner] =
        await f.db`select email from allrice_users where id=${a.context.actor.id}`;
      const platformEmails = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
      const persisted = () => f.db`select
        (select count(*) from allrice_chat_sessions where owner_id=${a.context.actor.id}) sessions,
        (select count(*) from allrice_messages where owner_id=${a.context.actor.id}) messages,
        (select count(*) from allrice_runs where owner_id=${a.context.actor.id}) runs`;
      const before = await persisted();
      process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = owner!.email;
      try {
        await command(a, topicInput(a), 403);
        expect((await generate(a, candidateIntent(a), 403)).error?.code).toBe(
          'AUTHORIZATION_DENIED',
        );
        expect(await persisted()).toEqual(before);
      } finally {
        if (platformEmails === undefined)
          delete process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
        else process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = platformEmails;
      }
    });
    it.each(['release', 'login'] as const)(
      'refuses the first legacy BrandMedia Run on a %s change between message persistence and enqueue',
      async (change) => {
        const a = await generationActor();
        const intent = candidateIntent(a);
        const before =
          await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
        const enqueue = runtimeQueue.enqueueRun;
        const authorityChange = vi
          .spyOn(runtimeQueue, 'enqueueRun')
          .mockImplementationOnce(async (context, input, options) => {
            if (change === 'login') {
              expect(context.sessionId).toBe(a.context.sessionId);
              await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${context.sessionId}`;
            } else {
              const policy = {
                revision: randomUUID(),
                defaultGeneration: '3.x',
                selections: [
                  {
                    organizationId: a.context.organizationId,
                    personId: a.context.actor.id,
                  },
                ],
              };
              await f.db`insert into allrice_settings(scope_type,key,value) values('system','d_entry_rollout_policy',${f.db.json(policy)})
              on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
            }
            return enqueue(context, input, options);
          });
        try {
          expect((await generate(a, intent, 403)).error?.code).toBe(
            'AUTHORIZATION_DENIED',
          );
          expect(authorityChange).toHaveBeenCalledOnce();
          expect(
            await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
          ).toEqual(before);
        } finally {
          authorityChange.mockRestore();
        }
      },
    );
    it('cannot fail a reply admitted by another valid login when the original login is revoked', async () => {
      const a = await generationActor();
      const another = await createSession(a.context.actor.id);
      const authorized = (await authenticateSession(another.token, {
        organizationId: a.context.organizationId,
        workspaceId: a.scope.workspaceId,
      }))!;
      const enqueue = runtimeQueue.enqueueRun;
      let admittedRunId: string | undefined;
      const race = vi
        .spyOn(runtimeQueue, 'enqueueRun')
        .mockImplementationOnce(async (context, input, options) => {
          const admitted = await enqueue(authorized, input, options);
          expect(admitted.created).toBe(true);
          admittedRunId = admitted.run.id;
          await f.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${context.sessionId}`;
          return enqueue(context, input, options);
        });
      try {
        expect((await generate(a, candidateIntent(a), 403)).error?.code).toBe(
          'AUTHORIZATION_DENIED',
        );
        expect(race).toHaveBeenCalledOnce();
        expect(admittedRunId).toBeDefined();
        expect(
          await f.db`select m.status,m.error_code from allrice_employee_runs e
          join allrice_messages m on m.id=e.assistant_message_id
          where e.run_id=${admittedRunId!} and m.owner_id=${a.context.actor.id}`,
        ).toEqual([{ status: 'pending', error_code: null }]);
      } finally {
        race.mockRestore();
      }
    });
    it('does not return a replayed legacy receipt after the account becomes a platform administrator', async () => {
      const a = await generationActor();
      const intent = candidateIntent(a);
      const original = await generate(a, intent);
      const [user] =
        await f.db`select email from allrice_users where id=${a.context.actor.id}`;
      const setting = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
      const platformEmail = `platform-${randomUUID()}@example.test`;
      const getRun = runtimeQueue.getRun;
      const replay = vi
        .spyOn(runtimeQueue, 'getRun')
        .mockImplementationOnce(async (...args) => {
          const run = await getRun(...args);
          expect(run.id).toBe(original.run.id);
          await f.db`update allrice_users set email=${platformEmail} where id=${a.context.actor.id}`;
          return run;
        });
      process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = platformEmail;
      try {
        expect((await generate(a, intent, 403)).error?.code).toBe(
          'AUTHORIZATION_DENIED',
        );
        expect(replay).toHaveBeenCalledOnce();
      } finally {
        replay.mockRestore();
        await f.db`update allrice_users set email=${user!.email} where id=${a.context.actor.id}`;
        if (setting === undefined)
          delete process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
        else process.env.ALLRICE_PLATFORM_ADMIN_EMAILS = setting;
      }
    });
    async function execution(
      a: Actor,
      sent: Pick<Awaited<ReturnType<typeof generate>>, 'run' | 'userMessage'>,
    ) {
      const workerId = randomUUID(),
        leaseToken = randomUUID();
      const [job] =
        await f.db`update allrice_jobs set status='claimed',worker_id=${workerId},lease_token=${leaseToken},claimed_at=clock_timestamp(),heartbeat_at=clock_timestamp(),lease_expires_at=clock_timestamp()+interval '5 minutes',available_at=clock_timestamp()
        where run_id=${sent.run.id} returning id`;
      const running = await startClaimedJob(workerId, job!.id, leaseToken);
      expect(running).not.toBeNull();
      const frozen = await resolveEmployeeExecution({
        organizationId: a.context.organizationId,
        workspaceId: a.scope.workspaceId,
        ownerId: a.context.actor.id,
        runId: sent.run.id,
      });
      return {
        context: running!.context,
        sessionId: sent.userMessage.sessionId,
        userMessageId: sent.userMessage.id,
        managedBrowserJobAttempt: running!.job.attempt,
        managedBrowserJobLeaseToken: leaseToken,
        capabilities: frozen.grantedCapabilities,
        nativeSkills: frozen.nativeSkills,
        storageRoot: f.storageRoot,
      };
    }
    async function productionContentGuard(
      a: Actor,
      sent: Pick<Awaited<ReturnType<typeof generate>>, 'run' | 'userMessage'>,
      run: Awaited<ReturnType<typeof execution>>,
    ) {
      const source = await readFile(
        new URL('../../worker/src/jobs/employee-run.ts', import.meta.url),
        'utf8',
      );
      const ast = ts.createSourceFile(
        'employee-run.ts',
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      const initializers: ts.Expression[] = [];
      const visit = (node: ts.Node) => {
        if (
          ts.isVariableDeclaration(node) &&
          node.name.getText(ast) === 'contentGuard' &&
          node.initializer
        )
          initializers.push(node.initializer);
        ts.forEachChild(node, visit);
      };
      visit(ast);
      expect(initializers).toHaveLength(1);
      // The real handler also passes this exact object into HarnessExecutionInput.
      expect(source).toContain('...contentGuard,');
      const scope = {
        organizationId: a.context.organizationId,
        workspaceId: a.scope.workspaceId,
        ownerId: a.context.actor.id,
        sessionId: sent.userMessage.sessionId,
        runId: sent.run.id,
      };
      const contentRuntime = await prepareEmployeeContentContext(scope);
      const resolved = await resolveEmployeeExecution(scope);
      await acquireConversationRuntime({
        ...scope,
        workerId: run.context.worker.id,
        configChecksum: employeeManifestChecksum(a.manifest),
        compactThresholdTokens: 40000,
      });
      const code = ts.transpileModule(`(${initializers[0]!.getText(ast)})`, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.None,
        },
      }).outputText;
      const { HandlerError } = await import(
        new URL('../../worker/src/errors.ts', import.meta.url).href
      );
      return runInNewContext(code, {
        contentRuntime,
        resolved,
        hasBrandMediaGrant:
          resolved.executionSnapshot?.schemaVersion === 2 &&
          !!resolved.executionSnapshot.modules?.some(
            (module) => module.release.moduleId === brandMediaModule.id,
          ),
        execution: { context: run.context },
        contentScope: scope,
        workflowLease: {
          workerId: run.context.worker.id,
          jobId: run.context.jobId,
          leaseToken: run.managedBrowserJobLeaseToken,
        },
        assertEmployeeContentContext,
        EmployeeRuntimeContentError,
        HandlerError,
        appendJobEvent: async () => {},
        contentEvidence: undefined,
      }) as { generationId: string; check: () => Promise<void> };
    }
    async function broker(
      input: Awaited<ReturnType<typeof execution>>,
      name: string,
      args: Record<string, unknown>,
      callId: string = randomUUID(),
    ) {
      const path = new URL('../../worker/src/tool-broker.ts', import.meta.url)
        .href;
      const { executeRiceTool } = (await import(path)) as {
        executeRiceTool: (
          input: object,
        ) => Promise<{ modelContent: string; summary: string }>;
      };
      return executeRiceTool({
        ...input,
        call: { id: callId, name, arguments: args },
      });
    }
    async function finish(runId: string) {
      const [job] = await f.db<
        { id: string; worker_id: string; lease_token: string }[]
      >`select id,worker_id,lease_token from allrice_jobs where run_id=${runId} and status='running'`;
      expect(job).toBeDefined();
      await completeJob({
        workerId: job!.worker_id,
        jobId: job!.id,
        leaseToken: job!.lease_token,
        result: {},
      });
      expect(
        await f.db`select j.status,j.worker_id,j.lease_token,j.claimed_at,j.heartbeat_at,j.lease_expires_at,r.state,er.status employee_status
          from allrice_jobs j join allrice_runs r on r.id=j.run_id join allrice_employee_runs er on er.run_id=r.id where r.id=${runId}`,
      ).toMatchObject([
        {
          status: 'succeeded',
          worker_id: null,
          lease_token: null,
          claimed_at: null,
          heartbeat_at: null,
          lease_expires_at: null,
          state: 'succeeded',
          employee_status: 'succeeded',
        },
      ]);
    }
    const sampleCandidates = {
      candidates: [
        { title: '下班后的十分钟', summary: '面向通勤上班族' },
        { title: '冬日新品故事', summary: '面向已有客户' },
      ],
    };
    it('recovers BrandMedia runs on a saturated five-connection pool with a fixed SQL budget', async () => {
      const a = await generationActor();
      const source = await reference(a);
      const pool = client.createDedicatedDatabase(f.db, {
        max: 5,
        lockTimeoutMs: 1000,
        statementTimeoutMs: 3000,
      });
      const storage = runtimeFixtureStorage(f.db);
      const pids = new Set<number>();
      const statements: { connection: number; query: string }[] = [];
      const activeConnections = new Set<number>();
      const outsideTransaction: string[] = [];
      const expected = new Map<string, string>();
      let allArrived!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => {
        allArrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let concurrent = false;
      let started = 0;
      let measuring = false;
      const probe = createReadPathProbe(pool, {
        afterStart: async (tx) => {
          const [row] = await tx<{ pid: number; read_only: string }[]>`
            select pg_backend_pid() as pid, current_setting('transaction_read_only') as read_only`;
          expect(row?.read_only).toBe('on');
          pids.add(row!.pid);
          if (concurrent && ++started <= 5) {
            if (started === 5) allArrived();
            await gate;
          }
        },
        beforeCommit: async (tx) => {
          const [row] = await tx<
            { depth: number }[]
          >`select count(*)::int as depth from pg_locks
            where pid=pg_backend_pid() and locktype='advisory' and granted`;
          expect(row?.depth).toBe(0);
        },
      });
      const getDatabase = vi.mocked(client.getDatabase);
        const inspectedStorage: typeof storage = Object.create(storage);
      let storageReads = 0;
      inspectedStorage.get = async (object) => {
        storageReads++;
        // For a single request, the pool's backend must be out of its
        // transaction while the actual persisted bytes are read.
        if (!concurrent)
          expect(
            await f.db`select pid from pg_stat_activity where pid=any(${[...pids]}::int[])
            and xact_start is not null`,
          ).toHaveLength(0);
        return storage.get(object);
      };

      async function seed() {
        const article = await draft(a, [source]);
        const requestId = randomUUID();
        const sent = await generate(a, {
          ...a.scope,
          requestId,
          operation: 'article',
          articleId: article.id,
          expectedRevision: article.revision,
          instructions: '恢复已提交的正文',
          references: [source],
        });
        const run = await execution(a, sent);
        const body = `确定性恢复正文 ${expected.size + 1}`;
        const result = await broker(
          run,
          'workspace.brand_media.article.submit',
          {
            articleId: article.id,
            expectedRevision: article.revision,
            title: article.title,
            body,
          },
        );
        const receipt = BrandMediaArticleResultSchema.parse(
          JSON.parse(result.modelContent),
        );
        expect(receipt.articleUpdated).toBe(true);
        await finish(sent.run.id);
        expected.set(sent.run.id, body);
        return receipt.file;
      }

      const report: {
        rows: number;
        statements: number;
        connections: number;
        storageReads: number;
        ms: number;
      }[] = [];
      try {
        await pool`select 1`;
        pool.options.debug = (connection, query) => {
          if (/^begin\b/i.test(query)) activeConnections.add(connection);
          else if (/^(?:commit|rollback)\b/i.test(query))
            activeConnections.delete(connection);
          else if (
            measuring &&
            !/pg_backend_pid\(\)|pg_current_xact_id_if_assigned\(\)|from pg_catalog\.pg_type/i.test(
              query,
            )
          ) {
            if (!activeConnections.has(connection))
              outsideTransaction.push(query);
            statements.push({ connection, query });
          }
        };
        let firstFile: Awaited<ReturnType<typeof seed>> | undefined;
        for (const size of [0, 1, 8, 50]) {
          while (expected.size < size) {
            const file = await seed();
            firstFile ??= file;
          }
          statements.length = 0;
          pids.clear();
          storageReads = 0;
          const transactionStart = probe.transactions.length;
          const start = performance.now();
          measuring = true;
          getDatabase.mockReturnValue(probe.db);
          const result = await readBrandMediaRuns(
            a.context,
            a.scope,
            inspectedStorage,
            probe.db,
          ).finally(() => {
            measuring = false;
            getDatabase.mockReturnValue(f.db);
          });
          report.push({
            rows: size,
            statements: statements.length,
            connections: pids.size,
            storageReads,
            ms: performance.now() - start,
          });
          expect(result.runs).toHaveLength(size);
          expect(storageReads).toBe(size);
          const snapshots = size ? 2 : 1;
          expect(probe.transactions.length - transactionStart).toBe(snapshots);
          expect(pids.size).toBeLessThanOrEqual(snapshots);
          expect(
            new Set(statements.map(({ connection }) => connection)).size,
          ).toBe(pids.size);
          expect(outsideTransaction).toEqual([]);
          for (const row of result.runs) {
            expect(row.run.status).toBe('succeeded');
            expect(row.unavailable).toBe(false);
            expect(row.deliveries).toEqual([
              expect.objectContaining({ content: expected.get(row.run.id) }),
            ]);
          }
          if (size !== 1) continue;

          pids.clear();
          started = 0;
          concurrent = true;
          getDatabase.mockReturnValue(probe.db);
          vi.mocked(runtimeStorage.getStorageAdapter).mockReturnValue(
            inspectedStorage,
          );
          const startedAt = performance.now();
          const reads = Promise.all(
            Array.from({ length: 5 }, () =>
              business.GET(
                request(a, 'brand-media', undefined, '?view=runs'),
                params(a.scope.instanceId),
              ),
            ),
          );
          void reads.catch(() => {});
          const timeout = async () => {
            await delay(8000, undefined, { ref: false });
            throw Error(
              'Five BrandMedia requests did not complete their transaction gate',
            );
          };
          try {
            await Promise.race([arrived, reads, timeout()]);
            expect(started).toBe(5);
            expect(pids.size).toBe(5);
            expect(
              await f.db`select pid from pg_stat_activity where pid=any(${[...pids]}::int[])
              and state='idle in transaction'`,
            ).toHaveLength(5);
            release();
            const responses = await Promise.race([reads, timeout()]);
            for (const response of responses) {
              expect(response.status).toBe(200);
              expect((await response.json()).runs).toEqual([
                expect.objectContaining({
                  unavailable: false,
                  deliveries: [
                    expect.objectContaining({
                      content: [...expected.values()][0],
                    }),
                  ],
                }),
              ]);
            }
            expect(pids.size).toBe(5);
            console.info(
              '[brand-media-runs] saturated pool',
              JSON.stringify({
                requests: responses.length,
                connections: pids.size,
                extraConnectionsPerTransaction: 0,
                ms: performance.now() - startedAt,
              }),
            );
          } finally {
            release();
            getDatabase.mockReturnValue(f.db);
            vi.mocked(runtimeStorage.getStorageAdapter).mockReturnValue(
              storage,
            );
            concurrent = false;
          }
        }
        probe.expectNoRowLocks();
        expect(report.slice(1).map(({ statements }) => statements)).toEqual(
          Array(3).fill(report[1]!.statements),
        );
        console.info('[brand-media-runs] sample sizes', JSON.stringify(report));

        // Withdraw one exact object after the first transaction has closed.
        // The read must retain the other 49 authorized delivery bodies.
        if (!firstFile) throw Error('Missing recovery file');
        const withdrawnObject = firstFile.objectId;
        const withdrawnRun = [...expected.keys()][0];
        const withWithdrawal: StoragePort = Object.create(inspectedStorage);
        withWithdrawal.get = async (object) => {
          const stream = await inspectedStorage.get(object);
          if (object.id === withdrawnObject)
            await f.db`update allrice_storage_objects set retention_until=clock_timestamp() where id=${withdrawnObject}`;
          return stream;
        };
        const current = await readBrandMediaRuns(
          a.context,
          a.scope,
          withWithdrawal,
          probe.db,
        );
        expect(
          current.runs.filter(({ unavailable }) => unavailable),
        ).toMatchObject([{ run: { id: withdrawnRun }, deliveries: [] }]);
        expect(
          current.runs.flatMap(({ deliveries }) => deliveries),
        ).toHaveLength(49);
      } finally {
        await pool.end({ timeout: 1 });
      }
    }, 120_000);

    it('keeps 3.x ordinary Run prompts, frozen tools and SQL equal across Brand publication states', async () => {
      const a = await actor();
      const database = vi.mocked(client.getDatabase);
      let statements: string[] = [];
      const recording = client.createDedicatedDatabase({
        options: {
          ...f.db.options,
          debug(_, sql) {
            statements.push(sql);
          },
        },
      });
      async function snapshot() {
        const scope = {
          organizationId: a.context.organizationId,
          workspaceId: a.scope.workspaceId,
          ownerId: a.context.actor.id,
        };
        const session = await createChatSession(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
          title: '普通会话差分',
        });
        statements = [];
        database.mockReturnValue(recording);
        try {
          const sent = await sendChatMessage(
            a.context,
            a.scope.workspaceId,
            session.id,
            {
              text: '请总结今日工作。',
              clientMessageId: randomUUID(),
            },
          );
          const execution = await resolveEmployeeExecution({
            ...scope,
            runId: sent.run.id,
          });
          const [row] = await f.db<{ prompt_snapshot: unknown }[]>`
            select prompt_snapshot from allrice_employee_runs
            where run_id=${sent.run.id}`;
          if (!row || !execution.executionSnapshot)
            throw Error('Missing frozen Run evidence');
          return {
            prompt: row.prompt_snapshot,
            tools:
              execution.executionSnapshot.capabilitySnapshot.bindings.toolNames,
            skills: execution.nativeSkills,
            sql: statements.toSorted(),
          };
        } finally {
          database.mockReturnValue(f.db);
        }
      }
      try {
        await recording`select 1`;
        const uninstalled = await snapshot();
        expect(uninstalled.sql.length).toBeGreaterThan(0);
        expect(uninstalled.sql).not.toContainEqual(
          expect.stringContaining('allrice_employee_module_bindings'),
        );
        const { binding } = await install(a);
        expect(binding.revision).toBe(1);
        const enabled = await snapshot();
        await f.db`update allrice_employee_module_bindings
          set revoked_at=clock_timestamp(),revision=revision+1
          where instance_id=${a.scope.instanceId}`;
        const revoked = await snapshot();
        expect(enabled).toEqual(uninstalled);
        expect(revoked).toEqual(uninstalled);
        console.info('[U5-C] legacy ordinary Run delta', {
          sqlCount: enabled.sql.length,
          tools: enabled.tools.length,
        });
      } finally {
        await recording.end();
      }
    });

    it('removes BrandMedia from ordinary sends and rejects an already admitted Run and tool after the employee grant is withdrawn', async () => {
      const a = await generationActor();
      const b = {
        ...a,
        scope: {
          ...a.scope,
          instanceId: (
            await createEmployeeInstance(a.context, {
              workspaceId: a.scope.workspaceId,
              assignmentId: a.assignmentId,
              requestId: randomUUID(),
              profile: { name: '另一位写作者' },
            })
          ).id,
        },
      };
      const ordinary = (
        actor: Actor,
        sessionId: string,
        text: string,
        sessionReferenceIds: string[] = [],
        forceFollowUp = false,
      ) =>
        sendChatMessage(actor.context, actor.scope.workspaceId, sessionId, {
          text,
          sessionReferenceIds,
          deliveryMode:
            sessionReferenceIds.length || forceFollowUp ? 'follow_up' : 'auto',
          clientMessageId: randomUUID(),
        });
      const session = (actor: Actor) =>
        createChatSession(actor.context, {
          workspaceId: actor.scope.workspaceId,
          employeeInstanceId: actor.scope.instanceId,
          title: '普通对话',
        });
      const scope = (sent: {
        run: RunSnapshot;
        userMessage: { sessionId: string };
      }) => ({
        organizationId: a.context.organizationId,
        workspaceId: a.scope.workspaceId,
        ownerId: a.context.actor.id,
        sessionId: sent.userMessage.sessionId,
        runId: sent.run.id,
      });
      const includesModule = async (
        sent: Parameters<typeof scope>[0],
        expected: boolean,
      ) => {
        const execution = await resolveEmployeeExecution(scope(sent));
        const names =
          execution.executionSnapshot!.capabilitySnapshot.bindings.toolNames;
        expect(names.includes('workspace.brand_media.candidates')).toBe(
          expected,
        );
        expect(
          execution.nativeSkills.some(
            (skill) => skill.id === brandMediaSkillId,
          ),
        ).toBe(expected);
      };

      const accountGrant = (employee: Actor) =>
        f.db.begin((tx) =>
          readAccountBrandMediaGrant(tx, {
            organizationId: employee.context.organizationId,
            workspaceId: employee.scope.workspaceId,
            personId: employee.context.actor.id,
            employeeInstanceId: employee.scope.instanceId,
          }),
        );
      const aGrant = await accountGrant(a);
      expect(aGrant).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(await accountGrant(b)).toBeNull();
      const readDenied = await generationActor(undefined, ['storage:read']);
      expect(await accountGrant(readDenied)).toBeNull();
      const bSession = await session(b);
      const uninstalled = await ordinary(
        b,
        bSession.id,
        '你好，先整理一下今天的工作。',
      );
      await includesModule(uninstalled, false);
      expect(
        await readBrandMediaConversationHistory(scope(uninstalled)),
      ).toEqual({
        nativeKey: undefined,
        legacyHistoryMatches: true,
        excludedMessageIds: [],
        excludedReferenceMessageIds: [],
      });
      await execution(b, uninstalled);
      await finish(uninstalled.run.id);
      await install(b);
      const bGrant = await accountGrant(b);
      expect(bGrant).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(bGrant).not.toBe(aGrant);
      const laterWithBrandMedia = await ordinary(
        b,
        bSession.id,
        `${brandMediaConversationSelector}\n先了解品牌工作台的用法。`,
      );
      await includesModule(laterWithBrandMedia, true);
      expect(
        await readBrandMediaConversationHistory(scope(uninstalled)),
      ).toMatchObject({ nativeKey: undefined, legacyHistoryMatches: true });
      await execution(b, laterWithBrandMedia);
      await finish(laterWithBrandMedia.run.id);

      const aSession = await session(a);
      const injected = await generate(
        a,
        candidateIntent(a, { sessionId: aSession.id }),
      );
      await execution(a, injected);
      await finish(injected.run.id);
      const orphan = candidateIntent(a, { sessionId: aSession.id });
      const refuse = vi
        .spyOn(runtimeQueue, 'enqueueRun')
        .mockRejectedValueOnce(new DataAccessError('authorization_denied'));
      try {
        await generate(a, orphan, 403);
        expect(refuse).toHaveBeenCalledOnce();
      } finally {
        refuse.mockRestore();
      }
      const [orphanMessage] = await f.db<
        { id: string }[]
      >`select id from allrice_messages
          where session_id=${aSession.id} and client_message_id=${orphan.requestId}`;
      expect(orphanMessage).toBeDefined();
      const ordinaryRefusal = vi
        .spyOn(runtimeQueue, 'enqueueRun')
        .mockRejectedValueOnce(new DataAccessError('authorization_denied'));
      const humanText = '真人排队内容仍可作为聊天参考。';
      try {
        await expect(
          ordinary(a, aSession.id, humanText, [], true),
        ).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      } finally {
        ordinaryRefusal.mockRestore();
      }
      const [humanMessage] = await f.db<
        { id: string }[]
      >`select id from allrice_messages
        where session_id=${aSession.id} and content->>'text'=${humanText}`;
      expect(humanMessage).toBeDefined();
      const admitted = await ordinary(
        a,
        aSession.id,
        `${brandMediaConversationSelector}\n请读取品牌工作台上的选题。`,
      );
      const worker = await execution(a, admitted);
      const guard = await productionContentGuard(a, admitted, worker);
      await guard.check();
      await includesModule(admitted, true);
      const before = await readBrandMediaConversationHistory(scope(admitted));
      expect(before.nativeKey).toMatch(/^brand-media-[a-f0-9]{64}$/);
      expect(before.excludedMessageIds).toEqual([orphanMessage!.id]);
      expect(before.excludedMessageIds).not.toContain(humanMessage!.id);
      const queued = await generate(
        a,
        candidateIntent(a, { sessionId: aSession.id }),
      );
      await expect(
        updateQueuedMessage(
          a.context,
          a.scope.workspaceId,
          aSession.id,
          queued.userMessage.id,
          {
            action: 'steer',
            expectedTurnId: 'prior-turn',
            expectedGeneration: 0,
          },
        ),
      ).rejects.toMatchObject({
        code: 'queued_module_invocation_requires_turn',
      });
      await cancelRun(a.context, a.scope.workspaceId, queued.run.id, {
        reason: '撤销前保留后续聊天验收',
      });

      const content = await prepareEmployeeContentContext(scope(admitted));
      const lease = {
        workerId: worker.context.worker.id,
        jobId: worker.context.jobId,
        leaseToken: worker.managedBrowserJobLeaseToken,
      };
      let onSend!: () => void;
      const sending = new Promise<void>((resolve) => {
        onSend = resolve;
      });
      let handoff!: () => void;
      const pendingWrite = new Promise<void>((resolve) => {
        handoff = resolve;
      });
      const admittedWire = assertEmployeeContentContext(
        scope(admitted),
        content?.generationId ?? null,
        lease,
        async () => {
          onSend();
          await pendingWrite;
        },
      );
      void admittedWire.catch(() => {});
      let notifyWriter!: (pid: number) => void;
      const waitingWriter = new Promise<number>((resolve) => {
        notifyWriter = resolve;
      });
      let revocation: Promise<unknown> | undefined;
      try {
        await Promise.race([
          sending,
          admittedWire.then(() => {
            throw Error('send was not held');
          }),
        ]);
        revocation = f.db.begin(async (tx) => {
          const [writer] = await tx`select pg_backend_pid() pid`;
          notifyWriter(writer!.pid);
          await tx`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1 where instance_id=${a.scope.instanceId}`;
        });
        void revocation.catch(() => {});
        const writerPid = await waitingWriter;
        await expect
          .poll(async () => {
            const [waiting] =
              await f.db`select cardinality(pg_blocking_pids(${writerPid})) > 0 as blocked`;
            return waiting!.blocked;
          })
          .toBe(true);
      } finally {
        handoff();
        await admittedWire;
        await revocation;
      }
      const nextSend = vi.fn(async () => {});
      await expect(
        assertEmployeeContentContext(
          scope(admitted),
          content?.generationId ?? null,
          lease,
          nextSend,
        ),
      ).rejects.toMatchObject({ code: 'EMPLOYEE_CONTENT_UNAVAILABLE' });
      expect(nextSend).not.toHaveBeenCalled();
      expect(await accountGrant(a)).toBeNull();
      expect(await accountGrant(b)).toBe(bGrant);
      await expect(guard.check()).rejects.toMatchObject({
        code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
      });
      await expect(
        broker(worker, 'workspace.skill.read', {
          skill: 'brand-media',
          path: brandMediaUsage.path,
        }),
      ).rejects.toMatchObject({ code: 'module_unavailable' });
      await finish(admitted.run.id);

      const [pluginReply] = await f.db<{ assistant_message_id: string }[]>`
        select assistant_message_id from allrice_employee_runs where run_id=${injected.run.id}`;
      await f.db`update allrice_messages set status='completed',completed_at=clock_timestamp(),
        content=${f.db.json({ text: '旧插件生成的合成品牌答复。' })}
        where id=${pluginReply!.assistant_message_id}`;

      const off = await ordinary(a, aSession.id, '现在继续聊今天的工作。');
      await includesModule(off, false);
      const after = await readBrandMediaConversationHistory(scope(off));
      expect(after.nativeKey).toBe('brand-media-off');
      expect(after.excludedMessageIds).toContain(injected.userMessage.id);
      expect(after.excludedMessageIds).toContain(orphanMessage!.id);
      expect(after.excludedMessageIds).not.toContain(admitted.userMessage.id);

      await f.db`delete from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}`;
      expect(await readBrandMediaConversationHistory(scope(off))).toEqual(
        after,
      );
      await execution(a, off);
      await finish(off.run.id);
      const [oldContinuation] = await f.db<
        { assistant_message_id: string; conversation: { id: string }[] }[]
      >`select assistant_message_id,prompt_snapshot->'conversation' conversation
        from allrice_employee_runs where run_id=${off.run.id}`;
      expect(oldContinuation!.conversation.map(({ id }) => id)).toContain(
        pluginReply!.assistant_message_id,
      );
      await f.db`update allrice_conversation_followups set state='consumed',consumed_at=clock_timestamp()
        where run_id=${off.run.id}`;
      await f.db`update allrice_messages set status='completed',completed_at=clock_timestamp(),
        content=${f.db.json({ text: '旧普通聊天转述的合成答复。' })}
        where id=${oldContinuation!.assistant_message_id}`;
      const clean = await ordinary(a, aSession.id, '现在继续普通对话。');
      const cleanHistory = await readBrandMediaConversationHistory(
        scope(clean),
      );
      expect(cleanHistory.excludedMessageIds).toContain(
        oldContinuation!.assistant_message_id,
      );
      expect(cleanHistory.excludedMessageIds).not.toContain(off.userMessage.id);
      await execution(a, clean);
      await finish(clean.run.id);
      const other = await ordinary(
        b,
        bSession.id,
        `${brandMediaConversationSelector}\n继续处理我的品牌选题。`,
        [aSession.id],
      );
      await includesModule(other, true);
      const otherHistory = await readBrandMediaConversationHistory(
        scope(other),
      );
      expect(otherHistory.nativeKey).not.toBe(after.nativeKey);
      expect(otherHistory.excludedReferenceMessageIds).toEqual(
        expect.arrayContaining([
          injected.userMessage.id,
          orphanMessage!.id,
          oldContinuation!.assistant_message_id,
        ]),
      );
      expect(otherHistory.excludedReferenceMessageIds).not.toContain(
        admitted.userMessage.id,
      );
      // A retained pre-upgrade answer in B was derived from this reference.
      await execution(b, other);
      await finish(other.run.id);
      const [derived] = await f.db<{ assistant_message_id: string }[]>`
        select assistant_message_id from allrice_employee_runs where run_id=${other.run.id}`;
      await f.db`update allrice_messages set status='completed',completed_at=clock_timestamp(),content=${f.db.json({ text: '旧版引用后的合成答复。' })}
        where id=${derived!.assistant_message_id}`;
      const downstream = await session(b);
      const copied = await ordinary(b, downstream.id, '请参考这个对话。', [
        bSession.id,
      ]);
      const copiedHistory = await readBrandMediaConversationHistory(
        scope(copied),
      );
      expect(copiedHistory.excludedReferenceMessageIds).toContain(
        derived!.assistant_message_id,
      );
      expect(copiedHistory.excludedReferenceMessageIds).not.toContain(
        other.userMessage.id,
      );
      const reinstalled = await install(a);
      expect(reinstalled.binding.revision).toBe(2);
      expect(await accountGrant(a)).not.toBe(aGrant);
      await expect(
        f.db.begin((tx) =>
          requireEmployeeModuleBinding(
            tx,
            {
              ...a.scope,
              organizationId: a.context.organizationId,
              ownerId: a.context.actor.id,
            },
            brandMediaRelease,
            1,
          ),
        ),
      ).rejects.toMatchObject({ code: 'module_version_conflict' });

      const parkedSession = await session(a);
      const parked = await ordinary(a, parkedSession.id, '这轮请先问我确认。');
      await execution(a, parked);
      const later = candidateIntent(a, { sessionId: parkedSession.id });
      const rejectLater = vi
        .spyOn(runtimeQueue, 'enqueueRun')
        .mockRejectedValueOnce(new DataAccessError('authorization_denied'));
      try {
        await generate(a, later, 403);
      } finally {
        rejectLater.mockRestore();
      }
      const parkedHistory = await readBrandMediaConversationHistory(
        scope(parked),
      );
      expect(parkedHistory.legacyHistoryMatches).toBe(true);
      expect(parkedHistory.excludedMessageIds).toHaveLength(1);
    });
    it('“先想几个选题，我来选” crosses login HTTP → frozen Run → real Broker → immutable JSON and only a human adds a topic', async () => {
      const a = await generationActor(),
        input = candidateIntent(a);
      const first = await generate(a, input),
        replay = await generate(a, input);
      expect(replay.run.id).toBe(first.run.id);
      expect(replay.userMessage.id).toBe(first.userMessage.id);
      expect(first.delivery).toBe('immediate');
      const session = (
        await f.db`select * from allrice_chat_sessions where id=${first.userMessage.sessionId}`
      )[0]!;
      expect(session.employee_instance_id).toBe(a.scope.instanceId);
      expect(session.account_capability_snapshot).not.toBeNull();
      const [frozenTools] =
        await f.db`select execution_snapshot from allrice_employee_runs where run_id=${first.run.id}`;
      const names: string[] =
        frozenTools!.execution_snapshot.capabilitySnapshot.bindings.toolNames;
      expect(
        names.filter((name) => name === 'workspace.skill.read'),
      ).toHaveLength(1);
      expect(
        names.filter((name) =>
          [
            'workspace.export.create',
            'workspace.skill.read',
            'workspace.document.read',
          ].includes(name),
        ),
      ).toEqual([
        'workspace.export.create',
        'workspace.skill.read',
        'workspace.document.read',
      ]);
      const run = await execution(a, first),
        callId = randomUUID();
      const result = await broker(
        run,
        'workspace.brand_media.candidates',
        sampleCandidates,
        callId,
      );
      const receipt = BrandMediaCandidatesResultSchema.parse(
        JSON.parse(result.modelContent),
      );
      expect(receipt).toMatchObject({
        ...sampleCandidates,
        runId: first.run.id,
        addedToTopics: false,
      });
      expect(await read(a, { view: 'topics' })).toMatchObject({ items: [] });
      expect(
        BrandMediaCandidatesResultSchema.parse(
          JSON.parse(
            (
              await broker(
                run,
                'workspace.brand_media.candidates',
                sampleCandidates,
                callId,
              )
            ).modelContent,
          ),
        ),
      ).toEqual(receipt);
      await finish(first.run.id);
      const recovered = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(recovered.status).toBe(200);
      const recovery = await recovered.json();
      expect(recovery.runs[0].run).toMatchObject({
        id: first.run.id,
        status: 'succeeded',
      });
      expect(JSON.parse(recovery.runs[0].deliveries[0].content)).toEqual(
        sampleCandidates,
      );
      const add = {
        operation: 'topic.add',
        requestId: randomUUID(),
        candidate: sampleCandidates.candidates[0],
        direction: input.direction,
        references: [],
        sourceRunId: first.run.id,
      };
      const selected = await command(a, add),
        selectedAgain = await command(a, add);
      expect(selectedAgain).toEqual({ ...selected, replayed: true });
      expect(await read(a, { view: 'topics' })).toMatchObject({
        items: [
          {
            candidate: sampleCandidates.candidates[0],
            sourceRunId: first.run.id,
          },
        ],
      });
      if (selected.result.kind !== 'topic')
        throw Error('Expected human selection');
      await command(a, {
        operation: 'article.start',
        topicId: selected.result.topic.id,
        expectedRevision: 1,
        requirements: '',
        references: [],
      });
      const reopened = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(reopened.status).toBe(200);
      expect((await reopened.json()).runs[0].addedCandidates).toEqual([
        sampleCandidates.candidates[0],
      ]);
      expect(await read(a, { view: 'topics' })).toMatchObject({ items: [] });
    });
    it('queues a new fixed article Run behind an active Run without a steer command or mutating the old snapshot, including replay', async () => {
      const a = await generationActor(),
        session = await createChatSession(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
          title: '已有对话',
        });
      const first = await generate(
        a,
        candidateIntent(a, { sessionId: session.id }),
      );
      await execution(a, first);
      const [old] =
        await f.db`select execution_snapshot from allrice_employee_runs where run_id=${first.run.id}`;
      // Establish the ordinary native runtime's active turn, as the real Worker does.
      await f.db`insert into allrice_conversation_runtimes(session_id,organization_id,workspace_id,owner_id,thread_id,thread_generation,active_run_id,active_turn_id,state,worker_id,provider,config_checksum)
        values(${session.id},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${randomUUID()},1,${first.run.id},'active-module-fixture','running',${randomUUID()},'dsh',${employeeManifestChecksum(a.manifest)})
        on conflict(session_id) do update set active_run_id=excluded.active_run_id,active_turn_id=excluded.active_turn_id,state='running'`;
      const article = await draft(a),
        intent = candidateIntent(a, {
          sessionId: session.id,
          operation: 'article',
          articleId: article.id,
          expectedRevision: article.revision,
          instructions: '写正文',
        });
      delete (intent as Record<string, unknown>).direction;
      const next = await generate(a, intent),
        replay = await generate(a, intent);
      expect(next.run.id).not.toBe(first.run.id);
      expect(next.delivery).toBe('follow_up');
      expect(replay.run.id).toBe(next.run.id);
      expect(next.fallbackRunId).toBe(next.run.id);
      expect(
        (
          await f.db`select execution_snapshot from allrice_employee_runs where run_id=${first.run.id}`
        )[0],
      ).toEqual(old);
      const [newer] =
        await f.db`select execution_snapshot from allrice_employee_runs where run_id=${next.run.id}`;
      expect(newer!.execution_snapshot.moduleInvocation.intent).toMatchObject({
        operation: 'article',
        articleId: article.id,
        expectedRevision: article.revision,
      });
      expect(
        await f.db`select * from allrice_conversation_commands where followup_run_id=${next.run.id}`,
      ).toHaveLength(0);
      const beforeConflicts =
        await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
      await generate(
        a,
        { ...intent, expectedRevision: article.revision + 1 },
        409,
      );
      const otherArticle = await draft(a);
      expect(
        (await generate(a, { ...intent, articleId: otherArticle.id }, 409))
          .error,
      ).toMatchObject({
        code: 'CONFLICT',
        message: '相同提交编号已用于另一项生成，请核对原结果。',
      });
      await generate(
        a,
        {
          ...intent,
          references: [
            {
              origin: 'reference',
              sourceId: randomUUID(),
              revisionId: randomUUID(),
            },
          ],
        },
        409,
      );
      expect(
        await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
      ).toEqual(beforeConflicts);
    });
    it('fixed no-chat Session retries once, a new request survives previous module Session archival, and normal chat digests are unchanged', async () => {
      const a = await generationActor(),
        intent = candidateIntent(a);
      const first = await generate(a, intent),
        again = await generate(a, intent);
      expect(again.run.id).toBe(first.run.id);
      expect(
        await f.db`select id from allrice_chat_sessions where id=${first.userMessage.sessionId}`,
      ).toHaveLength(1);
      await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${first.userMessage.sessionId}`;
      const next = await generate(a, candidateIntent(a));
      expect(next.userMessage.sessionId).not.toBe(first.userMessage.sessionId);
      const session = await createChatSession(a.context, {
        workspaceId: a.scope.workspaceId,
        employeeInstanceId: a.scope.instanceId,
        title: '普通聊天',
      });
      const { SendChatMessageInputSchema } = await import('@allrice/contracts');
      const message = SendChatMessageInputSchema.parse({
        text: '只读说明',
        clientMessageId: randomUUID(),
      });
      const sent = await sendChatMessage(
        a.context,
        a.scope.workspaceId,
        session.id,
        message,
      );
      const [digest] =
        await f.db`select request_digest from allrice_chat_input_requests where user_message_id=${sent.userMessage.id}`;
      expect(digest!.request_digest).toBe(
        'sha256:' +
          createHash('sha256').update(JSON.stringify(message)).digest('hex'),
      );
      expect(
        (
          await f.db`select execution_snapshot from allrice_employee_runs where run_id=${sent.run.id}`
        )[0]!.execution_snapshot,
      ).not.toHaveProperty('moduleInvocation');
    });
    it('freezes the complete registered tool source through HTTP and preserves the separate 64-tool frozen DTO boundary', async () => {
      // The current source validator knows 56 tools, including this module.
      // An unknown publication is not a way to reach the DTO's 64-slot limit.
      const registered = allRiceToolManifest.map((tool) => tool.canonicalName);
      expect(registered).toHaveLength(56);
      expect(new Set(registered).size).toBe(56);
      const a = await generationActor(registered);
      await updateUserPreferences(a.context, {
        capabilities: {
          [cloudProjectCapabilityId]: { configVersion: 1, enabled: true },
        },
      });
      const sent = await generate(a);
      const frozen = (
        await resolveEmployeeExecution({
          organizationId: a.context.organizationId,
          workspaceId: a.scope.workspaceId,
          ownerId: a.context.actor.id,
          runId: sent.run.id,
        })
      ).executionSnapshot!;
      expect(frozen.schemaVersion).toBe(2);
      if (frozen.schemaVersion !== 2) throw Error('Requires V2 freeze');
      expect(
        EmployeeDefinitionSchema.parse(frozen.employee.definition)
          .capabilityBindings.toolNames,
      ).toEqual(registered);
      // Owner fixture has no connected Bridge. The general-instance policy
      // also withholds the custom-only brand-content reader. All other exact
      // published names, including existing module/Skill names, remain once.
      const unavailable = new Set([
        'workspace.brand_content.read',
        'local.fs.list',
        'local.fs.search',
        'local.fs.read',
        'local.fs.write',
        'local.fs.mkdir',
        'local.git.status',
        'local.git.diff',
        'local.process.execute',
        'local.process.status',
        'local.process.stop',
        'local.file.inspect',
        'local.file.derive',
        'local.file.save',
        'local.preview.open',
        'local.browser.workspace',
      ]);
      const names = frozen.capabilitySnapshot.bindings.toolNames;
      expect(names).toHaveLength(40);
      expect(new Set(names).size).toBe(40);
      expect([...names].sort()).toEqual(
        registered.filter((name) => !unavailable.has(name)).sort(),
      );
      const additions = [
        ...brandMediaTools.map((tool) => tool.canonicalName),
        'workspace.skill.read',
      ];
      // Synthetic names are confined to the existing frozen DTO reader. This
      // asserts its unchanged base capacity, not an admitted employee source.
      const original = Array.from(
        { length: 64 },
        (_, index) => `fixture.frozen.${index}`,
      );
      expect(original).toHaveLength(64);
      const boundary = EmployeeExecutionSnapshotSchema.parse({
        ...frozen,
        capabilitySnapshot: {
          ...frozen.capabilitySnapshot,
          bindings: {
            ...frozen.capabilitySnapshot.bindings,
            toolNames: [...original, ...additions],
          },
        },
      });
      expect(boundary.capabilitySnapshot.bindings.toolNames).toEqual([
        ...original,
        ...additions,
      ]);
      const plain = JSON.parse(JSON.stringify(boundary));
      delete plain.modules;
      delete plain.moduleInvocation;
      plain.capabilitySnapshot.bindings.toolNames = original;
      expect(JSON.stringify(EmployeeExecutionSnapshotSchema.parse(plain))).toBe(
        JSON.stringify(plain),
      );
      for (const candidate of [
        {
          ...plain,
          capabilitySnapshot: {
            ...plain.capabilitySnapshot,
            bindings: {
              ...plain.capabilitySnapshot.bindings,
              toolNames: [...original, 'fixture.overflow'],
            },
          },
        },
        {
          ...boundary,
          capabilitySnapshot: {
            ...boundary.capabilitySnapshot,
            bindings: {
              ...boundary.capabilitySnapshot.bindings,
              toolNames: [
                ...original,
                ...additions.slice(1),
                'fixture.overflow',
              ],
            },
          },
        },
        {
          ...boundary,
          modules: frozen.modules!.map((module) => ({
            ...module,
            release: { ...module.release, digest: 'sha256:' + '0'.repeat(64) },
          })),
        },
      ])
        expect(
          EmployeeExecutionSnapshotSchema.safeParse(candidate).success,
        ).toBe(false);
      expect(
        EmployeeExecutionSnapshotV1Schema.shape.capabilitySnapshot.shape.bindings.safeParse(
          {
            ...plain.capabilitySnapshot.bindings,
            toolNames: [...original, 'fixture.overflow'],
          },
        ).success,
      ).toBe(false);
      expect(
        EmployeeDefinitionSchema.safeParse({
          ...a.manifest,
          capabilityBindings: {
            ...a.manifest.capabilityBindings,
            toolNames: Array.from(
              { length: 65 },
              (_, index) => `fixture.${index}`,
            ),
          },
        }).success,
      ).toBe(false);
    });
    it('rejects an unknown tool source through HTTP without admitting any Run', async () => {
      const a = await generationActor([
        'workspace.export.create',
        'fixture.unknown.source',
      ]);
      const before =
        await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
      expect((await generate(a, candidateIntent(a), 500)).error).toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(
        await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
      ).toEqual(before);
      expect(
        await f.db`select run_id from allrice_employee_runs where owner_id=${a.context.actor.id} and run_id<>${a.base.task.runId}`,
      ).toHaveLength(0);
    });
    it.each([
      { tools: [] },
      { tools: ['workspace.document.read'] },
      { tools: ['workspace.export.create'] },
    ])(
      'adds no grants from module tools or Skill for original selected tools $tools',
      async ({ tools }) => {
        const a = await actor(),
          scope = {
            ...a.scope,
            organizationId: a.context.organizationId,
            ownerId: a.context.actor.id,
          };
        await install(a);
        const original = tools.includes('workspace.export.create')
          ? (['storage:read', 'storage:write'] as const)
          : (['storage:read'] as const);
        const frozen = await freezeBrandMediaModule(scope, original);
        expect(frozen?.binding.release).toEqual(brandMediaRelease);
        expect(frozen?.tools.includes('workspace.brand_media.candidates')).toBe(
          original.includes('storage:write' as never),
        );
        expect(frozen?.skill?.requiredToolRefs).toEqual([
          'workspace.skill.read',
        ]);
        expect(original).toEqual(
          tools.includes('workspace.export.create')
            ? ['storage:read', 'storage:write']
            : ['storage:read'],
        );
        const resource = readFrozenSkillResource(
          [frozen!.skill!],
          'brand-media',
          brandMediaUsage.path,
        );
        expect(Buffer.from(resource.contentBase64, 'base64').toString()).toBe(
          brandMediaUsage.content,
        );
        expect(resource.checksum).toBe(brandMediaUsage.checksum);
      },
    );
    it('read-only and explicit denied write employees cannot gain write by installing; old 0.1/0.2 bindings never hot-upgrade', async () => {
      for (const a of [
        await generationActor(['workspace.document.read']),
        await generationActor(undefined, ['storage:write']),
      ]) {
        const input = candidateIntent(a);
        await generate(a, input, 403);
        const source = (
          await f.db`select manifest from allrice_employee_versions where id=${a.currentVersionId}`
        )[0]!.manifest;
        expect(source.capabilityBindings.toolNames).not.toContain(
          'workspace.brand_media.candidates',
        );
      }
      const moduleOnly = await generationActor([
        'workspace.brand_media.candidates',
      ]);
      await generate(moduleOnly, candidateIntent(moduleOnly), 403);
      for (const old of [brandMediaModuleV010, brandMediaModuleV020]) {
        const a = await generationActor();
        await f.db`update allrice_employee_module_bindings set content_version=${old.contentVersion},digest=${old.digest} where instance_id=${a.scope.instanceId}`;
        expect(
          (await generate(a, candidateIntent(a), 409)).error,
        ).toMatchObject({
          code: 'VERSION_CONFLICT',
        });
        expect(
          await f.db`select content_version from allrice_employee_module_bindings where instance_id=${a.scope.instanceId}`,
        ).toMatchObject([{ content_version: old.contentVersion }]);
        const response = await catalog.POST(
          request(a, 'modules', installInput(a)),
          params(a.scope.instanceId),
        );
        expect(response.status).toBe(409);
      }
    });
    it.each(['same', 'distinct'] as const)(
      'counts stable module dependencies rather than Run identities across 129 %s-input Runs',
      async (dependencies) => {
        const a = await generationActor();
        const firstFile = await file(a);
        const pins: BrandMediaTopic['references'] = [
          { origin: 'file', file: firstFile },
        ];
        if (dependencies === 'same')
          pins.push({ origin: 'file', file: await file(a) });
        const sent = await generate(
          a,
          candidateIntent(a, { references: pins }),
        );
        const worker = await execution(a, sent);
        const guard = await productionContentGuard(a, sent, worker);
        await guard.check();
        const [initial] =
          await f.db`select content_generation_id,execution_snapshot::text frozen from allrice_employee_runs where run_id=${sent.run.id}`;
        expect(initial!.content_generation_id).toEqual(expect.any(String));
        const scope = {
          organizationId: a.context.organizationId,
          workspaceId: a.scope.workspaceId,
          ownerId: a.context.actor.id,
          sessionId: sent.userMessage.sessionId,
        };
        for (let index = 1; index < 129; index++) {
          const references: BrandMediaTopic['references'] =
            dependencies === 'distinct'
              ? [{ origin: 'file', file: await file(a) }]
              : index % 2
                ? [...pins].reverse()
                : pins;
          const next = await generate(
            a,
            candidateIntent(a, {
              sessionId: scope.sessionId,
              direction: '独立请求 ' + index,
              references,
            }),
          );
          const runtime = await prepareEmployeeContentContext({
            ...scope,
            runId: next.run.id,
          });
          expect(runtime?.generationId).toBe(initial!.content_generation_id);
        }
        const [counts] =
          await f.db`select count(distinct er.run_id)::int runs,count(distinct er.execution_snapshot#>>'{moduleInvocation,intent,requestId}')::int requests,
            count(distinct pin#>>'{file,versionId}')::int files
          from allrice_employee_runs er cross join lateral jsonb_array_elements(er.execution_snapshot#>'{moduleInvocation,intent,references}') pin
          where er.content_generation_id=${initial!.content_generation_id}`;
        expect(counts).toMatchObject({
          runs: 129,
          requests: 129,
          files: dependencies === 'same' ? 2 : 129,
        });
        expect(
          (
            await f.db`select execution_snapshot::text frozen from allrice_employee_runs where run_id=${sent.run.id}`
          )[0]!.frozen,
        ).toBe(initial!.frozen);
        if (dependencies === 'distinct') {
          await expect(guard.check()).rejects.toMatchObject({
            code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
          });
          return;
        }
        await expect(guard.check()).resolves.toBeUndefined();
        // The same normalized dependency set still locks its actual source Session.
        let entered!: (pid: number) => void, release!: () => void;
        const acquired = new Promise<number>((resolve) => {
          entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holder = f.db.begin(async (tx) => {
          const [backend] = await tx`select pg_backend_pid() pid`;
          await tx`select id from allrice_chat_sessions where id=${a.base.task.chatSessionId} for update`;
          entered(backend!.pid);
          await held;
        });
        const holderPid = await acquired;
        const checking = guard.check().then(
          () => true,
          (error: unknown) => error,
        );
        try {
          await expect
            .poll(
              async () =>
                (
                  await f.db`select count(*)::int n from pg_stat_activity where ${holderPid}::int=any(pg_blocking_pids(pid))`
                )[0]!.n,
              { timeout: 5000 },
            )
            .toBeGreaterThan(0);
        } finally {
          release();
          await holder;
        }
        expect(await checking).toBe(true);
        // Archive preserves owner read access; only an actual file-policy
        // withdrawal below revokes the fixed input at this same model gate.
        await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${a.base.task.chatSessionId}`;
        await expect(guard.check()).resolves.toBeUndefined();
        const other = await actor();
        await f.db`insert into allrice_workbench_file_policies
          (object_id,organization_id,workspace_id,owner_id,file_name,scope)
          values(${firstFile.objectId},${a.context.organizationId},${a.scope.workspaceId},${other.context.actor.id},'已撤权固定参考.txt','personal')`;
        await expect(guard.check()).rejects.toMatchObject({
          code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
        });
      },
      120000,
    );

    it('rebuilds the exact selected candidate summary, direction and optional requirements for a fresh article Session without trusting client facts', async () => {
      const a = await generationActor(),
        direction = '面向通勤族，写下班后十分钟的真实体验';
      const candidates = await generate(a, candidateIntent(a, { direction }));
      const firstRun = await execution(a, candidates);
      await broker(
        firstRun,
        'workspace.brand_media.candidates',
        sampleCandidates,
      );
      await finish(candidates.run.id);
      const selected = await command(a, {
        operation: 'topic.add',
        candidate: sampleCandidates.candidates[0],
        direction,
        sourceRunId: candidates.run.id,
        references: [],
      });
      if (selected.result.kind !== 'topic') throw Error('Expected topic');
      const started = await command(a, {
        operation: 'article.start',
        topicId: selected.result.topic.id,
        expectedRevision: 1,
        requirements: '',
        references: [],
      });
      if (started.result.kind !== 'article') throw Error('Expected article');
      expect(await read(a, { view: 'topics' })).toMatchObject({ items: [] });
      const intent = {
        ...a.scope,
        operation: 'article',
        requestId: randomUUID(),
        articleId: started.result.article.id,
        expectedRevision: 1,
        instructions: '根据这个选题和已选资料写正文。',
        references: [],
      };
      const sent = await generate(a, intent);
      expect(sent.userMessage.sessionId).not.toBe(
        candidates.userMessage.sessionId,
      );
      const [row] =
        await f.db`select prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
      const trusted = JSON.parse(
        row!.prompt_snapshot.userRequest.split(
          '服务端固定选题与写作要求：\n',
        )[1],
      );
      expect(trusted).toEqual({
        candidate: sampleCandidates.candidates[0],
        direction,
        requirements: '',
      });
      await generate(
        a,
        {
          ...intent,
          requestId: randomUUID(),
          candidate: { title: '伪造', summary: '伪造' },
          direction: '伪造',
        },
        422,
      );
    });

    it('isolates a deleted article with revoked references while recovering an unrelated delivery and retaining the native cancel path', async () => {
      const a = await generationActor(),
        pin = await reference(a),
        stale = await draft(a, [pin]);
      const first = await generate(a, {
        ...a.scope,
        operation: 'article',
        requestId: randomUUID(),
        articleId: stale.id,
        expectedRevision: stale.revision,
        instructions: '写完整',
        references: [pin],
      });
      const oldRun = await execution(a, first);
      await broker(oldRun, 'workspace.brand_media.article.submit', {
        articleId: stale.id,
        expectedRevision: 1,
        title: stale.title,
        body: '已保存但不再有来源权限的正文',
      });
      const saved = await articleRead(a, stale.id);
      await command(a, {
        operation: 'article.delete',
        articleId: stale.id,
        expectedRevision: saved.revision,
      });
      const legal = await draft(a),
        second = await generate(a, {
          ...a.scope,
          operation: 'article',
          requestId: randomUUID(),
          articleId: legal.id,
          expectedRevision: legal.revision,
          instructions: '写另一篇',
          references: [],
        });
      const newRun = await execution(a, second);
      await broker(newRun, 'workspace.brand_media.article.submit', {
        articleId: legal.id,
        expectedRevision: legal.revision,
        title: legal.title,
        body: '无关且合法的正文成果',
      });
      await finish(second.run.id);
      const [policy] =
        await f.db`select revision from allrice_workbench_file_policies where reference_source_id=${pin.sourceId}`;
      await changeReferencePublication(a.context, pin.sourceId, {
        workspaceId: a.scope.workspaceId,
        requestId: randomUUID(),
        action: 'delete',
        expectedRevision: policy!.revision,
      });
      const response = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(response.status).toBe(200);
      const rows = (await response.json()).runs;
      expect(
        rows.find((row: { run: RunSnapshot }) => row.run.id === first.run.id),
      ).toMatchObject({
        unavailable: true,
        deliveries: [],
        run: { status: 'running' },
      });
      expect(
        rows.find((row: { run: RunSnapshot }) => row.run.id === second.run.id),
      ).toMatchObject({
        unavailable: false,
        deliveries: [{ content: '无关且合法的正文成果' }],
        submission: { articleUpdated: true },
      });
      await read(a, { view: 'article', articleId: stale.id }, 404);
      expect((await read(a, { view: 'articles' })).view).toBe('articles');
      const storageFailure = Error('synthetic storage outage');
      const brokenStorage: StoragePort = Object.create(
        runtimeFixtureStorage(f.db),
      );
      brokenStorage.get = async () => {
        throw storageFailure;
      };
      await expect(
        readBrandMediaRuns(a.context, a.scope, brokenStorage),
      ).rejects.toBe(storageFailure);
      await cancelRun(a.context, a.scope.workspaceId, first.run.id, {
        reason: '取消失效资料的生成',
      });
      const canceled = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(
        (await canceled.json()).runs.find(
          (row: { run: RunSnapshot }) => row.run.id === first.run.id,
        ),
      ).toMatchObject({
        unavailable: true,
        deliveries: [],
        run: { status: 'running', cancelRequestedAt: expect.any(String) },
      });
    });

    it('“把这篇写完整” submits only the fixed article and preserves an immutable deliverable on late CAS conflicts', async () => {
      const a = await generationActor(),
        article = await draft(a);
      const intent = {
        ...a.scope,
        requestId: randomUUID(),
        operation: 'article',
        articleId: article.id,
        expectedRevision: article.revision,
        instructions: '把这篇写完整',
        references: [],
      };
      const sent = await generate(a, intent),
        run = await execution(a, sent),
        callId = randomUUID();
      const args = {
        articleId: article.id,
        expectedRevision: article.revision,
        title: '完整标题',
        body: '第一段正文。\n第二段正文。',
      };
      await expect(
        broker(run, 'workspace.brand_media.article.submit', {
          ...args,
          articleId: randomUUID(),
        }),
      ).rejects.toThrow();
      const result = await broker(
          run,
          'workspace.brand_media.article.submit',
          args,
          callId,
        ),
        receipt = BrandMediaArticleResultSchema.parse(
          JSON.parse(result.modelContent),
        );
      expect(receipt.articleUpdated).toBe(true);
      const saved = await articleRead(a, article.id);
      expect(saved).toMatchObject({
        title: args.title,
        revision: article.revision + 1,
        body: receipt.file,
      });
      expect(
        BrandMediaArticleResultSchema.parse(
          JSON.parse(
            (
              await broker(
                run,
                'workspace.brand_media.article.submit',
                args,
                callId,
              )
            ).modelContent,
          ),
        ),
      ).toMatchObject({
        articleUpdated: true,
        replayed: true,
        file: receipt.file,
      });
      await finish(sent.run.id);
      const savedRecovery = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(savedRecovery.status).toBe(200);
      expect((await savedRecovery.json()).runs[0].submission).toEqual({
        articleUpdated: true,
        revision: saved.revision,
      });
      const nextIntent = {
        ...intent,
        requestId: randomUUID(),
        expectedRevision: saved.revision,
      };
      const next = await generate(a, nextIntent),
        nextRun = await execution(a, next);
      await publication(a, saved, { action: 'schedule', schedule });
      const conflict = BrandMediaArticleResultSchema.parse(
        JSON.parse(
          (
            await broker(nextRun, 'workspace.brand_media.article.submit', {
              ...args,
              expectedRevision: saved.revision,
              body: '迟到的改稿',
            })
          ).modelContent,
        ),
      );
      expect(conflict).toMatchObject({
        articleUpdated: false,
        conflict: 'version_conflict',
      });
      expect((await articleRead(a, article.id)).body).toEqual(receipt.file);
      expect(
        await f.db`select version_id from allrice_workbench_artifacts where version_id=${conflict.file.versionId}`,
      ).toHaveLength(1);
      await finish(next.run.id);
      const recovery = await business.GET(
        request(a, 'brand-media', undefined, '?view=runs'),
        params(a.scope.instanceId),
      );
      expect(recovery.status).toBe(200);
      const cold = await recovery.json();
      expect(cold.runs[0].submission).toEqual({
        articleUpdated: false,
        revision: null,
      });
      expect(
        cold.runs.some((row: { deliveries: { content: string }[] }) =>
          row.deliveries.some((delivery) => delivery.content === '迟到的改稿'),
        ),
      ).toBe(true);
    });
    it.each(['lease', 'cancel', 'module', 'instance', 'internal'] as const)(
      'refuses a real Broker call after %s authority loss without a candidate or business write',
      async (kind) => {
        const a = await generationActor(),
          sent = await generate(a),
          run = await execution(a, sent);
        if (kind === 'lease')
          await f.db`update allrice_jobs set lease_token=${randomUUID()} where id=${run.context.jobId}`;
        if (kind === 'cancel')
          await cancelRun(a.context, a.scope.workspaceId, sent.run.id, {
            reason: '真人取消',
          });
        if (kind === 'module')
          await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1 where instance_id=${a.scope.instanceId}`;
        if (kind === 'instance')
          await f.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${a.scope.instanceId}`;
        if (kind === 'internal') {
          // Existing durable automation source predicate; no regex intent or actor impersonation.
          await f.db`insert into allrice_platform_quality_checks(id,request_id,organization_id,workspace_id,owner_id,run_id,job_id,session_id,input_digest,frozen) values(${randomUUID()},${randomUUID()},${a.context.organizationId},${a.scope.workspaceId},${a.context.actor.id},${sent.run.id},${run.context.jobId},${run.sessionId},${'sha256:' + 'b'.repeat(64)},'{}')`;
        }
        await expect(
          broker(run, 'workspace.brand_media.candidates', sampleCandidates),
        ).rejects.toThrow();
        expect(
          await f.db`select * from allrice_workbench_artifacts where run_id=${sent.run.id}`,
        ).toHaveLength(0);
        const recovered = await read(
          a,
          { view: 'topics' },
          kind === 'module' ? 403 : kind === 'instance' ? 409 : 200,
        );
        expect(recovered).toMatchObject(
          kind === 'module'
            ? { error: { code: 'AUTHORIZATION_DENIED' } }
            : kind === 'instance'
              ? { error: { code: 'EMPLOYEE_INSTANCE_ARCHIVED' } }
              : { view: 'topics', items: [] },
        );
      },
    );
    it('rejects browser-forged invocation/steer/actor and cross-origin writes, and gates module Skill resources by current lease/binding', async () => {
      const a = await generationActor();
      for (const forged of [
        { deliveryMode: 'steer' },
        { moduleInvocation: {} },
        { actorId: a.context.actor.id },
      ])
        await generate(a, candidateIntent(a, forged), 422);
      const req = request(a, 'brand-media', candidateIntent(a));
      req.headers.set('origin', 'https://attacker.test');
      expect(
        (await business.POST(req, params(a.scope.instanceId))).status,
      ).toBe(403);
      const moduleRequest = request(a, 'modules', installInput(a));
      moduleRequest.headers.set('origin', 'https://attacker.test');
      expect(
        (await catalog.POST(moduleRequest, params(a.scope.instanceId))).status,
      ).toBe(403);
      for (const malformed of [null, [], { operation: 'candidates' }])
        expect(
          (
            await business.POST(
              request(a, 'brand-media', malformed),
              params(a.scope.instanceId),
            )
          ).status,
        ).toBe(422);
      const sent = await generate(a),
        run = await execution(a, sent);
      const args = { skill: 'brand-media', path: brandMediaUsage.path };
      const resource = JSON.parse(
        (await broker(run, 'workspace.skill.read', args)).modelContent,
      );
      expect(resource.text).toBe(brandMediaUsage.content);
      expect(resource.checksum).toBe(brandMediaUsage.checksum);
      expect(resource.executionPermission).toBe(false);
      await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1 where instance_id=${a.scope.instanceId}`;
      await expect(broker(run, 'workspace.skill.read', args)).rejects.toThrow();
    });
    it('uploads a real JPG privately, freezes its upload pin and uses the existing native image attachment path without publication', async () => {
      const a = await generationActor();
      browser.token = a.token;
      // Two-pixel deterministic JPEG fixture, no image/model service is called.
      const input = {
        workspaceId: a.scope.workspaceId,
        requestId: randomUUID(),
        fileName: '品牌参考.jpg',
        mediaType: 'image/jpeg',
        contentBase64: jpeg,
      };
      const http = (url: string, body: unknown) =>
        new Request(url, {
          method: 'POST',
          headers: {
            host: 'example.test',
            origin: 'https://example.test',
            'content-type': 'application/json',
            'x-allrice-organization-id': a.context.organizationId,
            'x-allrice-workspace-id': a.scope.workspaceId,
          },
          body: JSON.stringify(body),
        });
      const first = await uploadHttp.POST(
        http('https://example.test/api/v1/workbench/files', input),
      );
      expect(first.status).toBe(201);
      const file = await first.json();
      const replay = await uploadHttp.POST(
        http('https://example.test/api/v1/workbench/files', input),
      );
      expect(await replay.json()).toEqual(file);
      const owned = await uploadHttp.GET(
        new Request(
          `https://example.test/api/v1/workbench/files?view=deliverables&objectId=${file.objectId}&workspaceId=${a.scope.workspaceId}`,
          { headers: http('https://example.test', {}).headers },
        ),
      );
      expect(owned.status).toBe(200);
      const uploaded = (await owned.json()).files[0];
      expect(uploaded).toMatchObject({
        objectId: file.objectId,
        origin: 'user-upload',
        ownedByMe: true,
        reference: null,
      });
      const pin = {
        origin: 'upload',
        file: { objectId: file.objectId, checksum: uploaded.checksum },
      };
      const intent = candidateIntent(a, { references: [pin] }),
        sent = await generate(a, intent),
        again = await generate(a, intent);
      expect(again.run.id).toBe(sent.run.id);
      const [frozen] =
        await f.db`select execution_snapshot,execution_snapshot::text frozen_bytes,prompt_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
      expect(
        frozen!.execution_snapshot.moduleInvocation.intent.references,
      ).toEqual([pin]);
      expect(frozen!.prompt_snapshot.imageAttachments).toMatchObject([
        {
          fileName: input.fileName,
          object: {
            id: file.objectId,
            mediaType: 'image/jpeg',
            checksum: uploaded.checksum,
          },
        },
      ]);
      expect(
        await f.db`select * from allrice_message_attachments where message_id=${sent.userMessage.id} and object_id=${file.objectId}`,
      ).toHaveLength(1);
      expect(
        await f.db`select id from allrice_knowledge_sources where organization_id=${a.context.organizationId} and publication_kind is not null`,
      ).toHaveLength(0);
      const worker = await execution(a, sent);
      const guard = await productionContentGuard(a, sent, worker);
      await guard.check();
      const imageModulePath = new URL(
        '../../worker/src/harness/prompt-images.ts',
        import.meta.url,
      ).href;
      const { loadHarnessImages } = await import(imageModulePath);
      const imageBytes = async () =>
        loadHarnessImages(frozen!.prompt_snapshot.imageAttachments, {
          storage: runtimeFixtureStorage(f.db)!,
        });
      expect(await imageBytes()).toMatchObject([
        { mediaType: 'image/jpeg', data: input.contentBase64 },
      ]);
      // Model an existing old upload: expiry follows creation and has already
      // elapsed. Neither wall-clock waits nor invalid storage rows are needed.
      await f.db`update allrice_storage_objects set created_at=clock_timestamp()-interval '2 days',retention_until=clock_timestamp()-interval '1 day' where id=${file.objectId}`;
      // Immutable storage bytes still exist; the real production check denies their use.
      expect(await imageBytes()).toMatchObject([{ data: input.contentBase64 }]);
      await expect(guard.check()).rejects.toMatchObject({
        code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
      });
      await f.db`update allrice_storage_objects set retention_until=null where id=${file.objectId}`;
      await guard.check();
      const [unchanged] =
        await f.db`select * from allrice_storage_objects where id=${file.objectId}`;
      expect(unchanged).toMatchObject({
        state: 'ready',
        immutable: true,
        deleted_at: null,
        checksum: uploaded.checksum,
      });
      // A ready immutable upload cannot be deleted or made mutable in place.
      // Exercise that actual storage contract instead of seeding an impossible
      // transition and calling it a mid-Run authorization loss.
      for (const mutation of [
        () =>
          f.db`update allrice_storage_objects set state='deleted',deleted_at=clock_timestamp() where id=${file.objectId}`,
        () =>
          f.db`update allrice_storage_objects set immutable=false where id=${file.objectId}`,
      ])
        await expect(mutation()).rejects.toMatchObject({
          code: 'P0001',
          message: 'ready immutable storage objects cannot be mutated',
        });
      expect(
        (
          await f.db`select * from allrice_storage_objects where id=${file.objectId}`
        )[0],
      ).toEqual(unchanged);
      expect(
        (
          await f.db`select execution_snapshot::text frozen_bytes from allrice_employee_runs where run_id=${sent.run.id}`
        )[0]!.frozen_bytes,
      ).toBe(frozen!.frozen_bytes);
      expect(await imageBytes()).toMatchObject([{ data: input.contentBase64 }]);
      await guard.check();
      await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp() where instance_id=${a.scope.instanceId}`;
      await expect(guard.check()).rejects.toMatchObject({
        code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
      });
      await f.db`update allrice_employee_module_bindings set revoked_at=null where instance_id=${a.scope.instanceId}`;
      await guard.check();
      await generate(
        a,
        candidateIntent(a, {
          references: [
            {
              ...pin,
              file: { ...pin.file, checksum: 'sha256:' + '0'.repeat(64) },
            },
          ],
        }),
        409,
      );
      const other = await generationActor();
      await generate(other, candidateIntent(other, { references: [pin] }), 409);
      for (const kind of ['deleted', 'mutable'] as const) {
        // Independent legal initial states, not a mutation of the frozen Run:
        // pending uploads may be abandoned; mutable objects may become ready.
        const bytes = Buffer.from(input.contentBase64, 'base64');
        const invalid = await createStorageMetadata(
          a.context,
          {
            id: randomUUID(),
            workspaceId: a.scope.workspaceId,
            category: 'uploads',
            mediaType: input.mediaType,
            sizeBytes: bytes.length,
            checksum: uploaded.checksum,
            visibility: 'private',
            retentionUntil: null,
            immutable: kind === 'deleted',
          },
          f.db,
        );
        await runtimeFixtureStorage(f.db)!.put(
          invalid.object,
          new Blob([bytes]).stream(),
        );
        if (kind === 'deleted')
          await abandonStorageMetadata(a.context, invalid.object.id, f.db);
        else await markStorageReady(a.context, invalid.object.id, f.db);
        expect(
          (
            await f.db`select state,immutable,deleted_at is not null deleted from allrice_storage_objects where id=${invalid.object.id}`
          )[0],
        ).toEqual({
          state: kind === 'deleted' ? 'deleted' : 'ready',
          immutable: kind === 'deleted',
          deleted: kind === 'deleted',
        });
        const runsBefore =
          await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
        expect(
          (
            await generate(
              a,
              candidateIntent(a, {
                references: [
                  {
                    origin: 'upload',
                    file: {
                      objectId: invalid.object.id,
                      checksum: uploaded.checksum,
                    },
                  },
                ],
              }),
              409,
            )
          ).error,
        ).toMatchObject({ code: 'CONFLICT' });
        expect(
          await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
        ).toEqual(runsBefore);
      }
    });
    describe('P4 single image — real login, frozen Run, native Broker and immutable delivery', () => {
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
      const providerReceipt = {
        imageBase64: png,
        requestId: 'synthetic-image',
        workModel: 'gpt-5.6-luna',
        imageModel: 'gpt-image-2.5-flare',
        usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: null },
      };
      let previousConfiguration: Parameters<Fixture['db']['json']>[0];
      beforeEach(async () => {
        const [settings] =
          await f.db`select configuration from allrice_platform_model_settings where singleton`;
        previousConfiguration = settings!.configuration;
        await f.db`update allrice_platform_model_settings set configuration=jsonb_set(jsonb_set(configuration,'{imagesEnabled}','true'::jsonb),'{imageModel}','"auto"'::jsonb)`;
        imageProvider.generate.mockReset().mockResolvedValue(providerReceipt);
      });
      afterEach(async () => {
        await f.db`update allrice_platform_model_settings set configuration=${f.db.json(previousConfiguration)} where singleton`;
      });
      const imageIntent = (
        a: Actor,
        article: BrandMediaArticle,
        patch: object = {},
      ) => ({
        ...a.scope,
        requestId: randomUUID(),
        operation: 'image',
        articleId: article.id,
        expectedRevision: article.revision,
        description: '给新品文章画一张蓝色封面，不加文字',
        ...patch,
      });
      const imageArgs = {
        prompt: '给新品文章画一张蓝色封面，不加文字',
        fileName: '新品封面.png',
      };
      async function recoveredImage(a: Actor, runId: string) {
        const response = await business.GET(
          request(a, 'brand-media', undefined, '?view=runs'),
          params(a.scope.instanceId),
        );
        expect(response.status).toBe(200);
        const row = (await response.json()).runs.find(
          (row: { run: RunSnapshot }) => row.run.id === runId,
        );
        expect(row).toBeDefined();
        return row;
      }
      async function failImageRun(run: Awaited<ReturnType<typeof execution>>) {
        await failJob({
          workerId: run.context.worker.id,
          jobId: run.context.jobId,
          leaseToken: run.managedBrowserJobLeaseToken,
          code: 'IMAGE_GENERATION_FAILED',
          message: 'Synthetic terminal image failure',
          retryable: false,
        });
      }
      const retryIntent = (
        a: Actor,
        sent: Awaited<ReturnType<typeof generate>>,
        intent: ReturnType<typeof imageIntent>,
      ) => ({
        ...intent,
        sessionId: sent.userMessage.sessionId,
        retryOfRunId: sent.run.id,
        requestId: employeeChatUuid(
          'brand-media-retry',
          a.context.organizationId,
          a.scope.workspaceId,
          a.context.actor.id,
          a.scope.instanceId,
          sent.run.id,
        ),
      });
      function workbenchRequest(
        a: Actor,
        objectId: string,
        action: 'preview' | 'download',
      ) {
        browser.token = a.token;
        return new Request(
          `https://example.test/api/v1/workbench/files/${objectId}/${action}?workspaceId=${a.scope.workspaceId}`,
          { headers: request(a, 'brand-media').headers },
        );
      }
      async function uploadedImage(a: Actor, mediaType = 'image/png') {
        const contentBase64 = mediaType === 'image/jpeg' ? jpeg : png;
        browser.token = a.token;
        const response = await uploadHttp.POST(
          new Request('https://example.test/api/v1/workbench/files', {
            method: 'POST',
            headers: request(a, 'brand-media').headers,
            body: JSON.stringify({
              workspaceId: a.scope.workspaceId,
              requestId: randomUUID(),
              fileName:
                mediaType === 'image/jpeg'
                  ? '自己的封面.jpg'
                  : '自己的封面.png',
              mediaType,
              contentBase64,
            }),
          }),
        );
        expect(response.status).toBe(201);
        const { objectId } = await response.json();
        return {
          source: 'uploaded' as const,
          origin: 'upload' as const,
          file: {
            objectId,
            checksum:
              'sha256:' +
              createHash('sha256')
                .update(Buffer.from(contentBase64, 'base64'))
                .digest('hex'),
          },
        };
      }

      it('“给这篇加一张封面，我看后再用” freezes the target and delivers one native image without adopting; exact replay survives later article edits', async () => {
        const a = await generationActor(),
          article = await draft(a),
          intent = imageIntent(a, article);
        const sent = await generate(a, intent),
          duplicate = await generate(a, intent),
          run = await execution(a, sent);
        expect(duplicate.run.id).toBe(sent.run.id);
        const [frozen] =
          await f.db`select execution_snapshot from allrice_employee_runs where run_id=${sent.run.id}`;
        expect(frozen!.execution_snapshot.moduleInvocation.intent).toEqual(
          intent,
        );
        expect(
          frozen!.execution_snapshot.capabilitySnapshot.bindings.toolNames,
        ).not.toContain('image.generate');
        const output = await broker(
          run,
          'image.generate',
          imageArgs,
          'cover-first',
        );
        expect(imageProvider.generate).toHaveBeenCalledTimes(1);
        expect(imageProvider.generate.mock.calls[0]![0]).toMatchObject({
          prompt: intent.description,
          configuration: { imagesEnabled: true },
        });
        expect(imageProvider.generate.mock.calls[0]![0]).not.toHaveProperty(
          'source',
        );
        const receipt = JSON.parse(output.modelContent),
          cold = await recoveredImage(a, sent.run.id);
        expect(cold.deliveries).toEqual([]);
        expect(cold.image).toMatchObject({
          status: 'succeeded',
          adoptable: true,
          retryable: false,
          operationId: receipt.operationId,
          file: {
            objectId: receipt.objectId,
            versionId: receipt.artifactId,
            checksum: receipt.checksum,
          },
          fileName: '新品封面.png',
        });
        expect((await articleRead(a, article.id)).images).toEqual([]);
        const download = await imageDownloadHttp.GET(
          workbenchRequest(a, receipt.objectId, 'download'),
          params(receipt.objectId),
        );
        expect(download.status).toBe(200);
        expect(download.headers.get('content-disposition')).toContain(
          encodeURIComponent('新品封面.png'),
        );
        expect(Buffer.from(await download.arrayBuffer())).toEqual(
          Buffer.from(png, 'base64'),
        );
        const preview = await imagePreviewHttp.GET(
          workbenchRequest(a, receipt.objectId, 'preview'),
          params(receipt.objectId),
        );
        expect(preview.status).toBe(200);
        expect(await preview.json()).toMatchObject({
          kind: 'image',
          mediaType: 'image/png',
          base64: png,
        });
        await command(a, {
          operation: 'article.references',
          articleId: article.id,
          expectedRevision: article.revision,
          references: [],
        });
        expect(
          await broker(
            run,
            'image.generate',
            imageArgs,
            'new-call-same-intent',
          ),
        ).toEqual(output);
        expect((await recoveredImage(a, sent.run.id)).image).toEqual(
          cold.image,
        );
        expect(imageProvider.generate).toHaveBeenCalledTimes(1);
        await command(
          a,
          {
            operation: 'article.image.add',
            articleId: article.id,
            expectedRevision: article.revision,
            image: {
              source: 'generated',
              operationId: receipt.operationId,
              file: cold.image.file,
            },
          },
          409,
        );
        const current = await articleRead(a, article.id),
          requestId = randomUUID();
        const use = {
          operation: 'article.image.add',
          requestId,
          articleId: article.id,
          expectedRevision: current.revision,
          image: {
            source: 'generated',
            operationId: receipt.operationId,
            file: cold.image.file,
          },
        };
        await command(a, use);
        expect((await command(a, use)).replayed).toBe(true);
        expect((await articleRead(a, article.id)).images).toEqual([use.image]);
        expect(
          await f.db`select id from allrice_image_operations where run_id=${sent.run.id}`,
        ).toHaveLength(1);
        await finish(sent.run.id);
        expect((await recoveredImage(a, sent.run.id)).image.adoptable).toBe(
          true,
        );
      });

      it.each(['disabled', 'model:invoke', 'storage:write', 'missing-export'])(
        'rejects unavailable %s before enqueue, with no image/provider/Run side effect',
        async (reason) => {
          const a = await generationActor(
              reason === 'missing-export'
                ? ['workspace.skill.read']
                : undefined,
              reason.includes(':') ? [reason] : [],
            ),
            article = await draft(a);
          if (reason === 'disabled')
            await f.db`update allrice_platform_model_settings set configuration=jsonb_set(configuration,'{imagesEnabled}','false'::jsonb)`;
          const before =
            await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
          expect(
            (await generate(a, imageIntent(a, article), 403)).error,
          ).toMatchObject({ code: 'AUTHORIZATION_DENIED' });
          expect(
            await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
          ).toEqual(before);
          expect(
            await f.db`select id from allrice_image_operations where owner_id=${a.context.actor.id}`,
          ).toHaveLength(0);
          expect(imageProvider.generate).not.toHaveBeenCalled();
        },
      );

      it('uses the full frozen availability gate at enqueue and the real model-use boundary, including unsupported provider/auth and current module withdrawal', async () => {
        const a = await generationActor(),
          article = await draft(a),
          sent = await generate(a, imageIntent(a, article));
        const run = await execution(a, sent),
          frozen = (
            await resolveEmployeeExecution({
              organizationId: a.context.organizationId,
              workspaceId: a.scope.workspaceId,
              ownerId: a.context.actor.id,
              runId: sent.run.id,
            })
          ).executionSnapshot!;
        if (frozen.schemaVersion !== 2)
          throw Error('Requires a real V2 image freeze');
        const authority = {
          organizationId: a.context.organizationId,
          workspaceId: a.scope.workspaceId,
          ownerId: a.context.actor.id,
        };
        await f.db.begin((tx) =>
          assertFrozenBrandMediaModule(tx, frozen, authority),
        );
        for (const model of [
          { ...frozen.modelSnapshot, provider: 'deepseek' },
          { ...frozen.modelSnapshot, authMode: 'api_key' as const },
          { ...frozen.modelSnapshot, platformSettings: undefined },
        ]) {
          const unsupported = EmployeeExecutionSnapshotSchema.parse({
            ...frozen,
            modelSnapshot: model,
          });
          await expect(
            f.db.begin((tx) =>
              assertFrozenBrandMediaModule(tx, unsupported, authority),
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
        }
        const guard = await productionContentGuard(a, sent, run);
        await expect(guard.check()).resolves.toBeUndefined();
        await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp() where instance_id=${a.scope.instanceId}`;
        await expect(guard.check()).rejects.toMatchObject({
          code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
        });
        await expect(
          broker(run, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'module_unavailable' });
        expect(imageProvider.generate).not.toHaveBeenCalled();
      });

      it('blocks the physical image send in ordinary chat when its frozen BrandMedia binding is revoked', async () => {
        const a = await generationActor();
        const session = await createChatSession(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
          title: '普通聊天图片',
        });
        const sent = await sendChatMessage(
          a.context,
          a.scope.workspaceId,
          session.id,
          {
            text: `${brandMediaConversationSelector}\n请根据品牌资料画一张图。`,
            clientMessageId: randomUUID(),
          },
        );
        const run = await execution(a, sent);
        const send = vi.fn(async () => {});
        imageProvider.generate.mockImplementationOnce(
          async (input: {
            dispatchBrandMedia?: (write: () => Promise<void>) => Promise<void>;
          }) => {
            expect(input.dispatchBrandMedia).toBeTypeOf('function');
            await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(), revision=revision+1
            where instance_id=${a.scope.instanceId}`;
            await input.dispatchBrandMedia!(send);
            return providerReceipt;
          },
        );
        await expect(
          broker(run, 'image.generate', imageArgs),
        ).rejects.toMatchObject({
          code: 'module_unavailable',
        });
        expect(imageProvider.generate).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
      });

      it('edits a selected image in ordinary chat while the BrandMedia binding remains current', async () => {
        const a = await generationActor();
        const uploaded = await uploadedImage(a);
        const session = await createChatSession(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
          title: '普通聊天改图',
        });
        const sent = await sendChatMessage(
          a.context,
          a.scope.workspaceId,
          session.id,
          {
            text: `${brandMediaConversationSelector}\n请在品牌工作台修改这张图片，其他细节不变。`,
            clientMessageId: randomUUID(),
          },
        );
        const run = await execution(a, sent);
        const write = vi.fn(async () => {});
        imageProvider.generate.mockImplementationOnce(
          async (input: {
            source?: unknown;
            dispatchBrandMedia?: (send: () => Promise<void>) => Promise<void>;
          }) => {
            expect(input.source).toBeDefined();
            expect(input.dispatchBrandMedia).toBeTypeOf('function');
            await input.dispatchBrandMedia!(write);
            return providerReceipt;
          },
        );
        await broker(run, 'image.edit', {
          ...imageArgs,
          source: uploaded.file,
        });
        expect(write).toHaveBeenCalledOnce();
        const [operation] = await f.db`
          select status from allrice_image_operations where run_id=${sent.run.id}
        `;
        expect(operation?.status).toBe('succeeded');
      });

      it('serializes the original Run claim while the provider is pending, refuses altered images/edit/source, and requires real human message/attempt/lease', async () => {
        const a = await generationActor(),
          article = await draft(a),
          sent = await generate(a, imageIntent(a, article)),
          run = await execution(a, sent);
        for (const bad of [
          { ...run, userMessageId: undefined },
          { ...run, managedBrowserJobAttempt: undefined },
          { ...run, managedBrowserJobAttempt: -1 },
          { ...run, userMessageId: randomUUID() },
          { ...run, managedBrowserJobLeaseToken: randomUUID() },
        ])
          await expect(
            broker(bad as typeof run, 'image.generate', imageArgs),
          ).rejects.toThrow();
        for (const args of [
          { ...imageArgs, prompt: '未经本次真人选择的画面' },
          {
            ...imageArgs,
            source: {
              objectId: randomUUID(),
              checksum: 'sha256:' + '0'.repeat(64),
            },
          },
        ])
          await expect(broker(run, 'image.generate', args)).rejects.toThrow();
        await expect(
          broker(run, 'image.edit', {
            ...imageArgs,
            source: {
              objectId: randomUUID(),
              checksum: 'sha256:' + '0'.repeat(64),
            },
          }),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(imageProvider.generate).not.toHaveBeenCalled();
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>((resolve) => {
            enter = resolve;
          }),
          gate = new Promise<void>((resolve) => {
            release = resolve;
          });
        imageProvider.generate.mockImplementationOnce(async () => {
          enter();
          await gate;
          return providerReceipt;
        });
        const first = broker(
          run,
          'image.generate',
          imageArgs,
          'concurrent-first',
        );
        try {
          await entered;
          await expect(
            broker(run, 'image.generate', imageArgs, 'concurrent-second'),
          ).rejects.toMatchObject({ code: 'IMAGE_RESULT_UNKNOWN' });
          await expect(
            broker(
              run,
              'image.generate',
              { ...imageArgs, imageModel: 'gpt-image-2.5-sunburst' },
              'different-image',
            ),
          ).rejects.toMatchObject({ code: 'grant_invalid' });
          expect(imageProvider.generate).toHaveBeenCalledTimes(1);
        } finally {
          release();
        }
        await first;
        expect(
          await f.db`select id from allrice_image_operations where run_id=${sent.run.id}`,
        ).toHaveLength(1);
      });

      it('rechecks current module authority after provider return and before publication, retaining usage without adopting or silently regenerating', async () => {
        const a = await generationActor(),
          article = await draft(a),
          sent = await generate(a, imageIntent(a, article)),
          run = await execution(a, sent);
        imageProvider.generate.mockImplementationOnce(async () => {
          await f.db`update allrice_employee_module_bindings set revoked_at=clock_timestamp() where instance_id=${a.scope.instanceId}`;
          return providerReceipt;
        });
        await expect(
          broker(run, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'module_unavailable' });
        expect(imageProvider.generate).toHaveBeenCalledTimes(1);
        expect(
          await f.db`select status,usage,provider_request_id from allrice_image_operations where run_id=${sent.run.id}`,
        ).toMatchObject([
          {
            status: 'unknown',
            usage: providerReceipt.usage,
            provider_request_id: providerReceipt.requestId,
          },
        ]);
        expect(
          await f.db`select version_id from allrice_workbench_artifacts where run_id=${sent.run.id}`,
        ).toHaveLength(0);
        await f.db`update allrice_employee_module_bindings set revoked_at=null where instance_id=${a.scope.instanceId}`;
        await expect(
          broker(run, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'IMAGE_RESULT_UNKNOWN' });
        expect((await articleRead(a, article.id)).images).toEqual([]);
        expect(imageProvider.generate).toHaveBeenCalledTimes(1);
      });

      it.each(['unknown', 'succeeded'] as const)(
        'keeps a verifiable original artifact for %s even when the Run fails; unknown is preview/download only and cannot spend another image',
        async (status) => {
          const a = await generationActor(),
            article = await draft(a),
            intent = imageIntent(a, article),
            sent = await generate(a, intent),
            run = await execution(a, sent);
          const result = JSON.parse(
            (await broker(run, 'image.generate', imageArgs)).modelContent,
          );
          if (status === 'unknown')
            // Simulate a missing final receipt after durable publication. Never fabricate success.
            await f.db`update allrice_image_operations set status='unknown',result=null where id=${result.operationId}`;
          await failImageRun(run);
          const cold = await recoveredImage(a, sent.run.id);
          expect(cold.run.status).toBe('failed');
          expect(cold.image).toMatchObject({
            status,
            retryable: false,
            adoptable: status === 'succeeded',
            file: {
              objectId: result.objectId,
              versionId: result.artifactId,
              checksum: result.checksum,
            },
          });
          const original = await imageDownloadHttp.GET(
            workbenchRequest(a, result.objectId, 'download'),
            params(result.objectId),
          );
          expect(original.status).toBe(200);
          expect(Buffer.from(await original.arrayBuffer())).toEqual(
            Buffer.from(png, 'base64'),
          );
          await command(
            a,
            {
              operation: 'article.image.add',
              articleId: article.id,
              expectedRevision: article.revision,
              image: {
                source: 'generated',
                file: cold.image.file,
                operationId: result.operationId,
              },
            },
            status === 'succeeded' ? 200 : 409,
          );
          const before =
            await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
          expect(
            (await generate(a, retryIntent(a, sent, intent), 409)).error,
          ).toMatchObject({ code: 'CONFLICT' });
          expect(
            await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
          ).toEqual(before);
          expect(imageProvider.generate).toHaveBeenCalledTimes(1);
        },
      );

      it('retries only a proven failed/no-image Run using its original intent and one stable request; unknown, canceled and forged retry targets create no Run', async () => {
        const a = await generationActor(),
          article = await draft(a),
          intent = imageIntent(a, article),
          sent = await generate(a, intent),
          run = await execution(a, sent);
        const { HandlerError } = await import(
          new URL('../../worker/src/errors.ts', import.meta.url).href
        );
        imageProvider.generate.mockRejectedValueOnce(
          new HandlerError(
            'IMAGE_GENERATION_FAILED',
            'Synthetic known failure',
            false,
          ),
        );
        await expect(
          broker(run, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED' });
        await failImageRun(run);
        expect((await recoveredImage(a, sent.run.id)).image).toMatchObject({
          status: 'failed',
          file: null,
          retryable: true,
        });
        const retry = retryIntent(a, sent, intent);
        await generate(a, { ...retry, description: '换掉原始指令' }, 409);
        await generate(a, { ...retry, requestId: randomUUID() }, 409);
        const next = await generate(a, retry),
          replay = await generate(a, retry);
        expect(next.run.id).not.toBe(sent.run.id);
        expect(replay.run.id).toBe(next.run.id);
        const [snapshot] =
          await f.db`select execution_snapshot from allrice_employee_runs where run_id=${next.run.id}`;
        expect(snapshot!.execution_snapshot.moduleInvocation.intent).toEqual(
          retry,
        );
        await generate(a, { ...retry, retryOfRunId: randomUUID() }, 409);
        const nextRun = await execution(a, next);
        await broker(nextRun, 'image.generate', imageArgs);
        expect(imageProvider.generate).toHaveBeenCalledTimes(2);
        const unknownIntent = imageIntent(a, article),
          unknown = await generate(a, unknownIntent),
          unknownRun = await execution(a, unknown);
        imageProvider.generate.mockRejectedValueOnce(
          new HandlerError(
            'IMAGE_RESULT_UNKNOWN',
            'Synthetic unknown response',
            false,
          ),
        );
        await expect(
          broker(unknownRun, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'IMAGE_RESULT_UNKNOWN' });
        await failImageRun(unknownRun);
        expect((await recoveredImage(a, unknown.run.id)).image.retryable).toBe(
          false,
        );
        await generate(a, retryIntent(a, unknown, unknownIntent), 409);
        const canceledIntent = imageIntent(a, article),
          canceled = await generate(a, canceledIntent);
        await cancelRun(a.context, a.scope.workspaceId, canceled.run.id, {
          reason: '取消图片',
        });
        await generate(a, retryIntent(a, canceled, canceledIntent), 409);
        expect(imageProvider.generate).toHaveBeenCalledTimes(3);
        // DSH may handle the confirmed tool error and finish the overall Run.
        // That native success does not manufacture a successful image receipt.
        const handledIntent = imageIntent(a, article),
          handled = await generate(a, handledIntent),
          handledRun = await execution(a, handled);
        imageProvider.generate.mockRejectedValueOnce(
          new HandlerError(
            'IMAGE_GENERATION_FAILED',
            'Synthetic handled image failure',
            false,
          ),
        );
        await expect(
          broker(handledRun, 'image.generate', imageArgs),
        ).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED' });
        expect((await recoveredImage(a, handled.run.id)).image.retryable).toBe(
          false,
        );
        await generate(a, retryIntent(a, handled, handledIntent), 409);
        await finish(handled.run.id);
        const restored = await recoveredImage(a, handled.run.id);
        expect(restored.run.status).toBe('succeeded');
        expect(restored.image).toMatchObject({
          status: 'failed',
          file: null,
          retryable: true,
        });
        const handledRetry = retryIntent(a, handled, handledIntent),
          accepted = await generate(a, handledRetry);
        expect((await generate(a, handledRetry)).run.id).toBe(accepted.run.id);
        expect(imageProvider.generate).toHaveBeenCalledTimes(4);
        // An empty successful Run proves no failed image operation at all.
        const emptyIntent = imageIntent(a, article),
          empty = await generate(a, emptyIntent);
        await execution(a, empty);
        await finish(empty.run.id);
        expect((await recoveredImage(a, empty.run.id)).image.retryable).toBe(
          false,
        );
        const before =
          await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`;
        await generate(a, retryIntent(a, empty, emptyIntent), 409);
        expect(
          await f.db`select id from allrice_runs where owner_id=${a.context.actor.id} order by id`,
        ).toEqual(before);
      });

      it('adopts a real private upload by exact object/checksum only, preserves order/removal and enforces current ACL, old pin, CAS and published readonly boundaries', async () => {
        const a = await generationActor(),
          b = await generationActor(),
          article = await draft(a),
          first = await uploadedImage(a, 'image/jpeg'),
          second = await uploadedImage(a),
          foreign = await uploadedImage(b);
        expect(first.file.objectId).not.toBe(second.file.objectId);
        expect(first.file).not.toHaveProperty('versionId');
        const owned = await uploadHttp.GET(
          new Request(
            `https://example.test/api/v1/workbench/files?view=deliverables&objectId=${first.file.objectId}&workspaceId=${a.scope.workspaceId}`,
            { headers: request(a, 'brand-media').headers },
          ),
        );
        expect(owned.status).toBe(200);
        expect((await owned.json()).files[0]).toMatchObject({
          origin: 'user-upload',
          ownedByMe: true,
          reference: null,
        });
        const add = (image: unknown, revision = article.revision) => ({
          operation: 'article.image.add',
          articleId: article.id,
          expectedRevision: revision,
          image,
        });
        for (const image of [
          foreign,
          {
            ...first,
            file: { ...first.file, checksum: 'sha256:' + '0'.repeat(64) },
          },
          { source: 'uploaded', file: first.file },
        ])
          await command(a, add(image), 'origin' in image ? 409 : 422);
        const original = await file(a);
        await command(
          a,
          add({
            ...first,
            file: { objectId: original.objectId, checksum: original.checksum },
          }),
          409,
        );
        const input = { ...add(first), requestId: randomUUID() };
        const selected = await command(a, input);
        expect((await command(a, input)).replayed).toBe(true);
        await command(a, add(second), 409);
        const secondInput = {
          ...add(
            second,
            selected.result.kind === 'article'
              ? selected.result.article.revision
              : -1,
          ),
          requestId: randomUUID(),
        };
        await command(a, secondInput);
        let current = await articleRead(a, article.id);
        expect(current.images).toEqual([first, second]);
        await command(a, {
          operation: 'article.image.remove',
          articleId: current.id,
          expectedRevision: current.revision,
          upload: first.file,
        });
        current = await articleRead(a, article.id);
        expect(current.images).toEqual([second]);
        const download = await imageDownloadHttp.GET(
          workbenchRequest(a, first.file.objectId, 'download'),
          params(first.file.objectId),
        );
        expect(download.status).toBe(200);
        expect(Buffer.from(await download.arrayBuffer())).toEqual(
          Buffer.from(jpeg, 'base64'),
        );
        await f.db`update allrice_workbench_file_policies set owner_id=${b.context.actor.id},scope='personal' where object_id=${second.file.objectId}`;
        await read(a, { view: 'article', articleId: article.id }, 403);
        await command(a, secondInput, 403);
        await f.db`update allrice_workbench_file_policies set owner_id=${a.context.actor.id} where object_id=${second.file.objectId}`;
        const body = await file(a);
        const prepared =
          await f.db`update allrice_brand_media_articles set body_file=${f.db.json(body)},revision=revision+1
          where id=${article.id} and revision=${current.revision} returning revision`;
        expect(prepared).toEqual([{ revision: current.revision + 1 }]);
        current = await publication(a, await articleRead(a, article.id), {
          action: 'schedule',
          schedule,
        });
        current = await publication(a, current, {
          action: 'publish',
          links: { wechat: null, xiaohongshu: null },
        });
        await command(a, add(first, current.revision), 409);
        await command(
          a,
          {
            operation: 'article.image.remove',
            articleId: current.id,
            expectedRevision: current.revision,
            upload: second.file,
          },
          409,
        );
        expect(
          await f.db`select id from allrice_knowledge_sources where organization_id=${a.context.organizationId} and publication_kind is not null`,
        ).toHaveLength(0);
        expect(imageProvider.generate).not.toHaveBeenCalled();
      });

      it('runs native workspace unschedule, publish with URL validation, export to deliverables, and unpublish end-to-end', async () => {
        const a = await actor();
        const { binding } = await install(a);
        const policy = {
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [
            {
              organizationId: a.context.organizationId,
              personId: a.context.actor.id,
            },
          ],
        };
        await f.db`insert into allrice_settings(scope_type,key,value)
          values('system','d_entry_rollout_policy',${f.db.json(policy)})
          on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
        const selection = {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
        };
        const thread = await createChatSession(a.context, selection, {
          executionGeneration: '4.0',
        });
        const identity = await requireDEntryNativeIdentity(a.context, {
          ...selection,
          threadId: thread.id,
        });
        const nativeRoute = {
          params: Promise.resolve({
            panelEmployeeInstanceId: selection.employeeInstanceId,
          }),
        };
        const nativePost = (path: string, body: object) => {
          browser.token = a.token;
          const query = new URLSearchParams({
            workspaceId: selection.workspaceId,
            threadId: thread.id,
          });
          return new Request(
            `https://example.test/api/v1/d-entry/panels/${selection.employeeInstanceId}/brand-media/workspace${path}?${query}`,
            {
              method: 'POST',
              headers: {
                origin: 'https://example.test',
                'content-type': 'application/json',
                'x-allrice-organization-id': a.context.organizationId,
                'x-allrice-workspace-id': selection.workspaceId,
                'x-allrice-expected-viewer-id': a.context.actor.id,
                'x-allrice-expected-session-id': a.context.sessionId!,
                'x-allrice-module-binding-revision': String(binding.revision),
                'x-allrice-employee-revision': String(
                  identity.employeeRevision,
                ),
                'x-allrice-employee-version-id': identity.employeeVersionId,
              },
              body: JSON.stringify(body),
            },
          );
        };

        // Create topic, article, and attach body
        const createdTopic = await nativeBusiness.POST(
          nativePost('', {
            operation: 'topic.add',
            requestId: randomUUID(),
            candidate: {
              title: '春季品牌故事',
              summary: '展示新品与用户口碑',
            },
            sourceRunId: null,
            publicationPlatform: 'wechat',
          }),
          nativeRoute,
        );
        expect(createdTopic.status).toBe(200);
        const { result: topicResult } = await createdTopic.json();
        const started = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.start',
            requestId: randomUUID(),
            topicId: topicResult.topic.id,
            expectedRevision: topicResult.topic.revision,
            requirements: '简洁明了',
            references: [],
          }),
          nativeRoute,
        );
        expect(started.status).toBe(200);
        const { result: articleResult } = await started.json();
        const art = articleResult.article as BrandMediaArticle;
        const bodyPin = await file(a);
        await f.db`update allrice_brand_media_articles set body_file=${f.db.json(bodyPin)},revision=revision+1 where id=${art.id}`;

        // Schedule -> Unschedule -> Re-schedule
        const scheduledRes = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 2,
            change: { action: 'schedule', schedule },
          }),
          nativeRoute,
        );
        expect(scheduledRes.status).toBe(200);
        expect(
          (await scheduledRes.json()).result.article.publication.state,
        ).toBe('scheduled');

        const unscheduledRes = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 3,
            change: { action: 'unschedule' },
          }),
          nativeRoute,
        );
        expect(unscheduledRes.status).toBe(200);
        expect(
          (await unscheduledRes.json()).result.article.publication.state,
        ).toBe('draft');

        // Draft cannot export
        const draftExport = await nativeExport.POST(
          nativePost('/export', {
            articleId: art.id,
            expectedRevision: 4,
            requestId: randomUUID(),
          }),
          nativeRoute,
        );
        expect(draftExport.status).toBe(409);

        // Re-schedule
        const rescheduledRes = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 4,
            change: { action: 'schedule', schedule },
          }),
          nativeRoute,
        );
        expect(rescheduledRes.status).toBe(200);

        // Invalid publish URL rejected (422)
        const badPublish = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 5,
            change: {
              action: 'publish',
              links: { wechat: 'javascript:alert(1)', xiaohongshu: null },
            },
          }),
          nativeRoute,
        );
        expect(badPublish.status).toBe(422);

        // Valid publish with wechat link & null xiaohongshu
        const publishedRes = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 5,
            change: {
              action: 'publish',
              links: {
                wechat: 'https://mp.weixin.qq.com/s/spring-story',
                xiaohongshu: null,
              },
            },
          }),
          nativeRoute,
        );
        expect(publishedRes.status).toBe(200);
        expect(
          (await publishedRes.json()).result.article.publication,
        ).toMatchObject({
          state: 'published',
          links: {
            wechat: 'https://mp.weixin.qq.com/s/spring-story',
            xiaohongshu: null,
          },
        });

        // Export to deliverables + idempotent replay
        const exportReqId = randomUUID();
        const exportRes = await nativeExport.POST(
          nativePost('/export', {
            articleId: art.id,
            expectedRevision: 6,
            requestId: exportReqId,
          }),
          nativeRoute,
        );
        expect(exportRes.status).toBe(200);
        const exported = await exportRes.json();
        expect(exported.replayed).toBe(false);
        expect(exported.deliverable.fileName).toBe('春季品牌故事.md');

        const replayRes = await nativeExport.POST(
          nativePost('/export', {
            articleId: art.id,
            expectedRevision: 6,
            requestId: exportReqId,
          }),
          nativeRoute,
        );
        expect(replayRes.status).toBe(200);
        expect((await replayRes.json()).replayed).toBe(true);

        // Appears in deliverables panel and is downloadable
        const deliverables = await readWorkbenchDeliverables(a.context, {
          workspaceId: a.scope.workspaceId,
          employeeInstanceId: a.scope.instanceId,
          category: 'artifact',
        });
        expect(
          deliverables.files.some(
            (item) => item.objectId === exported.deliverable.objectId,
          ),
        ).toBe(true);

        // Unpublish -> returns to scheduled with links cleared
        const unpublishedRes = await nativeBusiness.POST(
          nativePost('', {
            operation: 'article.publication',
            requestId: randomUUID(),
            articleId: art.id,
            expectedRevision: 6,
            change: { action: 'unpublish' },
          }),
          nativeRoute,
        );
        expect(unpublishedRes.status).toBe(200);
        expect(
          (await unpublishedRes.json()).result.article.publication,
        ).toEqual({
          state: 'scheduled',
          schedule: {
            plannedAt: '2026-11-24T12:00:00.000000Z',
            timezone: 'Asia/Shanghai',
          },
          links: null,
        });
      });
    });
  },
);
