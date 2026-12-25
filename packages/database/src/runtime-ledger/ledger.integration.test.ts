import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

import {
  RuntimeOperationSnapshotSchema,
  replayRuntimeOperationEvents,
  type RuntimeOperationSignal,
  type RuntimeUsageObservation,
} from '@allrice/contracts';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  cancelDEntryToolOperationsForSkill,
  createRuntimeOperationLedger,
  runtimeLedgerInputDigest,
} from './ledger.ts';
import type {
  CreateRuntimeOperationInput,
  RuntimeLedgerAdmission,
  RuntimeLedgerLease,
  RuntimeLedgerTransaction,
} from './types.ts';
import { ensureRuntimeOperationRoot } from './root-service.ts';
import {
  hasUnfinishedDEntryHostToolOperations,
  unsettledDEntryToolOperations,
} from '../d-entry-business-authority.ts';
import {
  dEntryToolOperationClaim,
  type DEntryToolOperationClaim,
} from '../d-entry-tool-operation-claim.ts';
import { pinDEntryToolOperationFixture } from '../d-entry-tool-operation.fixture.ts';

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const digest = `sha256:${'a'.repeat(64)}`;
const source = {
  kind: 'cloud_runner' as const,
  sourceId: 'synthetic-authoritative-meter',
};
const migrations = new URL('../../migrations/', import.meta.url);
let admin: ReturnType<typeof postgres>;
let db: ReturnType<typeof postgres>;
let schema = '';
let url = '';
const allow: RuntimeLedgerAdmission = async () => {};
const ledger = () =>
  createRuntimeOperationLedger({ database: db, admission: allow });

async function fixture(capacity = 10, chatSessionId: string | null = null) {
  const ids = {
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
    userId: randomUUID(),
    runId: randomUUID(),
    targetId: randomUUID(),
  };
  await db`insert into allrice_users(id,email,display_name,password_hash) values(${ids.userId},${`${ids.userId}@example.test`},'P03-a fixture','not-a-login')`;
  await db`insert into allrice_organizations(id,slug,name) values(${ids.organizationId},${`p03a-${ids.organizationId}`},'P03-a fixture')`;
  await db`insert into allrice_workspaces(id,organization_id,slug,name) values(${ids.workspaceId},${ids.organizationId},'default','Default')`;
  await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
    values(${ids.runId},${ids.organizationId},${ids.workspaceId},${ids.userId},'running',${db.json({})},${db.json({})})`;
  await db`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities)
    values(${ids.targetId},${ids.organizationId},${ids.workspaceId},'test.cloud','cloud_sandbox','Test cloud','online',${db.json([])})`;
  const task = {
    scope: {
      organizationId: ids.organizationId,
      workspaceId: ids.workspaceId,
      projectId: null,
    },
    chatSessionId,
    runId: ids.runId,
    rootRunId: ids.runId,
    parentRunId: null,
    frozenConfiguration: { employeeVersionId: null, digest },
  };
  const root = {
    task,
    deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
    budgets: [
      {
        metric: 'tool_calls' as const,
        unit: 'calls' as const,
        currency: null,
        capacity,
        source,
      },
    ],
  };
  await ledger().createRoot(root);
  const make = (amount = 1): CreateRuntimeOperationInput => ({
    snapshot: RuntimeOperationSnapshotSchema.parse({
      contractVersion: 1,
      binding: {
        task,
        attempt: {
          operationId: randomUUID(),
          attemptId: randomUUID(),
          attemptNumber: 1,
          generation: 0,
          fence: 1,
        },
        requestedBy: { type: 'user', id: ids.userId },
        policy: { snapshotId: randomUUID(), digest },
        execution: {
          targetId: ids.targetId,
          targetKind: 'cloud_sandbox',
          deviceId: null,
          grantId: randomUUID(),
          grantVersion: 1,
          scopeDigest: digest,
          workCopy: { id: randomUUID(), kind: 'cloud_copy' },
        },
        action: 'cloud.synthetic.test',
        inputDigest: digest,
        dataScope: [],
        baseline: [],
        command: null,
      },
      stepId: null,
      agentInstanceId: null,
      processId: null,
      cancelRequestId: null,
      idempotencyKey: randomUUID(),
      status: 'planned',
      result: null,
    }),
    reservations: [
      { metric: 'tool_calls', accountingId: randomUUID(), amount },
    ],
  });
  return { ids, task, root, scope: task.scope, make };
}

async function dispatch(input: CreateRuntimeOperationInput) {
  await ledger().createOperation(input);
  return ledger().dispatch({
    scope: input.snapshot.binding.task.scope,
    operationId: input.snapshot.binding.attempt.operationId,
    leaseOwner: randomUUID(),
    leaseMs: 60_000,
  });
}

function receipt(lease: RuntimeLedgerLease, signal: RuntimeOperationSignal) {
  return {
    scope: lease.snapshot.binding.task.scope,
    operationId: lease.snapshot.binding.attempt.operationId,
    leaseToken: lease.leaseToken,
    receiptId: randomUUID(),
    attempt: lease.snapshot.binding.attempt,
    signal,
  };
}
function outcome(
  status: 'succeeded' | 'failed' = 'succeeded',
): RuntimeOperationSignal {
  return {
    type: 'operation.outcome',
    result: {
      status,
      effects: 'none',
      evidence: {
        id: randomUUID(),
        recordedAt: new Date().toISOString(),
        digest,
      },
    },
  };
}
function observation(
  input: CreateRuntimeOperationInput,
  amount = 1,
): RuntimeUsageObservation {
  const at = new Date().toISOString();
  return {
    contractVersion: 1,
    observationId: randomUUID(),
    accountingId: input.reservations[0]!.accountingId,
    task: input.snapshot.binding.task,
    source,
    accountingBoundary: {
      kind: 'operation',
      attempt: input.snapshot.binding.attempt,
    },
    aggregation: 'self_only',
    metric: 'tool_calls',
    unit: 'calls',
    currency: null,
    mode: 'cumulative',
    quality: 'measured',
    amount,
    state: 'settled',
    window: { id: randomUUID(), startedAt: at, endedAt: at },
    observedAt: at,
  };
}

integration('P03-a shared operation ledger — real isolated PostgreSQL', () => {
  beforeAll(async () => {
    const base = process.env.ALLRICE_TEST_DATABASE_URL;
    if (!base)
      throw new Error(
        'ALLRICE_TEST_DATABASE_URL required; no production DATABASE_URL fallback',
      );
    const parsed = new URL(base);
    parsed.search = '';
    admin = postgres(parsed.toString(), { max: 1, onnotice: () => {} });
    // Extensions are database-global, never owned by a disposable parallel suite.
    await admin.begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(20260907, 1)`;
      await transaction`create extension if not exists vector with schema public`;
      await transaction`create extension if not exists pg_trgm with schema public`;
    });
    schema = `p03a_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`create schema "${schema}"`);
    parsed.searchParams.set('options', `-csearch_path=${schema},public`);
    url = parsed.toString();
    db = postgres(url, { max: 10, onnotice: () => {} });
    const files = (await readdir(migrations))
      .filter((file) => file.endsWith('.sql'))
      .sort();
    await db.begin(async (tx) => {
      for (const file of files)
        await tx.unsafe(await readFile(new URL(file, migrations), 'utf8'));
    });
    await db`create table p03a_test_approvals (operation_id uuid primary key, approved boolean not null, consumed boolean not null default false)`;
  }, 120_000);
  afterAll(async () => {
    await db?.end({ timeout: 5 });
    // Only our validated, randomly named schema is removed; never tenant data.
    if (admin && /^p03a_[a-f0-9]{32}$/.test(schema))
      await admin.unsafe(`drop schema "${schema}" cascade`);
    await admin?.end({ timeout: 5 });
  });

  it('requires an explicit admission adapter instead of default allow', () => {
    expect(() =>
      createRuntimeOperationLedger({
        database: db,
        admission: undefined as unknown as RuntimeLedgerAdmission,
      }),
    ).toThrow('unavailable');
  });

  it('scopes A5 operation sources to one immutable Run call across all five inputs', async () => {
    const { ids } = await fixture();
    const { organizationId, workspaceId, runId, userId, targetId } = ids;
    const legacy = (await fixture()).ids;
    const jobId = randomUUID();
    const callId = randomUUID();
    const foreignCall = randomUUID();
    const unrelatedEvent = randomUUID();
    const worker = randomUUID();
    const lease = randomUUID();
    const grant = randomUUID();
    const task = randomUUID();
    const operation = randomUUID();
    const empty = db.json({});
    const proof = db.json({
      source: 'dsh-native-tool-operation-v1',
      kind: 'claim',
      callKey: digest,
      operationId: operation,
    });
    const deadline = new Date(Date.now() + 60_000).toISOString();
    await db`update allrice_runs set execution_spec='{"generation":"4.0"}'
      where id in (${runId},${legacy.runId})`;
    const host = { organizationId, personId: userId, vmId: randomUUID() };
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${runId},${db.json({ employee: { session: { vmId: host.vmId } } })}), (${legacy.runId},'{}')`;
    await db`insert into allrice_run_events
      (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values (${callId},${organizationId},${workspaceId},${runId},0,'harness.native',${proof}),
        (${unrelatedEvent},${organizationId},${workspaceId},${runId},1,'step.started','{}'),
        (${foreignCall},${legacy.organizationId},${legacy.workspaceId},${legacy.runId},0,'harness.native',${proof})`;
    await db`insert into allrice_jobs
      (id,organization_id,workspace_id,owner_id,run_id,idempotency_key,payload,timeout_at)
      values (${jobId},${organizationId},${workspaceId},${userId},${runId},${randomUUID()},'{}',${deadline})`;
    await db`insert into allrice_cloud_execution_grants
      (id,organization_id,workspace_id,owner_id,target_id,version,profile)
      values (${grant},${organizationId},${workspaceId},${userId},${targetId},1,'{}')`;
    await db`insert into allrice_browser_control_grants
      (id,organization_id,workspace_id,owner_id,target_id,version,profile)
      values (${grant},${organizationId},${workspaceId},${userId},${targetId},1,'{}')`;
    await db`insert into allrice_managed_browser_tasks
      (id,organization_id,workspace_id,run_id,target_id,job_id,job_attempt,tool_call_id,start_url,allowed_domains)
      values (${task},${organizationId},${workspaceId},${runId},${targetId},${jobId},1,${task},'https://example.test','[]')`;

    const tenant = {
      organization_id: organizationId,
      workspace_id: workspaceId,
      run_id: runId,
    };
    const owner = { owner_id: userId, worker_id: worker };
    const attempt = { job_attempt: 1, job_lease_token: lease };
    const browser = { session_id: randomUUID(), profile: empty };
    const outstanding = () =>
      db.begin(async (tx) => {
        const [fact] = await tx<{ outstanding: boolean }[]>`
        select ${unsettledDEntryToolOperations(tx, { organizationId, workspaceId, runId })} as outstanding`;
        return fact!.outstanding;
      });
    const inputs = [
      [
        'allrice_cloud_execution_inputs',
        () => ({
          ...owner,
          operation_id: randomUUID(),
          grant_id: grant,
          binding: empty,
          payload: empty,
        }),
        { job_lease_token: lease },
      ],
      [
        'allrice_managed_browser_tasks',
        () => ({
          id: randomUUID(),
          target_id: targetId,
          tool_call_id: randomUUID(),
          start_url: 'https://example.test',
          allowed_domains: db.json([]),
        }),
        { job_attempt: 1 },
      ],
      [
        'allrice_browser_workspaces',
        () => ({
          ...owner,
          ...browser,
          id: randomUUID(),
          task_id: task,
          grant_id: grant,
          grant_version: 1,
          profile_id: randomUUID(),
          execution_context: empty,
          expires_at: deadline,
        }),
        attempt,
      ],
      [
        'allrice_task_resource_waits',
        () => ({
          id: randomUUID(),
          worker_id: worker,
          call_id: randomUUID(),
          state: 'waiting',
          reason: 'fair_queue',
        }),
        { lease_token: lease },
      ],
      [
        'allrice_static_browser_verifications',
        () => ({
          ...owner,
          session_id: browser.session_id,
          id: randomUUID(),
          attempt_id: randomUUID(),
          call_id: randomUUID(),
          request_digest: digest,
          target: empty,
          plan: empty,
          execution_context: empty,
          location: 'cloud',
          execution_reason: 'synthetic',
          target_id: targetId,
          parent_grant_id: grant,
          parent_grant_version: 1,
          deadline_at: deadline,
        }),
        attempt,
      ],
    ] as const;

    for (const [table, fields, jobFields] of inputs) {
      const insert = (source: Record<string, string | number>) =>
        db`insert into ${db(table)} ${db({ ...tenant, ...fields(), ...source })}`;
      const exactOperation: Record<string, string> =
        table === 'allrice_cloud_execution_inputs' ||
        table === 'allrice_task_resource_waits'
          ? { operation_id: operation }
          : {};
      await insert({ job_id: jobId, ...jobFields });
      await expect(insert({})).rejects.toMatchObject({ code: '23514' });
      await expect(
        insert({ a5_call_id: unrelatedEvent }),
      ).rejects.toMatchObject({
        code: '23503',
      });
      await expect(insert({ a5_call_id: foreignCall })).rejects.toMatchObject({
        code: '23503',
      });
      await expect(
        insert({
          a5_call_id: callId,
          job_id: jobId,
          ...jobFields,
          ...exactOperation,
        }),
      ).rejects.toMatchObject({ code: '23514' });
      await db`update allrice_runs set state='canceled' where id=${runId}`;
      await expect(
        insert({ a5_call_id: callId, ...exactOperation }),
      ).rejects.toThrow(
        'A5 native tool operation claim is missing or Run has ended',
      );
      await db`update allrice_runs set state='running' where id=${runId}`;
      await insert({ a5_call_id: callId, ...exactOperation });
      await expect(
        insert({ a5_call_id: callId, ...exactOperation }),
      ).rejects.toMatchObject({
        code: '23505',
      });
      expect(await outstanding()).toBe(
        table !== 'allrice_cloud_execution_inputs',
      );
      expect(await hasUnfinishedDEntryHostToolOperations(host, db)).toBe(
        table !== 'allrice_cloud_execution_inputs',
      );
      expect(
        await hasUnfinishedDEntryHostToolOperations(
          { ...host, vmId: randomUUID() },
          db,
        ),
      ).toBe(false);
      await db`update allrice_runs set state='canceled' where id=${runId}`;
      switch (table) {
        case 'allrice_managed_browser_tasks':
          await db`update allrice_managed_browser_tasks set status='canceled',completed_at=clock_timestamp()
            where a5_call_id=${callId}`;
          break;
        case 'allrice_browser_workspaces':
          await db`update allrice_browser_workspaces set state='closed',desired_control='closed',stopped_at=clock_timestamp()
            where a5_call_id=${callId}`;
          break;
        case 'allrice_task_resource_waits':
          await db`update allrice_task_resource_waits set state='unknown',finished_at=clock_timestamp()
            where a5_call_id=${callId}`;
          expect(await outstanding()).toBe(true);
          await db`update allrice_task_resource_waits set state='canceled'
            where a5_call_id=${callId}`;
          break;
        case 'allrice_static_browser_verifications':
          await db`update allrice_static_browser_verifications set state='failed',completed_at=clock_timestamp(),execution_failure='{}'
            where a5_call_id=${callId}`;
          break;
      }
      expect(await outstanding()).toBe(false);
      expect(await hasUnfinishedDEntryHostToolOperations(host, db)).toBe(false);
      await db`update allrice_runs set state='running' where id=${runId}`;
    }
    await expect(
      db`update allrice_run_events set payload='{}' where id=${callId}`,
    ).rejects.toThrow('A5 native tool claims are insert-only');
    await expect(
      db`insert into allrice_cloud_execution_inputs
        (operation_id,organization_id,workspace_id,owner_id,run_id,grant_id,worker_id,a5_call_id,binding,payload)
        values(${operation},${organizationId},${workspaceId},${legacy.userId},
          ${runId},${grant},${worker},${callId},'{}','{}')`,
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('cancels only the selected A5 operation and joins issued work before releasing it', async () => {
    const f = await fixture(10, randomUUID());
    const makeA5 = async (
      occurrence?: NonNullable<
        Parameters<typeof pinDEntryToolOperationFixture>[2]
      >['occurrence'],
    ) => {
      const input = f.make();
      const claim = await pinDEntryToolOperationFixture(
        db,
        input.snapshot.binding,
        { occurrence },
      );
      return {
        ...input,
        dEntrySource: { claim, async registerBackendInputs() {} },
      };
    };
    const active = await makeA5();
    const planned = await makeA5();
    const { dEntrySource, ...withoutClaim } = active;
    await expect(ledger().createOperation(withoutClaim)).rejects.toThrow(
      'scope_mismatch',
    );
    const sibling = f.make();
    const lease = await dispatch(active);
    await ledger().createOperation(planned);
    const siblingReady = await ledger().createOperation(sibling);
    const activeId = active.snapshot.binding.attempt.operationId;
    const plannedId = planned.snapshot.binding.attempt.operationId;
    const siblingId = sibling.snapshot.binding.attempt.operationId;
    const duplicateClaim = await makeA5({
      nativeSessionId: dEntrySource.claim.session.nativeSessionId,
      turn: dEntrySource.claim.turn,
      callId: dEntrySource.claim.callId,
    });
    await expect(
      ledger().createOperation(duplicateClaim),
    ).rejects.toMatchObject({
      code: '23505',
    });
    const cancel = (id: string) =>
      ledger().cancelDEntryOperation(f.scope, id, randomUUID());
    await expect(
      ledger().cancelDEntryOperation(
        f.scope,
        activeId,
        randomUUID(),
        undefined,
        {
          onlyUnleased: true,
        },
      ),
    ).resolves.toMatchObject({ status: 'dispatched' });
    expect((await cancel(activeId)).status).toBe('cancel_requested');
    expect((await cancel(plannedId)).status).toBe('canceled');
    await expect(cancel(siblingId)).rejects.toThrow('scope_mismatch');
    expect((await ledger().readOperation(f.scope, siblingId)).status).toBe(
      siblingReady.status,
    );
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]?.reserved,
    ).toBe(2);
    const stop = receipt(lease, {
      type: 'operation.stopped',
      effects: 'none',
      evidence: {
        id: randomUUID(),
        recordedAt: new Date().toISOString(),
        digest,
      },
    });
    expect((await ledger().recordReceipt(stop)).snapshot.status).toBe(
      'canceled',
    );
    await expect(
      ledger().dispatch({
        scope: f.scope,
        operationId: siblingId,
        leaseOwner: randomUUID(),
        leaseMs: 60_000,
      }),
    ).resolves.toBeDefined();
  });

  it('atomically consumes only an observed tool call declared for that native attempt', async () => {
    const threadId = randomUUID();
    const f = await fixture(10, threadId);
    const { runId, organizationId, workspaceId, userId } = f.ids;
    const input = f.make();
    const { binding } = input.snapshot;
    const nativeSessionId = randomUUID();
    const callId = randomUUID();
    const attemptId = randomUUID();
    const executionId = randomUUID();
    const witnessId = randomUUID();
    const snapshotId = randomUUID();
    const turn = 3;
    const cursor = 8;
    const tool = 'cloud.process.execute';
    const operationId = binding.attempt.operationId;
    binding.attempt.generation = 1;
    const proof: DEntryToolOperationClaim = {
      source: 'dsh-native-tool-operation-v1',
      kind: 'claim',
      callKey: runtimeLedgerInputDigest([nativeSessionId, turn, callId]),
      operationId,
      operationDigest: runtimeLedgerInputDigest({ ...binding, policy: null }),
      session: {
        organizationId,
        workspaceId,
        personId: userId,
        threadId,
        nativeSessionId,
        employeeInstanceId: randomUUID(),
        vmId: randomUUID(),
        parentNativeSessionId: null,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employee',
        preset: {
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
          agentPreset: 'sealed-employee',
        },
      },
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
      taskId: randomUUID(),
      taskClaimId: randomUUID(),
      loginSessionId: randomUUID(),
      executionId,
      attemptId,
      callId,
      turn,
      cursor,
      assistantSequence: 10,
      callSequence: 11,
      witnessId,
      tool,
      toolVersion: digest,
      toolSchemaDigest: digest,
      argumentsDigest: digest,
      skillPins: [{ id: randomUUID(), revision: digest }],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const witness = {
      source: proof.source,
      kind: 'witness',
      executionId,
      nativeSessionId,
      attemptId,
      turn,
      cursor,
      assistantSequence: 10,
      callSequence: 11,
      callId,
      tool,
      toolVersion: digest,
      toolSchemaDigest: digest,
      argumentsDigest: digest,
    };
    const request = {
      source: 'dsh-native-execution-evidence-v1',
      kind: 'request',
      b: runId,
      executionId,
      nativeAttemptId: attemptId,
      nativeCursor: cursor,
      turn,
      managedTools: { [tool]: { version: digest, schemaDigest: digest } },
    };
    await db`update allrice_runs set execution_spec='{"generation":"4.0"}' where id=${runId}`;
    await db`insert into allrice_d_entry_business_run_origins(run_id,origin) values(${runId},'{}')`;
    await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${randomUUID()},${organizationId},${workspaceId},${runId},0,'harness.native',${db.json(request)}),
        (${witnessId},${organizationId},${workspaceId},${runId},1,'harness.native',${db.json(witness)})`;
    let deny = true;
    const governed = createRuntimeOperationLedger({
      database: db,
      async admission() {
        if (deny) throw Error('fixture denied admission');
      },
    });
    async function create(
      claim: DEntryToolOperationClaim,
      transaction?: RuntimeLedgerTransaction,
    ) {
      binding.policy = {
        source: 'd-entry-a5',
        snapshotId,
        digest: runtimeLedgerInputDigest(claim),
      };
      return governed.createOperation(
        {
          ...input,
          dEntrySource: {
            claim,
            async registerBackendInputs(tx) {
              await tx`insert into allrice_task_resource_waits
              (id,organization_id,workspace_id,run_id,worker_id,call_id,operation_id,a5_call_id,state,reason)
              values(${randomUUID()},${organizationId},${workspaceId},${runId},
                ${randomUUID()},${callId},${operationId},${snapshotId},'waiting','fair_queue')`;
            },
          },
        },
        transaction,
      );
    }
    await expect(
      create({
        ...proof,
        toolSchemaDigest: runtimeLedgerInputDigest('different'),
      }),
    ).rejects.toThrow('d_entry_tool_authority_unavailable');
    await db.begin(async (tx) => {
      await expect(create(proof, tx)).rejects.toThrow(
        'fixture denied admission',
      );
      expect(
        await tx`select id from allrice_run_events where id=${snapshotId}`,
      ).toHaveLength(0);
    });
    expect(
      await db`select id from allrice_run_events where id=${snapshotId}`,
    ).toHaveLength(0);
    expect(
      await db`select id from allrice_task_resource_waits where a5_call_id=${snapshotId}`,
    ).toHaveLength(0);
    deny = false;
    await expect(
      db.begin(async (tx) => {
        expect((await create(proof, tx)).status).toBe('ready');
        expect(
          await tx`select id from allrice_run_events where id=${snapshotId}`,
        ).toHaveLength(1);
        expect(
          await db`select id from allrice_run_events where id=${snapshotId}`,
        ).toHaveLength(0);
        throw Error('fixture rollback after creation');
      }),
    ).rejects.toThrow('fixture rollback after creation');
    expect(
      await db`select id from allrice_runtime_operations where id=${operationId}`,
    ).toHaveLength(0);
    expect((await create(proof)).status).toBe('ready');
    expect((await create(proof)).status).toBe('ready');
    deny = true;
    await expect(create(proof)).rejects.toThrow('fixture denied admission');
    expect(
      await db`select id from allrice_run_events where id=${snapshotId}`,
    ).toHaveLength(1);
    expect(
      await db`select id from allrice_task_resource_waits where a5_call_id=${snapshotId}`,
    ).toHaveLength(1);
  });

  it('requires the same persisted browser input on A5 operation replay', async () => {
    const thread = randomUUID();
    const f = await fixture(10, thread);
    const { organizationId, workspaceId, runId, userId, targetId } = f.ids;
    const input = f.make();
    const { binding } = input.snapshot;
    const operation = binding.attempt.operationId;
    const browserWorkspace = randomUUID();
    const profile = randomUUID();
    const payload = {
      version: 1,
      workspaceId: browserWorkspace,
      profileId: profile,
      actor: 'agent',
      fence: 1,
      observationId: null,
      action: { type: 'observe' },
    } as const;
    binding.execution = {
      ...binding.execution,
      targetKind: 'rice_bridge',
      deviceId: randomUUID(),
    };
    binding.action = 'local.browser.observe';
    binding.inputDigest = runtimeLedgerInputDigest(payload);
    await db`update allrice_execution_targets set kind='rice_bridge' where id=${targetId}`;
    await db`insert into allrice_d_entry_business_run_origins(run_id,origin) values(${runId},'{}')`;
    const grant = binding.execution.grantId;
    await db`insert into allrice_browser_control_grants
      (id,organization_id,workspace_id,owner_id,target_id,version,profile,transport)
      values(${grant},${organizationId},${workspaceId},${userId},${targetId},1,'{}','local')`;
    const claim = await pinDEntryToolOperationFixture(db, binding, {
      tool: 'browser.run',
    });
    const governed = {
      ...input,
      localBrowserPayload: payload,
      dEntrySource: {
        claim,
        async registerBackendInputs(tx: RuntimeLedgerTransaction) {
          await tx`insert into allrice_browser_workspaces
            (id,organization_id,workspace_id,owner_id,run_id,session_id,worker_id,
              grant_id,grant_version,profile_id,profile,execution_context,expires_at,a5_call_id,transport)
            values(${browserWorkspace},${organizationId},${workspaceId},${userId},${runId},${thread},
              ${randomUUID()},${grant},1,${profile},'{}','{}',clock_timestamp()+interval '1 minute',
              ${binding.policy.snapshotId},'local')`;
          await tx`insert into allrice_browser_operation_inputs
            (operation_id,browser_workspace_id,binding,payload)
            values(${operation},${browserWorkspace},${tx.json(binding)},${tx.json(payload)})`;
        },
      },
    };
    expect((await ledger().createOperation(governed)).status).toBe('ready');
    expect((await ledger().createOperation(governed)).status).toBe('ready');
    await db`delete from allrice_browser_operation_inputs where operation_id=${operation}`;
    await expect(ledger().createOperation(governed)).rejects.toThrow(
      'scope_mismatch',
    );
  });

  it('revokes only operations that lost their last pinned Skill in the selected employee', async () => {
    const f = await fixture(10, randomUUID());
    const first = randomUUID();
    const sibling = randomUUID();
    const removed = randomUUID();
    const retained = randomUUID();
    const tool = 'workspace.document.read';
    async function createOperation(
      employeeInstanceId: string,
      skillIds: string[],
    ) {
      const input = f.make();
      const { binding } = input.snapshot;
      const claim = await pinDEntryToolOperationFixture(db, binding, {
        tool,
        employeeInstanceId,
        skillIds,
      });
      await ledger().createOperation({
        ...input,
        dEntrySource: { claim, async registerBackendInputs() {} },
      });
      return binding.attempt.operationId;
    }
    const active = await createOperation(first, [removed]);
    await expect(
      db`delete from allrice_run_events where id=(
        select (initial_snapshot#>>'{binding,policy,snapshotId}')::uuid
        from allrice_runtime_operations where id=${active}
      )`,
    ).rejects.toMatchObject({ code: '23503' });
    const queued = await createOperation(first, [removed]);
    const shared = await createOperation(first, [removed, retained]);
    const other = await createOperation(sibling, [removed]);
    const unrelated = await createOperation(first, [retained]);
    const lease = await ledger().dispatch({
      scope: f.scope,
      operationId: active,
      leaseOwner: randomUUID(),
      leaseMs: 60_000,
    });
    const revoke = (
      skillId: string,
      employee: { workspaceId: string; instanceId: string } | undefined,
      kept: string | null,
    ) =>
      db.begin(async (tx) => {
        await cancelDEntryToolOperationsForSkill(
          tx,
          {
            organizationId: f.ids.organizationId,
            personId: f.ids.userId,
            ...(employee && { employee }),
            skillId,
            requestId: randomUUID(),
          },
          async (sources) =>
            new Set(
              sources
                .filter(({ claim }) =>
                  dEntryToolOperationClaim
                    .parse(claim)
                    .skillPins.some(({ id }) => id === kept),
                )
                .map(({ id }) => id),
            ),
        );
      });
    let unlock!: () => void;
    let announce!: () => void;
    const locked = new Promise<void>((resolve) => (announce = resolve));
    const released = new Promise<void>((resolve) => (unlock = resolve));
    const held = db.begin(async (tx) => {
      await tx`select root_run_id from allrice_runtime_roots
        where root_run_id=${f.ids.runId} for update`;
      announce();
      await released;
    });
    const employee = { workspaceId: f.ids.workspaceId, instanceId: first };
    try {
      await locked;
      await expect(revoke(removed, employee, retained)).rejects.toMatchObject({
        code: '55P03',
      });
    } finally {
      unlock();
      await held;
    }
    await revoke(removed, employee, retained);
    const status = async (id: string) =>
      (await ledger().readOperation(f.scope, id)).status;
    expect(await status(active)).toBe('cancel_requested');
    expect(await status(queued)).toBe('canceled');
    expect(await status(shared)).toBe('ready');
    expect(await status(other)).toBe('ready');
    expect(await status(unrelated)).toBe('ready');

    await revoke(removed, undefined, retained);
    expect(await status(shared)).toBe('ready');
    expect(await status(other)).toBe('canceled');
    await revoke(retained, employee, null);
    expect(await status(shared)).toBe('canceled');
    expect(await status(unrelated)).toBe('canceled');
    expect(await status(active)).toBe('cancel_requested');
    expect(
      (
        await ledger().recordReceipt(
          receipt(lease, {
            type: 'operation.stopped',
            effects: 'none',
            evidence: {
              id: randomUUID(),
              recordedAt: new Date().toISOString(),
              digest,
            },
          }),
        )
      ).snapshot.status,
    ).toBe('canceled');
  });

  it('stores immutable root configuration and rejects changing an existing root budget', async () => {
    const f = await fixture();
    await ledger().createRoot(f.root);
    await expect(
      ledger().createRoot({
        ...f.root,
        budgets: [{ ...f.root.budgets[0]!, capacity: 100 }],
      }),
    ).rejects.toThrow('idempotency_conflict');
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]!.capacity,
    ).toBe(10);
  });

  it('locks the root before the run when reusing it during another operation', async () => {
    const f = await fixture();
    let ready!: (pid: number) => void;
    let release!: () => void;
    const locked = new Promise<number>((resolve) => {
      ready = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = db.begin(async (tx) => {
      await tx`select root_run_id from allrice_runtime_roots where root_run_id=${f.ids.runId} for update`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      ready(row!.pid);
      await resume;
      // Operation admission / task-clock refresh already use this lock order.
      await tx`select id from allrice_runs where id=${f.ids.runId} for update`;
    });
    const pid = await locked;
    const registration = ledger().createRoot(f.root);
    const done = Promise.all([operation, registration]);
    void done.catch(() => undefined);
    try {
      await expect
        .poll(
          async () => {
            const [row] = await db<{ waiting: boolean }[]>`
          select exists(select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))) as waiting`;
            return row!.waiting;
          },
          { timeout: 5000, interval: 20 },
        )
        .toBe(true);
    } finally {
      release();
    }
    await done;
  });

  it('reuses a root across adapters without expanding its original deadline or budget', async () => {
    const f = await fixture(3);
    const budgets = await ensureRuntimeOperationRoot(
      ledger(),
      f.task,
      new Date(Date.now() + 7200000).toISOString(),
      db,
    );
    expect(budgets).toEqual(f.root.budgets);
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]!.capacity,
    ).toBe(3);
    await expect(
      ensureRuntimeOperationRoot(
        ledger(),
        { ...f.task, scope: { ...f.scope, workspaceId: randomUUID() } },
        f.root.deadlineAt,
        db,
      ),
    ).rejects.toThrow();
  });

  it('atomically rolls back dispatch when private recovery journal persistence fails', async () => {
    const f = await fixture(),
      operation = f.make();
    await ledger().createOperation(operation);
    const journaled = createRuntimeOperationLedger({
      database: db,
      admission: allow,
      persistLease: async ({ transaction, lease }) => {
        await transaction`insert into p03a_test_approvals(operation_id,approved) values(${lease.snapshot.binding.attempt.operationId},true)`;
        throw Error('synthetic journal failure');
      },
    });
    await expect(
      journaled.dispatch({
        scope: f.scope,
        operationId: operation.snapshot.binding.attempt.operationId,
        leaseOwner: randomUUID(),
        leaseMs: 15000,
      }),
    ).rejects.toThrow('synthetic journal failure');
    const [stored] =
      await db`select lease_token_hash,snapshot->>'status' as status from allrice_runtime_operations where id=${operation.snapshot.binding.attempt.operationId}`;
    expect(stored!.lease_token_hash).toBeNull();
    expect(stored!.status).toBe('ready');
    expect(
      await db`select * from p03a_test_approvals where operation_id=${operation.snapshot.binding.attempt.operationId}`,
    ).toHaveLength(0);
    expect(
      await ledger().dispatch({
        scope: f.scope,
        operationId: operation.snapshot.binding.attempt.operationId,
        leaseOwner: randomUUID(),
        leaseMs: 15000,
      }),
    ).toHaveProperty('leaseToken');
  });

  it('enforces immutable operation bindings and one leased attempt at the database boundary', async () => {
    const f = await fixture();
    const input = f.make();
    const lease = await dispatch(input);
    const id = input.snapshot.binding.attempt.operationId;
    await expect(
      db`update allrice_runtime_operations set initial_snapshot=${db.json({ tampered: true })} where id=${id}`,
    ).rejects.toThrow('immutable');
    await expect(
      db`update allrice_runtime_operations set bridge_payload=${db.json({ tampered: true })} where id=${id}`,
    ).rejects.toThrow('immutable');
    await expect(
      db`update allrice_runtime_operations set lease_token_hash=${'b'.repeat(64)} where id=${id}`,
    ).rejects.toThrow('immutable');
    const snapshot = structuredClone(lease.snapshot);
    snapshot.binding.inputDigest = `sha256:${'b'.repeat(64)}`;
    await expect(
      db`update allrice_runtime_operations set snapshot=${db.json(snapshot)} where id=${id}`,
    ).rejects.toThrow('immutable');
    expect((await ledger().readOperationInput(f.scope, id)).snapshot).toEqual(
      lease.snapshot,
    );
  });

  it('serializes simultaneous reservations at the root without a tool-count ceiling', async () => {
    const f = await fixture(3);
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => ledger().createOperation(f.make())),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(12);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0);
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]!.reserved,
    ).toBe(12);
  });

  it('deduplicates concurrent create without reserving twice, rejects changed request', async () => {
    const f = await fixture();
    const input = f.make();
    const result = await Promise.all(
      Array.from({ length: 8 }, () => ledger().createOperation(input)),
    );
    expect(result.every((r) => r.status === 'ready')).toBe(true);
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]!.reserved,
    ).toBe(1);
    await expect(
      ledger().createOperation({
        ...input,
        reservations: [{ ...input.reservations[0]!, amount: 2 }],
      }),
    ).rejects.toThrow('idempotency_conflict');
  });

  it('keeps Ask pending and atomically consumes approval with one winning dispatch', async () => {
    const f = await fixture();
    const input = f.make();
    const id = input.snapshot.binding.attempt.operationId;
    await db`insert into p03a_test_approvals(operation_id,approved) values(${id},false)`;
    const guarded = createRuntimeOperationLedger({
      database: db,
      admission: async ({ transaction: tx, binding, phase }) => {
        const [approval] = await tx<
          { approved: boolean; consumed: boolean }[]
        >`select approved,consumed from p03a_test_approvals where operation_id=${binding.attempt.operationId} for update`;
        if (!approval?.approved) return { status: 'waiting_user' };
        if (phase === 'dispatch') {
          if (approval.consumed) throw new Error('already consumed');
          await tx`update p03a_test_approvals set consumed=true where operation_id=${binding.attempt.operationId}`;
        }
      },
    });
    expect((await guarded.createOperation(input)).status).toBe('waiting_user');
    const claim = {
      scope: f.scope,
      operationId: id,
      leaseOwner: randomUUID(),
      leaseMs: 60_000,
    };
    await expect(guarded.dispatch(claim)).rejects.toThrow('unavailable');
    await db`update p03a_test_approvals set approved=true where operation_id=${id}`;
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => guarded.dispatch(claim)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [approval] = await db<
      { consumed: boolean }[]
    >`select consumed from p03a_test_approvals where operation_id=${id}`;
    expect(approval!.consumed).toBe(true);
  });

  it('rolls back admission writes on failure and never leaks a lease or consumed approval', async () => {
    const f = await fixture();
    const input = f.make();
    const id = input.snapshot.binding.attempt.operationId;
    await ledger().createOperation(input);
    await db`insert into p03a_test_approvals(operation_id,approved) values(${id},true)`;
    const guarded = createRuntimeOperationLedger({
      database: db,
      admission: async ({ transaction: tx }) => {
        await tx`update p03a_test_approvals set consumed=true where operation_id=${id}`;
        throw new Error('synthetic policy revocation');
      },
    });
    await expect(
      guarded.dispatch({
        scope: f.scope,
        operationId: id,
        leaseOwner: randomUUID(),
        leaseMs: 60_000,
      }),
    ).rejects.toThrow('revocation');
    const [approval] = await db<
      { consumed: boolean }[]
    >`select consumed from p03a_test_approvals where operation_id=${id}`;
    expect(approval!.consumed).toBe(false);
    expect((await ledger().readOperation(f.scope, id)).status).toBe('ready');
  });

  it('authorizes execution preflight only once; repeated/lost ACK cannot rerun', async () => {
    const f = await fixture();
    const input = f.make();
    const lease = await dispatch(input);
    const start = { ...receipt(lease, { type: 'operation.transport_ack' }) };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => ledger().startOperation(start)),
    );
    expect(results.filter((r) => r.mayExecute)).toHaveLength(1);
    expect(results.every((r) => r.snapshot.status === 'running')).toBe(true);
  });

  it('rechecks current policy at start after dispatch and does not consume again', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const phases: string[] = [];
    const guarded = createRuntimeOperationLedger({
      database: db,
      admission: async ({ phase }) => {
        phases.push(phase);
        throw new Error('revoked');
      },
    });
    await expect(
      guarded.startOperation(
        receipt(lease, { type: 'operation.transport_ack' }),
      ),
    ).rejects.toThrow('revoked');
    expect(phases).toEqual(['heartbeat']);
    expect(
      (
        await ledger().readOperation(
          f.scope,
          lease.snapshot.binding.attempt.operationId,
        )
      ).status,
    ).toBe('dispatched');
  });

  it('deduplicates results and stores conflicting receipt content without replaying effects', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const result = receipt(lease, outcome());
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => ledger().recordReceipt(result)),
    );
    expect(outcomes.filter((r) => r.disposition === 'applied')).toHaveLength(1);
    expect(outcomes.filter((r) => r.disposition === 'duplicate')).toHaveLength(
      9,
    );
    await expect(
      ledger().recordReceipt({ ...result, signal: outcome('failed') }),
    ).rejects.toThrow('receipt_conflict');
    const conflictingReceipt = receipt(lease, outcome('failed'));
    const conflict = await ledger().recordReceipt(conflictingReceipt);
    expect(conflict.disposition).toBe('conflict');
    expect((await ledger().recordReceipt(conflictingReceipt)).disposition).toBe(
      'conflict',
    );
    expect(conflict.snapshot.status).toBe('succeeded');
    expect(
      await ledger().readReceipts(
        f.scope,
        lease.snapshot.binding.attempt.operationId,
      ),
    ).toHaveLength(2);
  });

  it('persists state and ordered events across connection/worker reconstruction', async () => {
    const f = await fixture();
    const input = f.make();
    const lease = await dispatch(input);
    await ledger().recordReceipt(
      receipt(lease, { type: 'operation.started', processId: randomUUID() }),
    );
    const independent = postgres(url, { max: 2, onnotice: () => {} });
    try {
      const restarted = createRuntimeOperationLedger({
        database: independent,
        admission: allow,
      });
      const snapshot = await restarted.readOperation(
        f.scope,
        lease.snapshot.binding.attempt.operationId,
      );
      const events = await restarted.readEvents(
        f.scope,
        lease.snapshot.binding.attempt.operationId,
      );
      const replay = replayRuntimeOperationEvents(input.snapshot, events);
      expect(replay.blocked).toBeNull();
      expect(replay.snapshot).toEqual(snapshot);
      expect(snapshot.status).toBe('running');
      expect(events.map((e) => e.sequence)).toEqual([0, 1, 2]);
    } finally {
      await independent.end({ timeout: 5 });
    }
  });

  it('keeps expired lease unknown, holds budget, refuses retry/heartbeat/new preflight', async () => {
    const f = await fixture(1);
    const input = f.make();
    const lease = await dispatch(input);
    const id = lease.snapshot.binding.attempt.operationId;
    await db`update allrice_runtime_operations set lease_expires_at=clock_timestamp()-interval '1 second' where id=${id}`;
    expect((await ledger().expireLeases(f.scope, f.ids.runId))[0]!.status).toBe(
      'unknown',
    );
    await expect(
      ledger().dispatch({
        scope: f.scope,
        operationId: id,
        leaseOwner: randomUUID(),
        leaseMs: 60_000,
      }),
    ).rejects.toThrow('invalid_state');
    await expect(
      ledger().heartbeat({
        scope: f.scope,
        operationId: id,
        leaseToken: lease.leaseToken,
        leaseMs: 60_000,
      }),
    ).rejects.toThrow('lease_lost');
    await expect(
      ledger().startOperation(
        receipt(lease, { type: 'operation.transport_ack' }),
      ),
    ).rejects.toThrow('lease_lost');
    await expect(ledger().createOperation(f.make())).resolves.toMatchObject({
      status: 'ready',
    });
    await expect(
      ledger().settleUsage({
        scope: f.scope,
        operationId: id,
        leaseToken: lease.leaseToken,
        observation: observation(input),
      }),
    ).rejects.toThrow('invalid_state');
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0]!.reserved,
    ).toBe(2);
    expect(
      (await ledger().recordReceipt(receipt(lease, outcome()))).snapshot.status,
    ).toBe('succeeded');
  });

  it('isolates stale attempts/fences and retains evidence without advancing the current operation', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const request = receipt(lease, outcome());
    const staleReceipt = {
      ...request,
      attempt: {
        ...request.attempt,
        attemptId: randomUUID(),
        attemptNumber: 2,
        fence: 2,
      },
    };
    const stale = await ledger().recordReceipt(staleReceipt);
    expect(stale.disposition).toBe('stale');
    expect(stale.snapshot.status).toBe('dispatched');
    const repeatedStale = await ledger().recordReceipt(staleReceipt);
    expect(repeatedStale.disposition).toBe('stale');
    await expect(
      ledger().recordReceipt({
        ...request,
        receiptId: randomUUID(),
        leaseToken: randomUUID(),
      }),
    ).rejects.toThrow('lease_lost');
    expect(
      await ledger().readReceipts(f.scope, request.operationId),
    ).toHaveLength(1);
  });

  it('serializes root cancel against result and preserves truthful successful completion', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const requestId = randomUUID();
    await Promise.all([
      ledger().cancelRoot(f.scope, f.ids.runId, requestId),
      ledger().recordReceipt(receipt(lease, outcome())),
    ]);
    const snapshot = await ledger().readOperation(
      f.scope,
      lease.snapshot.binding.attempt.operationId,
    );
    expect(snapshot.status).toBe('succeeded');
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).cancelRequestId,
    ).toBe(requestId);
    await expect(ledger().createOperation(f.make())).rejects.toThrow(
      'root_canceled',
    );
  });

  it('cancel intent does not mean stopped and unknown preserves it until confirmed evidence', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const id = lease.snapshot.binding.attempt.operationId;
    await ledger().recordReceipt(
      receipt(lease, {
        type: 'operation.uncertain',
        reason: 'receipt_missing',
      }),
    );
    const cancel = await ledger().cancelRoot(
      f.scope,
      f.ids.runId,
      randomUUID(),
    );
    expect(cancel.operations[0]!.status).toBe('unknown');
    expect(cancel.operations[0]!.cancelRequestId).toBe(cancel.requestId);
    await expect(
      ledger().startOperation(
        receipt(lease, { type: 'operation.transport_ack' }),
      ),
    ).rejects.toThrow('root_canceled');
    const stop = await ledger().recordReceipt(
      receipt(lease, {
        type: 'operation.stopped',
        effects: 'partial',
        evidence: {
          id: randomUUID(),
          recordedAt: new Date().toISOString(),
          digest,
        },
      }),
    );
    expect(stop.snapshot.status).toBe('partial');
    expect((await ledger().readOperation(f.scope, id)).result?.effects).toBe(
      'partial',
    );
  });

  it('does not append late operation evidence to an already terminal legacy RunEvent stream', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    await db`update allrice_runs set state='succeeded',completed_at=clock_timestamp() where id=${f.ids.runId}`;
    expect(
      (await ledger().recordReceipt(receipt(lease, outcome()))).snapshot.status,
    ).toBe('succeeded');
    const [events] = await db<
      { count: string }[]
    >`select count(*) from allrice_run_events where run_id=${f.ids.runId}`;
    expect(Number(events!.count)).toBe(0);
  });

  it('settles a single measured cumulative total exactly once with fresh shared connection', async () => {
    const f = await fixture();
    const input = f.make(5);
    const lease = await dispatch(input);
    await ledger().recordReceipt(receipt(lease, outcome()));
    const request = {
      scope: f.scope,
      operationId: lease.snapshot.binding.attempt.operationId,
      leaseToken: lease.leaseToken,
      observation: observation(input, 2),
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => ledger().settleUsage(request)),
    );
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    const budgets = await ledger().readBudget(f.scope, f.ids.runId);
    expect(budgets.budgets[0]).toMatchObject({ reserved: 0, spent: 2 });
    await expect(
      ledger().settleUsage({
        ...request,
        observation: {
          ...request.observation,
          observationId: randomUUID(),
          amount: 3,
        },
      }),
    ).rejects.toThrow('receipt_conflict');
  });

  it('rejects unknown/estimated/overlapping/wrong-source usage; never treats missing cost as zero', async () => {
    const f = await fixture();
    const input = f.make(4);
    const lease = await dispatch(input);
    await ledger().recordReceipt(receipt(lease, outcome()));
    const base = observation(input);
    const invalid: RuntimeUsageObservation[] = [
      { ...base, quality: 'unknown', amount: null },
      { ...base, quality: 'estimated' },
      { ...base, source: { kind: 'estimator', sourceId: 'wrong-meter' } },
      { ...base, mode: 'delta' },
      {
        ...base,
        accountingBoundary: { kind: 'root_run', runId: f.ids.runId },
        aggregation: 'includes_descendants',
      },
    ];
    for (const item of invalid)
      await expect(
        ledger().settleUsage({
          scope: f.scope,
          operationId: lease.snapshot.binding.attempt.operationId,
          leaseToken: lease.leaseToken,
          observation: item,
        }),
      ).rejects.toThrow('invalid_usage');
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0],
    ).toMatchObject({ reserved: 4, spent: 0 });
  });

  it('records over-capacity call usage without canceling remaining operations', async () => {
    const f = await fixture(3);
    const input = f.make();
    const first = await dispatch(input);
    const second = await dispatch(f.make());
    await ledger().recordReceipt(receipt(first, outcome()));
    await ledger().settleUsage({
      scope: f.scope,
      operationId: first.snapshot.binding.attempt.operationId,
      leaseToken: first.leaseToken,
      observation: observation(input, 4),
    });
    const budget = await ledger().readBudget(f.scope, f.ids.runId);
    expect(budget.cancelReason).toBeNull();
    expect(budget.budgets[0]).toMatchObject({ reserved: 1, spent: 4 });
    expect(
      (
        await ledger().readOperation(
          f.scope,
          second.snapshot.binding.attempt.operationId,
        )
      ).status,
    ).toBe('dispatched');
  });

  it('enforces persistent root deadline and requests cancellation rather than claiming OS stop', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    const id = lease.snapshot.binding.attempt.operationId;
    await db`update allrice_runtime_roots set deadline_at=clock_timestamp()-interval '1 second' where root_run_id=${f.ids.runId}`;
    await db`update allrice_runtime_operations set lease_expires_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await ledger().expireLeases(f.scope, f.ids.runId);
    expect((await ledger().readBudget(f.scope, f.ids.runId)).cancelReason).toBe(
      'deadline',
    );
    const snapshot = await ledger().readOperation(f.scope, id);
    expect(snapshot.status).toBe('unknown');
    expect(snapshot.cancelRequestId).not.toBeNull();
  });

  it('isolates organizations, projects, targets, and run ownership references', async () => {
    const f = await fixture();
    const other = await fixture();
    const input = f.make();
    await ledger().createOperation(input);
    const id = input.snapshot.binding.attempt.operationId;
    await expect(ledger().readOperation(other.scope, id)).rejects.toThrow(
      'scope_mismatch',
    );
    await expect(
      ledger().readOperation({ ...f.scope, projectId: randomUUID() }, id),
    ).rejects.toThrow('scope_mismatch');
    const wrongTarget = f.make();
    wrongTarget.snapshot.binding.execution.targetId = other.ids.targetId;
    await expect(ledger().createOperation(wrongTarget)).rejects.toThrow(
      'scope_mismatch',
    );
    const wrongRun = f.make();
    wrongRun.snapshot.binding.task = {
      ...wrongRun.snapshot.binding.task,
      runId: other.ids.runId,
      parentRunId: f.ids.runId,
    };
    await expect(ledger().createOperation(wrongRun)).rejects.toThrow(
      'scope_mismatch',
    );
  });

  it('shares one root budget and cancellation across admitted child Runs without a Bridge', async () => {
    const f = await fixture(2);
    const child = await fixture();
    const childRun = randomUUID();
    await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state) values(${childRun},${f.ids.organizationId},${f.ids.workspaceId},${f.ids.userId},'running')`;
    const first = f.make();
    await dispatch(first);
    const second = f.make();
    second.snapshot.binding.task = {
      ...f.task,
      runId: childRun,
      parentRunId: f.ids.runId,
    };
    await dispatch(second);
    await expect(ledger().createOperation(f.make())).resolves.toMatchObject({
      status: 'ready',
    });
    const cancellation = await ledger().cancelRoot(
      f.scope,
      f.ids.runId,
      randomUUID(),
    );
    expect(cancellation.operations).toHaveLength(3);
    expect(
      cancellation.operations.every((op) =>
        ['cancel_requested', 'canceled'].includes(op.status),
      ),
    ).toBe(true);
    const inconsistent = f.make();
    inconsistent.snapshot.binding.task = {
      ...f.task,
      runId: childRun,
      parentRunId: child.ids.runId,
    };
    await expect(ledger().createOperation(inconsistent)).rejects.toThrow();
  });

  it('rejects newly synthesized attempts and altered Bridge input fingerprints before admission', async () => {
    const f = await fixture();
    const input = f.make();
    input.snapshot.binding.attempt.attemptNumber = 2;
    input.snapshot.binding.attempt.fence = 2;
    await expect(ledger().createOperation(input)).rejects.toThrow(
      'invalid_state',
    );
    expect(runtimeLedgerInputDigest({ b: 2, a: 1 })).toBe(
      runtimeLedgerInputDigest({ a: 1, b: 2 }),
    );
    const changed = f.make();
    changed.bridgePayload = {
      capability: 'local.fs.list',
      arguments: { path: '.', limit: 100 },
    };
    await expect(ledger().createOperation(changed)).rejects.toThrow();
  });

  it('binds a Bridge payload exactly and claims a queued device operation only once', async () => {
    const f = await fixture();
    const input = f.make();
    const deviceId = randomUUID();
    await db`update allrice_execution_targets set kind='rice_bridge' where id=${f.ids.targetId}`;
    input.bridgePayload = {
      capability: 'local.fs.list',
      arguments: { path: '.', limit: 100 },
    };
    input.snapshot.binding.execution = {
      ...input.snapshot.binding.execution,
      targetKind: 'rice_bridge',
      deviceId,
      workCopy: { id: randomUUID(), kind: 'in_place' },
    };
    input.snapshot.binding.action = 'local.fs.list';
    input.snapshot.binding.inputDigest = runtimeLedgerInputDigest(
      input.bridgePayload,
    );
    const changed = structuredClone(input);
    changed.bridgePayload!.arguments.path = 'another';
    await expect(ledger().createOperation(changed)).rejects.toThrow(
      'scope_mismatch',
    );
    await ledger().createOperation(input);
    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        ledger().claimNextBridgeOperation({
          scope: f.scope,
          deviceId,
          leaseMs: 60_000,
        }),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)?.bridgePayload).toEqual(input.bridgePayload);
    expect(
      (
        await ledger().readOperationInput(
          f.scope,
          input.snapshot.binding.attempt.operationId,
        )
      ).bridgePayload,
    ).toEqual(input.bridgePayload);
  });

  it('reports unsettled usage explicitly rather than presenting it as a measured zero', async () => {
    const f = await fixture();
    await ledger().createOperation(f.make());
    expect(
      (await ledger().readBudget(f.scope, f.ids.runId)).budgets[0],
    ).toMatchObject({
      spent: 0,
      unresolvedReservations: 1,
      usageComplete: false,
    });
  });

  it.each(['succeeded', 'partial', 'unknown'] as const)(
    'PR6 rejects altered binary receipts and preserves a valid %s outcome',
    async (terminal) => {
      const f = await fixture(),
        input = f.make(),
        deviceId = randomUUID();
      await db`update allrice_execution_targets set kind='rice_bridge' where id=${f.ids.targetId}`;
      const files = ['a.xlsx', 'b.pdf'].map((path, index) => ({
        path,
        before: null,
        after: null,
        organization: {
          path,
          target: `new-${path}`,
          operation: 'move' as const,
          source: { checksum: digest, version: digest, sizeBytes: index + 1 },
          expectedDestination: null,
        },
      }));
      input.bridgePayload = {
        capability: 'local.fs.changeset',
        arguments: {
          path: '.',
          artifactId: randomUUID(),
          checksum: digest,
          direction: 'apply',
          comparisonScope: 'file_organization',
          files,
        },
      };
      input.snapshot.binding.execution = {
        ...input.snapshot.binding.execution,
        targetKind: 'rice_bridge',
        deviceId,
        workCopy: { id: randomUUID(), kind: 'in_place' },
      };
      input.snapshot.binding.action = 'local.fs.changeset';
      input.snapshot.binding.inputDigest = runtimeLedgerInputDigest(
        input.bridgePayload,
      );
      await ledger().createOperation(input);
      expect(
        await ledger().claimNextBridgeOperation({
          scope: f.scope,
          deviceId,
          leaseMs: 60000,
          supportsChangeset: true,
        }),
      ).toBeNull();
      const lease = await ledger().claimNextBridgeOperation({
        scope: f.scope,
        deviceId,
        leaseMs: 60000,
        supportsChangeset: true,
        supportsFileOrganization: true,
      });
      expect(lease).not.toBeNull();
      await ledger().startOperation(
        receipt(lease!, { type: 'operation.transport_ack' }),
      );
      const output = {
        contractVersion: 1,
        files: files.map((file) => ({
          path: file.path,
          status: 'applied',
          beforeChecksum: digest,
          afterChecksum: digest,
          organization: {
            target: file.organization.target,
            operation: 'move',
            stage: 'complete',
            sourceRemoved: true,
            file: file.organization.source,
            recovery: { path: file.organization.target, checksum: digest },
          },
        })),
      };
      const success: RuntimeOperationSignal = {
        type: 'operation.outcome',
        result: {
          status: 'succeeded',
          effects: 'applied',
          evidence: {
            id: randomUUID(),
            recordedAt: new Date().toISOString(),
            digest,
          },
        },
      };
      const wrong: unknown[] = [
        { ...output, files: output.files.slice(0, 1) },
        { ...output, files: [...output.files].reverse() },
        {
          ...output,
          files: output.files.map((r, i) =>
            i ? r : { ...r, path: 'unapproved' },
          ),
        },
        {
          ...output,
          files: output.files.map((r, i) =>
            i
              ? r
              : {
                  ...r,
                  organization: { ...r.organization, target: 'unapproved' },
                },
          ),
        },
        {
          ...output,
          files: output.files.map((r, i) =>
            i
              ? r
              : {
                  ...r,
                  organization: {
                    ...r.organization,
                    stage: 'destination_committed',
                  },
                },
          ),
        },
        {
          ...output,
          files: output.files.map((r, i) =>
            i
              ? r
              : {
                  ...r,
                  organization: {
                    ...r.organization,
                    file: {
                      ...r.organization.file,
                      checksum: `sha256:${'c'.repeat(64)}`,
                    },
                  },
                },
          ),
        },
        {
          ...output,
          files: output.files.map((r, i) =>
            i
              ? r
              : {
                  ...r,
                  status: 'pending',
                  organization: {
                    target: r.organization.target,
                    operation: 'move',
                    stage: 'pending',
                    sourceRemoved: false,
                  },
                },
          ),
        },
      ];
      for (const bad of wrong)
        await expect(
          ledger().recordReceipt({
            ...receipt(lease!, success),
            evidence: { output: bad },
          }),
        ).rejects.toThrow('invalid_state');
      let signal: RuntimeOperationSignal = success;
      if (terminal !== 'succeeded') {
        output.files[1] = {
          ...output.files[1]!,
          status: terminal === 'partial' ? 'conflict' : 'unknown',
          organization: {
            target: 'new-b.pdf',
            operation: 'move',
            stage: 'prepared',
            sourceRemoved: false,
          },
        } as (typeof output.files)[number];
        signal =
          terminal === 'partial'
            ? {
                ...success,
                result: {
                  ...success.result,
                  status: 'partial',
                  effects: 'partial',
                },
              }
            : { type: 'operation.uncertain', reason: 'receipt_missing' };
        await expect(
          ledger().recordReceipt({
            ...receipt(lease!, success),
            evidence: { output },
          }),
        ).rejects.toThrow('invalid_state');
      }
      const recorded = await ledger().recordReceipt({
        ...receipt(lease!, signal),
        evidence: { output },
      });
      expect(recorded.disposition).toBe('applied');
      expect(recorded.snapshot.status).toBe(terminal);
    },
  );

  it('does not start an admitted child after its root Run has terminated', async () => {
    const f = await fixture();
    const lease = await dispatch(f.make());
    await db`update allrice_runs set state='canceled' where id=${f.ids.runId}`;
    await expect(
      ledger().startOperation(
        receipt(lease, { type: 'operation.transport_ack' }),
      ),
    ).rejects.toThrow('unavailable');
    await expect(
      ledger().heartbeat({
        scope: f.scope,
        operationId: lease.snapshot.binding.attempt.operationId,
        leaseToken: lease.leaseToken,
        leaseMs: 60_000,
      }),
    ).rejects.toThrow('unavailable');
  });

  it.each(['create', 'dispatch', 'start', 'heartbeat'] as const)(
    'rechecks elapsed authority after a delayed %s admission callback',
    async (mode) => {
      const f = await fixture();
      const input = f.make();
      let lease: RuntimeLedgerLease | undefined;
      if (mode !== 'create') await ledger().createOperation(input);
      if (mode === 'start' || mode === 'heartbeat')
        lease = await ledger().dispatch({
          scope: f.scope,
          operationId: input.snapshot.binding.attempt.operationId,
          leaseOwner: randomUUID(),
          leaseMs: 60_000,
        });
      const guarded = createRuntimeOperationLedger({
        database: db,
        admission: async ({ transaction }) => {
          await transaction`select pg_sleep(0.6)`;
        },
      });
      if (mode === 'create' || mode === 'dispatch')
        await db`update allrice_runtime_roots set deadline_at=clock_timestamp()+interval '0.5 second' where root_run_id=${f.ids.runId}`;
      else
        await db`update allrice_runtime_operations set lease_expires_at=clock_timestamp()+interval '0.5 second' where id=${input.snapshot.binding.attempt.operationId}`;
      const call =
        mode === 'create'
          ? guarded.createOperation(input)
          : mode === 'dispatch'
            ? guarded.dispatch({
                scope: f.scope,
                operationId: input.snapshot.binding.attempt.operationId,
                leaseOwner: randomUUID(),
                leaseMs: 60_000,
              })
            : mode === 'start'
              ? guarded.startOperation(
                  receipt(lease!, { type: 'operation.transport_ack' }),
                )
              : guarded.heartbeat({
                  scope: f.scope,
                  operationId: input.snapshot.binding.attempt.operationId,
                  leaseToken: lease!.leaseToken,
                  leaseMs: 60_000,
                });
      await expect(call).rejects.toThrow(
        mode === 'create' || mode === 'dispatch'
          ? 'deadline_exceeded'
          : 'lease_lost',
      );
      if (mode !== 'create')
        expect(
          (
            await ledger().readOperation(
              f.scope,
              input.snapshot.binding.attempt.operationId,
            )
          ).status,
        ).toBe(mode === 'dispatch' ? 'ready' : 'dispatched');
    },
  );
});
