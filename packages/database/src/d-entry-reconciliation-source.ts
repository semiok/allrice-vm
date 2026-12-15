import { createHash, randomUUID } from 'node:crypto';
import {
  CloudCommandSchema,
  RuntimeActionBindingSchema,
  RuntimeOperationSnapshotSchema,
  RuntimeTaskRefSchema,
  StorageObjectSchema,
  UuidSchema,
  ToolObjectIdSchema,
  NewExportParentSchema,
  makeObjectKey,
  runtimeContractEqual,
  type RuntimeActionBinding,
  type RuntimeUsageObservation,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { readArtifact, readArtifactBytes } from './artifact-review.ts';
import { checkCloudBindingAuthority } from './cloud-authority.ts';
import { cloudStableId } from './cloud-execution.ts';
import { getDatabase } from './core/client.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  assertDEntryToolClaimWitness,
  type DEntryToolOperationClaim,
} from './d-entry-tool-operation-claim.ts';
import {
  assertDEntryOperationLease,
  type DEntryOperationLease,
} from './d-entry-operation-lease.ts';
import { readDEntryOperationInputFile } from './d-entry-operation-files.ts';
import {
  promoteDEntryToolStorage,
  reserveDEntryToolStorage,
  writeDEntryToolStorage,
} from './d-entry-tool-storage.ts';
import {
  lockDEntryToolHost,
  withDEntryToolOperationPolicy,
} from './d-entry-tool-operation.ts';
import { registerDEntryToolExport } from './execution/tool-broker.ts';
import { assertExplicitOutputParent } from './project-output-parent.ts';
import { createRuntimeOperationLedger } from './runtime-ledger/ledger.ts';
import { ensureRuntimeOperationRoot } from './runtime-ledger/root-service.ts';
import {
  createRuntimePolicyAdmission,
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy.ts';

const exportInput = z.strictObject({
  artifactId: ToolObjectIdSchema,
  fileName: z.string().trim().min(1).max(120),
  parentObjectId: NewExportParentSchema,
});
const publishedArtifacts = z.array(
  z.strictObject({
    object: StorageObjectSchema,
    versionId: UuidSchema,
    fileName: z.string(),
  }),
);
const stoppedResult = z.object({
  stopped: z.literal(true),
  reason: z.literal('completed'),
  exitCode: z.literal(0),
  containerId: z.string().regex(/^[0-9a-f]{64}$/),
  imageDigest: z.string(),
  artifacts: z.array(z.object({ path: z.string(), contentBase64: z.string() })),
});

const denied = () =>
  new RuntimePolicyError('reconciliation_source_unavailable');
const action = 'workspace.reconciliation.export';
const mediaType =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type Database = ReturnType<typeof getDatabase>;

type ReconciliationScope = {
  session: DEntryToolOperationClaim['session'];
  runId: string;
  rootRunId: string;
  artifactId: string;
};

/** An export derives from the original, settled cloud result of this exact
 * A5 Run. Possession of an artifact ID or matching JSON bytes grants nothing. */
async function readReconciliationFact(
  tx: TransactionSql,
  { session, runId, rootRunId, artifactId }: ReconciliationScope,
) {
  const { organizationId, workspaceId, personId, threadId } = session;
  const [source] = await tx<
    {
      binding: unknown;
      payload: unknown;
      artifacts: unknown;
      outcome: unknown;
      container_id: string;
      object_id: string;
      checksum: string;
    }[]
  >`
    select i.binding,i.payload,a.artifacts,a.outcome,a.container_id,
      v.object_id,o.checksum
    from allrice_workbench_artifacts w
    join allrice_deliverable_versions v on v.id=w.version_id
      and v.organization_id=w.organization_id and v.workspace_id=w.workspace_id and v.owner_id=w.owner_id
    join allrice_storage_objects o on o.id=v.object_id and o.owner_id=v.owner_id
      and o.organization_id=v.organization_id and o.workspace_id=v.workspace_id
    join allrice_cloud_execution_inputs i on i.operation_id::text=w.provenance->>'operationId'
      and i.organization_id=w.organization_id and i.workspace_id=w.workspace_id
      and i.owner_id=w.owner_id and i.run_id=w.run_id and i.job_id is null and i.a5_call_id is not null
    join allrice_runtime_operations op on op.id=i.operation_id and op.run_id=i.run_id
      and op.organization_id=i.organization_id and op.workspace_id=i.workspace_id
      and op.root_run_id=${rootRunId} and op.snapshot->'binding'=i.binding
      and op.snapshot->>'status'='succeeded' and op.snapshot->>'cancelRequestId' is null
    join allrice_cloud_execution_attempts a on a.operation_id=i.operation_id
      and a.cleanup_confirmed_at is not null and a.container_id is not null
    join allrice_run_events e on e.id=i.a5_call_id and e.run_id=i.run_id
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
      and e.event_type='harness.native' and e.payload->>'tool'='cloud.process.execute'
      and e.payload->>'source'='dsh-native-tool-operation-v1' and e.payload->>'kind'='claim'
    where w.version_id=${artifactId} and w.run_id=${runId}
      and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
      and w.owner_id=${personId} and w.provenance->>'kind'='tool_result'
      and w.request_id='cloud:' || i.operation_id::text || ':reconciliation.json'
      and v.session_id=${threadId} and v.format='json'
      and o.media_type='application/json'
    for share of w,v,o,op,a,e`;
  if (!source) throw denied();
  const binding = RuntimeActionBindingSchema.parse(source.binding);
  const payload = CloudCommandSchema.parse(source.payload);
  const journal = stoppedResult.parse(source.outcome);
  const recorded = publishedArtifacts.parse(source.artifacts);
  const object = await readDEntryOperationInputFile(tx, session, {
    objectId: source.object_id,
    checksum: source.checksum,
  });
  const output = payload.arguments.outputs.find(
    (output) =>
      output.path === 'reconciliation.json' && output.format === 'json',
  );
  const files = journal.artifacts.filter(({ path }) => path === output?.path);
  if (
    binding.policy.source !== 'd-entry-a5' ||
    binding.task.chatSessionId !== threadId ||
    journal.containerId !== source.container_id ||
    journal.imageDigest !== payload.imageDigest ||
    files.length !== 1 ||
    !recorded.some(
      ({ object: saved, versionId }) =>
        saved.id === object.id &&
        saved.checksum === object.checksum &&
        saved.sizeBytes === object.sizeBytes &&
        versionId === artifactId,
    ) ||
    object.sizeBytes > 2_000_000 ||
    files[0]!.contentBase64.length > Math.ceil(object.sizeBytes / 3) * 4
  )
    throw denied();
  const principal = {
    actor: { type: 'user' as const, id: personId },
    organizationId,
    workspaceId,
    requestId: randomUUID(),
  };
  const admit = createRuntimePolicyAdmission({
    context: principal,
    resolveCurrentBinding: async ({ transaction, binding: current }) =>
      (await checkCloudBindingAuthority(transaction, principal, current))
        .binding,
  });
  await admit({
    transaction: tx,
    binding,
    phase: 'heartbeat',
    now: new Date(),
  });
  const bytes = Buffer.from(files[0]!.contentBase64, 'base64');
  if (
    bytes.length !== object.sizeBytes ||
    bytes.toString('base64') !== files[0]!.contentBase64 ||
    'sha256:' + createHash('sha256').update(bytes).digest('hex') !==
      object.checksum
  )
    throw denied();
  return { object, bytes, binding };
}

async function authorizeExport(
  tx: TransactionSql,
  binding: RuntimeActionBinding,
  requestId: string,
) {
  return withDEntryToolOperationPolicy(
    tx,
    binding,
    requestId,
    async ({ claim }) => {
      const ref = binding.baseline[0];
      if (
        binding.action !== action ||
        claim.tool !== action ||
        binding.inputDigest !== claim.argumentsDigest ||
        binding.baseline.length !== 1 ||
        ref?.kind !== 'artifact' ||
        binding.dataScope.length
      )
        throw denied();
      const original = await readReconciliationFact(tx, {
        session: claim.session,
        runId: binding.task.runId,
        rootRunId: binding.task.rootRunId,
        artifactId: ref.id,
      });
      if (
        ref.checksum !== original.object.checksum ||
        !runtimeContractEqual(binding.execution, original.binding.execution)
      )
        throw denied();
      return { original, claim };
    },
  );
}

/** The export is a private, local derivative. Its authorization is scoped
 * to reading the exact output of the already approved cloud operation. */
export async function createDEntryReconciliationExport(
  input: {
    transaction: TransactionSql;
    runId: string;
    workerId: string;
    requestId: string;
    claim: Omit<DEntryToolOperationClaim, 'operationId' | 'operationDigest'>;
    arguments: unknown;
    signal: AbortSignal;
  },
  db: Database = getDatabase(),
) {
  const { claim, runId, signal, requestId } = input;
  const { organizationId, workspaceId, personId, threadId } = claim.session;
  const query = exportInput.parse(input.arguments);
  if (
    claim.tool !== action ||
    claim.argumentsDigest !== runtimePolicyDigest(input.arguments)
  )
    throw denied();
  const workerId = UuidSchema.parse(input.workerId);
  const ledger = createRuntimeOperationLedger({
    database: db,
    admission: async ({ transaction, binding }) => {
      await authorizeExport(transaction, binding, requestId);
    },
  });
  return input.transaction.savepoint(async (tx) => {
    signal.throwIfAborted();
    const [run] = await tx<{ execution_spec: unknown }[]>`
      select execution_spec from allrice_runs where id=${runId}
        and organization_id=${organizationId} and workspace_id=${workspaceId}
        and owner_id=${personId} and state='running' and visibility='private'
        and execution_spec->>'generation'='4.0'`;
    if (!run) throw denied();
    const task = RuntimeTaskRefSchema.parse({
      scope: { organizationId, workspaceId, projectId: null },
      chatSessionId: threadId,
      runId,
      rootRunId: runId,
      parentRunId: null,
      frozenConfiguration: {
        employeeVersionId: claim.session.preset.employeeVersionId,
        digest: runtimePolicyDigest(run.execution_spec),
      },
    });
    await assertDEntryToolClaimWitness(tx, { task }, claim);
    await lockDEntryToolHost(tx, claim);
    const budgets = await ensureRuntimeOperationRoot(
      ledger,
      task,
      claim.expiresAt,
      db,
      tx,
    );
    const [root] = await tx`select root_run_id from allrice_runtime_roots
      where root_run_id=${runId} and organization_id=${organizationId} and workspace_id=${workspaceId}
        and cancel_request_id is null and deadline_at>clock_timestamp() for update nowait`;
    if (!root) throw denied();
    const { binding: original, object } = await readReconciliationFact(tx, {
      session: claim.session,
      runId,
      rootRunId: runId,
      artifactId: query.artifactId,
    });
    const key = `d-entry-reconciliation-export:${runId}:${claim.callKey}`;
    const operationId = cloudStableId(key);
    const plan = {
      task,
      attempt: {
        operationId,
        attemptId: cloudStableId(key + ':attempt'),
        attemptNumber: 1,
        generation: claim.leaseEpoch,
        fence: 1,
      },
      requestedBy: { type: 'user', id: personId },
      execution: original.execution,
      action,
      inputDigest: claim.argumentsDigest,
      command: null,
      baseline: [
        { kind: 'artifact', id: query.artifactId, checksum: object.checksum },
      ],
      dataScope: [],
    };
    const proof: DEntryToolOperationClaim = {
      ...claim,
      operationId,
      operationDigest: runtimePolicyDigest({ ...plan, policy: null }),
    };
    const binding = RuntimeActionBindingSchema.parse({
      ...plan,
      policy: {
        source: 'd-entry-a5',
        snapshotId: cloudStableId(key + ':claim'),
        digest: runtimePolicyDigest(proof),
      },
    });
    const snapshot = await ledger.createOperation(
      {
        snapshot: RuntimeOperationSnapshotSchema.parse({
          contractVersion: 1,
          binding,
          stepId: null,
          processId: null,
          agentInstanceId: null,
          result: null,
          cancelRequestId: null,
          status: 'planned',
          idempotencyKey: cloudStableId(key + ':delivery'),
        }),
        reservations: budgets.map(({ metric }) => ({
          metric,
          accountingId: cloudStableId(key + ':meter:' + metric),
          amount: metric === 'tool_calls' ? 1 : 0,
        })),
        dEntrySource: { claim: proof, registerBackendInputs: async () => {} },
      },
      tx,
    );
    signal.throwIfAborted();
    return {
      snapshot,
      ledger,
      workerId,
      arguments: input.arguments,
      signal,
      requestId,
    };
  });
}

/** A trusted renderer gets only the verified input. Source, CAS target and
 * lease are checked again immediately before registration and its receipt. */
export async function publishDEntryReconciliationExport(
  created: Awaited<ReturnType<typeof createDEntryReconciliationExport>>,
  storage: StoragePort,
  render: (
    bytes: Buffer,
    source: { objectId: string; checksum: string },
  ) => Promise<Uint8Array>,
  db: Database = getDatabase(),
) {
  const { binding } = created.snapshot;
  const { operationId } = binding.attempt;
  const { scope } = binding.task;
  const query = exportInput.parse(created.arguments);
  if (
    binding.inputDigest !== runtimePolicyDigest(created.arguments) ||
    binding.baseline[0]?.id !== query.artifactId
  )
    throw denied();
  created.signal.throwIfAborted();
  function readPublished() {
    return db.begin(async (tx) => {
      const [root] = await tx`
        select root_run_id from allrice_runtime_roots
        where root_run_id=${binding.task.rootRunId} and organization_id=${scope.organizationId}
          and workspace_id=${scope.workspaceId} and cancel_request_id is null
          and deadline_at>clock_timestamp() for update`;
      if (!root) throw denied();
      const [current] = await tx`
        select id from allrice_runtime_operations
        where root_run_id=${binding.task.rootRunId} and organization_id=${scope.organizationId}
          and workspace_id=${scope.workspaceId} and id=${operationId}
          and snapshot->'binding'=${tx.json(binding)} and snapshot->>'status'='succeeded' for share`;
      if (!current) throw denied();
      const { original, claim } = await authorizeExport(
        tx,
        binding,
        created.requestId,
      );
      const [receipt] = await tx<
        {
          evidence: {
            objectId: string;
            versionId: string;
            checksum: string;
            sourceObjectId: string;
            sourceChecksum: string;
            sourceOperationId: string;
          };
        }[]
      >`
        select payload->'evidence' as evidence from allrice_runtime_operation_receipts
        where receipt_id=${cloudStableId(operationId + ':result')} and operation_id=${operationId} and disposition='applied'`;
      if (
        !receipt ||
        receipt.evidence.sourceObjectId !== original.object.id ||
        receipt.evidence.sourceChecksum !== original.object.checksum ||
        receipt.evidence.sourceOperationId !==
          original.binding.attempt.operationId
      )
        throw denied();
      const artifact = await readArtifact(
        tx,
        {
          actor: binding.requestedBy,
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
        },
        claim.session.threadId,
        receipt.evidence.versionId,
      );
      if (
        artifact.object.id !== receipt.evidence.objectId ||
        artifact.object.checksum !== receipt.evidence.checksum ||
        artifact.provenance.operationId !== operationId ||
        artifact.provenance.runId !== binding.task.runId
      )
        throw denied();
      created.signal.throwIfAborted();
      return {
        object: artifact.object,
        version: artifact.version,
        sourceObjectId: original.object.id,
        sourceChecksum: original.object.checksum,
      };
    });
  }
  const completed = await created.ledger.readOperation(scope, operationId);
  if (completed.status === 'succeeded') return readPublished();
  const { leaseToken } = await created.ledger.dispatch({
    operationId,
    scope,
    leaseOwner: created.workerId,
    leaseMs: 15_000,
  });
  const receipt = { scope, operationId, leaseToken, attempt: binding.attempt };
  const started = await created.ledger.startOperation({
    ...receipt,
    receiptId: cloudStableId(operationId + ':start'),
  });
  if (!started.mayExecute) throw denied();
  const lease: DEntryOperationLease = { binding, leaseToken };
  let storageAttempted = false;
  let awaitingCommit = false;
  let heartbeat: Promise<void> | undefined;
  const renew = setInterval(() => {
    if (!heartbeat) {
      heartbeat = created.ledger
        .heartbeat({ ...receipt, leaseMs: 15_000 })
        .then(
          () => {},
          () => {},
        )
        .finally(() => {
          heartbeat = undefined;
        });
    }
  }, 2_000);
  renew.unref();
  const settle = async (amount: number, tx: TransactionSql) => {
    const [meter] = await tx<
      {
        accounting_id: string;
        source: RuntimeUsageObservation['source'];
        created_at: Date;
      }[]
    >`
      select r.accounting_id,b.source,o.created_at
      from allrice_runtime_reservations r
      join allrice_runtime_budgets b using(root_run_id,metric)
      join allrice_runtime_operations o on o.id=r.operation_id
      where r.operation_id=${operationId} and r.metric='tool_calls' and r.observation_id is null`;
    if (!meter) return;
    const at = new Date().toISOString();
    await created.ledger.settleUsage(
      {
        scope,
        operationId,
        leaseToken,
        observation: {
          contractVersion: 1,
          observationId: cloudStableId(operationId + ':usage'),
          accountingId: meter.accounting_id,
          task: binding.task,
          source: meter.source,
          accountingBoundary: { kind: 'operation', attempt: binding.attempt },
          aggregation: 'self_only',
          metric: 'tool_calls',
          unit: 'calls',
          currency: null,
          state: 'settled',
          mode: 'cumulative',
          quality: 'measured',
          amount,
          window: {
            id: cloudStableId(operationId + ':usage-window'),
            startedAt: meter.created_at.toISOString(),
            endedAt: at,
          },
          observedAt: at,
        },
      },
      tx,
    );
  };
  try {
    const source = await db.begin(async (tx) => {
      await assertDEntryOperationLease(tx, lease);
      const { original } = await authorizeExport(
        tx,
        binding,
        created.requestId,
      );
      return original;
    });
    const stored = await readArtifactBytes(storage, source.object, 2_000_000);
    if (!source.bytes.equals(stored)) throw denied();
    created.signal.throwIfAborted();
    const bytes = await render(stored, {
      objectId: source.object.id,
      checksum: source.object.checksum!,
    });
    if (!bytes.byteLength || bytes.byteLength > 12_000_000) throw denied();
    const authorizePublication = async (tx: TransactionSql) => {
      await lockWorkspaceStorageQuota(
        tx,
        scope.organizationId,
        scope.workspaceId,
      );
      await assertDEntryOperationLease(tx, lease);
      const { original, claim } = await authorizeExport(
        tx,
        binding,
        created.requestId,
      );
      if (
        original.object.id !== source.object.id ||
        original.object.checksum !== source.object.checksum
      )
        throw denied();
      const { organizationId, workspaceId, personId, threadId } = claim.session;
      if (query.parentObjectId)
        await assertExplicitOutputParent(
          {
            context: {
              organizationId,
              workspaceId,
              policySnapshot: { subjectId: personId },
            },
            sessionId: threadId,
            parentObjectId: query.parentObjectId,
            format: 'xlsx',
          },
          tx,
          true,
          true,
        );
      return {
        original,
        scope: { organizationId, workspaceId, personId, threadId },
      };
    };
    const { object, fileName } = await db.begin(async (tx) => {
      const {
        scope: { organizationId, workspaceId, personId },
      } = await authorizePublication(tx);
      const id = cloudStableId(operationId + ':xlsx');
      const object = StorageObjectSchema.parse({
        id,
        organizationId,
        workspaceId,
        ownerId: personId,
        key: makeObjectKey({
          organizationId,
          workspaceId,
          ownerId: personId,
          category: 'exports',
          objectId: id,
        }),
        checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        mediaType,
        immutable: true,
        retentionUntil: null,
        deletedAt: null,
      });
      const fileName =
        Array.from(query.fileName, (c) =>
          c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? '-' : c,
        )
          .join('')
          .replace(/\.xlsx$/iu, '') + '.xlsx';
      await reserveDEntryToolStorage(tx, object);
      return { object, fileName };
    });
    storageAttempted = true;
    await writeDEntryToolStorage(storage, object, bytes, created.signal);
    // I/O has no root or operation lock. Renewal continues while the exact
    // pending bytes are written. Only the final CAS transaction makes them visible.
    return await db.begin(async (tx) => {
      const {
        original,
        scope: { organizationId, workspaceId, personId },
      } = await authorizePublication(tx);
      await promoteDEntryToolStorage(tx, object);
      const version = await registerDEntryToolExport(
        {
          object,
          storageMode: 'existing_ready',
          fileName,
          format: 'xlsx',
          namePolicy: 'personal-deliverable',
          ...(query.parentObjectId
            ? { parentObjectId: query.parentObjectId }
            : {}),
          changeSummary:
            '按已确认的云端整数分对账结果生成；未重新计算或改写金额',
        },
        lease,
        tx,
      );
      const evidence = {
        sourceObjectId: source.object.id,
        sourceChecksum: source.object.checksum,
        sourceOperationId: original.binding.attempt.operationId,
        versionId: version.id,
        objectId: object.id,
        checksum: object.checksum,
      };
      const digest = runtimePolicyDigest(evidence);
      await tx`insert into allrice_workbench_artifacts(
      version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,execution,request_id,request_digest)
      values(${version.id},${organizationId},${workspaceId},${personId},${binding.task.runId},'document',
        ${tx.json({ kind: 'tool_result', runId: binding.task.runId, operationId, stepId: null })},
        ${tx.json(binding.execution)},${'reconciliation:' + operationId},${digest})`;
      await assertDEntryOperationLease(tx, lease);
      await authorizeExport(tx, binding, created.requestId);
      created.signal.throwIfAborted();
      const result = await created.ledger.recordReceipt(
        {
          ...receipt,
          receiptId: cloudStableId(operationId + ':result'),
          signal: {
            type: 'operation.outcome',
            result: {
              status: 'succeeded',
              effects: 'applied',
              evidence: {
                id: cloudStableId(operationId + ':evidence'),
                recordedAt: new Date().toISOString(),
                digest,
              },
            },
          },
          evidence,
        },
        tx,
      );
      if (result.disposition !== 'applied') throw denied();
      await settle(1, tx);
      created.signal.throwIfAborted();
      awaitingCommit = true;
      return {
        object,
        version,
        sourceObjectId: source.object.id,
        sourceChecksum: source.object.checksum,
      };
    });
  } catch (error) {
    if (awaitingCommit) {
      const current = await created.ledger.readOperation(scope, operationId);
      if (current.status === 'succeeded') return readPublished();
    }
    await db.begin(async (tx) => {
      const result = await created.ledger.recordReceipt(
        {
          ...receipt,
          receiptId: cloudStableId(operationId + ':failed'),
          signal: awaitingCommit
            ? { type: 'operation.uncertain', reason: 'receipt_missing' }
            : {
                type: 'operation.outcome',
                result: {
                  status: 'failed',
                  effects: 'none',
                  evidence: {
                    id: cloudStableId(operationId + ':not-published'),
                    recordedAt: new Date().toISOString(),
                    digest: runtimePolicyDigest({
                      published: false,
                      storageAttempted,
                    }),
                  },
                },
              },
          evidence: { storageAttempted, awaitingCommit },
        },
        tx,
      );
      if (!awaitingCommit && result.disposition === 'applied')
        await settle(0, tx);
    });
    throw error;
  } finally {
    clearInterval(renew);
    await heartbeat;
  }
}
