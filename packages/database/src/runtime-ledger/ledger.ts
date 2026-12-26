import { createHash, randomUUID } from 'node:crypto';

import {
  SandboxExecutionBudgetSpecSchema,
  SandboxExecutionBudgetStateSchema,
  SandboxExecutionRenewalSchema,
  startSandboxExecutionBudget,
  renewSandboxExecutionBudget,
  type SandboxExecutionBudgetSpec,
  type SandboxExecutionRenewal,
  projectPreviewHost,
  CloudProjectCommandSchema,
  localProjectResultMatchesPayload,
  BridgeCapabilities,
  BrowserCommandSchema,
  RuntimeBridgePayloadSchema,
  RuntimeLocalCommandSchema,
  LocalFilePayloadSchema,
  LocalFileResultSchema,
  localFileResultMatchesPayload,
  FileDerivationResultSchema,
  fileDerivationResultMatches,
  RuntimeAttemptRefSchema,
  RuntimeOperationEventSchema,
  RuntimeOperationSignalSchema,
  RuntimeOperationSnapshotSchema,
  RuntimeScopeSchema,
  RuntimeTaskRefSchema,
  RuntimeUsageObservationSchema,
  RuntimeLocalServiceEventSchema,
  RuntimeLocalCommandResultSchema,
  RuntimeLocalPythonResultSchema,
  localPythonResultMatchesPayload,
  RuntimeLocalPdfResultSchema,
  localPdfResultMatchesPayload,
  localPdfPreExecutionDenialCodes,
  ChangesetExecutionResultSchema,
  fileOrganizationResultMatches,
  UuidSchema,
  advanceRuntimeOperation,
  isTerminalRuntimeOperationStatus,
  matchesRuntimeScope,
  runtimeContractEqual,
  type RuntimeAttemptRef,
  type RuntimeOperationEvent,
  type RuntimeOperationSignal,
  type RuntimeOperationSnapshot,
  type RuntimeScope,
  type RuntimeTaskRef,
  type RuntimeUsageObservation,
  type RuntimeLocalServiceEvent,
  type RuntimeActionBinding,
} from '@allrice/contracts';
import { z } from 'zod';

import { getDatabase } from '../core/client.ts';
import { insertDEntryToolOperationClaim } from '../d-entry-tool-operation-claim.ts';
import {
  RuntimeLedgerError,
  type CreateRuntimeOperationInput,
  type RegisterRuntimeRootInput,
  type RuntimeBudgetLimit,
  type RuntimeLedgerAdmission,
  type RuntimeLedgerLease,
  type RuntimeLedgerReceipt,
  type RuntimeLedgerTransaction,
  type RuntimeBridgeClaimSupport,
} from './types.ts';
import {
  currentProjectService,
  projectServiceStopReason,
  type ProjectServiceStopReason,
  applyProjectServiceSourceReceipt,
} from '../project-services.ts';
import { exchangeLocalServiceLocked } from '../local-service-runtime.ts';
import { localCommandCandidateEvidence } from '../local-command-candidate.ts';
import { refreshTaskClock, readTaskClock } from '../task-clock.ts';
import { isObservedExecutionMetric } from '../execution-usage-policy.ts';

type Tx = RuntimeLedgerTransaction;
type Json = Parameters<Tx['json']>[0];
const json = (tx: Tx, value: unknown) =>
  tx.json(JSON.parse(JSON.stringify(value)) as Json);
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
// These fixed-reader failures occur before a child exists. Unknown process
// failures need an uncertain receipt, never an invented physical stop.
const pdfPreExecutionDenials = new Set<string>(localPdfPreExecutionDenialCodes);

/** Exact JSON payload digest, matching P04's codepoint-sorted canonical JSON. */
export function runtimeLedgerInputDigest(value: unknown): string {
  const canonical = (part: unknown): string => {
    if (part === null || typeof part === 'string' || typeof part === 'boolean')
      return JSON.stringify(part);
    if (typeof part === 'number' && Number.isFinite(part))
      return JSON.stringify(part);
    if (Array.isArray(part))
      return `[${Array.from(part, canonical).join(',')}]`;
    if (
      typeof part === 'object' &&
      Object.getPrototypeOf(part) === Object.prototype
    )
      return `{${Object.keys(part)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${canonical((part as Record<string, unknown>)[key])}`,
        )
        .join(',')}}`;
    throw new RuntimeLedgerError('invalid_state');
  };
  return `sha256:${hash(canonical(value))}`;
}
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const leaseDuration = z.number().int().min(1_000).max(300_000);
const maxPayloadBytes = 512_000;

interface RootRow {
  root_run_id: string;
  organization_id: string;
  workspace_id: string;
  task: RuntimeTaskRef;
  deadline_at: Date;
  cancel_request_id: string | null;
  cancel_reason: string | null;
}
interface OperationRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  root_run_id: string;
  snapshot: RuntimeOperationSnapshot;
  initial_snapshot: RuntimeOperationSnapshot;
  next_sequence: string;
  bridge_payload: unknown | null;
  lease_owner: string | null;
  lease_token_hash: string | null;
  lease_expires_at: Date | null;
  created_at: Date;
  execution_budget?: unknown | null;
}
interface BudgetRow {
  metric: RuntimeUsageObservation['metric'];
  unit: RuntimeUsageObservation['unit'];
  currency: string | null;
  capacity: string;
  reserved: string;
  spent: string;
  source: RuntimeUsageObservation['source'];
}

function bounded(value: unknown) {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxPayloadBytes)
    throw new RuntimeLedgerError('invalid_state');
}

async function now(tx: Tx): Promise<Date> {
  const [row] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
  return row!.now;
}

async function lockRoot(
  tx: Tx,
  scopeInput: RuntimeScope,
  rootRunId: string,
  noWait = false,
) {
  const scope = RuntimeScopeSchema.parse(scopeInput);
  UuidSchema.parse(rootRunId);
  const [root] = await tx<RootRow[]>`
    select * from allrice_runtime_roots
    where root_run_id = ${rootRunId}
      and organization_id = ${scope.organizationId}
      and workspace_id = ${scope.workspaceId}
    for update ${noWait ? tx`nowait` : tx``}
  `;
  if (!root || !matchesRuntimeScope(root.task.scope, scope))
    throw new RuntimeLedgerError('scope_mismatch');
  const clock = await refreshTaskClock(tx, rootRunId);
  if (clock) root.deadline_at = clock.deadlineAt;
  return root;
}

async function lockOperation(
  tx: Tx,
  scope: RuntimeScope,
  operationId: string,
  noWait = false,
) {
  RuntimeScopeSchema.parse(scope);
  UuidSchema.parse(operationId);
  // Discovery is not a lock: all mutations lock root before operation.
  const [reference] = await tx<{ root_run_id: string }[]>`
    select root_run_id from allrice_runtime_operations
    where id = ${operationId} and organization_id = ${scope.organizationId}
      and workspace_id = ${scope.workspaceId}
  `;
  if (!reference) throw new RuntimeLedgerError('scope_mismatch');
  const root = await lockRoot(tx, scope, reference.root_run_id, noWait);
  const [row] = await tx<OperationRow[]>`
    select * from allrice_runtime_operations where id = ${operationId}
    for update ${noWait ? tx`nowait` : tx``}
  `;
  if (!row || !matchesRuntimeScope(row.snapshot.binding.task.scope, scope))
    throw new RuntimeLedgerError('scope_mismatch');
  row.snapshot = RuntimeOperationSnapshotSchema.parse(row.snapshot);
  return { root, row };
}

function ensureRootAdmits(root: RootRow, at: Date) {
  if (root.cancel_request_id) throw new RuntimeLedgerError('root_canceled');
  if (root.deadline_at <= at) throw new RuntimeLedgerError('deadline_exceeded');
}

async function assertRun(tx: Tx, task: RuntimeTaskRef, active: boolean) {
  const [run] = await tx<{ state: string }[]>`
    select state from allrice_runs where id = ${task.runId}
      and organization_id = ${task.scope.organizationId}
      and workspace_id = ${task.scope.workspaceId} for share
  `;
  if (!run) throw new RuntimeLedgerError('scope_mismatch');
  if (active && !['queued', 'running', 'waiting_approval'].includes(run.state))
    throw new RuntimeLedgerError('unavailable');
}

async function assertTarget(tx: Tx, snapshot: RuntimeOperationSnapshot) {
  const { task, execution } = snapshot.binding;
  const [target] = await tx<{ kind: string; state: string }[]>`
    select kind, state from allrice_execution_targets
    where id = ${execution.targetId}
      and organization_id = ${task.scope.organizationId}
      and workspace_id = ${task.scope.workspaceId} for share
  `;
  if (!target || target.kind !== execution.targetKind)
    throw new RuntimeLedgerError('scope_mismatch');
  if (target.state !== 'online') throw new RuntimeLedgerError('unavailable');
}

async function linkRun(tx: Tx, task: RuntimeTaskRef) {
  const [previous] = await tx<{ task: RuntimeTaskRef }[]>`
    select task from allrice_runtime_run_links where run_id = ${task.runId}
  `;
  if (previous) {
    if (!runtimeContractEqual(task, previous.task))
      throw new RuntimeLedgerError('scope_mismatch');
    return;
  }
  if (task.parentRunId) {
    const [parent] = await tx<{ root_run_id: string; task: RuntimeTaskRef }[]>`
      select root_run_id, task from allrice_runtime_run_links
      where run_id = ${task.parentRunId}
    `;
    if (
      !parent ||
      parent.root_run_id !== task.rootRunId ||
      !matchesRuntimeScope(parent.task.scope, task.scope)
    )
      throw new RuntimeLedgerError('scope_mismatch');
  }
  await tx`
    insert into allrice_runtime_run_links
      (run_id, root_run_id, parent_run_id, organization_id, workspace_id, task)
    values (${task.runId}, ${task.rootRunId}, ${task.parentRunId},
      ${task.scope.organizationId}, ${task.scope.workspaceId}, ${json(tx, task)})
  `;
}

async function append(
  tx: Tx,
  row: OperationRow,
  signal: RuntimeOperationSignal,
) {
  const snapshot = advanceRuntimeOperation(row.snapshot, signal);
  const event = RuntimeOperationEventSchema.parse({
    family: 'allrice.runtime.operation',
    contractVersion: 1,
    eventId: randomUUID(),
    task: snapshot.binding.task,
    attempt: snapshot.binding.attempt,
    execution: snapshot.binding.execution,
    sequence: Number(row.next_sequence),
    occurredAt: (await now(tx)).toISOString(),
    signal,
  });
  await tx`
    insert into allrice_runtime_operation_events (id, operation_id, sequence, payload)
    values (${event.eventId}, ${row.id}, ${event.sequence}, ${json(tx, event)})
  `;
  await tx`
    update allrice_runtime_operations set snapshot = ${json(tx, snapshot)},
      next_sequence = next_sequence + 1, updated_at = clock_timestamp()
    where id = ${row.id}
  `;
  row.snapshot = snapshot;
  row.next_sequence = String(Number(row.next_sequence) + 1);
  await refreshTaskClock(tx, snapshot.binding.task.rootRunId);
  return snapshot;
}

function verifyLease(row: OperationRow, token: string) {
  UuidSchema.parse(token);
  if (!row.lease_token_hash || hash(token) !== row.lease_token_hash)
    throw new RuntimeLedgerError('lease_lost');
}

async function cancelLocked(
  tx: Tx,
  root: RootRow,
  requestId: string,
  reason: string,
) {
  const acceptedId = root.cancel_request_id ?? requestId;
  await tx`update allrice_runtime_roots set cancel_request_id=${acceptedId},
    cancel_reason=coalesce(cancel_reason,${reason}),
    cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()) where root_run_id=${root.root_run_id}`;
  // Command/Bridge overspend or a deadline cuts off root operation admission.
  const rows = await tx<
    OperationRow[]
  >`select * from allrice_runtime_operations where root_run_id=${root.root_run_id} order by id for update`;
  const continuing =
    reason === 'deadline'
      ? await tx<
          { id: string }[]
        >`select s.id from allrice_project_services s join allrice_runs r on r.id=s.run_id
    where s.run_id=${root.root_run_id} and r.state='succeeded' and not s.stop_requested and s.expires_at>clock_timestamp()`
      : [];
  return cancelOperationRows(
    tx,
    rows.filter((r) => !continuing.some((s) => s.id === r.id)),
    acceptedId,
  );
}

/** Trusted caller already holds the shared root scheduling lock. Child
 * cancellation never cancels its parent/siblings; in-flight actions still need
 * actual device stop evidence, and never-dispatched actions can prove none. */
export async function cancelRuntimeRootTransaction(
  tx: Tx,
  rootRunId: string,
  requestId: string,
  reason: 'user_request' | 'budget_exhausted' = 'user_request',
  nonBlocking = false,
) {
  UuidSchema.parse(rootRunId);
  UuidSchema.parse(requestId);
  const [root] =
    await tx`select root_run_id from allrice_runtime_roots where root_run_id=${rootRunId} for update ${nonBlocking ? tx`nowait` : tx``}`;
  if (!root) return;
  // Operation cancellation refreshes the task clock and may update its Job.
  // Preserve the existing NOWAIT fence before those indirect writes.
  if (nonBlocking)
    await tx`select id from allrice_jobs where run_id=${rootRunId} for update nowait`;
  await tx`update allrice_runtime_roots set cancel_request_id=coalesce(cancel_request_id,${requestId}),cancel_reason=coalesce(cancel_reason,${reason}),cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()) where root_run_id=${rootRunId}`;
  await cancelRuntimeAgentOperationsTransaction(tx, rootRunId, requestId);
}

export async function cancelRuntimeAgentOperationsTransaction(
  tx: Tx,
  rootRunId: string,
  requestId: string,
  childRunIds?: readonly string[],
) {
  const rows = await tx<OperationRow[]>`select * from allrice_runtime_operations
    where root_run_id=${rootRunId} and (${childRunIds === undefined}::boolean or snapshot->>'agentInstanceId'=any(${[...(childRunIds ?? [])]}::text[]))
    order by id for update`;
  // Explicit cancellation also stops a service detached after successful Run
  // completion. Only normal completion/deadline accounting may retain it.
  return cancelOperationRows(tx, rows, requestId);
}

/** Runs inside the existing Skill-selection transaction. Dispatch takes the
 * root first, then reads selections. NOWAIT lets the selection writer retry
 * its whole transaction instead of deadlocking or leaving a half revocation. */
export async function cancelDEntryToolOperationsForSkill(
  tx: Tx,
  input: Readonly<{
    organizationId: string;
    personId: string;
    employee?: { workspaceId: string; instanceId: string };
    skillId: string;
    requestId: string;
  }>,
  readPermitted: (
    sources: readonly {
      id: string;
      workspaceId: string;
      instanceId: string;
      claim: unknown;
      binding: RuntimeActionBinding;
    }[],
  ) => Promise<ReadonlySet<string>>,
) {
  const candidates = await tx<
    {
      id: string;
      workspace_id: string;
      instance_id: string;
      claim: unknown;
      snapshot: RuntimeOperationSnapshot;
      scope: RuntimeScope;
    }[]
  >`
    select o.id,o.workspace_id,event.payload#>>'{session,employeeInstanceId}' as instance_id,
      event.payload as claim,o.snapshot,
      o.snapshot#>'{binding,task,scope}' as scope
    from allrice_runtime_operations o
    join allrice_run_events event on event.id::text=o.snapshot#>>'{binding,policy,snapshotId}'
      and event.run_id=o.run_id and event.organization_id=o.organization_id
      and event.workspace_id=o.workspace_id
    where o.organization_id=${input.organizationId}
      and o.snapshot#>>'{binding,requestedBy,id}'=${input.personId}
      and o.snapshot#>>'{binding,policy,source}'='d-entry-a5'
      and o.snapshot->>'status' in
        ('planned','waiting_user','waiting_dependency','waiting_device','ready','dispatched','running','unknown')
      and o.snapshot->>'cancelRequestId' is null
      and event.event_type='harness.native'
      and event.payload->>'source'='dsh-native-tool-operation-v1' and event.payload->>'kind'='claim'
      and event.payload#>>'{session,personId}'=${input.personId}
      and event.payload#>>'{session,workspaceId}'=o.workspace_id::text
      and event.payload->'skillPins' @> ${json(tx, [{ id: input.skillId }])}
      ${
        input.employee
          ? tx`and o.workspace_id=${input.employee.workspaceId}
        and event.payload#>>'{session,employeeInstanceId}'=${input.employee.instanceId}`
          : tx``
      }
    order by o.root_run_id,o.id`;
  if (!candidates.length) return;
  const permitted = await readPermitted(
    candidates.map((candidate) => ({
      id: candidate.id,
      workspaceId: candidate.workspace_id,
      instanceId: candidate.instance_id,
      claim: candidate.claim,
      binding: candidate.snapshot.binding,
    })),
  );
  for (const candidate of candidates) {
    if (permitted.has(candidate.id)) continue;
    const { row } = await lockOperation(
      tx,
      candidate.scope,
      candidate.id,
      true,
    );
    await cancelOperationRows(tx, [row], input.requestId);
  }
}

async function cancelOperationRows(
  tx: Tx,
  rows: OperationRow[],
  acceptedId: string,
) {
  for (const row of rows) {
    if (
      !isTerminalRuntimeOperationStatus(row.snapshot.status) &&
      row.snapshot.cancelRequestId === null
    )
      await append(tx, row, {
        type: 'operation.cancel_requested',
        requestId: acceptedId,
      });
    // P05 can prove non-execution while holding the scheduling lock when no
    // lease has ever been issued. Dispatched/running operations still require
    // device stop evidence; do not infer their completion from this request.
    if (
      row.snapshot.status === 'cancel_requested' &&
      row.lease_token_hash === null &&
      ((row.snapshot.agentInstanceId !== null &&
        row.snapshot.binding.action === 'cloud.mcp.call' &&
        row.snapshot.binding.execution.targetKind === 'cloud_mcp') ||
        (row.bridge_payload !== null &&
          [
            'local.process.execute',
            'local.python.execute',
            'local.fs.changeset',
            'local.mcp.discover',
            'local.mcp.call',
          ].includes(
            RuntimeBridgePayloadSchema.parse(row.bridge_payload).capability,
          )) ||
        row.snapshot.binding.policy.source === 'd-entry-a5')
    ) {
      const evidence = {
        summary: '取消发生在派发前，动作未执行',
        output: { notExecuted: true },
      };
      const receiptId = randomUUID();
      const receiptDigest = runtimeLedgerInputDigest(evidence);
      const signal: RuntimeOperationSignal = {
        type: 'operation.stopped',
        effects: 'none',
        evidence: {
          id: randomUUID(),
          recordedAt: (await now(tx)).toISOString(),
          digest: receiptDigest,
        },
      };
      await append(tx, row, signal);
      const payload = {
        attempt: row.snapshot.binding.attempt,
        signal,
        deviceSequence: null,
        evidence,
      };
      await tx`insert into allrice_runtime_operation_receipts(receipt_id,operation_id,payload,disposition)
        values(${receiptId},${row.id},${json(tx, payload)},'applied')`;
      const { binding } = row.snapshot;
      if (
        binding.policy.source === 'd-entry-a5' &&
        binding.action === 'cloud.browser.act'
      ) {
        // These entries were reserved with the A5 claim, before any lease
        // could launch Chromium. Revocation may already have requested its close.
        const { organizationId, workspaceId } = binding.task.scope;
        const [closed] = await tx<{ task_id: string }[]>`
          update allrice_browser_workspaces w
          set state='closed',desired_control='closed',stopped_at=clock_timestamp()
          from allrice_browser_operation_inputs i
          where i.operation_id=${row.id} and i.browser_workspace_id=w.id
            and i.binding=${json(tx, binding)} and i.lease_token is null and i.started_at is null
            and w.a5_call_id=${binding.policy.snapshotId} and w.run_id=${binding.task.runId}
            and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
            and (w.state='starting' or (w.state='close_pending' and w.desired_control='closed'))
            and w.stopped_at is null
          returning w.task_id`;
        if (closed)
          await tx`update allrice_managed_browser_tasks
            set status='canceled',completed_at=clock_timestamp()
            where id=${closed.task_id} and run_id=${binding.task.runId}
              and a5_call_id=${binding.policy.snapshotId}
              and organization_id=${organizationId} and workspace_id=${workspaceId}
              and status='queued'`;
        const executionFailure = {
          version: 1,
          source: 'd-entry-a5',
          verificationId: row.id,
          attemptId: binding.attempt.attemptId,
          receiptId,
          receiptDigest,
          reason: 'canceled',
          physicalState: 'not_started',
          physicalStopConfirmed: false,
          containerId: null,
        };
        await tx`update allrice_static_browser_verifications
          set state='failed',execution_failure=${json(tx, executionFailure)},completed_at=clock_timestamp()
          where id=${row.id} and a5_call_id=${binding.policy.snapshotId}
            and organization_id=${organizationId} and workspace_id=${workspaceId}
            and run_id=${binding.task.runId} and attempt_id=${binding.attempt.attemptId}
            and state='admitted' and container_id is null`;
      }
      if (
        row.snapshot.agentInstanceId !== null ||
        row.snapshot.binding.policy.source === 'd-entry-a5'
      ) {
        // The scheduling lock and absence of any issued lease prove that this
        // mapped assistant or A5 operation consumed no execution budget. This is not
        // a rule for dispatched/uncertain work or for legacy operation meters.
        const reservations = await tx<
          {
            metric: string;
            accounting_id: string;
            amount: string;
            unit: RuntimeUsageObservation['unit'];
            currency: string | null;
            source: RuntimeUsageObservation['source'];
          }[]
        >`select r.metric,r.accounting_id,r.amount,b.unit,b.currency,b.source from allrice_runtime_reservations r join allrice_runtime_budgets b using(root_run_id,metric) where r.operation_id=${row.id} and r.settled_amount is null for update of r`;
        for (const reservation of reservations) {
          const at = (await now(tx)).toISOString();
          const observation = RuntimeUsageObservationSchema.parse({
            contractVersion: 1,
            observationId: randomUUID(),
            accountingId: reservation.accounting_id,
            task: row.snapshot.binding.task,
            source: reservation.source,
            accountingBoundary: {
              kind: 'operation',
              attempt: row.snapshot.binding.attempt,
            },
            aggregation: 'self_only',
            metric: reservation.metric,
            unit: reservation.unit,
            currency: reservation.currency,
            mode: 'cumulative',
            quality: 'measured',
            amount: 0,
            state: 'settled',
            window: { id: randomUUID(), startedAt: at, endedAt: at },
            observedAt: at,
          });
          await tx`update allrice_runtime_reservations set settled_amount=0,observation_id=${observation.observationId},observation=${json(tx, observation)} where operation_id=${row.id} and metric=${reservation.metric}`;
          await tx`update allrice_runtime_budgets set reserved=reserved-${reservation.amount}::bigint where root_run_id=${row.root_run_id} and metric=${reservation.metric}`;
        }
      }
    }
  }
  return { requestId: acceptedId, operations: rows.map((row) => row.snapshot) };
}

function receiptContent(receipt: RuntimeLedgerReceipt) {
  return {
    attempt: RuntimeAttemptRefSchema.parse(receipt.attempt),
    signal: RuntimeOperationSignalSchema.parse(receipt.signal),
    deviceSequence:
      receipt.deviceSequence === undefined
        ? null
        : integer.parse(receipt.deviceSequence),
    evidence: receipt.evidence ?? null,
  };
}

/**
 * Server-only adapter, not an HTTP authorization boundary. Required admission is
 * evaluated IN the operation transaction; absence never means allow. Read/root
 * configuration/cancel calls require an authenticated service/user scope upstream.
 * P04 owns current policy/grant checks and atomic exact approval consumption.
 */
export function createRuntimeOperationLedger(options: {
  database?: ReturnType<typeof getDatabase>;
  admission: RuntimeLedgerAdmission;
  /** Trusted, read-only replay authority check after root/operation lock waits.
   * Does not admit new work, consume approval or alter prior execution facts. */
  assertCreateReplayAuthority?: (input: {
    transaction: Tx;
    binding: RuntimeActionBinding;
  }) => Promise<void>;
  /** Adapter-specific physical/source evidence, after operation and lease locks. Does not authorize new execution. */
  assertReceiptEvidence?: (input: {
    transaction: Tx;
    binding: RuntimeActionBinding;
    receipt: RuntimeLedgerReceipt;
  }) => Promise<void>;
  /** Trusted server-only private recovery journal; never returned to a client.
   * Atomic with dispatch so ACK loss cannot orphan the authenticated lease. */
  persistLease?: (input: {
    transaction: Tx;
    lease: RuntimeLedgerLease;
  }) => Promise<void>;
  /** Resolves the immutable, authority-checked command budget. Never a model
   * value and never an implicit permission for legacy operations. */
  resolveSandboxExecutionBudget?: (input: {
    transaction: Tx;
    binding: RuntimeActionBinding;
  }) => Promise<SandboxExecutionBudgetSpec>;
}) {
  if (typeof options.admission !== 'function')
    throw new RuntimeLedgerError('unavailable');
  const db = options.database ?? getDatabase();

  async function admit(
    tx: Tx,
    row: OperationRow,
    phase: 'dispatch' | 'heartbeat',
    at: Date,
    renewing = false,
  ) {
    if (row.bridge_payload !== null) {
      const payload = RuntimeBridgePayloadSchema.parse(row.bridge_payload);
      if (
        payload.capability !== row.snapshot.binding.action ||
        runtimeLedgerInputDigest(payload) !== row.snapshot.binding.inputDigest
      )
        throw new RuntimeLedgerError('scope_mismatch');
    }
    // A5 has one root Run. Its policy locks VM -> Host -> Run; doing
    // either ledger Run check first would invert the model writer order.
    const { binding } = row.snapshot;
    const a5 = binding.policy.source === 'd-entry-a5';
    const allowBrowserContinuation =
      renewing &&
      a5 &&
      binding.action === 'cloud.browser.act' &&
      row.snapshot.status === 'running';
    if (!a5) await assertRun(tx, binding.task, true);
    const decision = await options.admission({
      transaction: tx,
      binding: row.snapshot.binding,
      phase,
      now: at,
      ...(allowBrowserContinuation && { allowBrowserContinuation: true }),
    });
    if (
      a5 &&
      (!allowBrowserContinuation || decision?.status !== 'continuing_browser')
    )
      await assertRun(tx, binding.task, true);
    // Admission locks policy controls before target authority. Health refresh
    // uses the same order; taking the target first deadlocks a live heartbeat.
    await assertTarget(tx, row.snapshot);
    if (decision?.status === 'waiting_user')
      throw new RuntimeLedgerError('unavailable');
  }

  async function assertAdmissionRoot(tx: Tx, root: RootRow, row: OperationRow) {
    if (row.snapshot.binding.policy.source !== 'd-entry-a5')
      return assertRun(tx, root.task, true);
    if (root.task.runId !== row.snapshot.binding.task.runId)
      throw new RuntimeLedgerError('scope_mismatch');
    // The locked Run check follows Host admission in admit().
  }

  async function dispatchLocked(
    tx: Tx,
    root: RootRow,
    row: OperationRow,
    owner: string,
    duration: number,
    recoverLeaseToken?: (binding: RuntimeActionBinding) => string,
  ) {
    const at = await now(tx);
    ensureRootAdmits(root, at);
    await assertAdmissionRoot(tx, root, row);
    if (row.snapshot.status === 'dispatched' && recoverLeaseToken) {
      const token = UuidSchema.parse(recoverLeaseToken(row.snapshot.binding));
      if (
        row.lease_owner !== owner ||
        !row.lease_expires_at ||
        row.lease_expires_at <= at
      )
        throw new RuntimeLedgerError('lease_lost');
      verifyLease(row, token);
      // The original dispatch already consumed approval. Recovery only verifies
      // current authority; no new event, budget, start or lease extension.
      await admit(tx, row, 'heartbeat', at);
      const recoveredAt = await now(tx);
      ensureRootAdmits(root, recoveredAt);
      if (row.lease_expires_at <= recoveredAt)
        throw new RuntimeLedgerError('lease_lost');
      return {
        snapshot: row.snapshot,
        leaseToken: token,
        leaseExpiresAt: row.lease_expires_at.toISOString(),
        createdAt: row.created_at.toISOString(),
        bridgePayload:
          row.bridge_payload === null
            ? null
            : RuntimeBridgePayloadSchema.parse(row.bridge_payload),
      } satisfies RuntimeLedgerLease;
    }
    if (
      ![
        'ready',
        'waiting_user',
        'waiting_device',
        'waiting_dependency',
      ].includes(row.snapshot.status) ||
      row.lease_token_hash
    )
      throw new RuntimeLedgerError('invalid_state');
    // All configured budget dimensions must have a durable reservation before dispatch.
    const [missing] = await tx<{ missing: boolean }[]>`
      select exists (
        select 1 from allrice_runtime_budgets b
        left join allrice_runtime_reservations r on r.operation_id = ${row.id} and r.metric = b.metric
        where b.root_run_id = ${root.root_run_id} and (r.operation_id is null or r.observation_id is not null)
      ) as missing
    `;
    if (missing?.missing) throw new RuntimeLedgerError('budget_exhausted');
    await admit(tx, row, 'dispatch', at);
    const admittedAt = await now(tx);
    ensureRootAdmits(root, admittedAt);
    if (row.snapshot.status !== 'ready')
      await append(tx, row, { type: 'operation.ready' });
    await append(tx, row, { type: 'operation.dispatched' });
    const leaseToken = recoverLeaseToken
      ? UuidSchema.parse(recoverLeaseToken(row.snapshot.binding))
      : randomUUID();
    const expiresAt = new Date(
      Math.min(admittedAt.getTime() + duration, root.deadline_at.getTime()),
    );
    await tx`
      update allrice_runtime_operations set lease_owner = ${owner},
        lease_token_hash = ${hash(leaseToken)}, lease_expires_at = ${expiresAt}
      where id = ${row.id}
    `;
    await options.persistLease?.({
      transaction: tx,
      lease: {
        snapshot: row.snapshot,
        leaseToken,
        leaseExpiresAt: expiresAt.toISOString(),
        createdAt: row.created_at.toISOString(),
        bridgePayload:
          row.bridge_payload === null
            ? null
            : RuntimeBridgePayloadSchema.parse(row.bridge_payload),
      },
    });
    // Event/lease writes can themselves wait on database locks. Recheck current
    // authority after the last write without consuming the approval a second time.
    await admit(tx, row, 'heartbeat', await now(tx));
    const committedAt = await now(tx);
    ensureRootAdmits(root, committedAt);
    if (expiresAt <= committedAt) throw new RuntimeLedgerError('lease_lost');
    return {
      snapshot: row.snapshot,
      leaseToken,
      leaseExpiresAt: expiresAt.toISOString(),
      createdAt: row.created_at.toISOString(),
      bridgePayload:
        row.bridge_payload === null
          ? null
          : RuntimeBridgePayloadSchema.parse(row.bridge_payload),
    } satisfies RuntimeLedgerLease;
  }

  return {
    async createRoot(input: RegisterRuntimeRootInput, transaction?: Tx) {
      const task = RuntimeTaskRefSchema.parse(input.task);
      if (task.runId !== task.rootRunId)
        throw new RuntimeLedgerError('scope_mismatch');
      const deadlineAt = z.iso.datetime().parse(input.deadlineAt);
      const budgets = input.budgets
        .map((budget) => {
          integer.parse(budget.capacity);
          // Reuse the common metric/unit/currency/source consistency rules.
          RuntimeUsageObservationSchema.parse({
            contractVersion: 1,
            observationId: randomUUID(),
            accountingId: randomUUID(),
            task,
            source: budget.source,
            accountingBoundary: { kind: 'root_run', runId: task.runId },
            aggregation: 'self_only',
            metric: budget.metric,
            unit: budget.unit,
            currency: budget.currency,
            mode: 'delta',
            quality: 'measured',
            amount: budget.capacity,
            state: 'reserved',
            window: {
              id: randomUUID(),
              startedAt: deadlineAt,
              endedAt: deadlineAt,
            },
            observedAt: deadlineAt,
          });
          return budget;
        })
        .sort((a, b) => a.metric.localeCompare(b.metric));
      if (
        !budgets.length ||
        new Set(budgets.map((b) => b.metric)).size !== budgets.length
      )
        throw new RuntimeLedgerError('invalid_usage');
      const create = async (tx: Tx) => {
        // A5 enters under the Host's transaction and cannot wait on a lock
        // held by admission which might itself be waiting on the Host.
        if (transaction) {
          const [lock] = await tx<{ locked: boolean }[]>`
            select pg_try_advisory_xact_lock(hashtextextended(${task.rootRunId}, 703)) as locked`;
          if (!lock?.locked) throw new RuntimeLedgerError('unavailable');
        } else {
          await tx`select pg_advisory_xact_lock(hashtextextended(${task.rootRunId}, 703))`;
        }
        const [prior] = await tx<
          RootRow[]
        >`select * from allrice_runtime_roots where root_run_id = ${task.runId} for update ${transaction ? tx`nowait` : tx``}`;
        // Re-entry races operation admission and task-clock refresh, both of
        // which lock root before run. Reversing that order deadlocks parallel
        // MCP calls even when they only read from the remote service.
        await assertRun(tx, task, true);
        if (prior) {
          // A durable active-time clock owns this mutable projection. Re-entry
          // may carry a pre-wait deadline; it must neither reset nor extend it.
          const clock = await readTaskClock(tx, task.rootRunId);
          const rows = await tx<
            BudgetRow[]
          >`select * from allrice_runtime_budgets where root_run_id = ${task.runId} order by metric`;
          const existing: RuntimeBudgetLimit[] = rows.map((row) => ({
            metric: row.metric,
            unit: row.unit,
            currency: row.currency,
            capacity: Number(row.capacity),
            source: row.source,
          }));
          if (
            !runtimeContractEqual(prior.task, task) ||
            (!clock && prior.deadline_at.toISOString() !== deadlineAt) ||
            !runtimeContractEqual(existing, budgets)
          )
            throw new RuntimeLedgerError('idempotency_conflict');
          return;
        }
        if (new Date(deadlineAt) <= (await now(tx)))
          throw new RuntimeLedgerError('deadline_exceeded');
        await tx`
          insert into allrice_runtime_roots (root_run_id, organization_id, workspace_id, task, deadline_at)
          values (${task.runId},${task.scope.organizationId},${task.scope.workspaceId},${json(tx, task)},${deadlineAt})
        `;
        await linkRun(tx, task);
        for (const budget of budgets)
          await tx`
          insert into allrice_runtime_budgets (root_run_id,metric,unit,currency,capacity,source)
          values (${task.runId},${budget.metric},${budget.unit},${budget.currency},${budget.capacity},${json(tx, budget.source)})
        `;
      };
      return transaction ? transaction.savepoint(create) : db.begin(create);
    },

    async createOperation(
      input: CreateRuntimeOperationInput,
      transaction?: Tx,
    ) {
      const snapshot = RuntimeOperationSnapshotSchema.parse(input.snapshot);
      if (
        snapshot.status !== 'planned' ||
        snapshot.processId ||
        snapshot.cancelRequestId ||
        snapshot.binding.attempt.attemptNumber !== 1 ||
        snapshot.binding.attempt.fence !== 1
      )
        throw new RuntimeLedgerError('invalid_state');
      const payload =
        input.bridgePayload === undefined
          ? null
          : RuntimeBridgePayloadSchema.parse(input.bridgePayload);
      const browserPayload =
        input.localBrowserPayload === undefined
          ? null
          : BrowserCommandSchema.parse(input.localBrowserPayload);
      const localBrowser = [
        'local.browser.act',
        'local.browser.observe',
      ].includes(snapshot.binding.action);
      if (
        (snapshot.binding.execution.targetKind === 'rice_bridge') !==
          (payload !== null || browserPayload !== null) ||
        (browserPayload !== null &&
          (!localBrowser ||
            payload !== null ||
            runtimeLedgerInputDigest(browserPayload) !==
              snapshot.binding.inputDigest ||
            (browserPayload.action.type === 'observe') !==
              (snapshot.binding.action === 'local.browser.observe'))) ||
        (localBrowser && browserPayload === null) ||
        (payload &&
          (payload.capability !== snapshot.binding.action ||
            runtimeLedgerInputDigest(payload) !== snapshot.binding.inputDigest))
      )
        throw new RuntimeLedgerError('scope_mismatch');
      const reservations = input.reservations.map((r) => ({
        metric: r.metric,
        accountingId: UuidSchema.parse(r.accountingId),
        amount: integer.parse(r.amount),
      }));
      bounded({ snapshot, payload, browserPayload, reservations });
      const a5 = snapshot.binding.policy.source === 'd-entry-a5';
      if (
        (!a5 && (transaction || input.dEntrySource)) ||
        (a5 && !input.dEntrySource)
      )
        throw new RuntimeLedgerError('scope_mismatch');
      const create = async (tx: Tx) => {
        const assertBrowserInput = async () => {
          if (!browserPayload) return;
          const [registered] =
            await tx`select i.operation_id from allrice_browser_operation_inputs i
            join allrice_browser_workspaces w on w.id=i.browser_workspace_id
            where i.operation_id=${snapshot.binding.attempt.operationId} and i.browser_workspace_id=${browserPayload.workspaceId}
              and i.payload=${json(tx, browserPayload)} and i.binding=${json(tx, snapshot.binding)} and w.transport='local'
              and w.organization_id=${snapshot.binding.task.scope.organizationId} and w.workspace_id=${snapshot.binding.task.scope.workspaceId}
              and w.run_id=${snapshot.binding.task.runId} and w.owner_id=${snapshot.binding.requestedBy.id}`;
          if (!registered) throw new RuntimeLedgerError('scope_mismatch');
        };
        if (!input.dEntrySource) await assertBrowserInput();
        const root = await lockRoot(
          tx,
          snapshot.binding.task.scope,
          snapshot.binding.task.rootRunId,
          Boolean(transaction),
        );
        const [prior] = await tx<OperationRow[]>`
          select * from allrice_runtime_operations where organization_id = ${root.organization_id}
            and workspace_id = ${root.workspace_id} and idempotency_key = ${snapshot.idempotencyKey} for update
        `;
        if (prior) {
          const reserved = await tx<
            { metric: string; accounting_id: string; amount: string }[]
          >`select metric,accounting_id,amount from allrice_runtime_reservations where operation_id=${prior.id} order by metric`;
          const canonical = (items: typeof reservations) =>
            [...items].sort((a, b) => a.metric.localeCompare(b.metric));
          if (
            !runtimeContractEqual(prior.initial_snapshot, snapshot) ||
            !runtimeContractEqual(prior.bridge_payload, payload) ||
            !runtimeContractEqual(
              canonical(reservations),
              reserved.map((r) => ({
                metric: r.metric,
                accountingId: r.accounting_id,
                amount: Number(r.amount),
              })),
            )
          )
            throw new RuntimeLedgerError('idempotency_conflict');
          if (input.dEntrySource) {
            if (
              runtimeLedgerInputDigest(input.dEntrySource.claim) !==
              snapshot.binding.policy.digest
            )
              throw new RuntimeLedgerError('scope_mismatch');
            await assertBrowserInput();
            const at = await now(tx);
            ensureRootAdmits(root, at);
            const decision = await options.admission({
              transaction: tx,
              binding: prior.snapshot.binding,
              phase: 'replay',
              now: at,
            });
            if (
              decision?.status === 'waiting_user' &&
              prior.snapshot.status !== 'waiting_user'
            )
              throw new RuntimeLedgerError('unavailable');
            ensureRootAdmits(root, await now(tx));
          }
          await options.assertCreateReplayAuthority?.({
            transaction: tx,
            binding: prior.snapshot.binding,
          });
          return RuntimeOperationSnapshotSchema.parse(prior.snapshot);
        }
        const at = await now(tx);
        ensureRootAdmits(root, at);
        // A5 creators pin the exact Host before registering the root
        // on this same transaction (and before the Run sequence lock).
        await assertRun(tx, root.task, true);
        await assertRun(tx, snapshot.binding.task, true);
        if (input.dEntrySource) {
          await insertDEntryToolOperationClaim(
            tx,
            snapshot.binding,
            input.dEntrySource.claim,
          );
          await input.dEntrySource.registerBackendInputs(tx);
          await assertBrowserInput();
        }
        const decision = await options.admission({
          transaction: tx,
          binding: snapshot.binding,
          phase: 'create',
          now: at,
        });
        await assertTarget(tx, snapshot);
        ensureRootAdmits(root, await now(tx));
        await linkRun(tx, snapshot.binding.task);
        const budgets = await tx<
          BudgetRow[]
        >`select * from allrice_runtime_budgets where root_run_id=${root.root_run_id} order by metric`;
        if (
          reservations.length !== budgets.length ||
          new Set(reservations.map((r) => r.metric)).size !== budgets.length
        )
          throw new RuntimeLedgerError('invalid_usage');
        // Keep historical Token/call/cost budgets as telemetry identity only.
        // Time and output-byte resource bounds still apply.
        for (const budget of budgets) {
          const reservation = reservations.find(
            (r) => r.metric === budget.metric,
          );
          if (!reservation) throw new RuntimeLedgerError('invalid_usage');
          if (
            !isObservedExecutionMetric(budget.metric) &&
            BigInt(budget.reserved) +
              BigInt(budget.spent) +
              BigInt(reservation.amount) >
              BigInt(budget.capacity)
          )
            throw new RuntimeLedgerError('budget_exhausted');
        }
        const { binding } = snapshot;
        await tx`
          insert into allrice_runtime_operations
            (id,organization_id,workspace_id,run_id,root_run_id,target_id,device_id,attempt_id,
             attempt_number,generation,fence,idempotency_key,initial_snapshot,snapshot,bridge_payload)
          values (${binding.attempt.operationId},${root.organization_id},${root.workspace_id},${binding.task.runId},
            ${root.root_run_id},${binding.execution.targetId},${binding.execution.deviceId},${binding.attempt.attemptId},
            ${binding.attempt.attemptNumber},${binding.attempt.generation},${binding.attempt.fence},
            ${snapshot.idempotencyKey},${json(tx, snapshot)},${json(tx, snapshot)},${json(tx, payload)})
        `;
        for (const r of reservations) {
          await tx`insert into allrice_runtime_reservations(operation_id,root_run_id,metric,accounting_id,amount)
            values(${binding.attempt.operationId},${root.root_run_id},${r.metric},${r.accountingId},${r.amount})`;
          await tx`update allrice_runtime_budgets set reserved=reserved+${r.amount} where root_run_id=${root.root_run_id} and metric=${r.metric}`;
        }
        const [row] = await tx<
          OperationRow[]
        >`select * from allrice_runtime_operations where id=${binding.attempt.operationId}`;
        const created = await append(
          tx,
          row!,
          decision?.status === 'waiting_user'
            ? { type: 'operation.waiting', reason: 'user' }
            : { type: 'operation.ready' },
        );
        const finalDecision = await options.admission({
          transaction: tx,
          binding: snapshot.binding,
          phase: 'create',
          now: await now(tx),
        });
        if (finalDecision?.status !== decision?.status)
          throw new RuntimeLedgerError('unavailable');
        ensureRootAdmits(root, await now(tx));
        return created;
      };
      // The A5 authority caller can retain its Host and task locks through
      // commit. A savepoint confines a failed claim even if that caller catches
      // the error and commits other work.
      return transaction ? transaction.savepoint(create) : db.begin(create);
    },

    async dispatch(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseOwner: string;
      leaseMs: number;
    }) {
      const owner = UuidSchema.parse(input.leaseOwner),
        duration = leaseDuration.parse(input.leaseMs);
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        return dispatchLocked(tx, root, row, owner, duration);
      });
    },

    async claimNextBridgeOperation(
      input: RuntimeBridgeClaimSupport & {
        scope: RuntimeScope;
        deviceId: string;
        leaseMs: number;
        recoverLeaseToken?: (binding: RuntimeActionBinding) => string;
      },
    ) {
      const scope = RuntimeScopeSchema.parse(input.scope),
        deviceId = UuidSchema.parse(input.deviceId),
        duration = leaseDuration.parse(input.leaseMs);
      // Select candidates without an operation lock; dispatch obtains canonical root→operation locks.
      const candidates = await db<
        { id: string }[]
      >`select id from allrice_runtime_operations
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and device_id=${deviceId}
          and (snapshot->>'status' in ('ready','waiting_user','waiting_device','waiting_dependency')
            or (${!!input.recoverLeaseToken} and snapshot->>'status'='dispatched' and lease_expires_at>clock_timestamp()))
          and (${input.supportsProjectDiagnostics === true} or not coalesce(bridge_payload->'arguments' ? 'diagnostics',false))
          and (${input.supportsNpmDependencies === true} or not coalesce(bridge_payload->'arguments' ? 'dependencies',false))
          and (${input.supportsSavedProjectSource === true} or not coalesce(bridge_payload->'arguments' ? 'projectSource',false))
          and (${input.supportsSandboxExecutionV1 === true} or not coalesce(bridge_payload ? 'executionBudget',false))
          and (${input.supportsSandboxNetworkV1 === true} or not coalesce(bridge_payload ? 'networkGrant',false))
          and (${input.supportsProjectPreparation === true} or not coalesce(bridge_payload->'arguments' ? 'projectPreparation',false))
          and (${input.supportsChangesetCandidate === true} or not coalesce(bridge_payload->'arguments' ? 'candidate',false))
          and (${input.supportsBackgroundServices === true} or not coalesce(bridge_payload->'arguments' ? 'background',false))
          and (${input.supportsFileSurvey === true} or not coalesce(bridge_payload->'arguments' ? 'survey',false))
          and (${input.supportsFileOrganization === true} or bridge_payload->'arguments'->>'comparisonScope' is distinct from 'file_organization')
          and (${input.supportsFileDerivation === true} or bridge_payload->>'capability' is distinct from 'local.file.derive')
          and snapshot->'binding'->>'action'=any(${[...BridgeCapabilities.filter((name) => name !== 'local.python.execute' && name !== 'local.pdf.read' && (input.supportsBinaryFiles || !name.startsWith('local.file.'))), ...(input.supportsLocalMcp ? ['local.mcp.discover', 'local.mcp.call'] : []), ...(input.supportsLocalCommand ? ['local.process.execute'] : []), ...(input.supportsManagedPython ? ['local.python.execute'] : []), ...(input.supportsPdfRead === true ? ['local.pdf.read'] : []), ...(input.supportsChangeset ? ['local.fs.changeset'] : [])]})
        order by updated_at,created_at,id limit 20`;
      for (const candidate of candidates) {
        try {
          return await db.begin(async (tx) => {
            const { root, row } = await lockOperation(tx, scope, candidate.id);
            return dispatchLocked(
              tx,
              root,
              row,
              deviceId,
              duration,
              input.recoverLeaseToken,
            );
          });
        } catch (error) {
          if (
            !(error instanceof RuntimeLedgerError) ||
            ![
              'invalid_state',
              'unavailable',
              'root_canceled',
              'deadline_exceeded',
              'budget_exhausted',
              'lease_lost',
            ].includes(error.code)
          )
            throw error;
          // Bounded fair scanning: updated_at includes the last unsuccessful
          // admission check. Rotate waiting/denied rows, never their binding or
          // approval, so >20 pending rows cannot starve later eligible work.
          await db`update allrice_runtime_operations set updated_at=clock_timestamp()
            where id=${candidate.id} and organization_id=${scope.organizationId}
              and workspace_id=${scope.workspaceId} and device_id=${deviceId}
              and snapshot->>'status' in ('ready','waiting_user','waiting_device','waiting_dependency','dispatched')`;
        }
      }
      return null;
    },

    async readOperation(scope: RuntimeScope, operationId: string) {
      return db.begin(async (tx) => {
        const { row } = await lockOperation(tx, scope, operationId);
        return row.snapshot;
      });
    },

    async exchangeLocalService(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      attempt: RuntimeAttemptRef;
      events: RuntimeLocalServiceEvent[];
      deliveryOnly?: boolean;
      sourceReceipts?: { updateId: string; sourceDigest: string }[];
    }) {
      const events = z
        .array(RuntimeLocalServiceEventSchema)
        .max(16)
        .parse(input.events);
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        verifyLease(row, input.leaseToken);
        if (
          !runtimeContractEqual(input.attempt, row.snapshot.binding.attempt) ||
          row.snapshot.binding.action !== 'local.process.execute'
        )
          throw new RuntimeLedgerError('scope_mismatch');
        const at = await now(tx);
        const command = RuntimeLocalCommandSchema.parse(row.bridge_payload);
        const continuing = !!command.arguments.background?.projectService;
        const [established] = continuing
          ? await tx<
              { id: string }[]
            >`select id from allrice_project_services where id=${row.id}`
          : [];
        let allowed = false;
        let stopReason: ProjectServiceStopReason = 'operation_not_continuing';
        if (
          row.snapshot.status === 'running' &&
          !row.snapshot.cancelRequestId &&
          row.lease_expires_at &&
          row.lease_expires_at > at
        ) {
          try {
            if (established) await currentProjectService(tx, row.id);
            else {
              ensureRootAdmits(root, at);
              await admit(tx, row, 'heartbeat', at);
              ensureRootAdmits(root, await now(tx));
            }
            allowed = true;
          } catch (error) {
            stopReason = projectServiceStopReason(error);
            /* A revoked/ended Run may still request a bounded stop, never more input. */
          }
        }
        const service = await exchangeLocalServiceLocked(tx, {
          snapshot: row.snapshot,
          payload: row.bridge_payload,
          rootDeadlineAt: root.deadline_at,
          events,
          allowed,
          stopReason,
          deliveryOnly: input.deliveryOnly === true,
          now: await now(tx),
        });
        if (
          service.acceptedSequence >= 0 &&
          row.snapshot.processId === null &&
          ['running', 'cancel_requested', 'unknown'].includes(
            row.snapshot.status,
          )
        )
          await append(tx, row, {
            type: 'operation.started',
            processId: row.id,
          });
        if (
          !input.deliveryOnly &&
          service.stopRequested &&
          row.snapshot.status === 'running' &&
          row.snapshot.cancelRequestId === null
        )
          await append(tx, row, {
            type: 'operation.cancel_requested',
            requestId: randomUUID(),
          });
        if (continuing && input.sourceReceipts?.length)
          for (const receipt of input.sourceReceipts)
            await applyProjectServiceSourceReceipt(tx, row.id, receipt);
        const [projectLease] = continuing
          ? await tx<
              { expires_at: Date; pending_update: unknown | null }[]
            >`select expires_at,pending_update from allrice_project_services where id=${row.id}`
          : [];
        let expiry = row.lease_expires_at ?? at;
        if (!input.deliveryOnly && allowed && !service.stopRequested) {
          if (!row.lease_expires_at || row.lease_expires_at <= (await now(tx)))
            throw new RuntimeLedgerError('lease_lost');
          expiry = new Date(
            Math.min(
              Date.parse(service.hardDeadlineAt),
              (await now(tx)).getTime() + 120_000,
              projectLease?.expires_at.getTime() ?? root.deadline_at.getTime(),
            ),
          );
          await tx`update allrice_runtime_operations set lease_expires_at=${expiry},updated_at=clock_timestamp() where id=${row.id}`;
          if (continuing) await currentProjectService(tx, row.id);
          else {
            await admit(tx, row, 'heartbeat', await now(tx));
            ensureRootAdmits(root, await now(tx));
          }
          await tx`update allrice_local_services set preview_heartbeat_at=clock_timestamp() where operation_id=${row.id}`;
          if (continuing)
            await tx`update allrice_project_services set heartbeat_at=clock_timestamp() where id=${row.id}`;
          const committedAt = await now(tx);
          if (expiry <= committedAt || row.lease_expires_at <= committedAt)
            throw new RuntimeLedgerError('lease_lost');
        }
        return {
          ...service,
          ...(continuing
            ? { acceptedSourceReceipts: input.sourceReceipts ?? [] }
            : {}),
          snapshot: row.snapshot,
          leaseExpiresAt: expiry.toISOString(),
          ...(projectLease
            ? {
                projectService: {
                  id: row.id,
                  expiresAt: projectLease.expires_at.toISOString(),
                  previewHost: process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX
                    ? projectPreviewHost(
                        row.id,
                        process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX,
                      )
                    : null,
                  sourceUpdate: projectLease.pending_update,
                },
              }
            : {}),
        };
      });
    },

    /** The existing operation lease carries one cloud ProjectService, including
     * a successful parent Run. It never renews a model or root budget. */
    async exchangeCloudProjectService(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      attempt: RuntimeAttemptRef;
      events: RuntimeLocalServiceEvent[];
      sourceReceipts?: { updateId: string; sourceDigest: string }[];
    }) {
      const events = z
        .array(RuntimeLocalServiceEventSchema)
        .max(16)
        .parse(input.events);
      return db.begin(async (tx) => {
        // The physical lease lasts five seconds. Lock contention must fail
        // closed rather than leave an authority renewal waiting indefinitely.
        await tx`set local statement_timeout='2500ms'`;
        await tx`set local lock_timeout='2000ms'`;
        const { row } = await lockOperation(tx, input.scope, input.operationId);
        verifyLease(row, input.leaseToken);
        if (
          row.snapshot.binding.action !== 'cloud.process.execute' ||
          !runtimeContractEqual(input.attempt, row.snapshot.binding.attempt)
        )
          throw new RuntimeLedgerError('scope_mismatch');
        const [stored] = await tx<
          {
            payload: unknown;
            container_id: string | null;
            service_events: RuntimeLocalServiceEvent[];
          }[]
        >`select i.payload,a.container_id,a.service_events from allrice_cloud_execution_inputs i join allrice_cloud_execution_attempts a on a.operation_id=i.operation_id where i.operation_id=${row.id} and a.lease_token=${input.leaseToken} for update of a`;
        const command = CloudProjectCommandSchema.parse(stored?.payload),
          config = command.arguments.background?.projectService;
        if (!stored || !config) throw new RuntimeLedgerError('unavailable');
        const [service] = await tx<
          {
            hard_deadline_at: Date;
            expires_at: Date;
            pending_update: unknown | null;
            stop_requested: boolean;
          }[]
        >`select * from allrice_project_services where id=${row.id} and backend='cloud' for update`;
        if (!service) throw new RuntimeLedgerError('unavailable');
        const at = await now(tx);
        let allowed = false;
        let stopReason: ProjectServiceStopReason = 'operation_not_continuing';
        if (
          row.snapshot.status === 'running' &&
          !row.snapshot.cancelRequestId &&
          row.lease_expires_at &&
          row.lease_expires_at > at
        ) {
          try {
            await currentProjectService(tx, row.id);
            allowed = true;
          } catch (error) {
            stopReason = projectServiceStopReason(error);
          }
        }
        const stopRequested = !allowed || service.stop_requested;
        const history = stored.service_events;
        for (const event of events) {
          if (
            event.processId !== row.id ||
            event.attemptId !== input.attempt.attemptId
          )
            throw new RuntimeLedgerError('scope_mismatch');
          const prior = history[event.sequence];
          if (prior) {
            if (!runtimeContractEqual(prior, event))
              throw new RuntimeLedgerError('receipt_conflict');
            continue;
          }
          if (event.sequence !== history.length)
            throw new RuntimeLedgerError('receipt_conflict');
          if (event.type === 'starting') {
            if (
              event.sequence !== 0 ||
              event.containerId !== stored.container_id ||
              event.hardDeadlineAt !== service.hard_deadline_at.toISOString()
            )
              throw new RuntimeLedgerError('receipt_conflict');
          } else if (event.type === 'ready') {
            if (
              !stored.container_id ||
              history.length !== 1 ||
              event.port !== config.port
            )
              throw new RuntimeLedgerError('receipt_conflict');
            if (!stopRequested)
              await tx`update allrice_cloud_execution_attempts set service_ready=true where operation_id=${row.id}`;
          } else throw new RuntimeLedgerError('invalid_state');
          history.push(event);
        }
        await tx`update allrice_cloud_execution_attempts set service_events=${json(tx, history)} where operation_id=${row.id}`;
        if (
          history.length &&
          row.snapshot.processId === null &&
          ['running', 'cancel_requested', 'unknown'].includes(
            row.snapshot.status,
          )
        )
          await append(tx, row, {
            type: 'operation.started',
            processId: row.id,
          });
        if (stopRequested) {
          if (!service.stop_requested) {
            const binding = row.snapshot.binding;
            await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
              values(${binding.task.scope.organizationId},${binding.task.scope.workspaceId},${binding.requestedBy.id},
                'runtime.project_service.stop_requested','runtime_operation',${row.id},'recorded',${service.expires_at <= at || service.hard_deadline_at <= at ? 'lease_expired' : stopReason},
                ${json(tx, { version: 1, backend: 'cloud', stage: 'service_heartbeat', runId: binding.task.runId })})`;
          }
          await tx`update allrice_project_services set stop_requested=true where id=${row.id}`;
          if (
            row.snapshot.status === 'running' &&
            !row.snapshot.cancelRequestId
          )
            await append(tx, row, {
              type: 'operation.cancel_requested',
              requestId: randomUUID(),
            });
        }
        for (const receipt of input.sourceReceipts ?? [])
          await applyProjectServiceSourceReceipt(tx, row.id, receipt);
        const [fresh] = await tx<
          { pending_update: unknown | null }[]
        >`select pending_update from allrice_project_services where id=${row.id}`;
        let expiry = row.lease_expires_at ?? at;
        if (allowed && !stopRequested) {
          if (!row.lease_expires_at || row.lease_expires_at <= (await now(tx)))
            throw new RuntimeLedgerError('lease_lost');
          expiry = new Date(
            Math.min(
              (await now(tx)).getTime() + 15_000,
              service.expires_at.getTime(),
              service.hard_deadline_at.getTime(),
            ),
          );
          if (expiry <= (await now(tx)))
            throw new RuntimeLedgerError('lease_lost');
          await tx`update allrice_runtime_operations set lease_expires_at=${expiry},updated_at=clock_timestamp() where id=${row.id}`;
          await currentProjectService(tx, row.id);
          await tx`update allrice_project_services set heartbeat_at=clock_timestamp() where id=${row.id}`;
          const committedAt = await now(tx);
          if (expiry <= committedAt || row.lease_expires_at <= committedAt)
            throw new RuntimeLedgerError('lease_lost');
        }
        return {
          hardDeadlineAt: service.hard_deadline_at.toISOString(),
          acceptedSequence: history.length - 1,
          stopRequested,
          leaseExpiresAt: expiry.toISOString(),
          snapshot: row.snapshot,
          projectService: {
            id: row.id,
            expiresAt: service.expires_at.toISOString(),
            sourceUpdate: fresh?.pending_update ?? null,
            previewHost: process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX
              ? projectPreviewHost(
                  row.id,
                  process.env.ALLRICE_PROJECT_PREVIEW_SUFFIX,
                )
              : null,
          },
        };
      });
    },

    async recordOutput(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      attempt: RuntimeAttemptRef;
      sequence: number;
      stream: 'stdout' | 'stderr';
      content: string;
    }) {
      const sequence = z.number().int().min(0).max(255).parse(input.sequence);
      const stream = z.enum(['stdout', 'stderr']).parse(input.stream);
      const content = z.string().max(65_536).parse(input.content);
      await db.begin(async (tx) => {
        const { row } = await lockOperation(tx, input.scope, input.operationId);
        verifyLease(row, input.leaseToken);
        if (
          !runtimeContractEqual(row.snapshot.binding.attempt, input.attempt) ||
          row.snapshot.binding.action !== 'local.process.execute'
        )
          throw new RuntimeLedgerError('scope_mismatch');
        const [prior] = await tx<
          { stream: string; content: string }[]
        >`select stream,content from allrice_runtime_operation_output where operation_id=${row.id} and sequence=${sequence}`;
        if (prior) {
          if (prior.stream !== stream || prior.content !== content)
            throw new RuntimeLedgerError('receipt_conflict');
          return;
        }
        const [size] = await tx<
          { next: number; bytes: string }[]
        >`select coalesce(max(sequence)+1,0)::int as next,coalesce(sum(octet_length(content)),0)::text as bytes from allrice_runtime_operation_output where operation_id=${row.id}`;
        if (
          sequence !== size?.next ||
          Number(size.bytes) + Buffer.byteLength(content) > 65_536
        )
          throw new RuntimeLedgerError('receipt_conflict');
        await tx`insert into allrice_runtime_operation_output(operation_id,sequence,stream,content) values(${row.id},${sequence},${stream},${content})`;
      });
    },

    /** Authenticated server adapter's immutable input lookup; never expose unredacted to models. */
    async readOperationInput(scope: RuntimeScope, operationId: string) {
      return db.begin(async (tx) => {
        const { row } = await lockOperation(tx, scope, operationId);
        return {
          snapshot: row.snapshot,
          bridgePayload:
            row.bridge_payload === null
              ? null
              : RuntimeBridgePayloadSchema.parse(row.bridge_payload),
        };
      });
    },

    async readReceipts(scope: RuntimeScope, operationId: string, limit = 200) {
      z.number().int().min(1).max(1000).parse(limit);
      return db.begin(async (tx) => {
        await lockOperation(tx, scope, operationId);
        return tx<
          {
            receipt_id: string;
            payload: unknown;
            disposition: string;
            received_at: Date;
          }[]
        >`
          select receipt_id,payload,disposition,received_at from allrice_runtime_operation_receipts
          where operation_id=${operationId} order by received_at,receipt_id limit ${limit}`;
      });
    },

    async readEvents(
      scope: RuntimeScope,
      operationId: string,
      afterSequence = -1,
      limit = 200,
    ) {
      z.number()
        .int()
        .min(-1)
        .max(Number.MAX_SAFE_INTEGER)
        .parse(afterSequence);
      z.number().int().min(1).max(1000).parse(limit);
      return db.begin(async (tx) => {
        await lockOperation(tx, scope, operationId);
        const rows = await tx<
          { payload: RuntimeOperationEvent }[]
        >`select payload from allrice_runtime_operation_events where operation_id=${operationId} and sequence>${afterSequence} order by sequence limit ${limit}`;
        return rows.map((row) =>
          RuntimeOperationEventSchema.parse(row.payload),
        );
      });
    },

    async startOperation(
      input: Omit<
        RuntimeLedgerReceipt,
        'signal' | 'deviceSequence' | 'evidence'
      >,
    ) {
      UuidSchema.parse(input.receiptId);
      const attempt = RuntimeAttemptRefSchema.parse(input.attempt);
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        verifyLease(row, input.leaseToken);
        const content = { attempt, kind: 'execution_preflight' };
        const [prior] = await tx<
          {
            payload: unknown;
            operation_id: string;
            disposition: 'applied' | 'stale' | 'conflict';
          }[]
        >`select payload,operation_id,disposition from allrice_runtime_operation_receipts where receipt_id=${input.receiptId}`;
        if (prior) {
          if (
            prior.operation_id !== row.id ||
            !runtimeContractEqual(prior.payload, content)
          )
            throw new RuntimeLedgerError('receipt_conflict');
          return { snapshot: row.snapshot, mayExecute: false };
        }
        if (!runtimeContractEqual(attempt, row.snapshot.binding.attempt))
          throw new RuntimeLedgerError('lease_lost');
        const at = await now(tx);
        ensureRootAdmits(root, at);
        await assertAdmissionRoot(tx, root, row);
        if (
          !row.lease_expires_at ||
          row.lease_expires_at <= at ||
          row.snapshot.status !== 'dispatched'
        )
          throw new RuntimeLedgerError('lease_lost');
        await admit(tx, row, 'heartbeat', at);
        const admittedAt = await now(tx);
        ensureRootAdmits(root, admittedAt);
        if (row.lease_expires_at <= admittedAt)
          throw new RuntimeLedgerError('lease_lost');
        await append(tx, row, { type: 'operation.started', processId: null });
        await tx`insert into allrice_runtime_operation_receipts(receipt_id,operation_id,payload,disposition) values(${input.receiptId},${row.id},${json(tx, content)},'applied')`;
        await admit(tx, row, 'heartbeat', await now(tx));
        const committedAt = await now(tx);
        ensureRootAdmits(root, committedAt);
        if (row.lease_expires_at <= committedAt)
          throw new RuntimeLedgerError('lease_lost');
        return { snapshot: row.snapshot, mayExecute: true };
      });
    },

    async heartbeat(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      leaseMs: number;
    }) {
      const duration = leaseDuration.parse(input.leaseMs);
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        verifyLease(row, input.leaseToken);
        const at = await now(tx);
        ensureRootAdmits(root, at);
        await assertAdmissionRoot(tx, root, row);
        if (
          !row.lease_expires_at ||
          row.lease_expires_at <= at ||
          !['dispatched', 'running'].includes(row.snapshot.status)
        )
          throw new RuntimeLedgerError('lease_lost');
        await admit(tx, row, 'heartbeat', at, true);
        const admittedAt = await now(tx);
        ensureRootAdmits(root, admittedAt);
        if (row.lease_expires_at <= admittedAt)
          throw new RuntimeLedgerError('lease_lost');
        const expiresAt = new Date(
          Math.min(admittedAt.getTime() + duration, root.deadline_at.getTime()),
        );
        await tx`update allrice_runtime_operations set lease_expires_at=${expiresAt},updated_at=clock_timestamp() where id=${row.id}`;
        await admit(tx, row, 'heartbeat', await now(tx), true);
        const committedAt = await now(tx);
        ensureRootAdmits(root, committedAt);
        if (expiresAt <= committedAt || row.lease_expires_at <= committedAt)
          throw new RuntimeLedgerError('lease_lost');
        return {
          snapshot: row.snapshot,
          leaseExpiresAt: expiresAt.toISOString(),
        };
      });
    },

    async exchangeSandboxExecutionBudget(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      attempt: RuntimeAttemptRef;
      renewal?: SandboxExecutionRenewal;
    }) {
      if (!options.resolveSandboxExecutionBudget)
        throw new RuntimeLedgerError('unavailable');
      const attempt = RuntimeAttemptRefSchema.parse(input.attempt);
      const renewal =
        input.renewal === undefined
          ? undefined
          : SandboxExecutionRenewalSchema.parse(input.renewal);
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        verifyLease(row, input.leaseToken);
        if (!runtimeContractEqual(attempt, row.snapshot.binding.attempt))
          throw new RuntimeLedgerError('lease_lost');
        const at = await now(tx);
        ensureRootAdmits(root, at);
        await assertAdmissionRoot(tx, root, row);
        if (
          row.snapshot.status !== 'running' ||
          !row.lease_expires_at ||
          row.lease_expires_at <= at
        )
          throw new RuntimeLedgerError('lease_lost');
        await admit(tx, row, 'heartbeat', at);
        const spec = SandboxExecutionBudgetSpecSchema.parse(
          await options.resolveSandboxExecutionBudget!({
            transaction: tx,
            binding: row.snapshot.binding,
          }),
        );
        const beganAt = (await now(tx)).getTime();
        const prior =
          row.execution_budget == null
            ? undefined
            : SandboxExecutionBudgetStateSchema.parse(row.execution_budget);
        if (prior && !runtimeContractEqual(prior.spec, spec))
          throw Error('SANDBOX_EXECUTION_POLICY_CHANGED');
        if (prior && beganAt >= prior.deadlineAt)
          throw Error('SANDBOX_EXECUTION_DEADLINE');
        if (renewal && !prior) throw Error('SANDBOX_EXECUTION_NOT_STARTED');
        const state = prior
          ? renewal
            ? renewSandboxExecutionBudget(
                prior,
                renewal,
                beganAt,
                root.deadline_at.getTime(),
              )
            : prior
          : startSandboxExecutionBudget(
              spec,
              beganAt,
              root.deadline_at.getTime(),
            );
        await tx`update allrice_runtime_operations set execution_budget=${json(tx, state)},updated_at=clock_timestamp() where id=${row.id}`;
        // Recheck after waits/writes just as the existing operation heartbeat.
        await admit(tx, row, 'heartbeat', await now(tx));
        const committedAt = await now(tx);
        ensureRootAdmits(root, committedAt);
        if (
          row.lease_expires_at <= committedAt ||
          state.deadlineAt <= committedAt.getTime()
        )
          throw new RuntimeLedgerError('lease_lost');
        return state;
      });
    },

    async recordReceipt(input: RuntimeLedgerReceipt, transaction?: Tx) {
      UuidSchema.parse(input.receiptId);
      const content = receiptContent(input);
      bounded(content);
      runtimeLedgerInputDigest(content); // Refuse non-JSON evidence instead of silently dropping it.
      // A device reports facts, never server scheduling or authorization intents.
      if (
        ![
          'operation.started',
          'operation.transport_ack',
          'operation.uncertain',
          'operation.outcome',
          'operation.stopped',
        ].includes(content.signal.type)
      )
        throw new RuntimeLedgerError('invalid_state');
      const record = async (tx: Tx) => {
        const { row } = await lockOperation(tx, input.scope, input.operationId);
        if (transaction && row.snapshot.binding.policy.source !== 'd-entry-a5')
          throw new RuntimeLedgerError('scope_mismatch');
        verifyLease(row, input.leaseToken); // Expired/revoked leases may still deliver facts, never new execution.
        const [previous] = await tx<
          {
            payload: unknown;
            operation_id: string;
            disposition: 'applied' | 'stale' | 'conflict';
          }[]
        >`select payload,operation_id,disposition from allrice_runtime_operation_receipts where receipt_id=${input.receiptId}`;
        if (previous) {
          if (
            previous.operation_id !== row.id ||
            !runtimeContractEqual(previous.payload, content)
          )
            throw new RuntimeLedgerError('receipt_conflict');
          return {
            snapshot: row.snapshot,
            disposition:
              previous.disposition === 'applied'
                ? ('duplicate' as const)
                : previous.disposition,
          };
        }
        let disposition: 'applied' | 'stale' | 'conflict' = 'applied';
        if (
          !runtimeContractEqual(content.attempt, row.snapshot.binding.attempt)
        )
          disposition = 'stale';
        else {
          await options.assertReceiptEvidence?.({
            transaction: tx,
            binding: row.snapshot.binding,
            receipt: input,
          });
          if (
            row.bridge_payload !== null &&
            ['operation.outcome', 'operation.stopped'].includes(
              content.signal.type,
            )
          ) {
            const payload = RuntimeBridgePayloadSchema.parse(
              row.bridge_payload,
            );
            if (
              payload.capability.startsWith('local.file.') &&
              payload.capability !== 'local.file.derive' &&
              content.signal.type === 'operation.outcome' &&
              content.signal.result.status === 'succeeded'
            ) {
              const filePayload = LocalFilePayloadSchema.parse(payload);
              const evidence = content.evidence as { output?: unknown } | null;
              const output = LocalFileResultSchema.parse(evidence?.output);
              if (
                !localFileResultMatchesPayload(filePayload, output) ||
                content.signal.result.effects !==
                  (output.status === 'inspected' ? 'none' : 'applied')
              )
                throw new RuntimeLedgerError('invalid_state');
              if (output.status === 'uploaded') {
                const [stored] =
                  await tx`select id from allrice_storage_objects where id=${output.object!.objectId}
                  and organization_id=${row.snapshot.binding.task.scope.organizationId} and workspace_id=${row.snapshot.binding.task.scope.workspaceId}
                  and owner_id=${row.snapshot.binding.requestedBy.id} and state='ready' and checksum=${output.file.checksum}
                  and size_bytes=${output.file.sizeBytes} and media_type=${output.file.mediaType}`;
                if (!stored) throw new RuntimeLedgerError('invalid_state');
              }
            }
            if (payload.capability === 'local.file.derive') {
              const success =
                content.signal.type === 'operation.outcome' &&
                content.signal.result.status === 'succeeded';
              const effects =
                content.signal.type === 'operation.outcome'
                  ? content.signal.result.effects
                  : content.signal.type === 'operation.stopped'
                    ? content.signal.effects
                    : 'none';
              if (success) {
                const output = FileDerivationResultSchema.parse(
                  (content.evidence as { output?: unknown } | null)?.output,
                );
                if (
                  !fileDerivationResultMatches(payload, output) ||
                  effects !== (output.status === 'listed' ? 'none' : 'applied')
                )
                  throw new RuntimeLedgerError('invalid_state');
                if (output.object) {
                  const [stored] =
                    await tx`select id from allrice_storage_objects where id=${output.object.objectId}
                    and organization_id=${row.snapshot.binding.task.scope.organizationId} and workspace_id=${row.snapshot.binding.task.scope.workspaceId}
                    and owner_id=${row.snapshot.binding.requestedBy.id} and state='ready' and checksum=${output.object.checksum}
                    and size_bytes=${output.object.sizeBytes} and media_type=${output.object.mediaType}`;
                  if (!stored) throw new RuntimeLedgerError('invalid_state');
                }
              } else if (effects !== 'none')
                throw new RuntimeLedgerError('invalid_state');
            }
            if (
              payload.capability === 'local.process.execute' &&
              payload.arguments.projectPreparation
            ) {
              const result = RuntimeLocalCommandResultSchema.safeParse(
                (content.evidence as { output?: unknown } | null)?.output,
              );
              const success =
                content.signal.type === 'operation.outcome' &&
                content.signal.result.status === 'succeeded';
              const effects =
                content.signal.type === 'operation.outcome'
                  ? content.signal.result.effects
                  : content.signal.type === 'operation.stopped'
                    ? content.signal.effects
                    : 'none';
              if (
                effects !== 'none' ||
                (success && !result.success) ||
                (result.success &&
                  (!localProjectResultMatchesPayload(payload, result.data) ||
                    (success &&
                      (result.data.reason !== 'exited' ||
                        result.data.exitCode !== 0))))
              )
                throw new RuntimeLedgerError('invalid_state');
            }
            if (
              payload.capability === 'local.process.execute' &&
              payload.arguments.candidate
            ) {
              const evidence = content.evidence as { output?: unknown } | null;
              const result = RuntimeLocalCommandResultSchema.safeParse(
                evidence?.output,
              );
              const success =
                content.signal.type === 'operation.outcome' &&
                content.signal.result.status === 'succeeded';
              // A pre-execution rejection may have only an error code, never
              // a fabricated process receipt. It cannot establish verification.
              if (
                (content.signal.type === 'operation.outcome' &&
                  content.signal.result.effects !== 'none') ||
                (content.signal.type === 'operation.stopped' &&
                  content.signal.effects !== 'none') ||
                (success && !result.success) ||
                (result.success &&
                  (result.data.imageDigest !== payload.arguments.imageDigest ||
                    !runtimeContractEqual(
                      result.data.candidate,
                      localCommandCandidateEvidence(payload),
                    ) ||
                    (success &&
                      (result.data.reason !== 'exited' ||
                        result.data.exitCode !== 0))))
              )
                throw new RuntimeLedgerError('invalid_state');
            }
            if (payload.capability === 'local.python.execute') {
              const result = RuntimeLocalPythonResultSchema.safeParse(
                (content.evidence as { output?: unknown } | null)?.output,
              );
              const success =
                content.signal.type === 'operation.outcome' &&
                content.signal.result.status === 'succeeded';
              if (
                (success &&
                  (!result.success ||
                    result.data.reason !== 'exited' ||
                    result.data.exitCode !== 0)) ||
                (result.success &&
                  !localPythonResultMatchesPayload(payload, result.data)) ||
                (content.signal.type === 'operation.outcome' &&
                  content.signal.result.effects !== 'none') ||
                (content.signal.type === 'operation.stopped' &&
                  content.signal.effects !== 'none')
              )
                throw new RuntimeLedgerError('invalid_state');
              if (result.success)
                for (const file of result.data.artifacts) {
                  const [stored] =
                    await tx`select id from allrice_storage_objects where id=${file.objectId}
                  and organization_id=${row.snapshot.binding.task.scope.organizationId} and workspace_id=${row.snapshot.binding.task.scope.workspaceId}
                  and owner_id=${row.snapshot.binding.requestedBy.id} and state='ready' and checksum=${file.checksum} and size_bytes=${file.sizeBytes} and media_type=${file.mediaType}`;
                  if (!stored) throw new RuntimeLedgerError('invalid_state');
                }
            }
            if (payload.capability === 'local.pdf.read') {
              const output = (content.evidence as { output?: unknown } | null)
                ?.output;
              const result = RuntimeLocalPdfResultSchema.safeParse(output);
              const preExecution =
                output !== null &&
                typeof output === 'object' &&
                !('type' in output) &&
                'errorCode' in output &&
                typeof output.errorCode === 'string' &&
                pdfPreExecutionDenials.has(output.errorCode);
              const success =
                content.signal.type === 'operation.outcome' &&
                content.signal.result.status === 'succeeded';
              if (
                (success &&
                  (!result.success ||
                    result.data.document === null ||
                    !result.data.process.stopped)) ||
                (result.success &&
                  (!localPdfResultMatchesPayload(result.data, payload) ||
                    !result.data.process.stopped ||
                    result.data.process.reason === 'process_unknown')) ||
                (result.success &&
                  content.signal.type === 'operation.outcome' &&
                  content.signal.result.status !== 'succeeded' &&
                  result.data.document !== null) ||
                (content.signal.type === 'operation.stopped' &&
                  (!result.success ||
                    result.data.document !== null ||
                    result.data.process.reason !== 'canceled')) ||
                (!result.success &&
                  !success &&
                  content.signal.type === 'operation.outcome' &&
                  !preExecution) ||
                (content.signal.type === 'operation.outcome' &&
                  content.signal.result.effects !== 'none') ||
                (content.signal.type === 'operation.stopped' &&
                  content.signal.effects !== 'none')
              )
                throw new RuntimeLedgerError('invalid_state');
            }
          }
          if (
            row.bridge_payload !== null &&
            [
              'operation.outcome',
              'operation.stopped',
              'operation.uncertain',
            ].includes(content.signal.type)
          ) {
            const payload = RuntimeBridgePayloadSchema.parse(
              row.bridge_payload,
            );
            if (
              payload.capability === 'local.fs.changeset' &&
              payload.arguments.comparisonScope === 'file_organization'
            ) {
              const output = (content.evidence as { output?: unknown } | null)
                ?.output;
              const parsed = ChangesetExecutionResultSchema.safeParse(output);
              const signal = content.signal;
              // A rejected start or a crash can lack file evidence; it can never prove applied effects.
              if (!parsed.success) {
                if (
                  output !== undefined ||
                  (signal.type !== 'operation.uncertain' &&
                    !(
                      signal.type === 'operation.outcome' &&
                      signal.result.status === 'failed' &&
                      signal.result.effects === 'none'
                    ))
                )
                  throw new RuntimeLedgerError('invalid_state');
              } else {
                const files = parsed.data.files,
                  applied = files.filter((f) => f.status === 'applied').length,
                  uncertain = files.some((f) =>
                    ['unknown', 'prepared'].includes(f.status),
                  );
                const consistent =
                  signal.type === 'operation.uncertain'
                    ? uncertain
                    : signal.type === 'operation.stopped'
                      ? signal.effects === 'none' &&
                        !applied &&
                        !uncertain &&
                        files.some((f) => f.status === 'canceled')
                      : signal.type === 'operation.outcome' &&
                        !uncertain &&
                        signal.result.status ===
                          (applied === files.length
                            ? 'succeeded'
                            : applied
                              ? 'partial'
                              : 'failed') &&
                        signal.result.effects ===
                          (applied === files.length
                            ? 'applied'
                            : applied
                              ? 'partial'
                              : 'none');
                if (
                  !consistent ||
                  !fileOrganizationResultMatches(payload, parsed.data)
                )
                  throw new RuntimeLedgerError('invalid_state');
              }
            }
          }
          if (
            content.signal.type === 'operation.stopped' &&
            row.snapshot.status === 'running' &&
            row.snapshot.binding.action === 'cloud.process.execute'
          ) {
            const [service] =
              await tx`select id from allrice_project_services where id=${row.id} and backend='cloud'`;
            if (service)
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: randomUUID(),
              });
            else {
              // A Worker can physically stop a finite command before a user
              // cancel reaches the ledger. Reconcile only this attempt's
              // durable stop fact; never cancel the root or its replacement Job.
              const [journal] = await tx<
                {
                  container_id: string | null;
                  outcome: {
                    containerId?: unknown;
                    stopped?: unknown;
                    reason?: unknown;
                  } | null;
                }[]
              >`select container_id,outcome from allrice_cloud_execution_attempts
                where operation_id=${row.id} and lease_token=${input.leaseToken}`;
              if (
                content.signal.effects !== 'none' ||
                !journal?.container_id ||
                journal.outcome?.containerId !== journal.container_id ||
                journal.outcome.stopped !== true ||
                journal.outcome.reason !== 'canceled'
              )
                throw new RuntimeLedgerError('invalid_state');
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: input.receiptId,
              });
            }
          }
          // A finite service may be stopped locally (Bridge shutdown/lease
          // loss) before the server saw a stop request. Preserve the targeted
          // intent and then its authenticated actual stop fact; never cancel
          // the entire Run or infer process termination from intent alone.
          if (
            content.signal.type === 'operation.stopped' &&
            row.snapshot.status === 'running' &&
            row.bridge_payload !== null
          ) {
            const payload = RuntimeBridgePayloadSchema.parse(
              row.bridge_payload,
            );
            if (
              payload.capability === 'local.process.execute' &&
              payload.arguments.background
            ) {
              const evidence = input.evidence as
                { output?: unknown } | null | undefined;
              const result = RuntimeLocalCommandResultSchema.safeParse(
                evidence?.output,
              );
              const [service] = await tx<
                { container_id: string | null }[]
              >`select container_id from allrice_local_services where operation_id=${row.id}`;
              if (
                !result.success ||
                !['canceled', 'lease_lost'].includes(result.data.reason) ||
                result.data.containerId !== service?.container_id ||
                result.data.imageDigest !== payload.arguments.imageDigest
              )
                throw new RuntimeLedgerError('invalid_state');
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: input.receiptId,
              });
            } else if (payload.capability === 'local.python.execute') {
              const result = RuntimeLocalPythonResultSchema.safeParse(
                (input.evidence as { output?: unknown } | null)?.output,
              );
              if (
                !result.success ||
                content.signal.effects !== 'none' ||
                !['canceled', 'lease_lost'].includes(result.data.reason) ||
                !localPythonResultMatchesPayload(payload, result.data)
              )
                throw new RuntimeLedgerError('invalid_state');
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: input.receiptId,
              });
            } else if (payload.capability === 'local.pdf.read') {
              const result = RuntimeLocalPdfResultSchema.safeParse(
                (input.evidence as { output?: unknown } | null)?.output,
              );
              if (
                !result.success ||
                content.signal.effects !== 'none' ||
                !result.data.process.stopped ||
                result.data.document !== null ||
                result.data.process.reason !== 'canceled' ||
                !localPdfResultMatchesPayload(result.data, payload)
              )
                throw new RuntimeLedgerError('invalid_state');
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: input.receiptId,
              });
            } else if (payload.capability === 'local.process.execute') {
              // Desktop pause also stops foreground commands without a prior
              // server cancellation request. Accept only the same immutable
              // attempt/lease's actual isolated-copy stop evidence; this is
              // fact reconciliation, never permission to start/replay work.
              const evidence = input.evidence as
                { output?: unknown } | null | undefined;
              const result = RuntimeLocalCommandResultSchema.safeParse(
                evidence?.output,
              );
              if (
                !result.success ||
                content.signal.effects !== 'none' ||
                !['canceled', 'lease_lost'].includes(result.data.reason) ||
                result.data.imageDigest !== payload.arguments.imageDigest ||
                !localProjectResultMatchesPayload(payload, result.data)
              )
                throw new RuntimeLedgerError('invalid_state');
              await append(tx, row, {
                type: 'operation.cancel_requested',
                requestId: input.receiptId,
              });
            }
          }
          try {
            advanceRuntimeOperation(row.snapshot, content.signal);
          } catch {
            disposition = 'conflict';
          }
          if (disposition === 'applied') await append(tx, row, content.signal);
        }
        await tx`insert into allrice_runtime_operation_receipts(receipt_id,operation_id,payload,disposition)
          values(${input.receiptId},${row.id},${json(tx, content)},${disposition})`;
        return { snapshot: row.snapshot, disposition };
      };
      return transaction ? transaction.savepoint(record) : db.begin(record);
    },

    async expireLeases(scope: RuntimeScope, rootRunId: string) {
      return db.begin(async (tx) => {
        const root = await lockRoot(tx, scope, rootRunId);
        if (root.deadline_at <= (await now(tx)))
          await cancelLocked(tx, root, randomUUID(), 'deadline');
        const rows = await tx<
          OperationRow[]
        >`select * from allrice_runtime_operations where root_run_id=${rootRunId} and lease_expires_at<=clock_timestamp()
          and snapshot->>'status' in ('dispatched','running','cancel_requested') order by id for update`;
        for (const row of rows)
          await append(tx, row, {
            type: 'operation.uncertain',
            reason: 'lease_lost',
          });
        return rows.map((row) => row.snapshot);
      });
    },

    /** Fence an A5 orphan against concurrent transport heartbeats before
     * inspecting/stopping its physical backend. An unknown ledger state
     * prevents further renewal and preserves the need for exact cleanup. */
    async fenceDEntryCloudRecovery(input: {
      scope: RuntimeScope;
      operationId: string;
      leaseToken: string;
      attempt: RuntimeAttemptRef;
    }) {
      return db.begin(async (tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        const { binding, status } = row.snapshot;
        if (
          binding.policy.source !== 'd-entry-a5' ||
          binding.execution.targetKind !== 'cloud_sandbox' ||
          binding.action !== 'cloud.process.execute' ||
          !runtimeContractEqual(binding.attempt, input.attempt)
        )
          throw new RuntimeLedgerError('scope_mismatch');
        verifyLease(row, input.leaseToken);
        const [journal] = await tx`select a.operation_id
          from allrice_cloud_execution_attempts a
          join allrice_cloud_execution_inputs i on i.operation_id=a.operation_id
          where a.operation_id=${row.id} and a.lease_token=${input.leaseToken}
            and a.cleanup_confirmed_at is null and i.a5_call_id=${binding.policy.snapshotId}
            and i.organization_id=${input.scope.organizationId}
            and i.workspace_id=${input.scope.workspaceId} and i.run_id=${binding.task.runId}
          for share of a,i`;
        if (!journal) return false;
        const at = await now(tx);
        if (
          ['dispatched', 'running'].includes(status) &&
          !row.snapshot.cancelRequestId &&
          !root.cancel_request_id &&
          root.deadline_at > at &&
          row.lease_expires_at &&
          row.lease_expires_at > at
        )
          return false;
        if (['dispatched', 'running', 'cancel_requested'].includes(status))
          await append(tx, row, {
            type: 'operation.uncertain',
            reason: 'receipt_missing',
          });
        return (
          status === 'unknown' ||
          row.snapshot.status === 'unknown' ||
          isTerminalRuntimeOperationStatus(status)
        );
      });
    },

    async cancelRoot(
      scope: RuntimeScope,
      rootRunId: string,
      requestId: string,
      transaction?: Tx,
    ) {
      UuidSchema.parse(requestId);
      const apply = async (tx: Tx) => {
        const root = await lockRoot(tx, scope, rootRunId);
        // Intention only; no operation or process is declared stopped here.
        return cancelLocked(tx, root, requestId, 'user_request');
      };
      // Join the caller's transaction when given (its authorization reads and
      // this cancellation commit together) instead of borrowing a second pool
      // connection.
      return transaction ? apply(transaction) : db.begin(apply);
    },

    /** Skill revocation cancels the exact operation, keeping the root and
     * sibling operations available. Only a backend receipt can settle a
     * previously leased operation. Failed dispatch can limit cleanup to an
     * unleased operation in the same transaction that checks the lease. */
    async cancelDEntryOperation(
      scope: RuntimeScope,
      operationId: string,
      requestId: string,
      transaction?: Tx,
      options?: { onlyUnleased: boolean },
    ) {
      UuidSchema.parse(requestId);
      const apply = async (tx: Tx) => {
        const { row } = await lockOperation(tx, scope, operationId);
        if (row.snapshot.binding.policy.source !== 'd-entry-a5')
          throw new RuntimeLedgerError('scope_mismatch');
        if (options?.onlyUnleased && row.lease_token_hash !== null)
          return row.snapshot;
        await cancelOperationRows(tx, [row], requestId);
        return row.snapshot;
      };
      return transaction ? apply(transaction) : db.begin(apply);
    },

    async settleUsage(
      input: {
        scope: RuntimeScope;
        operationId: string;
        leaseToken: string;
        observation: RuntimeUsageObservation;
      },
      transaction?: Tx,
    ) {
      const observation = RuntimeUsageObservationSchema.parse(
        input.observation,
      );
      const settle = async (tx: Tx) => {
        const { root, row } = await lockOperation(
          tx,
          input.scope,
          input.operationId,
        );
        verifyLease(row, input.leaseToken);
        const [reservation] = await tx<
          {
            accounting_id: string;
            amount: string;
            settled_amount: string | null;
            observation: RuntimeUsageObservation | null;
          }[]
        >`select * from allrice_runtime_reservations where operation_id=${row.id} and metric=${observation.metric}`;
        const [budget] = await tx<
          BudgetRow[]
        >`select * from allrice_runtime_budgets where root_run_id=${root.root_run_id} and metric=${observation.metric}`;
        if (
          !reservation ||
          !budget ||
          !runtimeContractEqual(observation.task, row.snapshot.binding.task) ||
          observation.accountingBoundary.kind !== 'operation' ||
          !runtimeContractEqual(
            observation.accountingBoundary.attempt,
            row.snapshot.binding.attempt,
          ) ||
          observation.accountingId !== reservation.accounting_id ||
          !runtimeContractEqual(observation.source, budget.source) ||
          observation.unit !== budget.unit ||
          observation.currency !== budget.currency ||
          observation.aggregation !== 'self_only' ||
          observation.state !== 'settled' ||
          observation.mode !== 'cumulative' ||
          observation.quality !== 'measured' ||
          observation.amount === null
        )
          throw new RuntimeLedgerError('invalid_usage');
        if (reservation.observation) {
          if (!runtimeContractEqual(reservation.observation, observation))
            throw new RuntimeLedgerError('receipt_conflict');
          return { duplicate: true };
        }
        if (!isTerminalRuntimeOperationStatus(row.snapshot.status))
          throw new RuntimeLedgerError('invalid_state');
        // Keep unknown/estimated usage distinct from measured receipts. Exceeding
        // a historical capacity is telemetry, not a reason to stop the task.
        const reserved = BigInt(budget.reserved) - BigInt(reservation.amount);
        const spent = BigInt(budget.spent) + BigInt(observation.amount);
        if (reserved + spent > BigInt(Number.MAX_SAFE_INTEGER))
          throw new RuntimeLedgerError('invalid_usage');
        await tx`update allrice_runtime_reservations set settled_amount=${observation.amount},observation_id=${observation.observationId},observation=${json(tx, observation)} where operation_id=${row.id} and metric=${observation.metric}`;
        await tx`update allrice_runtime_budgets set reserved=${String(reserved)},spent=${String(spent)} where root_run_id=${root.root_run_id} and metric=${observation.metric}`;
        if (
          !isObservedExecutionMetric(observation.metric) &&
          reserved + spent > BigInt(budget.capacity)
        )
          await cancelLocked(tx, root, randomUUID(), 'budget_exhausted');
        return { duplicate: false };
      };
      return transaction ? settle(transaction) : db.begin(settle);
    },

    async readBudget(scope: RuntimeScope, rootRunId: string) {
      return db.begin(async (tx) => {
        const root = await lockRoot(tx, scope, rootRunId);
        const budgets = await tx<
          BudgetRow[]
        >`select * from allrice_runtime_budgets where root_run_id=${rootRunId} order by metric`;
        const unresolved = await tx<
          { metric: string; count: string }[]
        >`select metric,count(*) from allrice_runtime_reservations where root_run_id=${rootRunId} and observation_id is null group by metric`;
        return {
          cancelRequestId: root.cancel_request_id,
          cancelReason: root.cancel_reason,
          deadlineAt: root.deadline_at.toISOString(),
          budgets: budgets.map((row) => ({
            metric: row.metric,
            unit: row.unit,
            currency: row.currency,
            capacity: Number(row.capacity),
            reserved: Number(row.reserved),
            spent: Number(row.spent),
            // spent is only confirmed settlements, NOT a total usage estimate.
            unresolvedReservations: Number(
              unresolved.find((item) => item.metric === row.metric)?.count ?? 0,
            ),
            usageComplete: !unresolved.some(
              (item) => item.metric === row.metric,
            ),
          })),
        };
      });
    },
  };
}
