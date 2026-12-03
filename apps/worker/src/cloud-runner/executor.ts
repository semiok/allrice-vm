import { createHash, randomUUID } from 'node:crypto';
import { readResolvedProject } from '@allrice/project-runtime';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type createCloudCommandOperation,
  type createCloudProjectOperation,
  type createDEntryCloudOperation,
  createCloudOperationLedger,
  createRuntimePolicyAdmission,
  createDedicatedDatabase,
  loadCloudCommandInputs,
  loadDEntryCloudCommandInputs,
  publishCloudOperationArtifacts,
  ProjectWorkspaceError,
  RuntimeLedgerError,
  cloudStableId,
  executionResourceObserver,
  dEntryOperationResourceObserver,
  requestRuntimeActionApproval,
  subscribeDEntryScopedChanges,
  getDatabase,
  runtimePolicyDigest,
  taskDeadlineOpen,
  readProjectService,
  currentProjectService,
  projectServiceUserAction,
  resolvePlatformRepositoryExecutionProof,
} from '@allrice/database';
import {
  CloudExecutionPayloadSchema,
  SandboxNetworkLeaseSchema,
  StorageObjectSchema,
  makeObjectKey,
  localFileMediaType,
  projectResolutionReceiptSummary,
  type CloudProjectRunResult,
  RuntimeOperationSnapshotSchema,
  type StoragePort,
  type RuntimeUsageObservation,
  type RuntimeLocalServiceEvent,
  type ProjectServiceView,
  type SandboxExecutionRenewal,
} from '@allrice/contracts';
import {
  CloudRunnerBackend,
  CloudProjectPreparationError,
  type CloudRunResult,
} from './backend.js';
import { cloudServiceAdmissionTimeout } from './service-admission.js';
import { unconfirmedCloudNetworkOutcome } from './network-outcome.js';
import {
  cloudServiceStopCause,
  inFlightHeartbeat,
} from './service-diagnostics.js';

type LegacyCreated = Awaited<
  | ReturnType<typeof createCloudCommandOperation>
  | ReturnType<typeof createCloudProjectOperation>
>;
type NativeCreated = Awaited<ReturnType<typeof createDEntryCloudOperation>>;
type Created = LegacyCreated | NativeCreated;
type Db = ReturnType<typeof getDatabase>;
// Internal fact in the existing result receipt, not a second journal or protocol.
type PublicationRejection = {
  version: 1;
  code: 'project_output_parent_stale';
  physicalOutcomeDigest: string;
  payloadDigest: string;
  storageWrites: 0;
  publishedArtifacts: 0;
  absentStorageObjectsDigest: string;
};
type CloudBinding = Created['snapshot']['binding'];
type CloudReceipt = Pick<
  Parameters<Created['ledger']['recordReceipt']>[0],
  'scope' | 'operationId' | 'leaseToken' | 'attempt'
>;
function publicationRejectionFact(
  binding: CloudBinding,
  payload: Created['payload'],
  outcome: CloudRunResult,
): PublicationRejection {
  return {
    version: 1,
    code: 'project_output_parent_stale',
    physicalOutcomeDigest: runtimePolicyDigest(outcome),
    payloadDigest: runtimePolicyDigest(payload),
    storageWrites: 0,
    publishedArtifacts: 0,
    absentStorageObjectsDigest: runtimePolicyDigest(
      publicationStorageObjects(binding, payload, outcome),
    ),
  };
}
function canConfirmPublicationRejection(
  payload: Created['payload'],
  outcome: CloudRunResult,
) {
  return (
    !('kind' in payload && !!payload.arguments.background?.projectService) &&
    payload.network === 'none' &&
    outcome.stopped &&
    outcome.exitCode === 0 &&
    outcome.reason === 'completed' &&
    payload.arguments.outputs?.some(
      (output) => 'parentObjectId' in output && !!output.parentObjectId,
    )
  );
}
function savedPublicationRejection(
  rows: Awaited<ReturnType<Created['ledger']['readReceipts']>>,
  binding: CloudBinding,
  payload: Created['payload'],
  outcome: CloudRunResult,
) {
  const resultReceiptId = cloudStableId(
    `${binding.attempt.operationId}:result`,
  );
  const canRejectPublication = canConfirmPublicationRejection(payload, outcome);

  const row = rows.find((r) => r.receipt_id === resultReceiptId);
  const content = row?.payload as
    | {
        attempt?: unknown;
        signal?: {
          type?: unknown;
          result?: {
            status?: unknown;
            effects?: unknown;
            evidence?: { digest?: unknown };
          };
        };
        evidence?: {
          publicationRejection?: unknown;
          errorCode?: unknown;
          reason?: unknown;
          exitCode?: unknown;
          stopped?: unknown;
          artifacts?: unknown;
        };
      }
    | undefined;
  if (!content?.evidence?.publicationRejection) return false;
  const publicationRejection = publicationRejectionFact(
    binding,
    payload,
    outcome,
  );
  if (
    !canRejectPublication ||
    row?.disposition !== 'applied' ||
    runtimePolicyDigest(content.attempt) !==
      runtimePolicyDigest(binding.attempt) ||
    runtimePolicyDigest(content.evidence.publicationRejection) !==
      runtimePolicyDigest(publicationRejection) ||
    content.signal?.type !== 'operation.outcome' ||
    content.signal.result?.status !== 'failed' ||
    content.signal.result.effects !== 'none' ||
    content.signal.result.evidence?.digest !==
      runtimePolicyDigest({ outcome, artifacts: [], publicationRejection }) ||
    content.evidence.errorCode !== publicationRejection.code ||
    content.evidence.reason !== outcome.reason ||
    content.evidence.exitCode !== outcome.exitCode ||
    content.evidence.stopped !== true ||
    !Array.isArray(content.evidence.artifacts) ||
    content.evidence.artifacts.length !== 0
  )
    throw Error('cloud_publication_rejection_unconfirmed');
  return true;
}
// Match the existing publisher's deterministic export identity. StoragePort.exists
// also detects committed orphan bytes from an earlier rolled-back publication.
// This reads only named outputs; it does not delete or republish any bytes.
function publicationStorageObjects(
  binding: CloudBinding,
  payload: Created['payload'],
  outcome: CloudRunResult,
) {
  const scope = binding.task.scope;
  return (payload.arguments.outputs ?? []).map((output) => {
    const artifact = outcome.artifacts.find(
      (item) => item.path === output.path,
    );
    if (!artifact) throw Error('cloud_publication_rejection_unconfirmed');
    const bytes = Buffer.from(artifact.contentBase64, 'base64');
    const id = cloudStableId(
      `${binding.attempt.operationId}:artifact:${output.path}`,
    );
    return StorageObjectSchema.parse({
      id,
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      ownerId: binding.requestedBy.id,
      key: makeObjectKey({
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId!,
        ownerId: binding.requestedBy.id,
        category: 'exports',
        objectId: id,
      }),
      checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
      mediaType:
        output.format === 'png'
          ? 'image/png'
          : output.format === 'json'
            ? 'application/json'
            : output.format === 'csv'
              ? 'text/csv'
              : output.format === 'html'
                ? 'text/html'
                : output.format === 'zip'
                  ? 'application/zip'
                  : output.format === 'txt' &&
                      localFileMediaType(output.fileName) === 'text/markdown'
                    ? 'text/markdown'
                    : 'text/plain',
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
    });
  });
}
async function assertAbsentPublicationStorage(
  storage: StoragePort,
  binding: CloudBinding,
  payload: Created['payload'],
  outcome: CloudRunResult,
) {
  for (const object of publicationStorageObjects(binding, payload, outcome))
    if (await storage.exists(object))
      throw Error('cloud_publication_rejection_unconfirmed');
}
async function assertNoPublishedCloudArtifacts(
  db: Db,
  receipt: CloudReceipt,
  binding: CloudBinding,
  outcome: CloudRunResult,
) {
  const { scope, operationId, leaseToken } = receipt;

  const [journal] = await db<
    {
      outcome: unknown;
      artifacts: unknown;
      published: number;
    }[]
  >`select a.outcome,a.artifacts,
      (select count(*)::int from allrice_workbench_artifacts w
        where w.organization_id=${scope.organizationId} and w.workspace_id=${scope.workspaceId}
          and w.owner_id=${binding.requestedBy.id}
          and w.provenance->>'operationId'=${operationId}) as published
      from allrice_cloud_execution_attempts a
      where a.operation_id=${operationId} and a.lease_token=${leaseToken}`;
  if (
    !journal ||
    runtimePolicyDigest(journal.outcome) !== runtimePolicyDigest(outcome) ||
    !Array.isArray(journal.artifacts) ||
    journal.artifacts.length !== 0 ||
    journal.published !== 0
  )
    throw Error('cloud_publication_rejection_unconfirmed');
}
// Same authoritative tool_calls observation for normal execution and sealed
// rejection recovery. A terminal receipt alone must not strand a reservation.
async function settleCloudToolCall(
  db: Db,
  ledger: Created['ledger'],
  receipt: CloudReceipt,
  binding: CloudBinding,
) {
  const { operationId } = receipt;
  const [meter] = await db<
    {
      accounting_id: string;
      source: RuntimeUsageObservation['source'];
      observation: unknown | null;
      created_at: Date;
    }[]
  >`select r.accounting_id,b.source,r.observation,a.created_at from allrice_runtime_reservations r join allrice_runtime_budgets b on b.root_run_id=r.root_run_id and b.metric=r.metric join allrice_cloud_execution_attempts a on a.operation_id=r.operation_id where r.operation_id=${operationId} and r.metric='tool_calls'`;
  if (meter && !meter.observation) {
    const at = new Date().toISOString();
    await ledger.settleUsage({
      ...receipt,
      observation: {
        contractVersion: 1,
        observationId: cloudStableId(`${operationId}:usage`),
        accountingId: meter.accounting_id,
        task: binding.task,
        source: meter.source,
        accountingBoundary: { kind: 'operation', attempt: binding.attempt },
        aggregation: 'self_only',
        metric: 'tool_calls',
        unit: 'calls',
        currency: null,
        mode: 'cumulative',
        quality: 'measured',
        amount: 1,
        state: 'settled',
        window: {
          id: cloudStableId(`${operationId}:usage-window`),
          startedAt: meter.created_at.toISOString(),
          endedAt: at,
        },
        observedAt: at,
      },
    });
  }
}

async function currentWorker(created: Created, db: Db) {
  if ('source' in created) {
    const { binding } = created.snapshot;
    const [current] =
      await db`select i.operation_id from allrice_cloud_execution_inputs i
      join allrice_runtime_operations op on op.id=i.operation_id and op.run_id=i.run_id
        and op.organization_id=i.organization_id and op.workspace_id=i.workspace_id
      where i.operation_id=${binding.attempt.operationId} and i.run_id=${binding.task.runId}
        and i.organization_id=${created.principal.organizationId}
        and i.workspace_id=${created.principal.workspaceId} and i.owner_id=${created.principal.actor.id}
        and i.worker_id=${created.workerId} and i.a5_call_id=${binding.policy.snapshotId}
        and i.binding=${db.json(binding)} and op.snapshot->>'cancelRequestId' is null
        and op.snapshot->>'status' in ('ready','waiting_user','running','dispatched')`;
    return Boolean(current);
  }
  const c = created.context;
  const [row] =
    await db`select id from allrice_jobs where id=${c.jobId} and run_id=${c.runId} and organization_id=${c.organizationId} and workspace_id=${c.workspaceId} and owner_id=${c.policySnapshot.subjectId} and worker_id=${c.worker.id} and lease_token::text=${created.jobLeaseToken} and (${created.jobAttempt ?? null}::integer is null or attempt=${created.jobAttempt ?? null}::integer) and status='running' and lease_expires_at>clock_timestamp() and timeout_at>clock_timestamp() and cancel_requested_at is null`;
  return !!row;
}

/** No agent loop. One exact cloud operation, with persisted authority/recovery.
 * Re-entry may collect existing stopped work but never replay a started script. */
type CloudCommandOptions = {
  storage: StoragePort;
  signal?: AbortSignal;
  backend?: CloudRunnerBackend;
  database?: Db;
  onServiceReady?: () => Promise<void>;
};

export async function runCloudCommandOperation(
  created: Created,
  options: CloudCommandOptions,
) {
  if (!('source' in created))
    return executeLeasedCloudOperation(created, options);
  const database = options.database ?? getDatabase();
  const id = created.snapshot.binding.attempt.operationId;
  // The same mutex as cold recovery. A second HTTP/Host delivery must not
  // inspect or stop an operation whose first dispatcher still owns it.
  // The owner can outlive the model call while a preview is open. Keep its
  // session lock off the pool used to approve, renew and settle operations.
  const ownerDatabase = createDedicatedDatabase(database);
  let locked = false;
  let connection: Awaited<ReturnType<typeof ownerDatabase.reserve>> | undefined;
  try {
    connection = await ownerDatabase.reserve();
    const [lock] = await connection<{ locked: boolean }[]>`
      select pg_try_advisory_lock(15,hashtext(${id})) as locked`;
    locked = lock?.locked === true;
    if (!locked) throw Error('CLOUD_OPERATION_BUSY');
    const revoked = new AbortController();
    const lifetime = options.signal
      ? AbortSignal.any([options.signal, revoked.signal])
      : revoked.signal;
    lifetime.throwIfAborted();
    const pending = new Set<Promise<void>>();
    const stop = () => revoked.abort(Error('CLOUD_EXECUTION_REVOKED'));
    const { binding } = created.snapshot;
    const admit = createRuntimePolicyAdmission(created.ledger.policyOptions);
    const recheck = inFlightHeartbeat(async () => {
      await database.begin(async (transaction) => {
        const [current] = await transaction<{ canceled: boolean }[]>`
          select snapshot->>'cancelRequestId' is not null
            or snapshot->>'status'='canceled' as canceled
          from allrice_runtime_operations
          where id=${id} and organization_id=${binding.task.scope.organizationId}
            and workspace_id=${binding.task.scope.workspaceId}
            and run_id=${binding.task.runId} and snapshot->'binding'=${transaction.json(binding)}`;
        if (!current || current.canceled) {
          stop();
          return;
        }
        if (
          'kind' in created.payload &&
          created.payload.arguments.background?.projectService
        ) {
          const [service] =
            await transaction`select operation_id from allrice_cloud_execution_attempts
            where operation_id=${id} and service_ready and cleanup_confirmed_at is null`;
          if (service) {
            await currentProjectService(transaction, id);
            return;
          }
        }
        await admit({ transaction, binding, phase: 'replay', now: new Date() });
      });
    });
    const subscription = await subscribeDEntryScopedChanges(
      created.watchIdentity,
      created.loginId,
      lifetime,
      () => {
        const check = recheck().catch(stop);
        pending.add(check);
        void check.finally(() => pending.delete(check));
      },
      stop,
      created.watchIdentity.threadId,
      true,
    );
    let result: Awaited<ReturnType<typeof executeLeasedCloudOperation>>;
    try {
      result = await executeLeasedCloudOperation(created, {
        ...options,
        signal: lifetime,
      });
    } finally {
      subscription.close();
      await Promise.all(pending);
    }
    if (lifetime.aborted) {
      if (result.status === 'succeeded') lifetime.throwIfAborted();
      return {
        ...result,
        artifacts: [],
        output: '',
        ...('resolution' in result && { resolution: undefined }),
        ...('projectPreparation' in result && {
          projectPreparation: undefined,
        }),
      };
    }
    return result;
  } finally {
    try {
      if (locked && connection)
        await connection`select pg_advisory_unlock(15,hashtext(${id}))`;
    } finally {
      connection?.release();
      await ownerDatabase.end({ timeout: 2 });
    }
  }
}

async function executeLeasedCloudOperation(
  created: Created,
  options: CloudCommandOptions,
) {
  const db = options.database ?? getDatabase(),
    backend = options.backend ?? new CloudRunnerBackend(),
    { ledger, payload } = created;
  const legacy = 'context' in created ? created : null;
  const native = 'source' in created ? created : null;
  const { binding } = created.snapshot,
    scope = binding.task.scope,
    operationId = binding.attempt.operationId,
    attemptId = binding.attempt.attemptId;
  const [prior] = await db<
    {
      lease_token: string;
      container_id: string | null;
      outcome: CloudRunResult | null;
      cleanup_confirmed_at: Date | null;
    }[]
  >`select lease_token,container_id,outcome,cleanup_confirmed_at from allrice_cloud_execution_attempts where operation_id=${operationId}`;
  if (
    native &&
    prior?.cleanup_confirmed_at &&
    prior.outcome?.reason === 'completed'
  ) {
    const { outcome } = prior;
    const snapshot = await ledger.readOperation(scope, operationId);
    if (snapshot.status === 'succeeded') {
      const artifacts = await publishCloudOperationArtifacts(
        {
          operationLease: { binding, leaseToken: prior.lease_token },
          readSettled: true,
          binding,
          payload,
          signal: options.signal,
          artifacts: outcome.artifacts,
        },
        options.storage,
        db,
      );
      options.signal?.throwIfAborted();
      return {
        operationId,
        status: snapshot.status,
        artifacts: artifacts.map(({ object, fileName, versionId }) => ({
          objectId: object.id,
          checksum: object.checksum,
          fileName,
          versionId,
        })),
        output: outcome.output,
        exitCode: outcome.exitCode,
        reason: outcome.reason,
        stopped: outcome.stopped,
        cleanupConfirmed: true,
      };
    }
  }
  let leaseToken = prior?.lease_token;
  const service =
    'kind' in payload && !!payload.arguments.background?.projectService;
  const cancel = () =>
    service && (!native || leaseToken)
      ? projectServiceUserAction(
          {
            organizationId: scope.organizationId,
            workspaceId: scope.workspaceId,
            actor: binding.requestedBy,
          },
          operationId,
          { action: 'stop' },
          db,
          undefined,
          cloudServiceStopCause(options.signal?.reason),
        )
      : binding.policy.source === 'd-entry-a5'
        ? ledger.cancelDEntryOperation(scope, operationId, randomUUID())
        : ledger.cancelRoot(scope, binding.task.rootRunId, randomUUID());
  if (!leaseToken) {
    if (native && created.snapshot.status === 'waiting_user') {
      await requestRuntimeActionApproval(
        ledger.policyOptions,
        binding,
        undefined,
        db,
      );
    }
    while (
      await taskDeadlineOpen(db, binding.task.rootRunId, created.deadlineAt)
    ) {
      if (options.signal?.aborted || !(await currentWorker(created, db))) {
        if (options.signal?.aborted || native) await cancel();
        return {
          operationId,
          status: options.signal?.aborted ? 'cancel_requested' : 'blocked',
          artifacts: [],
          output: '',
        };
      }
      try {
        const lease = await ledger.dispatch({
          scope,
          operationId,
          leaseOwner: native?.workerId ?? legacy!.context.worker.id,
          leaseMs: 15_000,
        });
        leaseToken = lease.leaseToken;
        break;
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (
          ![
            'approval_invalid_or_stale',
            'approval_required',
            'cloud_capacity_unavailable',
          ].includes(code)
        )
          throw error;
        const [approval] = await db<
          { status: string; expired: boolean; revoked: boolean }[]
        >`select status,runtime_expires_at<=clock_timestamp() as expired,runtime_revoked_at is not null as revoked from allrice_approval_requests where resource_id=${operationId} and resource_type='runtime_operation'`;
        if (
          approval &&
          (approval.status === 'rejected' ||
            approval.expired ||
            approval.revoked)
        ) {
          if (native) await cancel();
          return {
            operationId,
            status: 'blocked',
            artifacts: [],
            output: '',
          };
        }
        await delay(200);
      }
    }
  }
  if (!leaseToken) {
    await cancel();
    return {
      operationId,
      status: 'cancel_requested',
      artifacts: [],
      output: '',
    };
  }
  const receipt = { scope, operationId, leaseToken, attempt: binding.attempt };
  let firstServiceStopReason: CloudRunResult['serviceStopReason'];
  const uncertain = async (code?: string) => {
    const receiptId = cloudStableId(`${operationId}:unknown`);
    if (
      (await ledger.readReceipts(scope, operationId)).some(
        (r) => r.receipt_id === receiptId,
      )
    )
      return;
    await ledger.recordReceipt({
      ...receipt,
      receiptId,
      signal: { type: 'operation.uncertain', reason: 'receipt_missing' },
      ...(code || firstServiceStopReason
        ? {
            evidence: {
              ...(code ? { code } : {}),
              ...(firstServiceStopReason
                ? { serviceStopReason: firstServiceStopReason }
                : {}),
            },
          }
        : {}),
    });
  };
  const heartbeat = inFlightHeartbeat(() =>
    ledger.exchangeCloudProjectService({
      ...receipt,
      events: [],
      sourceReceipts: [],
    }),
  );
  const serviceExchange = (
    events: RuntimeLocalServiceEvent[] = [],
    sourceReceipts: { updateId: string; sourceDigest: string }[] = [],
  ) =>
    events.length || sourceReceipts.length
      ? ledger.exchangeCloudProjectService({
          ...receipt,
          events,
          sourceReceipts,
        })
      : heartbeat();
  const maintainLease = inFlightHeartbeat(async () => {
    if (
      options.signal?.aborted ||
      (!service && !(await currentWorker(created, db)))
    ) {
      if (options.signal?.aborted) await cancel();
      return false;
    }
    try {
      if (legacy && !('kind' in payload))
        await resolvePlatformRepositoryExecutionProof(
          legacy.context,
          payload,
          db,
        );
      if (service) return !(await serviceExchange()).stopRequested;
      await ledger.heartbeat({ ...receipt, leaseMs: 15_000 });
      return true;
    } catch {
      return false;
    }
  });
  let outcome = prior?.outcome;
  if (!outcome) {
    const started = await ledger
      .startOperation({
        ...receipt,
        receiptId: cloudStableId(`${operationId}:start`),
      })
      .catch(() => null);
    if (!started?.mayExecute) {
      // Even without a recorded container ID the deterministic attempt name can
      // resolve create-ACK loss. Missing container is unknown, never permission to rerun.
      const container = await backend.inspect(attemptId);
      if (container?.State.Running) await backend.stop(attemptId);
      if (container)
        outcome = await backend.collect(
          attemptId,
          payload,
          Date.now(),
          container.State.Running ? 'unknown' : 'completed',
        );
      else {
        await uncertain();
        // Absence after uncertain create is not physical cleanup. Recovery must
        // still inspect this attempt and reclaim its separately named project work volume.
        return { operationId, status: 'unknown', artifacts: [], output: '' };
      }
    } else {
      let backendEntered = false;
      try {
        const repositoryExecution =
          !legacy || 'kind' in payload
            ? undefined
            : await resolvePlatformRepositoryExecutionProof(
                legacy.context,
                payload,
                db,
              );
        const files = native
          ? await loadDEntryCloudCommandInputs(
              {
                binding,
                leaseToken,
                principal: native.principal,
                payload: native.payload,
              },
              options.storage,
              db,
            )
          : 'kind' in payload
            ? []
            : await loadCloudCommandInputs(
                legacy!.context,
                payload,
                options.storage,
                db,
              );
        const observer = native
          ? dEntryOperationResourceObserver(
              {
                binding,
                leaseToken,
                workerId: native.workerId,
                callId: native.callId,
              },
              db,
            )
          : executionResourceObserver(
              {
                context: legacy!.context,
                leaseToken: legacy!.jobLeaseToken,
                attemptId,
                callId: created.callId,
                operationId,
              },
              db,
            );
        options.signal?.throwIfAborted();
        backendEntered = true;
        outcome = await backend.execute(payload, files, {
          attemptId,
          ...(payload.executionBudget
            ? {
                sandboxExecution: {
                  spec: payload.executionBudget,
                  exchange: (renewal?: SandboxExecutionRenewal) =>
                    ledger.exchangeSandboxExecutionBudget({
                      ...receipt,
                      ...(renewal ? { renewal } : {}),
                    }),
                },
              }
            : {}),
          ...(payload.network !== 'none'
            ? {
                networkLease: SandboxNetworkLeaseSchema.parse({
                  version: 1,
                  organizationId: scope.organizationId,
                  workspaceId: scope.workspaceId,
                  ownerId: binding.requestedBy.id,
                  runId: binding.task.runId,
                  operationId,
                  attemptId,
                  target: {
                    kind: 'cloud',
                    targetId: binding.execution.targetId,
                  },
                  grantId: binding.execution.grantId,
                  grantVersion: binding.execution.grantVersion,
                  policyDigest: binding.command!.networkPolicyDigest,
                  network: payload.network,
                  expiresAt: new Date(
                    Math.min(
                      Date.parse(created.deadlineAt),
                      Date.now() + 3_600_000,
                    ),
                  ).toISOString(),
                  maximumConnections: 16,
                  maximumBytes: 64 * 1024 * 1024,
                }),
              }
            : {}),
          ...(repositoryExecution ? { repositoryExecution } : {}),
          deadlineAt:
            native || 'kind' in payload
              ? created.deadlineAt
              : new Date(Date.now() + 3_600_000).toISOString(),
          ...('kind' in payload
            ? {
                projectScope: {
                  organizationId: scope.organizationId,
                  workspaceId: scope.workspaceId!,
                  ownerId: binding.requestedBy.id,
                },
              }
            : {}),
          ...(service
            ? {
                projectService: {
                  id: operationId,
                  onStopCause: (cause) => {
                    firstServiceStopReason ??= cause;
                  },
                  hardDeadlineAt: (await serviceExchange()).hardDeadlineAt,
                  exchange: () => serviceExchange(),
                  onEvent: async (event: RuntimeLocalServiceEvent) => {
                    const response = await serviceExchange([event]);
                    if (event.type === 'ready' && !response.stopRequested)
                      await options.onServiceReady?.();
                  },
                  onSourceApplied: async (receipt: {
                    updateId: string;
                    sourceDigest: string;
                  }) => {
                    await serviceExchange([], [receipt]);
                  },
                },
              }
            : {}),
          isTurn: observer.isTurn,
          observe: service
            ? (event) => observer.observe(event).catch(() => undefined)
            : observer.observe,
          ...(options.signal ? { signal: options.signal } : {}),
          maintainLease,
          onCreated: async (id) => {
            await db`update allrice_cloud_execution_attempts set container_id=${id} where operation_id=${operationId} and lease_token=${leaseToken} and container_id is null`;
          },
        });
      } catch (error) {
        if (native && !backendEntered) {
          outcome = {
            stopped: true,
            reason: 'failed',
            containerId: '',
            exitCode: null,
            output: '',
            elapsedMs: 0,
            imageDigest: payload.imageDigest,
            errorCode: 'CLOUD_EXECUTION_NOT_DISPATCHED',
            artifacts: [],
          };
        } else if (
          'kind' in payload &&
          error instanceof CloudProjectPreparationError
        ) {
          // Trusted preparation returned before any create request. This is a failed operation, not start-ACK uncertainty.
          outcome = {
            containerId: '',
            exitCode: null,
            stopped: true,
            reason: [
              'SANDBOX_EXECUTION_DEADLINE',
              'SANDBOX_EXECUTION_LIMIT',
            ].includes(error.message)
              ? 'deadline'
              : 'failed',
            output: '',
            artifacts: [],
            elapsedMs: error.preparation?.elapsedMs ?? 0,
            ...(error.preparation?.executionBudget
              ? { executionBudget: error.preparation.executionBudget }
              : {}),
            imageDigest: payload.imageDigest,
            errorCode: error.message.slice(0, 128),
            ...(payload.network !== 'none'
              ? {
                  network: {
                    sentBytes: 0,
                    receivedBytes: 0,
                    openedConnections: 0,
                  },
                }
              : {}),
          } satisfies CloudProjectRunResult;
        }
        if (!native || !outcome) {
          const container = await backend.inspect(attemptId).catch(() => null);
          if (container) {
            await backend.stop(attemptId).catch(() => false);
            outcome = await backend
              .collect(attemptId, payload, Date.now(), 'unknown')
              .catch(() => null);
          }
        }
        if (!outcome) {
          await uncertain(
            error instanceof Error ? error.message : 'cloud_execution_failed',
          );
          return { operationId, status: 'unknown', artifacts: [], output: '' };
        }
      }
    }
    if (
      !('kind' in payload) &&
      payload.origin?.toolName === 'workspace.project' &&
      outcome.reason === 'completed' &&
      outcome.resolution?.status === 'resolved'
    ) {
      try {
        readResolvedProject(
          payload.origin.request,
          Buffer.from(JSON.stringify(outcome.resolution)),
        );
      } catch (error) {
        // Preserve the physical zero exit and original receipt. A lock rejected
        // by our independent installer validator is still a failed operation.
        outcome = {
          ...outcome,
          reason: 'failed',
          errorCode:
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'PROJECT_RESOLUTION_LIMIT'
              ? 'PROJECT_RESOLUTION_LIMIT'
              : 'PROJECT_RESOLUTION_LOCK_UNSUPPORTED',
        };
      }
    }
    if (firstServiceStopReason)
      outcome = { ...outcome, serviceStopReason: firstServiceStopReason };
    await db`update allrice_cloud_execution_attempts set outcome=${db.json(outcome)} where operation_id=${operationId} and outcome is null`;
  }
  if (native && outcome.containerId !== '') {
    const [journal] = await db`
      select operation_id from allrice_cloud_execution_attempts
      where operation_id=${operationId} and lease_token=${leaseToken}
        and container_id=${outcome.containerId} and outcome=${db.json(outcome)}`;
    if (
      !outcome.stopped ||
      outcome.imageDigest !== payload.imageDigest ||
      !journal
    ) {
      await uncertain('CLOUD_ATTEMPT_STOP_UNCONFIRMED');
      return { operationId, status: 'unknown', artifacts: [], output: '' };
    }
  }
  const resultReceiptId = cloudStableId(`${operationId}:result`);
  let existing = await ledger.readReceipts(scope, operationId);
  const rejectionFact = () =>
    publicationRejectionFact(binding, payload, outcome);
  const canRejectPublication = canConfirmPublicationRejection(payload, outcome);
  const savedRejection = (rows: typeof existing) =>
    savedPublicationRejection(rows, binding, payload, outcome);
  const assertNoPublishedArtifacts = () =>
    assertNoPublishedCloudArtifacts(db, receipt, binding, outcome);
  let publicationRejected = savedRejection(existing);
  let storageWrites = 0;
  const publishingStorage: StoragePort = {
    get: options.storage.get.bind(options.storage),
    exists: options.storage.exists.bind(options.storage),
    put: async (...args) => {
      storageWrites++;
      return options.storage.put(...args);
    },
    delete: async (...args) => {
      storageWrites++;
      return options.storage.delete(...args);
    },
  };
  let artifacts: Awaited<ReturnType<typeof publishCloudOperationArtifacts>> =
    [];
  let canceledBeforePublication = false;
  if (publicationRejected) await assertNoPublishedArtifacts();
  else if (
    outcome.reason === 'completed' &&
    !(!('kind' in payload) && payload.origin?.toolName === 'workspace.project')
  ) {
    try {
      artifacts = await publishCloudOperationArtifacts(
        {
          ...(native
            ? { operationLease: { binding, leaseToken } }
            : { context: legacy!.context }),
          binding,
          payload,
          ...(native ? { signal: options.signal } : {}),
          artifacts: outcome.artifacts,
        },
        publishingStorage,
        db,
      );
    } catch (error) {
      if (native && storageWrites === 0) {
        const live = await ledger.readOperation(scope, operationId);
        if (options.signal?.aborted || live.cancelRequestId) {
          await assertNoPublishedArtifacts();
          await assertAbsentPublicationStorage(
            options.storage,
            binding,
            payload,
            outcome,
          );
          if (!live.cancelRequestId) await cancel();
          canceledBeforePublication = true;
        }
      }
      // Only a branded permanent latest-parent rejection before every storage
      // write can prove no publication effects. SQL/ACK/storage uncertainty,
      // partial bytes, pre-existing export keys, and cached artifacts retain recovery data.
      if (!canceledBeforePublication) {
        if (
          !canRejectPublication ||
          storageWrites !== 0 ||
          !(error instanceof ProjectWorkspaceError) ||
          error.code !== 'output_parent_stale'
        )
          throw error;
        await assertNoPublishedArtifacts();
        await assertAbsentPublicationStorage(
          options.storage,
          binding,
          payload,
          outcome,
        );
        publicationRejected = true;
      }
    }
  }
  // Physical outcome (including base64 bytes) remains untouched in the journal.
  // Unknown publication errors still escape before receipts/settlement/cleanup.
  const evidence = {
    id: cloudStableId(`${operationId}:evidence`),
    recordedAt: new Date().toISOString(),
    digest: runtimePolicyDigest({
      outcome,
      artifacts,
      ...(publicationRejected ? { publicationRejection: rejectionFact() } : {}),
    }),
  };
  const summary = {
    backend: 'cloud-gvisor-v1',
    workCopy: 'cloud_copy',
    exitCode: outcome.exitCode,
    reason: outcome.reason,
    ...(outcome.serviceStopReason
      ? { serviceStopReason: outcome.serviceStopReason }
      : {}),
    stopped: outcome.stopped,
    output: canceledBeforePublication ? '' : outcome.output,
    ...(publicationRejected
      ? {
          errorCode: rejectionFact().code,
          publicationRejection: rejectionFact(),
        }
      : outcome.errorCode
        ? { errorCode: outcome.errorCode }
        : {}),
    ...(outcome.network ? { network: outcome.network } : {}),
    ...(outcome.executionBudget
      ? { executionBudget: outcome.executionBudget }
      : {}),
    ...(outcome.resolution
      ? {
          resolution: projectResolutionReceiptSummary(outcome.resolution),
        }
      : {}),
    ...('kind' in payload
      ? {
          imageDigest: outcome.imageDigest,
          ...(outcome.projectPreparation
            ? { projectPreparation: outcome.projectPreparation }
            : {}),
        }
      : {}),
    artifacts: artifacts.map((a) => ({
      objectId: a.object.id,
      versionId: a.versionId,
      fileName: a.fileName,
      checksum: a.object.checksum,
    })),
  };
  // A finite command's deadline is a failed execution with a confirmed stop,
  // not a cancellation request. This applies to Python/Node as well as project
  // checks; the ledger correctly rejects a synthetic cancellation receipt.
  const stopped =
    canceledBeforePublication ||
    outcome.reason === 'canceled' ||
    (service && outcome.reason === 'deadline');
  const externalOutcomeUnknown = unconfirmedCloudNetworkOutcome(
    payload,
    outcome,
  );
  const signal = externalOutcomeUnknown
    ? {
        type: 'operation.uncertain' as const,
        reason: 'receipt_missing' as const,
      }
    : stopped
      ? {
          type: 'operation.stopped' as const,
          evidence,
          effects: 'none' as const,
        }
      : outcome.reason === 'unknown'
        ? {
            type: 'operation.uncertain' as const,
            reason: 'receipt_missing' as const,
          }
        : {
            type: 'operation.outcome' as const,
            result: {
              status:
                outcome.reason === 'completed' && !publicationRejected
                  ? ('succeeded' as const)
                  : ('failed' as const),
              effects: artifacts.length
                ? ('applied' as const)
                : ('none' as const),
              evidence,
            },
          };
  // Stable replay uses the original receipt body/time, not a fresh timestamp.
  existing = await ledger.readReceipts(scope, operationId);
  if (
    publicationRejected &&
    existing.some((r) => r.receipt_id === resultReceiptId)
  ) {
    if (!savedRejection(existing))
      throw Error('cloud_publication_rejection_unconfirmed');
  } else if (!existing.some((r) => r.receipt_id === resultReceiptId)) {
    try {
      const recorded = await ledger.recordReceipt({
        ...receipt,
        receiptId: resultReceiptId,
        signal,
        evidence: summary,
      });
      if (
        publicationRejected &&
        (!['applied', 'duplicate'].includes(recorded.disposition) ||
          recorded.snapshot.status !== 'failed')
      )
        throw Error('cloud_publication_rejection_unconfirmed');
    } catch (error) {
      // Only a confirmed matching concurrent receipt is a duplicate. A lost DB
      // acknowledgement is rethrown; re-entry will read the original receipt.
      if (
        !publicationRejected ||
        !(error instanceof RuntimeLedgerError) ||
        error.code !== 'receipt_conflict'
      )
        throw error;
      if (!savedRejection(await ledger.readReceipts(scope, operationId)))
        throw error;
    }
  }
  // Only settle an actually measured meter. Unknown work keeps reservations;
  // bytes/time/cost lacking an authoritative measurement are not invented zeros.
  if (outcome.reason !== 'unknown' && !externalOutcomeUnknown)
    await settleCloudToolCall(db, ledger, receipt, binding);
  if (!publicationRejected || !prior?.cleanup_confirmed_at) {
    await backend.cleanup(attemptId, payload);
    await db`update allrice_cloud_execution_attempts set cleanup_confirmed_at=clock_timestamp() where operation_id=${operationId} and cleanup_confirmed_at is null`;
  }
  const snapshot = await ledger.readOperation(scope, operationId);
  if (native && snapshot.status === 'succeeded') {
    await publishCloudOperationArtifacts(
      {
        operationLease: { binding, leaseToken },
        readSettled: true,
        binding,
        payload,
        signal: options.signal,
        artifacts: outcome.artifacts,
      },
      options.storage,
      db,
    );
    options.signal?.throwIfAborted();
  }
  return {
    operationId,
    status: snapshot.status,
    artifacts: summary.artifacts,
    output: canceledBeforePublication ? '' : outcome.output,
    exitCode: outcome.exitCode,
    reason: canceledBeforePublication
      ? 'canceled'
      : publicationRejected
        ? 'failed'
        : outcome.reason,
    stopped: outcome.stopped,
    cleanupConfirmed: true,
    ...(outcome.resolution ? { resolution: outcome.resolution } : {}),
    ...(publicationRejected
      ? { errorCode: rejectionFact().code }
      : outcome.errorCode
        ? { errorCode: outcome.errorCode }
        : {}),
    ...(externalOutcomeUnknown ? { externalOutcomeUnknown: true } : {}),
    ...(outcome.network ? { network: outcome.network } : {}),
    ...(outcome.executionBudget
      ? { executionBudget: outcome.executionBudget }
      : {}),
    ...('kind' in payload
      ? {
          project: payload.arguments.projectSource.project,
          projectPreparation: outcome.projectPreparation,
          executionLocation: 'cloud' as const,
          imageDigest: outcome.imageDigest,
          errorCode: publicationRejected
            ? rejectionFact().code
            : outcome.errorCode,
          workCopy: 'cloud_copy' as const,
        }
      : {}),
  };
}

const activeCloudProjectServices = new Map<
  string,
  {
    ready: Promise<ProjectServiceView>;
    task: Promise<unknown>;
    abort: AbortController;
  }
>();

/** Preserve the exact executor receipt when startup ends before readiness.
 * An admission timeout or a rejected/unfinished task never gets this receipt. */
export class CloudProjectServiceStartError extends Error {
  readonly runId: string;
  readonly callId: string;
  readonly operationId: string;
  constructor(
    created: Created,
    readonly result: Awaited<ReturnType<typeof runCloudCommandOperation>>,
  ) {
    super('CLOUD_SERVICE_NOT_READY');
    this.runId = created.snapshot.binding.task.runId;
    this.callId = created.callId;
    this.operationId = created.snapshot.binding.attempt.operationId;
  }
}
export async function startCloudProjectService(
  created: Created,
  options: {
    storage: StoragePort;
    backend?: CloudRunnerBackend;
    database?: Db;
    signal?: AbortSignal;
  },
) {
  const id = created.snapshot.binding.attempt.operationId,
    prior = activeCloudProjectServices.get(id);
  if (prior) return prior.ready;
  const db = options.database ?? getDatabase(),
    abort = new AbortController();
  let resolveReady!: (view: ProjectServiceView) => void,
    rejectReady!: (error: Error) => void,
    ready = false;
  const result = new Promise<ProjectServiceView>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const abortAdmission = () => abort.abort();
  options.signal?.addEventListener('abort', abortAdmission, { once: true });
  const timeout = setTimeout(
    () => {
      if (!ready) {
        rejectReady(Error('CLOUD_SERVICE_ADMISSION_TIMEOUT'));
        abort.abort();
      }
    },
    cloudServiceAdmissionTimeout(created.payload, created.deadlineAt),
  );
  const run = () => {
    if (options.signal?.aborted) abort.abort();
    return runCloudCommandOperation(created, {
      ...options,
      signal: abort.signal,
      onServiceReady: async () => {
        const scope = created.snapshot.binding.task.scope;
        const view = await readProjectService(
          {
            organizationId: scope.organizationId,
            workspaceId: scope.workspaceId,
            actor: created.snapshot.binding.requestedBy,
          },
          id,
          db,
        );
        if (view.state !== 'ready' || view.stopRequested)
          throw Error('CLOUD_SERVICE_NOT_READY');
        ready = true;
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', abortAdmission);
        resolveReady(view);
      },
    });
  };
  const task =
    'source' in created
      ? run()
      : (async () => {
          const connection = await db.reserve();
          let locked = false;
          try {
            const [owner] = await connection<
              { locked: boolean }[]
            >`select pg_try_advisory_lock(15,hashtext(${id})) as locked`;
            if (!owner?.locked) throw Error('CLOUD_SERVICE_RECONCILE_REQUIRED');
            locked = true;
            return await run();
          } finally {
            if (locked)
              await connection`select pg_advisory_unlock(15,hashtext(${id}))`;
            connection.release();
          }
        })();
  activeCloudProjectServices.set(id, { ready: result, task, abort });
  void task
    .then(
      (outcome) => {
        if (!ready)
          rejectReady(new CloudProjectServiceStartError(created, outcome));
      },
      (error) => {
        if (!ready)
          rejectReady(
            error instanceof Error ? error : Error('CLOUD_SERVICE_FAILED'),
          );
        console.error(
          JSON.stringify({
            event: 'cloud_project_service_failed',
            operationId: id,
            code: error instanceof Error ? error.message : 'unknown',
          }),
        );
      },
    )
    .finally(() => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abortAdmission);
      activeCloudProjectServices.delete(id);
    });
  return result;
}
export async function stopCloudProjectServices() {
  for (const service of activeCloudProjectServices.values())
    service.abort.abort(new Error('CLOUD_SERVICE_WORKER_SHUTDOWN'));
  await Promise.allSettled(
    [...activeCloudProjectServices.values()].map((service) => service.task),
  );
}

type InterruptedCloudAttempt = {
  operation_id: string;
  lease_token: string;
  container_id: string | null;
  snapshot: unknown;
  payload: unknown;
  outcome: CloudRunResult | null;
  source_matches: boolean | null;
};

function interruptedCloudAttempts(db: Db) {
  return db`select a.operation_id,a.lease_token,a.container_id,o.snapshot,i.payload,a.outcome,
      (i.a5_call_id is null and o.snapshot#>>'{binding,policy,source}' is null
        or i.a5_call_id is not null
          and o.snapshot#>>'{binding,policy,source}'='d-entry-a5'
          and o.snapshot#>>'{binding,policy,snapshotId}'=i.a5_call_id::text
          and o.organization_id=i.organization_id and o.workspace_id=i.workspace_id
          and o.run_id=i.run_id and o.lease_token_hash=encode(sha256(convert_to(a.lease_token,'UTF8')),'hex'))
      as source_matches
    from allrice_cloud_execution_attempts a
    join allrice_runtime_operations o on o.id=a.operation_id
    join allrice_cloud_execution_inputs i on i.operation_id=o.id
    join allrice_runtime_roots r on r.root_run_id=o.root_run_id
    where a.cleanup_confirmed_at is null and (
      exists(select 1 from allrice_project_services ps where ps.id=o.id and ps.backend='cloud'
        and (ps.stop_requested or ps.expires_at<=clock_timestamp()
          or ps.heartbeat_at<clock_timestamp()-interval '5 seconds'
          or o.lease_expires_at<=clock_timestamp()))
      or r.cancel_request_id is not null or (
        r.deadline_at<=clock_timestamp() and (
          i.a5_call_id is null or not exists(
            select 1 from allrice_project_services active
            where active.id=o.id and active.backend='cloud' and not active.stop_requested
              and active.expires_at>clock_timestamp() and active.hard_deadline_at>clock_timestamp()
              and active.heartbeat_at>clock_timestamp()-interval '5 seconds'
          )
        )
      )
      or case when i.a5_call_id is not null then
        not coalesce(
          o.snapshot#>>'{binding,policy,source}'='d-entry-a5'
          and o.snapshot#>>'{binding,policy,snapshotId}'=i.a5_call_id::text
          and o.lease_expires_at>clock_timestamp()
          and o.snapshot->>'status' in ('dispatched','running')
          and o.snapshot->>'cancelRequestId' is null,
          false
        )
      else
        not exists(select 1 from allrice_jobs j
          where j.id=i.job_id and j.run_id=o.run_id and j.worker_id=i.worker_id
            and j.lease_token=i.job_lease_token and j.status='running'
            and j.lease_expires_at>clock_timestamp() and j.cancel_requested_at is null)
      end
    )`;
}

/** Cold recovery never launches a script or expands authority. Stopped bytes
 * remain in the private journal if the originating Run lost authorization;
 * they are not misrepresented as an approved/downloadable success. */
export async function recoverCloudCommandOperations(
  options: { database?: Db; backend?: CloudRunnerBackend } = {},
) {
  const db = options.database ?? getDatabase(),
    backend = options.backend ?? new CloudRunnerBackend();
  const rows = await db<InterruptedCloudAttempt[]>`
    ${interruptedCloudAttempts(db)} order by a.created_at limit 20`;
  let recovered = 0,
    failed = 0;
  for (const row of rows) {
    if (activeCloudProjectServices.has(row.operation_id)) continue;
    const connection = await db.reserve();
    let unavailableSource: InterruptedCloudAttempt | undefined;
    try {
      const [lock] = await connection<
        { locked: boolean }[]
      >`select pg_try_advisory_lock(15,hashtext(${row.operation_id})) as locked`;
      if (!lock?.locked) continue;
      const [current] = await connection<InterruptedCloudAttempt[]>`
        select * from (${interruptedCloudAttempts(db)}) orphan
        where operation_id=${row.operation_id}`;
      if (!current) continue;
      if (current.source_matches !== true)
        throw Error('CLOUD_ATTEMPT_SOURCE_MISMATCH');
      const { binding } = RuntimeOperationSnapshotSchema.parse(
          current.snapshot,
        ),
        payload = CloudExecutionPayloadSchema.parse(current.payload),
        attemptId = binding.attempt.attemptId;
      const ledger = createCloudOperationLedger(
        {
          actor: binding.requestedBy,
          organizationId: binding.task.scope.organizationId,
          workspaceId: binding.task.scope.workspaceId,
          requestId: randomUUID(),
        },
        db,
      );
      if (binding.policy.source === 'd-entry-a5') {
        if (
          !(await ledger.fenceDEntryCloudRecovery({
            scope: binding.task.scope,
            operationId: row.operation_id,
            leaseToken: current.lease_token,
            attempt: binding.attempt,
          }))
        )
          continue;
      } else {
        unavailableSource = current;
      }
      const container = await backend.inspect(attemptId);
      if (container?.State.Running && !(await backend.stop(attemptId)))
        continue;
      const outcome =
        current.outcome ??
        (container
          ? await backend.collect(attemptId, payload, Date.now(), 'unknown')
          : null);
      if (outcome)
        await db`update allrice_cloud_execution_attempts set outcome=coalesce(outcome,${db.json(outcome)}) where operation_id=${row.operation_id}`;
      const snapshot = await ledger.readOperation(
        binding.task.scope,
        row.operation_id,
      );
      if (
        !['succeeded', 'failed', 'canceled', 'partial', 'unknown'].includes(
          snapshot.status,
        )
      )
        await ledger.recordReceipt({
          scope: binding.task.scope,
          operationId: row.operation_id,
          leaseToken: current.lease_token,
          attempt: binding.attempt,
          receiptId: cloudStableId(`${row.operation_id}:cold-unknown`),
          signal: { type: 'operation.uncertain', reason: 'receipt_missing' },
          evidence: {
            physicallyStopped: outcome?.stopped === true,
            cloudJournalPreserved: true,
          },
        });
      // A missing attempt without a durable not-started/result fact can still
      // have an in-flight create request. Keep its journal and work volume for
      // the next recovery; neither absence nor deadline authorizes replay.
      if (!container && !current.outcome) continue;
      if (
        binding.policy.source === 'd-entry-a5' &&
        ['unknown', 'canceled'].includes(snapshot.status) &&
        current.container_id &&
        current.outcome?.containerId === current.container_id &&
        current.outcome.stopped === true &&
        current.outcome.reason === 'canceled' &&
        current.outcome.imageDigest === payload.imageDigest &&
        !unconfirmedCloudNetworkOutcome(payload, current.outcome)
      ) {
        const stopped = current.outcome;
        const receipt: CloudReceipt = {
          scope: binding.task.scope,
          operationId: row.operation_id,
          leaseToken: current.lease_token,
          attempt: binding.attempt,
        };
        await assertNoPublishedCloudArtifacts(db, receipt, binding, stopped);
        if (snapshot.status === 'unknown') {
          const receiptId = cloudStableId(`${row.operation_id}:cold-stopped`);
          const result = await ledger.recordReceipt({
            ...receipt,
            receiptId,
            signal: {
              type: 'operation.stopped',
              effects: 'none',
              evidence: {
                id: cloudStableId(`${row.operation_id}:cold-stopped-evidence`),
                recordedAt: new Date().toISOString(),
                digest: runtimePolicyDigest(stopped),
              },
            },
            evidence: {
              stopped: true,
              reason: stopped.reason,
              exitCode: stopped.exitCode,
              artifacts: [],
              imageDigest: stopped.imageDigest,
              ...(stopped.errorCode && { errorCode: stopped.errorCode }),
              ...(stopped.projectPreparation && {
                projectPreparation: stopped.projectPreparation,
              }),
              ...(stopped.resolution && {
                resolution: projectResolutionReceiptSummary(stopped.resolution),
              }),
              ...(stopped.network && { network: stopped.network }),
              ...(stopped.executionBudget && {
                executionBudget: stopped.executionBudget,
              }),
              ...(stopped.serviceStopReason && {
                serviceStopReason: stopped.serviceStopReason,
              }),
            },
          });
          if (result.snapshot.status !== 'canceled')
            throw Error('CLOUD_ATTEMPT_STOP_UNCONFIRMED');
        }
        await settleCloudToolCall(db, ledger, receipt, binding);
      }
      if (
        snapshot.status === 'failed' &&
        outcome &&
        savedPublicationRejection(
          await ledger.readReceipts(binding.task.scope, row.operation_id),
          binding,
          payload,
          outcome,
        )
      ) {
        const receipt: CloudReceipt = {
          scope: binding.task.scope,
          operationId: row.operation_id,
          leaseToken: current.lease_token,
          attempt: binding.attempt,
        };
        await assertNoPublishedCloudArtifacts(db, receipt, binding, outcome);
        await settleCloudToolCall(db, ledger, receipt, binding);
      }
      await backend.cleanup(attemptId, payload);
      await db.begin(async (tx) => {
        const [confirmed] = await tx`update allrice_cloud_execution_attempts
          set cleanup_confirmed_at=coalesce(cleanup_confirmed_at,clock_timestamp())
          where operation_id=${row.operation_id} and lease_token=${current.lease_token} returning operation_id`;
        if (!confirmed) throw Error('CLOUD_ATTEMPT_STOP_UNCONFIRMED');
        if (binding.policy.source === 'd-entry-a5') {
          const state =
            outcome?.stopped && outcome.reason === 'canceled'
              ? 'canceled'
              : 'unknown';
          await tx`update allrice_task_resource_waits set state=${state},
            finished_at=coalesce(finished_at,clock_timestamp()),updated_at=clock_timestamp()
            where id=${attemptId} and operation_id=${row.operation_id} and a5_call_id=${binding.policy.snapshotId}
              and run_id=${binding.task.runId} and organization_id=${binding.task.scope.organizationId}
              and workspace_id=${binding.task.scope.workspaceId} and state in ('waiting','executing')`;
        }
      });
      recovered++;
    } catch {
      failed++;
      // A5 recovery already fenced this attempt before backend access.
      // A legacy attempt can record uncertainty after the locked reread.
      if (!unavailableSource) continue;
      try {
        const { binding } = RuntimeOperationSnapshotSchema.parse(
          unavailableSource.snapshot,
        );
        const ledger = createCloudOperationLedger(
          {
            actor: binding.requestedBy,
            organizationId: binding.task.scope.organizationId,
            workspaceId: binding.task.scope.workspaceId,
            requestId: randomUUID(),
          },
          db,
        );
        const latest = await ledger.readOperation(
          binding.task.scope,
          row.operation_id,
        );
        if (
          ['dispatched', 'running', 'cancel_requested'].includes(latest.status)
        )
          await ledger.recordReceipt({
            scope: binding.task.scope,
            operationId: row.operation_id,
            leaseToken: unavailableSource.lease_token,
            attempt: binding.attempt,
            receiptId: cloudStableId(`${row.operation_id}:cold-unavailable`),
            signal: { type: 'operation.uncertain', reason: 'receipt_missing' },
            evidence: { physicallyStopped: false, backendUnavailable: true },
          });
      } catch {
        /* Preserve journal for next maintenance; never fabricate completion. */
      }
    } finally {
      await connection`select pg_advisory_unlock(15,hashtext(${row.operation_id}))`;
      connection.release();
    }
  }
  return { recovered, failed };
}
