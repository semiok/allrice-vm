import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { createRuntimeFixtureDatabase } from '../../packages/database/src/runtime.fixture.ts';
import { createRunAuthorityFixture } from '../../packages/database/src/run-authority.fixture.ts';
import * as client from '../../packages/database/src/core/client.ts';
import {
  authenticateSession,
  createSession,
} from '../../packages/database/src/identity.ts';
import { createEmployeeInstance } from '../../packages/database/src/employees/employee-instances.ts';
import { createChatSession } from '../../packages/database/src/workspace/service.ts';
import {
  findSmokeCsvDelivery,
  smokeCsvProofSql,
  smokeOfficeProofSql,
  validateSmokeCsvPng,
} from './smoke-reply.mjs';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const prompt = "冒烟测试：汇总这个 CSV，画柱状图（'渠道'）。";
const fileName = '渠道汇总.png';
const nativeSessionId = 'dsh-smoke-native-session';
const turn = 3;
const artifact = 'sha256:' + 'a'.repeat(64);
const docxMediaType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const chunk = (type, data = Buffer.alloc(0)) => {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
};
function png(width = 1) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
    chunk('IEND'),
  ]);
}
const bytes = png();
const metadata = {
  mediaType: 'image/png',
  sizeBytes: bytes.length,
  checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
};
const rollback = Error('roll back isolated smoke assertion');

suite('4.x delivery smoke proof on the migrated PostgreSQL schema', () => {
  let fixture, db, input, observed, ids, scope;
  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    db = fixture.db;
    vi.spyOn(client, 'getDatabase').mockReturnValue(db);
    const { org, workspace, user } = await createRunAuthorityFixture(db, {
      configure: false,
    });
    const login = await createSession(user);
    const context = await authenticateSession(login.token, {
      organizationId: org,
      workspaceId: workspace,
    });
    const instance = await createEmployeeInstance(context, {
      expectedOwnerId: user,
      workspaceId: workspace,
      requestId: randomUUID(),
      profile: { name: 'CSV smoke' },
    });
    const employee = instance.id;
    const version = instance.source.employeeVersionId;
    const { id: threadId } = await createChatSession(
      context,
      {
        workspaceId: workspace,
        employeeInstanceId: employee,
        title: 'CSV smoke',
      },
      { executionGeneration: '4.0' },
    );
    const [vm, task, request, run, step, object, deliverable] = Array.from(
      { length: 7 },
      () => randomUUID(),
    );
    const account = 'smoke-fixture';
    await db`update allrice_users set username=${account} where id=${user}`;
    scope = { org, workspace, user, loginSessionId: login.id };
    ids = { task, run, step, object, deliverable, request };
    input = { threadId, nativeSessionId, turn, prompt, account };
    observed = { nativeSessionId, turn, files: [fileName] };
    const preset =
      'allrice-employee-' + employee + '-r' + instance.revision + '-' + version;
    await db`insert into allrice_d_entry_employee_presets
      (id,organization_id,workspace_id,person_id,employee_instance_id,employee_revision,employee_version_id,instructions)
      values(${preset},${org},${workspace},${user},${employee},${instance.revision},${version},'CSV smoke')`;
    await db`insert into person_virtual_machines
      (vm_id,person_id,organization_id,phase,disk_tier,native_created,disk_retained,instance_id,lease_epoch)
      values(${vm},${user},${org},'stopped','warm',true,true,gen_random_uuid(),1)`;
    await db`insert into allrice_d_entry_employee_root_claims(thread_id,operation_id,vm_id,native_workspace_id,preset_id)
      values(${threadId},${threadId},${vm},'native-workspace',${preset})`;
    await db`insert into allrice_d_entry_employee_sessions
      (thread_id,organization_id,workspace_id,person_id,employee_instance_id,vm_id,native_session_id,
       cwd,native_workspace_id,preset_id,birth_artifact)
       values(${threadId},${org},${workspace},${user},${employee},${vm},${nativeSessionId},
        ${'/work/employees/' + employee},'native-workspace',${preset},
        ${db.json({ artifactId: artifact, birthGeneration: 'dsh-0.3.0-rc.4-123abcd' })})`;
    await db`insert into allrice_d_entry_task_quotas(person_id,next_position) values(${user},1)`;
    const requestInput = {
      request: {
        content: [
          { type: 'file', receiptId: 'csv' },
          { type: 'text', text: prompt },
        ],
      },
    };
    await db`insert into allrice_d_entry_task_queue
      (id,position,dispatch_position,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
       vm_id,native_session_id,source,request_id,login_session_id,input,state,native_attempt_id,native_operation,
       native_instance_id,native_epoch,native_generation,native_receipt_id,native_message_id,native_cursor)
      values(${task},1,1,${org},${workspace},${user},${employee},${threadId},${vm},${nativeSessionId},
       'prompt',${request},${login.id},${db.json(requestInput)},'succeeded',gen_random_uuid(),'dispatch',
       gen_random_uuid(),1,gen_random_uuid(),'accepted-native-request','native-user-message',1)`;
    const spec = {
      generation: '4.0',
      source: 'dsh-native-prompt',
      threadId,
      vmId: vm,
      employeeInstanceId: employee,
      rootSessionId: nativeSessionId,
      nativeRequestId: request,
      loginSessionId: login.id,
    };
    await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
      values(${run},${org},${workspace},${user},'succeeded',${db.json(spec)})`;
    await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${step},${org},${workspace},${run},1,'step.started',
        ${db.json({ source: 'dsh-native-attempt', kind: 'assistant', sessionId: nativeSessionId, turn })})`;
  }, 90_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await fixture?.close();
  }, 30_000);
  async function publish(tx, overrides = {}) {
    const { org, workspace, user } = scope;
    const { object, run, step, deliverable } = ids;
    const {
      state = 'ready',
      immutable = true,
      category = 'exports',
      mediaType = 'image/png',
      expired = false,
      stepId = step,
      kind = 'file',
      format = 'png',
      name = fileName,
      requestId = 'dsh-delivery:' + 'a'.repeat(64) + ':' + 'b'.repeat(64),
    } = overrides;
    const createdAt = expired
      ? new Date(Date.now() - 2 * 86_400_000)
      : new Date();
    const expires = expired ? new Date(Date.now() - 86_400_000) : null;
    await tx`insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,object_key,category,
      media_type,size_bytes,checksum,state,immutable,created_at,retention_until)
      values(${object},${org},${workspace},${user},${'smoke/' + object},${category},${mediaType},
        ${metadata.sizeBytes},${metadata.checksum},${state},${immutable},${createdAt},${expires})`;
    await tx`insert into allrice_deliverable_versions(id,organization_id,workspace_id,owner_id,object_id,series_id,
      version,session_id,format,file_name)
      values(${deliverable},${org},${workspace},${user},${object},gen_random_uuid(),1,${input.threadId},${format},${name})`;
    await tx`insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,owner_id,run_id,kind,
      provenance,request_id,request_digest)
      values(${deliverable},${org},${workspace},${user},${run},${kind},
        ${db.json({ kind: 'tool_result', runId: run, stepId, operationId: null })},
        ${requestId},${artifact})`;
  }

  async function withDelivery(test, overrides) {
    await expect(
      db.begin(async (transaction) => {
        await publish(transaction, overrides);
        await test(transaction);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }

  const proof = async (tx, changes = {}) =>
    (await tx.unsafe(smokeCsvProofSql({ ...input, ...changes })))[0]?.proof;
  const officeProof = async (tx) =>
    (await tx.unsafe(smokeOfficeProofSql(input)))[0]?.proof;
  const callKey = 'sha256:' + 'c'.repeat(64);
  const officeDelivery = {
    kind: 'document',
    format: 'docx',
    name: '办公交付.docx',
    mediaType: docxMediaType,
    requestId: 'd-entry-data:' + callKey,
  };
  async function recordExportClaim(tx, overrides = {}) {
    const { org, workspace, loginSessionId } = scope;
    await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(gen_random_uuid(),${org},${workspace},${ids.run},2,'harness.native',
        ${db.json({
          source: 'dsh-native-tool-operation-v1',
          kind: 'claim',
          tool: 'workspace.export.create',
          taskId: ids.task,
          operationId: randomUUID(),
          turn,
          loginSessionId,
          session: { nativeSessionId, threadId: input.threadId },
          callKey,
          ...overrides,
        })})`;
  }
  const find = (proof, changes = {}) =>
    findSmokeCsvDelivery({
      observed,
      proof,
      threadId: input.threadId,
      ...changes,
    });

  it('joins a successful account task and this turn’s published PNG', () =>
    withDelivery(async (tx) => {
      const confirmed = await proof(tx);
      expect(confirmed).toMatchObject({
        taskId: ids.task,
        requestId: ids.request,
      });
      expect(find(confirmed)).toMatchObject({
        ...metadata,
        id: ids.object,
        runId: ids.run,
        fileName,
      });
      expect(
        validateSmokeCsvPng(bytes, find(confirmed), 'image/png'),
      ).toMatchObject({ width: 1, height: 1 });
    }));

  it.each(['document', 'file'])(
    'accepts a %s Office artifact with an exact export claim',
    (kind) =>
      withDelivery(
        async (tx) => {
          await recordExportClaim(tx);
          expect((await officeProof(tx)).objects).toEqual([
            expect.objectContaining({
              id: ids.object,
              runId: ids.run,
              fileName: officeDelivery.name,
              mediaType: docxMediaType,
              checksum: metadata.checksum,
            }),
          ]);
        },
        { ...officeDelivery, kind },
      ),
  );

  it.each([
    { turn: turn - 1 },
    { callKey: 'sha256:' + 'd'.repeat(64) },
    { loginSessionId: randomUUID() },
    { taskId: randomUUID() },
    { tool: 'workspace.document.read' },
  ])('refuses a document when the exact export claim differs: %j', (claim) =>
    withDelivery(async (tx) => {
      await recordExportClaim(tx, claim);
      expect((await officeProof(tx)).objects).toEqual([]);
    }, officeDelivery),
  );

  it('does not accept an Office export with the wrong MIME', () =>
    withDelivery(
      async (tx) => {
        await recordExportClaim(tx);
        expect((await officeProof(tx)).objects).toEqual([]);
      },
      { ...officeDelivery, mediaType: 'application/octet-stream' },
    ));

  it('keeps the native presented Office branch file-only', async () => {
    const presented = { ...officeDelivery, requestId: undefined };
    await withDelivery(async (tx) => {
      expect((await officeProof(tx)).objects).toEqual([]);
    }, presented);
    await withDelivery(
      async (tx) => {
        expect((await officeProof(tx)).objects).toMatchObject([
          { id: ids.object },
        ]);
      },
      { ...presented, kind: 'file' },
    );
  });

  it('keeps the CSV and PNG proof file-only', () =>
    withDelivery(
      async (tx) => {
        expect((await proof(tx)).objects).toEqual([]);
      },
      { kind: 'document' },
    ));

  it('rejects a different login owner, root, prompt or turn', () =>
    withDelivery(async (tx) => {
      for (const changed of [
        { account: 'foreign-smoke-owner' },
        { threadId: randomUUID() },
        { nativeSessionId: 'another-native-session' },
        { prompt: 'another prompt' },
      ])
        expect(await proof(tx, changed)).toBeUndefined();
      const wrongTurn = await proof(tx, { turn: turn + 1 });
      expect(wrongTurn.objects).toEqual([]);
      expect(() => find(wrongTurn)).toThrow('csv_turn_not_confirmed');
    }));

  it.each([
    ["update allrice_d_entry_task_queue set state='failed'", 'task'],
    ["update allrice_runs set state='failed'", 'run'],
  ])('refuses damaged %s evidence', (change, relation) =>
    withDelivery(async (tx) => {
      await tx.unsafe(change);
      const record = await proof(tx);
      if (relation === 'task') expect(record).toBeUndefined();
      else expect(record.objects).toEqual([]);
      expect(() => find(record)).toThrow();
    }),
  );

  it.each([
    { state: 'pending' },
    { immutable: false },
    { mediaType: 'image/jpeg' },
    { category: 'uploads' },
    { expired: true },
    { stepId: randomUUID() },
  ])('refuses unavailable or unrelated delivery %j', (overrides) =>
    withDelivery(async (tx) => {
      const record = await proof(tx);
      expect(record.objects).toEqual([]);
      expect(() => find(record)).toThrow('csv_visible_delivery_not_confirmed');
    }, overrides),
  );

  it('requires one visible file from this turn, not text or a duplicate name', () =>
    withDelivery(async (tx) => {
      const confirmed = await proof(tx);
      for (const files of [[], ['old.png'], [fileName, fileName]]) {
        expect(() =>
          find(confirmed, { observed: { ...observed, files } }),
        ).toThrow('csv_visible_delivery_not_confirmed');
      }
    }));

  it('rejects wrong MIME, byte count, checksum, corrupt CRC, truncation and invalid dimensions', () => {
    expect(() => validateSmokeCsvPng(bytes, metadata, 'image/jpeg')).toThrow();
    expect(() =>
      validateSmokeCsvPng(bytes, { ...metadata, sizeBytes: 4 }, 'image/png'),
    ).toThrow();
    expect(() =>
      validateSmokeCsvPng(
        bytes,
        { ...metadata, checksum: artifact },
        'image/png',
      ),
    ).toThrow();
    const corrupt = Buffer.from(bytes);
    corrupt[30] ^= 1;
    const check = (value) =>
      validateSmokeCsvPng(
        value,
        {
          mediaType: 'image/png',
          sizeBytes: value.length,
          checksum:
            'sha256:' + createHash('sha256').update(value).digest('hex'),
        },
        'image/png',
      );
    expect(() => check(corrupt)).toThrow();
    expect(() => check(bytes.subarray(0, -1))).toThrow();
    expect(() => check(png(8193))).toThrow();
  });
});
