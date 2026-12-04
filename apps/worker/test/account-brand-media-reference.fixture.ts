import { randomUUID } from 'node:crypto';
import {
  authenticateSession,
  changeReferencePublication,
  claimReferenceProcessing,
  completeReferenceUpload,
  createSession,
  finishReferenceProcessing,
  prepareReferenceUpload,
  publishReference,
} from '@allrice/database';
import type { RequestContext } from '@allrice/contracts';
import {
  runtimeFixtureStorage,
  type createRuntimeFixtureDatabase,
} from '../../../packages/database/src/runtime.fixture.ts';

type ReferenceFixture = Awaited<
  ReturnType<typeof createRuntimeFixtureDatabase>
>;

async function indexReference(
  db: ReferenceFixture['db'],
  revisionId: string,
  text: string,
) {
  await db`update allrice_knowledge_processing set updated_at='1999-01-01' where revision_id=${revisionId}`;
  const processing = await claimReferenceProcessing();
  if (processing?.revisionId !== revisionId)
    throw Error('Missing exact reference processing claim');
  await finishReferenceProcessing(
    processing,
    [{ content: text, start: 0, end: text.length }],
    {
      text,
      kind: 'text',
      warnings: [],
      units: [{ label: '正文', start: 0, end: text.length }],
    },
  );
}

export async function saveLegacyBrandMediaReference(
  fixture: ReferenceFixture,
  context: RequestContext,
) {
  const workspaceId = context.workspaceId;
  if (!workspaceId) throw Error('Missing reference fixture workspace');
  const text = '旧稿资料验收标记：明年增加一场口述历史活动。';
  const upload = await prepareReferenceUpload(context, {
    workspaceId,
    requestId: randomUUID(),
    scope: 'personal',
    fileName: '旧稿参考.txt',
    purpose: '',
    mediaType: 'text/plain',
    contentBase64: Buffer.from(text).toString('base64'),
  });
  await runtimeFixtureStorage(fixture.db).put(
    upload.object,
    new Blob([new Uint8Array(upload.bytes)]).stream(),
  );
  await completeReferenceUpload(context, workspaceId, upload.revisionId);
  await indexReference(fixture.db, upload.revisionId, text);
  return {
    text,
    pin: {
      origin: 'reference' as const,
      sourceId: upload.sourceId,
      revisionId: upload.revisionId,
    },
  };
}

/** Publish with a different identity so the employee must use the actual
 * company-audience read grant, even in the isolated test database. */
export async function publishBrandMediaReference(
  fixture: ReferenceFixture,
  viewer: RequestContext,
  document?: { fileName: string; text: string },
) {
  const { db } = fixture;
  const { organizationId, workspaceId } = viewer;
  if (!workspaceId) throw Error('Missing reference fixture workspace');
  const publisherId = randomUUID();
  await db`insert into allrice_users(id,email,display_name,password_hash)
    values (${publisherId},${publisherId + '@example.test'},'企业资料发布者','fixture')`;
  await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
    values (${organizationId},${workspaceId},${publisherId},'member')`;
  const login = await createSession(publisherId);
  const publisher = await authenticateSession(login.token, {
    organizationId,
    workspaceId,
  });
  if (!publisher) throw Error('Missing reference fixture publisher login');
  const fileName = document?.fileName ?? '冬季活动品牌指南.txt';
  const text =
    document?.text ?? '企业资料验收标记：冬季赠品只在周三上午十点领取。';
  const { sourceId, revisionId } = await publishReference(
    publisher,
    {
      workspaceId,
      requestId: randomUUID(),
      origin: 'upload',
      fileName,
      mediaType: 'text/plain',
      contentBase64: Buffer.from(text).toString('base64'),
      audience: { scope: 'company', departmentIds: [] },
    },
    runtimeFixtureStorage(db),
  );
  await indexReference(db, revisionId, text);
  return {
    fileName,
    text,
    pin: { origin: 'reference' as const, sourceId, revisionId },
    revoke: () =>
      changeReferencePublication(publisher, sourceId, {
        workspaceId,
        action: 'delete',
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
  };
}
