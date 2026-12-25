import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  dEntryTaskWakeChannel,
  stageDEntryTaskWake,
} from './d-entry-task-queue/wakeups.ts';
import {
  PlatformPersonVmPolicySchema,
  UuidSchema,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  readPlatformPersonVmConfiguration,
  type DEntryAccountExecutionFence,
  type DEntryAccountExecutionKey,
  type DEntryAccountExecutionStage,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
  type DEntryAccountRecoveryState,
  type DEntryAccountRecoveryDecision,
  type DEntryAccountVm,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type { ISql, TransactionSql } from 'postgres';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  PersonVmError,
} from '@allrice/person-vm';
import {
  getDatabase,
  getDiagnosticsDatabase,
  withDatabaseShortRead,
  withDatabaseShortReadProjection,
} from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { activeDEntryA2Write } from './d-entry-a2-write-activity.ts';
import {
  hasUnfinishedDEntryA2Writes,
  recordLockedDEntryA2ScheduleWrite,
  settleDEntryA2WritesAfterVmStop,
} from './d-entry-a2-write-revocation.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import type { DEntryTaskExecutionTransition } from './d-entry-task-queue.ts';
import { lockQuota } from './d-entry-task-queue/sql.ts';

type HostPhase = 'starting' | 'running' | 'stopping' | 'stopped';
type StopReason = 'idle' | 'crash';
type HostRow = {
  organization_id: string;
  person_id: string;
  vm_id: string;
  instance_id: string;
  lease_epoch: string;
  generation: string;
  phase: HostPhase;
  job_id: string | null;
  stop_reason: StopReason | null;
  stop_id: string | null;
  stop_freeze_owner: string | null;
  stop_dispatched: boolean;
  last_activity_at: Date;
};

function hostRecord(row: HostRow) {
  return {
    key: {
      organizationId: row.organization_id,
      personId: row.person_id,
      vmId: row.vm_id,
      instanceId: row.instance_id,
      leaseEpoch: Number(row.lease_epoch),
      generation: row.generation,
    },
    phase: row.phase,
    jobId: row.job_id,
    stopReason: row.stop_reason,
    stopId: row.stop_id,
    stopFreezeOwner: row.stop_freeze_owner,
    stopDispatched: row.stop_dispatched,
    lastActivityAt: row.last_activity_at,
  };
}

export type DEntryAccountHostRecord = ReturnType<typeof hostRecord>;

type ExecutionRow = {
  execution_id: string;
  native_session_id: string;
  vm_id: string;
  generation: string;
  stage: DEntryAccountExecutionStage;
  message_id: string | null;
  cursor: string | null;
  recovery: DEntryAccountRecoveryState | null;
  recovery_cursor: string | null;
  recovery_generation: string | null;
  superseded_by: string | null;
};

function execution(row: ExecutionRow): DEntryAccountExecutionFence {
  return {
    executionId: row.execution_id,
    nativeSessionId: row.native_session_id,
    vmId: row.vm_id,
    generation: row.generation,
    stage: row.stage,
    messageId: row.message_id,
    cursor: row.cursor === null ? null : Number(row.cursor),
  };
}

type ExecutionProgress =
  | { stage: 'dispatching' | 'effect-unknown' | 'finished' }
  | { stage: 'accepted'; messageId: string; cursor: number }
  | { stage: 'streaming'; cursor: number };

const allowedPrevious: Record<
  ExecutionProgress['stage'],
  readonly DEntryAccountExecutionStage[]
> = {
  dispatching: ['claimed'],
  accepted: ['dispatching'],
  streaming: ['accepted', 'streaming'],
  'effect-unknown': ['dispatching', 'accepted', 'streaming'],
  // A5 must supply terminal evidence before recording a finish, including
  // resolution of any external-unknown charge or write.
  finished: ['accepted', 'streaming', 'effect-unknown'],
};

export class DEntryAccountHostFenceError extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_HOST_FENCE');
  }
}

export class DEntryAccountHostLeaseBusy extends DEntryAccountHostFenceError {
  override readonly name = 'DEntryAccountHostLeaseBusy';
}

function denied(): never {
  throw new DEntryAccountHostFenceError();
}

type WriteTimeouts = { lifetime: string; idle: string };
const shortWriteTimeouts = new WeakMap<
  ISql,
  { before: WriteTimeouts; applied: WriteTimeouts }
>();

/** Keep pure SQL writes bounded even when the Worker cannot run its timers. */
export async function capDEntryAccountWriteTransaction(tx: ISql) {
  const [limits] = await tx<
    (WriteTimeouts & { originalLifetime: string; originalIdle: string })[]
  >`with settings as materialized (
    select (select setting from pg_catalog.pg_settings
            where name='transaction_timeout') as lifetime,
           (select setting from pg_catalog.pg_settings
            where name='idle_in_transaction_session_timeout') as idle
  ), caps as (
    select lifetime, idle, least(nullif(lifetime::int, 0), 5000) as short_lifetime,
           least(nullif(idle::int, 0), 1000) as short_idle from settings
  ) select lifetime as "originalLifetime", idle as "originalIdle",
           set_config('transaction_timeout', short_lifetime::text, true) as lifetime,
           set_config('idle_in_transaction_session_timeout',
             greatest(1, least(short_idle, short_lifetime - 1))::text, true) as idle
    from caps`;
  if (!limits) denied();
  if (!shortWriteTimeouts.has(tx))
    shortWriteTimeouts.set(tx, {
      before: {
        lifetime: limits.originalLifetime,
        idle: limits.originalIdle,
      },
      applied: { lifetime: limits.lifetime, idle: limits.idle },
    });
}

/** The dispatch callback owns the physical request body until flush or close.
 * Restore the original server policy for that window. A Worker timer cannot
 * guarantee that an idle backend will still hold revocation locks at join. */
export async function withDEntryAccountDispatchPin(
  tx: ISql,
  write: () => Promise<void>,
) {
  const caps = shortWriteTimeouts.get(tx);
  if (!caps) return write();
  const [previous] = await tx<WriteTimeouts[]>`
    with settings as materialized (
      select current_setting('transaction_timeout') as lifetime,
             current_setting('idle_in_transaction_session_timeout') as idle
    ) select lifetime, idle,
      set_config('transaction_timeout',
        case when lifetime=${caps.applied.lifetime} then ${caps.before.lifetime} else lifetime end, true),
      set_config('idle_in_transaction_session_timeout',
        case when idle=${caps.applied.idle} then ${caps.before.idle} else idle end, true)
    from settings`;
  if (!previous) denied();
  const restore = async () => {
    await tx`select set_config('transaction_timeout', ${previous.lifetime}, true),
      set_config('idle_in_transaction_session_timeout', ${previous.idle}, true)`;
  };
  try {
    await write();
  } catch (error) {
    await restore().catch(() => {});
    throw error;
  }
  await restore();
}

async function lockCurrentVm(
  tx: TransactionSql,
  vm: DEntryAccountVm,
  freezeOwner: string | null = null,
  evidenceOnly = false,
  noWait = false,
) {
  const [row] = await tx<
    {
      lease_owner: string | null;
      lease_live: boolean | null;
      has_egress: boolean;
    }[]
  >`select lease_owner, lease_expires_at > clock_timestamp() as lease_live,
    egress_receipt is not null as has_egress from person_virtual_machines
    where person_id=${vm.personId} and organization_id=${vm.organizationId}
      and vm_id=${vm.vmId} and instance_id=${vm.instanceId}
      and lease_epoch=${vm.leaseEpoch} and phase='running' and disk_retained
    for share ${noWait ? tx`nowait` : tx``}`;
  if (!row) denied();
  if (evidenceOnly) return;
  if (row.lease_owner !== freezeOwner) {
    if (freezeOwner === null && row.lease_live && row.has_egress)
      throw new DEntryAccountHostLeaseBusy();
    denied();
  }
  if (row.lease_owner !== null && !row.lease_live) denied();
}

export { lockCurrentVm as assertDEntryAccountPhysicalWriter };

async function lockHost(tx: TransactionSql, personId: string) {
  const [row] = await tx<HostRow[]>`select * from allrice_d_entry_account_hosts
    where person_id=${personId} for update`;
  return row && hostRecord(row);
}

function terminalVmStopAudit(sql: ISql, key: DEntryAccountHostKey) {
  return sql`select request_id from person_vm_audit
    where vm_id=${key.vmId} and person_id=${key.personId} and organization_id=${key.organizationId}
      and lease_epoch=${key.leaseEpoch} and result='succeeded'
      and action in ('stop','stop.upgrade','stop.owner-joined','capacity.release','delete')
    order by id desc limit 1`;
}

/** Called after the exact VM row is pinned, before any permit is removed. */
export async function readDEntryUpgradePredecessor(
  tx: TransactionSql,
  binding: DEntryAccountVm,
  expected: { generation?: string; jobId?: string; recordedStop?: true },
) {
  const host = await lockHost(tx, binding.personId);
  if (
    !host ||
    !sameDEntryAccountVm(binding, host.key) ||
    (expected.generation !== undefined &&
      expected.generation !== host.key.generation) ||
    (expected.jobId !== undefined && expected.jobId !== host.jobId)
  )
    throw new PersonVmError('ACTIVITY_UNKNOWN');

  // Attempt/slot registration may still be committing after its Worker
  // exits. Take the same lock as tryStartAttempt without waiting while
  // holding VM and Host rows. The SELECT below takes a new snapshot.
  const [gateway] = await tx<{ quiet: boolean }[]>`select
    pg_try_advisory_xact_lock(hashtextextended(${'model-gateway:' + binding.personId},0)) as quiet`;
  if (!gateway?.quiet) throw new PersonVmError('ACTIVITY_UNKNOWN');

  const [status] = await tx<
    {
      stopReceipt: string | null;
      providerUnjoined: boolean;
      writeBlocker: 'active' | 'unconfirmed' | null;
    }[]
  >`select
    ${expected.recordedStop ? tx`(${terminalVmStopAudit(tx, host.key)})` : tx`null`} as "stopReceipt",
    (select case
        when bool_or(generation is distinct from ${host.key.generation}::uuid
          or instance_id is distinct from ${binding.instanceId}::uuid
          or lease_epoch is distinct from ${binding.leaseEpoch}::bigint) then 'unconfirmed'
        when count(*)>0 then 'active' end
      from allrice_d_entry_a2_write_operations w
      where person_id=${binding.personId} and organization_id=${binding.organizationId}
        and vm_id=${binding.vmId} and ${activeDEntryA2Write(tx, 'w')}) as "writeBlocker",
    (exists (
      select 1 from allrice_model_gateway_slots where person_id=${binding.personId}
    ) or exists (
      select 1 from allrice_model_gateway_calls c
      join allrice_model_gateway_attempts a on a.call_id=c.id
      where c.person_id=${binding.personId} and c.organization_id=${binding.organizationId}
        and c.binding#>>'{vm,vmId}'=${binding.vmId}
        and (a.closed_at is null or
          (a.receipt->>'outcome'='unknown' and a.recovery_evidence_ref is null))
    )) as "providerUnjoined"`;
  if (!status || (expected.recordedStop && !status.stopReceipt))
    throw new PersonVmError('ACTIVITY_UNKNOWN');
  return { host: host.key, ...status };
}

function completedVmPurgeAudit(sql: ISql, key: DEntryAccountHostKey) {
  return sql`coalesce(
    (select coalesce(e.request_id,e.id)
      from allrice_audit_events e
      where e.resource_type='person_vm'
        and e.action='person_vm.platform.purge-disk.succeeded'
        and e.organization_id=${key.organizationId}
        and e.resource_id=${key.vmId}
        and e.metadata @> ${sql.json({ personId: key.personId })}
      order by e.occurred_at desc,e.id desc limit 1),
    (select a.request_id
      from person_vm_audit a
      where a.vm_id=${key.vmId} and a.person_id=${key.personId}
        and a.organization_id=${key.organizationId}
        and a.action='delete-disk' and a.result='succeeded'
      order by a.id desc limit 1)
  )`;
}

function predecessorRecovery(sql: ISql, key: DEntryAccountHostKey) {
  return sql`person_id=${key.personId} and organization_id=${key.organizationId}
    and generation<>${key.generation} and stage<>'finished'
    and superseded_by is null and recovery_generation is distinct from ${key.generation}`;
}

async function exact(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  phases: readonly HostPhase[],
) {
  const row = await lockHost(tx, key.personId);
  if (
    !row ||
    !sameDEntryAccountHost(key, row.key) ||
    !phases.includes(row.phase)
  )
    return denied();
  return row;
}

/** Join A1's existing transaction so a change of Host generation cannot
 * overtake a bounded native admission. Keep the lock order physical VM then
 * account Host, as in reserve, stop, and execution attribution. */
export async function assertDEntryAccountHostWriter(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  requireCutover = false,
  noWait = false,
  expectedJobId?: string,
) {
  if (requireCutover) await assertDEntryCutoverAdmission(tx, 'account');
  return lockAccountHostAuthority(
    tx,
    key,
    noWait,
    undefined,
    undefined,
    expectedJobId,
  );
}

/** Pins the exact live Guest inside the bounded read publication below. */
export async function assertDEntryAccountHostReader(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  jobId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await assertDEntryCutoverAdmission(tx, 'account', signal);
  signal?.throwIfAborted();
  await lockAccountHostAuthority(tx, key, false, jobId, signal);
}

const readPublicationMs = 1_500;

export class DEntryAccountReadDeadline extends DOMException {
  constructor() {
    super('Account read deadline', 'TimeoutError');
  }
}

export function isDEntryAccountReadConflict(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === '55P03' || error.code === '40001')
  );
}

/** A Team publication and its ordinary fallback share one caller deadline
 * and at most two transactions. */
export function createDEntryAccountReadBudget(
  signal: AbortSignal,
  additionalSignals: readonly AbortSignal[] = [],
) {
  const deadline = performance.now() + readPublicationMs;
  const link = createLinkedAbortSignal([signal, ...additionalSignals], {
    timeoutMs: readPublicationMs,
    timeoutReason: new DEntryAccountReadDeadline(),
  });
  const active = link.signal;
  let transactions = 0;
  const remaining = () => {
    active.throwIfAborted();
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new DEntryAccountReadDeadline();
    return ms;
  };
  return {
    ...link,
    remaining,
    canStart() {
      return (
        transactions < 2 && !active.aborted && deadline > performance.now()
      );
    },
    start() {
      const ms = remaining();
      if (transactions >= 2) throw Error('D_ENTRY_ACCOUNT_READ_BUDGET_USED');
      transactions++;
      return ms;
    },
  };
}

export type DEntryAccountReadBudget = ReturnType<
  typeof createDEntryAccountReadBudget
>;

/** Bound a response wait while the driver keeps custody of its queued work. */
export async function waitForDEntryAccountRead<T>(
  operation: Promise<T>,
  signal: AbortSignal,
) {
  let reject!: (error: unknown) => void;
  const cancelled = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const listener = addAbortListener(signal, () => reject(signal.reason));
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    listener[Symbol.dispose]();
  }
}

/** Rebuild one read publication on a fresh snapshot after contention. The
 * callback must put its first externally visible write behind publish(). */
export async function withDEntryAccountReadPublication<T>(
  sql: ReturnType<typeof getDatabase>,
  signal: AbortSignal,
  read: (
    tx: TransactionSql,
    publication: {
      signal: AbortSignal;
      check(): void;
      publish(write: () => void): void;
    },
  ) => Promise<T>,
  options?: {
    repeatableRead?: true;
    budget?: DEntryAccountReadBudget;
    waitForHost?: (signal: AbortSignal) => Promise<void>;
    runTransaction?: <Result>(start: () => Promise<Result>) => Promise<Result>;
    checkedOut?: (waitMs: number) => void;
  },
): Promise<T> {
  using ownedBudget = options?.budget
    ? undefined
    : createDEntryAccountReadBudget(signal);
  const budget = options?.budget ?? ownedBudget!;
  using activeLink = createLinkedAbortSignal([signal, budget.signal]);
  const active = activeLink.signal;
  const wait = <Result>(operation: Promise<Result>) =>
    waitForDEntryAccountRead(operation, active);
  const remaining = (current: AbortSignal) => {
    current.throwIfAborted();
    return budget.remaining();
  };
  for (;;) {
    active.throwIfAborted();
    // PG measures transaction_timeout from BEGIN. Anchor the server duration
    // before checkout so our publication deadline cannot outlive its locks.
    const transactionMs = budget.start();
    const queuedAt = performance.now();
    const settled = new AbortController();
    using currentLink = createLinkedAbortSignal([active, settled.signal]);
    const current = currentLink.signal;
    let published = false;
    const check = () => {
      remaining(current);
    };
    const run = async (tx: TransactionSql) => {
      options?.checkedOut?.(performance.now() - queuedAt);
      check();
      // Exact job reads must see settings committed before their row or
      // advisory lock was acquired, including the first Subagent uninstall.
      if (!options?.repeatableRead)
        await tx`set transaction isolation level read committed`;
      const ms = remaining(current);
      await tx`select set_config('lock_timeout', ${String(Math.min(ms, 500))}, true),
                      set_config('statement_timeout', ${String(ms)}, true),
                      set_config('transaction_timeout', ${String(transactionMs)}, true)`;
      check();
      return read(tx, {
        signal: current,
        check,
        publish(write) {
          check();
          if (published) throw Error('D_ENTRY_ACCOUNT_READ_ALREADY_PUBLISHED');
          published = true;
          write();
        },
      });
    };
    // A queued BEGIN is still owned by the driver after cancellation.
    // If checkout happens later, run() fences it before reading any data.
    try {
      const start = () =>
        options?.repeatableRead
          ? sql.begin('isolation level repeatable read', run)
          : sql.begin(run);
      const result = await (options?.runTransaction
        ? options.runTransaction(start)
        : wait(start()));
      if (!published) check();
      return result as T;
    } catch (error) {
      // A disconnect can reject begin before an asynchronous callback ends.
      // Its old authority must not publish after the transaction has failed.
      settled.abort(error);
      if (published) throw error;
      // Preserve the failure already established by SQL. In particular,
      // a deadline firing as a denial settles cannot turn it into a retry.
      if (
        !isDEntryAccountReadConflict(error) &&
        !(error instanceof DEntryAccountHostLeaseBusy && options?.waitForHost)
      )
        throw error;
      remaining(active);
      if (!budget.canStart()) throw error;
      if (error instanceof DEntryAccountHostLeaseBusy && options?.waitForHost)
        await wait(options.waitForHost(active));
    } finally {
      settled.abort();
    }
  }
}

async function lockAccountHostAuthority(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  noWait: boolean,
  readJobId?: string,
  signal?: AbortSignal,
  expectedWriteJobId?: string,
) {
  let busy: DEntryAccountHostLeaseBusy | undefined;
  try {
    await lockCurrentVm(tx, key, null, false, noWait);
  } catch (error) {
    if (!(error instanceof DEntryAccountHostLeaseBusy)) throw error;
    busy = error;
  }
  signal?.throwIfAborted();
  const jobId = readJobId ?? expectedWriteJobId;
  const [row] = await tx<
    { phase: HostPhase }[]
  >`select phase from allrice_d_entry_account_hosts
    where person_id=${key.personId} and organization_id=${key.organizationId}
      and vm_id=${key.vmId} and instance_id=${key.instanceId}
      and lease_epoch=${key.leaseEpoch} and generation=${key.generation}
      and (phase='running' or (${readJobId !== undefined} and phase='starting')
        or (phase='stopping' and (${Boolean(busy)}
          or (${readJobId !== undefined} and stop_reason='idle'))))
      and ${jobId === undefined ? tx`job_id is not null` : tx`job_id=${jobId}`}
      for share ${noWait ? tx`nowait` : tx``}`;
  if (!row) denied();
  if (busy || row.phase === 'stopping')
    throw busy ?? new DEntryAccountHostLeaseBusy();
}

async function canReclaimIdleDispatch(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  stopId: string,
) {
  const entries = await tx<{ action: string; result: string }[]>`
    select action, result from person_vm_audit
    where person_id=${key.personId} and organization_id=${key.organizationId}
      and vm_id=${key.vmId} and lease_epoch=${key.leaseEpoch}
      and request_id=${stopId} order by id`;
  // These are the complete no-dispatch prefixes of PersonVmService.commitStop.
  // The inner denied record is only written before the native stop was approved.
  // A staged wake remains inert until this same stop is physically joined.
  // The existing scheduler can write this prefix once, even for an empty plan.
  const first = entries[0];
  const stopEntries =
    first?.action === 'scheduled-wake.prepare' && first.result === 'succeeded'
      ? entries.slice(1)
      : entries;
  const sequence = stopEntries
    .map(({ action, result }) => action + '/' + result)
    .join(',');
  return [
    '',
    'stop/started',
    'stop/started,stop/failed',
    'stop/started,stop.idle-dispatch/started,stop.idle-dispatch/denied',
    'stop/started,stop.idle-dispatch/started,stop.idle-dispatch/denied,stop/failed',
  ].includes(sequence);
}

async function lockOrphanedIdleStop(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  stopId: string,
  freezeOwner: string,
) {
  // Join the same session advisory fence used by the physical owner before
  // trusting its audit. A lease timestamp does not prove that owner exited.
  await tx`set local lock_timeout='500ms'`;
  await tx`set local statement_timeout='1500ms'`;
  const [lock] = await tx<{ held: boolean }[]>`select
    pg_try_advisory_xact_lock(hashtextextended(${'person-vm:' + key.personId},0)) as held`;
  if (!lock?.held) return denied();
  const [vm] = await tx<{ lease_owner: string | null }[]>`select lease_owner
    from person_virtual_machines
    where person_id=${key.personId} and organization_id=${key.organizationId}
      and vm_id=${key.vmId} and instance_id=${key.instanceId}
      and lease_epoch=${key.leaseEpoch} and phase='running' and disk_retained
      and (lease_owner=${freezeOwner} or (lease_owner is null and lease_expires_at is null))
    for update`;
  if (!vm) return denied();
  const row = await exact(tx, key, ['stopping']);
  if (
    !row.jobId ||
    row.stopReason !== 'idle' ||
    row.stopId !== stopId ||
    row.stopFreezeOwner !== freezeOwner ||
    !(await canReclaimIdleDispatch(tx, key, stopId))
  )
    return denied();
  return { row, vm };
}

function executionWriter(
  tx: TransactionSql,
  host: ReturnType<typeof hostRecord>,
  touch: () => void,
) {
  const { key } = host;
  async function insert(
    ref: DEntryAccountExecutionKey,
    stage: DEntryAccountExecutionStage,
    messageId: string | null,
    cursor: number | null,
  ) {
    const [row] = await tx`insert into allrice_d_entry_account_execution_fences
      (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
      select s.person_id,s.organization_id,${ref.executionId},${key.generation},
        s.vm_id,s.native_session_id,${stage},${messageId},${cursor}
      from allrice_d_entry_employee_sessions s
      where s.vm_id=${key.vmId} and s.native_session_id=${ref.nativeSessionId}
        and s.person_id=${key.personId} and s.organization_id=${key.organizationId}
        and s.parent_native_session_id is null
      on conflict do nothing returning execution_id`;
    if (!row) denied();
  }

  async function readFence(ref: DEntryAccountExecutionKey, generation: string) {
    const [row] = await tx<ExecutionRow[]>`
      select * from allrice_d_entry_account_execution_fences
      where person_id=${key.personId} and organization_id=${key.organizationId}
        and execution_id=${ref.executionId} and vm_id=${key.vmId}
        and native_session_id=${ref.nativeSessionId} and generation=${generation}
      for update`;
    return row;
  }

  async function writeFence(
    ref: DEntryAccountExecutionKey,
    stage: DEntryAccountExecutionStage,
    messageId: string | null,
    cursor: number | null,
  ) {
    const [row] = await tx`update allrice_d_entry_account_execution_fences
      set stage=${stage},message_id=${messageId},cursor=${cursor}
      where person_id=${key.personId} and organization_id=${key.organizationId}
        and execution_id=${ref.executionId} and vm_id=${key.vmId}
        and native_session_id=${ref.nativeSessionId} and generation=${key.generation}
        and superseded_by is null returning execution_id`;
    if (!row) denied();
  }

  return {
    tx,
    touch,
    recordScheduleWrite(
      jobId: string,
      binding: DEntryEmployeeSessionBinding,
      occurrenceId: string,
      attemptId: string,
    ) {
      if (host.jobId !== jobId) return denied();
      return recordLockedDEntryA2ScheduleWrite(
        tx,
        key,
        jobId,
        binding,
        occurrenceId,
        attemptId,
      );
    },
    /** A4's queue and this A3 execution row commit or roll back together.
     * A reservation by itself needs no inbox fence. Armed attempts do. */
    async advance(change: DEntryTaskExecutionTransition) {
      const ref = {
        executionId: change.executionId,
        nativeSessionId: change.nativeSessionId,
      };
      const prior = await readFence(ref, change.previousGeneration);
      if (change.previousGeneration !== key.generation) {
        if (
          change.state !== 'recovering' ||
          !prior ||
          prior.recovery_generation !== key.generation ||
          !prior.recovery ||
          prior.superseded_by !== null
        )
          return denied();
        const [moved] = await tx`update allrice_d_entry_account_execution_fences
          set superseded_by=${key.generation}
          where person_id=${key.personId} and execution_id=${ref.executionId}
            and generation=${change.previousGeneration} and superseded_by is null
          returning execution_id`;
        if (!moved) return denied();
        const resume = prior.recovery === 'resume-native';
        const checkpoint = change.checkpoint;
        // Adopting an unoffered resume keeps the original accepted cut
        // without creating a new unknown effect.
        const unoffered =
          change.source === 'prompt' &&
          change.attempt?.operation === 'resume' &&
          checkpoint &&
          change.priorNoAcceptance?.receiptId === checkpoint.checkpointId &&
          checkpoint.source.receiptId === prior.message_id &&
          checkpoint.source.messageId === prior.message_id &&
          checkpoint.source.cursor !== null &&
          checkpoint.source.cursor === Number(prior.cursor) &&
          prior.message_id !== null &&
          prior.cursor !== null;
        await insert(
          ref,
          resume ? 'accepted' : unoffered ? 'dispatching' : 'effect-unknown',
          prior.message_id,
          resume
            ? Number(prior.recovery_cursor)
            : prior.cursor === null
              ? null
              : Number(prior.cursor),
        );
        touch();
        return;
      }

      if (change.state === 'dispatching') {
        const attempt = change.attempt;
        if (
          !attempt ||
          attempt.generation !== key.generation ||
          attempt.instanceId !== key.instanceId ||
          attempt.leaseEpoch !== key.leaseEpoch
        )
          return denied();
        if (attempt.operation === 'dispatch') {
          if (
            change.previousState !== 'reserved' ||
            (prior && (prior.stage !== 'finished' || prior.message_id !== null))
          )
            return denied();
          if (prior) await writeFence(ref, 'dispatching', null, null);
          else await insert(ref, 'dispatching', null, null);
        } else {
          const source = change.checkpoint?.source;
          if (!source || !prior || !source.messageId || source.cursor === null)
            return denied();
          const previousAttempt = change.previousAttempt;
          // A joined predecessor may have lost the A4 receipt after accepting
          // the original delegation. A pending inbox checkpoint is stored only
          // when arming the continuation, in the same transaction as this fence.
          const recoveredDelegation =
            change.source === 'delegation' &&
            prior.stage === 'effect-unknown' &&
            prior.message_id === null &&
            previousAttempt?.operation === 'dispatch' &&
            previousAttempt.generation !== key.generation &&
            previousAttempt.messageId === null &&
            source.operation === 'dispatch' &&
            source.attemptId === previousAttempt.attemptId &&
            source.generation === previousAttempt.generation &&
            source.instanceId === previousAttempt.instanceId &&
            source.leaseEpoch === previousAttempt.leaseEpoch &&
            source.receiptId === source.messageId &&
            change.checkpoint?.evidenceId === source.receiptId;
          if (
            !recoveredDelegation &&
            (source.messageId !== prior.message_id ||
              prior.cursor === null ||
              source.cursor < Number(prior.cursor) ||
              (prior.stage !== 'accepted' &&
                !change.priorNoAcceptance &&
                !change.notAcceptedReceiptId))
          )
            return denied();
          // A continuation keeps the original accepted message. This receipt
          // never authorizes replay of the original side-effecting prompt.
          await writeFence(ref, 'dispatching', source.messageId, source.cursor);
        }
      } else if (change.state === 'recovering') {
        if (!prior || prior.stage === 'finished') return denied();
        // Same-generation observer takeover keeps the existing execution fact.
      } else if (
        change.state === 'running' ||
        change.state === 'uncertain' ||
        change.state === 'failed' ||
        change.state === 'succeeded' ||
        change.state === 'cancelled' ||
        change.state === 'queued'
      ) {
        if (
          !prior &&
          change.previousState === 'reserved' &&
          (change.state === 'queued' || change.state === 'failed')
        )
          return;
        if (!prior || prior.stage === 'finished') return denied();
        const acceptance = change.acceptance;
        if (
          acceptance &&
          ((prior.message_id && prior.message_id !== acceptance.messageId) ||
            (prior.cursor !== null && acceptance.cursor < Number(prior.cursor)))
        )
          return denied();
        const messageId = acceptance?.messageId ?? prior.message_id;
        const cursor =
          acceptance?.cursor ??
          (prior.cursor === null ? null : Number(prior.cursor));
        if (change.state === 'running') {
          if (!acceptance) return denied();
          await writeFence(ref, 'accepted', messageId, cursor);
        } else if (change.state === 'uncertain') {
          await writeFence(ref, 'effect-unknown', messageId, cursor);
        } else {
          const unsent =
            change.priorNoAcceptance || Boolean(change.notAcceptedReceiptId);
          const terminal =
            change.state !== 'queued' &&
            Boolean(change.attempt?.receiptId) &&
            Boolean(
              acceptance || (messageId && change.previousState === 'running'),
            );
          const unconfirmedDispatchClosed =
            change.closeUnconfirmedDispatch === true &&
            change.state === 'failed' &&
            messageId === null &&
            change.previousAttempt?.operation === 'dispatch' &&
            change.previousAttempt.generation === key.generation &&
            (prior.stage === 'dispatching' || prior.stage === 'effect-unknown');
          if (!(
            terminal ||
            (unsent && messageId === null) ||
            unconfirmedDispatchClosed
          ))
            return denied();
          await writeFence(ref, 'finished', messageId, cursor);
        }
      } else return denied();
      touch();
    },
    async claim(ref: DEntryAccountExecutionKey) {
      const [previous] =
        await tx`select execution_id from allrice_d_entry_account_execution_fences
        where person_id=${key.personId} and execution_id=${ref.executionId} limit 1`;
      if (previous) denied();
      await insert(ref, 'claimed', null, null);
      touch();
    },
    async progress(
      ref: DEntryAccountExecutionKey,
      progress: ExecutionProgress,
    ) {
      const message = progress.stage === 'accepted' ? progress.messageId : null;
      const cursor = 'cursor' in progress ? progress.cursor : null;
      if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 0))
        denied();
      const [row] = await tx`update allrice_d_entry_account_execution_fences
        set stage=${progress.stage},message_id=coalesce(${message},message_id),
          cursor=coalesce(${cursor}::bigint,cursor)
        where person_id=${key.personId} and generation=${key.generation}
          and execution_id=${ref.executionId} and native_session_id=${ref.nativeSessionId}
          and stage in ${tx(allowedPrevious[progress.stage])}
          and (${cursor}::bigint is null or cursor is null or cursor <= ${cursor}::bigint)
        returning execution_id`;
      if (!row) denied();
      touch();
    },
    async recoverable() {
      const rows = await tx<
        ExecutionRow[]
      >`select * from allrice_d_entry_account_execution_fences
        where person_id=${key.personId} and organization_id=${key.organizationId}
          and vm_id=${key.vmId} and recovery_generation=${key.generation}
          and superseded_by is null and recovery in ('requeue','resume-native')`;
      return rows.map((row) => ({ ...execution(row), recovery: row.recovery }));
    },
    /** A4 calls this in the same transaction as adopting the original queue row.
     * A native continuation keeps its same inbox id and is never a fresh prompt. */
    async adopt(ref: DEntryAccountExecutionKey, predecessor: string) {
      const [prior] = await tx<
        ExecutionRow[]
      >`update allrice_d_entry_account_execution_fences
        set superseded_by=${key.generation}
        where person_id=${key.personId} and organization_id=${key.organizationId}
          and vm_id=${key.vmId} and execution_id=${ref.executionId}
          and native_session_id=${ref.nativeSessionId} and generation=${predecessor}
          and recovery_generation=${key.generation} and superseded_by is null
          and recovery in ('requeue','resume-native')
        returning *`;
      if (!prior) return denied();
      touch();
      const evidence = execution(prior);
      if (prior.recovery === 'requeue') {
        await insert(ref, 'claimed', null, null);
        return { kind: 'requeue' } as const;
      }
      if (evidence.messageId === null || prior.recovery_cursor === null)
        return denied();
      const cursor = Number(prior.recovery_cursor);
      await insert(ref, 'accepted', evidence.messageId, cursor);
      return {
        kind: 'resume-native',
        messageId: evidence.messageId,
        cursor,
      } as const;
    },
  };
}

export type DEntryAccountHostWriter = ReturnType<typeof executionWriter>;

/** Only the provider's exact observed job join or physical stop may
 * retire a Goal when the old Guest can no longer emit its normal close proof. */
async function recordJoinedGoalHost(
  tx: TransactionSql,
  key: DEntryAccountHostKey,
  kind: 'job-joined' | 'vm-stopped',
  jobId: string | null,
  receiptId: string,
) {
  const { generation, vmId, instanceId, leaseEpoch } = key;
  await tx`with locked as (
    select id from allrice_d_entry_task_queue
    where person_id=${key.personId} and organization_id=${key.organizationId}
      and vm_id=${vmId} and claim_generation=${generation}
      and claim_instance_id=${instanceId} and claim_epoch=${leaseEpoch}
      and source='goal' and state in ('reserved','dispatching','running','recovering','uncertain')
      and (not (input ? 'retired') or
        input->'retired'=${tx.json({ generation, vmId, instanceId, leaseEpoch, receiptId })})
    order by position, id
    for update
  ),
  retired as (
    update allrice_d_entry_task_queue q
    set input=q.input || ${tx.json({ retired: { generation, vmId, instanceId, leaseEpoch, kind, jobId, receiptId } })},
      updated_at=clock_timestamp()
    from locked
    where q.id=locked.id
    returning q.id
  )
  select pg_notify(
    ${dEntryTaskWakeChannel},
    json_build_object('personId', ${key.personId}::text, 'kind', 'goal', 'taskId', id::text)::text
  )
  from retired`;
}

// The worker's independent single-connection diagnostics pool observes a
// waiting backend. A timed-out transaction itself can no longer query PG.
// Match the transaction as well as the PID in case the pool reused it.
async function sampleModelWriter(pid: number, started: string) {
  const [wait] = await getDiagnosticsDatabase()`
    select pid,pg_blocking_pids(pid) as blocking_pids from pg_stat_activity
    where datname=current_database() and pid=${pid} and xact_start=${started}::text::timestamptz
      and state='active' and wait_event_type='Lock'`;
  if (wait)
    console.warn('[DEntryModelIssue] lock wait', {
      pid,
      blockingPids: wait.blocking_pids,
    });
}

export function createDEntryAccountHostStore(
  sql = getDatabase(),
  clock?: () => Date,
  options: { requireCutover?: boolean; idleMs?: number } = {},
) {
  const idleMs = PlatformPersonVmPolicySchema.shape.idleMs.parse(
    options.idleMs ?? readPlatformPersonVmConfiguration().idleMs,
  );
  async function now(tx: TransactionSql) {
    if (clock) return clock();
    const [row] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
    return row!.now;
  }

  async function lockWriter(tx: TransactionSql, key: DEntryAccountHostKey) {
    if (options.requireCutover)
      await assertDEntryCutoverAdmission(tx, 'account');
    await lockCurrentVm(tx, key);
    return exact(tx, key, ['running']);
  }

  return {
    withReadSnapshot<T>(
      signal: AbortSignal,
      read: (tx: TransactionSql, active: AbortSignal) => Promise<T>,
    ) {
      return withDatabaseShortRead(signal, read, sql, { repeatableRead: true });
    },
    async read(personId: string, transaction?: TransactionSql) {
      const read = (reader: ISql) =>
        reader<HostRow[]>`select * from allrice_d_entry_account_hosts
          where person_id=${personId}`;
      const active = PostgresPersonVmStore.proofReadSignalFor(personId);
      const [row] = await (transaction
        ? read(transaction)
        : active
          ? withDatabaseShortReadProjection(active, read, sql)
          : read(sql));
      return row ? hostRecord(row) : null;
    },
    hasUnfinishedWrites(vm: DEntryAccountVm, transaction?: TransactionSql) {
      return hasUnfinishedDEntryA2Writes(vm, transaction ?? sql);
    },
    async reserve(vm: DEntryAccountVm) {
      const key = { ...vm, generation: randomUUID() };
      return sql.begin(async (tx) => {
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        await lockCurrentVm(tx, vm);
        const [row] = await tx<
          HostRow[]
        >`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,last_activity_at)
          values (${vm.personId},${vm.organizationId},${vm.vmId},${vm.instanceId},${vm.leaseEpoch},
            ${key.generation},'starting',${await now(tx)})
          on conflict (person_id) do update set
            organization_id=excluded.organization_id,vm_id=excluded.vm_id,
            instance_id=excluded.instance_id,lease_epoch=excluded.lease_epoch,
            generation=excluded.generation,phase='starting',job_id=null,
            last_activity_at=excluded.last_activity_at,stop_reason=null,stop_id=null,stop_freeze_owner=null,stop_dispatched=false,stop_receipt=null
          where allrice_d_entry_account_hosts.phase='stopped'
            and (
              (
                allrice_d_entry_account_hosts.organization_id=excluded.organization_id
                and allrice_d_entry_account_hosts.vm_id=excluded.vm_id
                and allrice_d_entry_account_hosts.instance_id=excluded.instance_id
                and allrice_d_entry_account_hosts.lease_epoch=excluded.lease_epoch
              )
              or not exists (
                select 1 from allrice_d_entry_a2_write_operations w
                where w.organization_id=allrice_d_entry_account_hosts.organization_id
                  and w.person_id=allrice_d_entry_account_hosts.person_id
                  and w.vm_id=allrice_d_entry_account_hosts.vm_id
                  and w.instance_id=allrice_d_entry_account_hosts.instance_id
                  and w.lease_epoch=allrice_d_entry_account_hosts.lease_epoch
                  and ${activeDEntryA2Write(tx, 'w')}
              )
            )
          returning *`;
        if (row) return { kind: 'launch', record: hostRecord(row) } as const;
        const current = await lockHost(tx, vm.personId);
        return { kind: 'existing', record: current! } as const;
      });
    },

    /** The physical lease cannot change between exec dispatch and receipt
     * ownership. Verify authority in a short transaction, dispatch outside PG
     * locks, then register the job id in a second short transaction. If the
     * generation or VM changed while dispatch ran, invoke onOrphanJob so the
     * launched Guest process is cleaned up instead of leaking. */
    async dispatchManagedJob(
      key: DEntryAccountHostKey,
      signal: AbortSignal,
      dispatch: (active: AbortSignal) => Promise<string>,
      assertAuthority?: (
        tx: TransactionSql,
        active: AbortSignal,
      ) => Promise<void>,
      onOrphanJob?: (jobId: string, error: unknown) => Promise<void>,
    ) {
      signal.throwIfAborted();
      using activeLink = createLinkedAbortSignal([signal], {
        timeoutMs: 10_000,
      });
      const active = activeLink.signal;
      await withRetryableTransaction(
        sql,
        async (tx) => {
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          if (options.requireCutover)
            await assertDEntryCutoverAdmission(tx, 'account');
          await lockCurrentVm(tx, key);
          const row = await exact(tx, key, ['starting']);
          if (row.jobId !== null) denied();
          await assertAuthority?.(tx, active);
          active.throwIfAborted();
        },
        { site: 'account_host_dispatch_precheck', signal: active },
      );
      active.throwIfAborted();
      const jobId = await dispatch(active);
      if (!jobId || jobId.length > 256 || /[\s\0]/.test(jobId)) denied();
      // Persist a returned ID even if caller disconnect arrived with it, while
      // still re-verifying DB-level authority (login, rollout, first-employee
      // fence) under locks before publishing job_id.
      try {
        await withRetryableTransaction(
          sql,
          async (tx) => {
            await tx`set local lock_timeout='500ms'`;
            await tx`set local statement_timeout='1500ms'`;
            if (options.requireCutover)
              await assertDEntryCutoverAdmission(tx, 'account');
            await lockCurrentVm(tx, key);
            const row = await exact(tx, key, ['starting']);
            if (row.jobId !== null && row.jobId !== jobId) denied();
            if (assertAuthority) {
              using regLink = createLinkedAbortSignal([], { timeoutMs: 2_000 });
              await assertAuthority(tx, regLink.signal);
            }
            await tx`update allrice_d_entry_account_hosts set job_id=${jobId}
              where person_id=${key.personId} and generation=${key.generation}`;
          },
          { site: 'account_host_dispatch_register' },
        );
      } catch (error) {
        if (onOrphanJob) {
          try {
            await onOrphanJob(jobId, error);
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              'D_ENTRY_ACCOUNT_HOST_ORPHAN_CLEANUP_FAILED',
              { cause: error },
            );
          }
        }
        throw error;
      }
      return jobId;
    },

    async registerJob(key: DEntryAccountHostKey, jobId: string) {
      if (!jobId || jobId.length > 256 || /[\s\0]/.test(jobId)) denied();
      return withRetryableTransaction(
        sql,
        async (tx) => {
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          if (options.requireCutover)
            await assertDEntryCutoverAdmission(tx, 'account');
          await lockCurrentVm(tx, key);
          const row = await exact(tx, key, ['starting', 'running']);
          if (row.jobId !== null && row.jobId !== jobId) denied();
          await tx`update allrice_d_entry_account_hosts set job_id=${jobId}
            where person_id=${key.personId} and generation=${key.generation}`;
        },
        { site: 'account_host_register_job' },
      );
    },

    /** An already-published job still needs current physical and A3 evidence.
     * Only a positive predecessor hint enters the recovery writer. */
    readyHostHasRecovery(
      key: DEntryAccountHostKey,
      jobId: string,
      signal: AbortSignal,
    ) {
      return withDatabaseShortRead(
        signal,
        async (tx, active) => {
          if (options.requireCutover)
            await assertDEntryCutoverAdmission(tx, 'account', active);
          const [row] = await tx<{ recovery: boolean }[]>`
          select exists (select 1 from allrice_d_entry_account_execution_fences
            where ${predecessorRecovery(tx, key)}) as recovery
          from person_virtual_machines vm
          join allrice_d_entry_account_hosts host using
            (person_id,organization_id,vm_id,instance_id,lease_epoch)
          where vm.person_id=${key.personId} and vm.organization_id=${key.organizationId}
            and vm.vm_id=${key.vmId} and vm.instance_id=${key.instanceId}
            and vm.lease_epoch=${key.leaseEpoch} and vm.phase='running'
            and vm.disk_retained and vm.native_created and vm.lease_owner is null
            and host.generation=${key.generation} and host.phase='running'
            and host.job_id=${jobId}`;
          if (!row) return denied();
          return row.recovery;
        },
        sql,
      );
    },

    async publishReady(key: DEntryAccountHostKey) {
      return sql.begin(async (tx) => {
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        await lockCurrentVm(tx, key);
        const row = await exact(tx, key, ['starting', 'running']);
        if (!row.jobId) denied();
        if (row.phase === 'running') return;
        const [unfinished] = await tx`select execution_id
          from allrice_d_entry_account_execution_fences
          where ${predecessorRecovery(tx, key)}
          limit 1`;
        if (unfinished) denied();
        await tx`update allrice_d_entry_account_hosts set phase='running',
          last_activity_at=${await now(tx)}
          where person_id=${key.personId} and generation=${key.generation}`;
      });
    },

    /** Only the pre-dispatch SQL receipt can be replayed. Guest inspection
     * precedes this call and model reservation/transport follow its commit.
     * General withWriter callbacks have no such guarantee. */
    async withModelIssueWriter<T>(
      key: DEntryAccountHostKey,
      write: (tx: TransactionSql) => Promise<T>,
      signal: AbortSignal,
    ): Promise<T> {
      let sample: ReturnType<typeof setTimeout> | undefined;
      try {
        return await withRetryableTransaction(
          sql,
          async (tx) => {
            await capDEntryAccountWriteTransaction(tx);
            const [backend] = await tx<{ pid: number; started: string }[]>`
              select pg_backend_pid() as pid,transaction_timestamp()::text as started,
                set_config('lock_timeout','500ms',true)`;
            // Pool checkout is not a lock wait. Sample only this attempt's
            // backend, asynchronously through the independent diagnostics pool.
            sample = setTimeout(() => {
              if (backend)
                void sampleModelWriter(backend.pid, backend.started).catch(
                  () => {},
                );
            }, 250);
            sample.unref();
            // Issuance persists independent receipts. A shared generation
            // pin still excludes Host replacement, stop, and A4 transitions.
            await assertDEntryAccountHostWriter(
              tx,
              key,
              options.requireCutover,
            );
            signal.throwIfAborted();
            const result = await write(tx);
            signal.throwIfAborted();
            return result;
          },
          {
            site: 'd_entry_model_issue',
            signal,
            async beforeAttempt() {
              clearTimeout(sample);
            },
          },
        );
      } finally {
        clearTimeout(sample);
      }
    },

    /** Keep the transaction through the exact A4/A5 writer commit. Native I/O
     * occurs outside this callback, after its write-ahead marker is committed. */
    async withWriter<T>(
      key: DEntryAccountHostKey,
      operation: (writer: DEntryAccountHostWriter) => Promise<T>,
      assertCommit?: () => void,
    ): Promise<T> {
      const result = await sql.begin(async (tx) => {
        await capDEntryAccountWriteTransaction(tx);
        const host = await lockWriter(tx, key);
        let active = false;
        const value = await operation(
          executionWriter(tx, host, () => {
            active = true;
          }),
        );
        if (active)
          await tx`update allrice_d_entry_account_hosts set last_activity_at=${await now(tx)}
          where person_id=${key.personId} and generation=${key.generation}`;
        assertCommit?.();
        return value;
      });
      return result as T;
    },

    /** Accept evidence from the exact current Host even while the physical
     * owner has yet to clear a freeze. The evidence cannot change capacity
     * or authorize dispatch. Both of those require the normal writer. */
    async withEvidenceWriter<T>(
      key: DEntryAccountHostKey,
      operation: (tx: TransactionSql) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      signal?.throwIfAborted();
      const { value } = await sql.begin(async (tx) => {
        await capDEntryAccountWriteTransaction(tx);
        if (signal) {
          signal.throwIfAborted();
          await tx`select set_config('lock_timeout', '500ms', true),
            set_config('statement_timeout', '1500ms', true)`;
        }
        await lockCurrentVm(tx, key, null, true);
        await exact(tx, key, ['running']);
        signal?.throwIfAborted();
        const value = await operation(tx);
        signal?.throwIfAborted();
        return { value };
      });
      return value;
    },

    async beginIdleStop(
      key: DEntryAccountHostKey,
      evidence: {
        freezeOwner: string;
        continuousSince: Date;
        nextWakeAt: Date | null;
        continuousMs: number;
      },
    ) {
      return sql.begin(async (tx) => {
        await lockCurrentVm(tx, key, evidence.freezeOwner);
        const row = await exact(tx, key, ['running']);
        const cut = (await now(tx)).getTime();
        const since = Math.max(
          row.lastActivityAt.getTime(),
          evidence.continuousSince.getTime(),
        );
        if (
          !(
            evidence.continuousMs >= idleMs &&
            Number.isFinite(evidence.continuousMs)
          ) ||
          !(cut - since >= idleMs) ||
          (evidence.nextWakeAt && !(evidence.nextWakeAt.getTime() > cut))
        )
          return null;
        const [inFlight] = await tx`select execution_id
          from allrice_d_entry_account_execution_fences
          where person_id=${key.personId} and generation=${key.generation}
            and stage<>'finished' and superseded_by is null limit 1`;
        if (inFlight) return null;
        const stopId = randomUUID();
        await tx`update allrice_d_entry_account_hosts
          set phase='stopping',stop_reason='idle',stop_id=${stopId},stop_freeze_owner=${evidence.freezeOwner}
          where person_id=${key.personId} and generation=${key.generation}`;
        return stopId;
      });
    },

    async markIdleStopDispatch(
      key: DEntryAccountHostKey,
      stopId: string,
      freezeOwner: string,
    ) {
      return sql.begin(async (tx) => {
        await lockCurrentVm(tx, key, freezeOwner);
        await exact(tx, key, ['stopping']);
        const [row] = await tx`update allrice_d_entry_account_hosts
          set stop_dispatched=true
          where person_id=${key.personId} and generation=${key.generation}
            and stop_id=${stopId} and stop_freeze_owner=${freezeOwner}
            and not stop_dispatched returning person_id`;
        if (!row) denied();
      });
    },

    /** Read-only preflight for the exact acknowledged Guest job. Withdrawal
     * repeats the physical lock, identity and audit checks after that read. */
    async canReclaimIdleStop(
      key: DEntryAccountHostKey,
      stopId: string,
      freezeOwner: string,
      jobId: string,
    ) {
      try {
        return await sql.begin('isolation level read committed', async (tx) => {
          const { row } = await lockOrphanedIdleStop(
            tx,
            key,
            stopId,
            freezeOwner,
          );
          return row.jobId === jobId;
        });
      } catch (error) {
        if (!(error instanceof DEntryAccountHostFenceError)) throw error;
        return false;
      }
    },

    /** The current provider fence proves this exact stop never dispatched. */
    async withdrawIdleStop(
      key: DEntryAccountHostKey,
      stopId: string,
      freezeOwner: string,
      evidence:
        | { kind: 'undispatched' }
        | {
            kind: 'observed';
            orphaned: boolean;
            joined:
              (DEntryAccountHostStop & { kind: 'job-joined' }) | undefined;
          },
    ) {
      const joined = evidence.kind === 'observed' ? evidence.joined : undefined;
      return sql.begin('isolation level read committed', async (tx) => {
        let existing: DEntryAccountHostRecord;
        if (evidence.kind === 'observed' && evidence.orphaned) {
          const { row, vm } = await lockOrphanedIdleStop(
            tx,
            key,
            stopId,
            freezeOwner,
          );
          existing = row;
          // The physical owner may already have cleared its row. The original
          // A3 stop token and no-dispatch audit still fence this withdrawal.
          if (vm.lease_owner !== null)
            await tx`update person_virtual_machines set lease_owner=null,lease_expires_at=null
            where person_id=${key.personId} and organization_id=${key.organizationId}
              and vm_id=${key.vmId} and instance_id=${key.instanceId}
              and lease_epoch=${key.leaseEpoch} and phase='running' and disk_retained
              and lease_owner=${freezeOwner}`;
        } else {
          await lockCurrentVm(tx, key, freezeOwner);
          existing = await exact(tx, key, ['stopping']);
        }
        if (
          joined &&
          (!sameDEntryAccountHost(key, joined.host) ||
            existing.jobId !== joined.jobId)
        )
          denied();
        // Keep prior activity for a running Guest, including a stop withdrawn
        // by a replacement Worker. A joined crash still records its time.
        const observedAt = joined ? await now(tx) : null;
        const [row] = await tx`update allrice_d_entry_account_hosts
          set phase=${joined ? 'stopped' : 'running'},stop_reason=${joined ? 'crash' : null},
            stop_receipt=${joined?.receiptId ?? null},stop_id=null,stop_freeze_owner=null,
            stop_dispatched=false,last_activity_at=coalesce(${observedAt}::timestamptz,last_activity_at)
          where person_id=${key.personId} and generation=${key.generation}
            and stop_id=${stopId} and stop_reason='idle'
            and stop_freeze_owner=${freezeOwner}
          returning person_id`;
        if (!row) denied();
        if (joined)
          await recordJoinedGoalHost(
            tx,
            key,
            'job-joined',
            joined.jobId,
            joined.receiptId,
          );
      });
    },

    /** Stop proof can outlive its physical lease. It never advances another Host. */
    async readPhysicalStop(key: DEntryAccountHostKey) {
      const [row] = await sql<{ receipt_id: string | null }[]>`
        select case
          when vm.vm_id=${key.vmId} and vm.instance_id=${key.instanceId}
            and vm.lease_epoch=${key.leaseEpoch}
            and vm.phase in ('stopped','cold') and vm.stopped_at is not null
            and vm.egress_receipt is null
          then coalesce(host.stop_id,host.generation)
          when vm.vm_id<>${key.vmId} and vm.lease_epoch>=${key.leaseEpoch}
          then ${completedVmPurgeAudit(sql, key)}
          when vm.vm_id=${key.vmId} and vm.phase='deleted'
            and vm.egress_receipt is null and not vm.disk_retained
            and vm.lease_epoch>=${key.leaseEpoch}
            and (
              (vm.instance_id is null and not vm.native_created)
              or (vm.instance_id=${key.instanceId} and vm.stopped_at is not null)
            )
          then coalesce((${terminalVmStopAudit(sql, key)}), ${completedVmPurgeAudit(sql, key)})
          when vm.vm_id=${key.vmId} and vm.lease_epoch>${key.leaseEpoch}
            and vm.instance_id is distinct from ${key.instanceId}::uuid
          then (${terminalVmStopAudit(sql, key)})
          when vm.vm_id=${key.vmId} and vm.phase='deleted'
            and vm.egress_receipt is null and vm.disk_retained
            and vm.lease_epoch=${key.leaseEpoch}
            and vm.instance_id=${key.instanceId} and vm.stopped_at is not null
          then (${terminalVmStopAudit(sql, key)})
          else null
        end as receipt_id
        from person_virtual_machines vm
        join allrice_d_entry_account_hosts host using (person_id,organization_id)
        where vm.person_id=${key.personId} and vm.organization_id=${key.organizationId}
          and host.vm_id=${key.vmId} and host.generation=${key.generation}
          and host.instance_id=${key.instanceId} and host.lease_epoch=${key.leaseEpoch}`;
      return row?.receipt_id
        ? ({
            kind: 'vm-stopped',
            host: key,
            receiptId: row.receipt_id,
          } as const)
        : null;
    },

    /** Retire polling only against a terminal physical row and a joined Host.
     * An idle dispatch audit can still own cleanup after the physical stop. */
    async canRetirePhysicalWatch(
      vm: Omit<DEntryAccountVm, 'instanceId'> & { instanceId: string | null },
      signal: AbortSignal,
    ) {
      const [proof] = await withDatabaseShortReadProjection(
        signal,
        (reader) =>
          reader<{ terminal: boolean }[]>`select true as terminal
          from person_virtual_machines vm
          where vm.person_id=${vm.personId} and vm.organization_id=${vm.organizationId}
            and vm.vm_id=${vm.vmId} and vm.lease_epoch=${vm.leaseEpoch}
            and vm.instance_id is not distinct from ${vm.instanceId}::uuid
            and vm.phase in ('stopped','cold','deleted')
            and (vm.stopped_at is not null
              or (vm.phase='deleted' and vm.instance_id is null and not vm.native_created))
            and vm.egress_receipt is null and vm.lease_owner is null
            and not exists (select 1 from allrice_d_entry_account_hosts host
              where host.person_id=vm.person_id
                and (host.phase<>'stopped' or host.stop_receipt is null))
            and not exists (select 1 from allrice_d_entry_account_execution_fences recovery
              where recovery.person_id=vm.person_id and recovery.organization_id=vm.organization_id
                and recovery.stage<>'finished' and recovery.superseded_by is null)
            and not (
              vm.phase='deleted' and vm.disk_retained and vm.instance_id is null
              and exists (select 1 from allrice_audit_events erasing
                where erasing.organization_id=vm.organization_id
                  and erasing.resource_type='person_vm' and erasing.resource_id=vm.vm_id
                  and erasing.action='person_vm.platform.purge-disk.erasing'
                  and erasing.metadata @> jsonb_build_object(
                    'personId', vm.person_id, 'leaseEpoch', vm.lease_epoch
                  ))
            )
            and not exists (
              select 1 from (
                select id, request_id, result from person_vm_audit
                where person_id=vm.person_id and organization_id=vm.organization_id
                  and vm_id=vm.vm_id and lease_epoch=vm.lease_epoch
                  and action='stop.idle-dispatch'
                order by id desc limit 1
              ) idle where idle.result='started' or (
                idle.result='succeeded' and not exists (
                  select 1 from person_vm_audit receipt
                  where receipt.vm_id=vm.vm_id and receipt.person_id=vm.person_id
                    and receipt.organization_id=vm.organization_id and receipt.lease_epoch=vm.lease_epoch
                    and receipt.id>idle.id and receipt.request_id=idle.request_id
                    and receipt.action='stop' and receipt.result='succeeded'
                )
              )
            )`,
        sql,
      );
      return proof?.terminal === true;
    },

    async confirmStopped(
      proof: DEntryAccountHostStop,
      maintenance?: {
        authorize(tx: TransactionSql): Promise<unknown>;
        verify(tx: TransactionSql): Promise<void>;
        confirm(tx: TransactionSql): Promise<void>;
      },
    ) {
      return withRetryableTransaction(
        sql,
        async (tx) => {
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          await maintenance?.authorize(tx);
          const key = proof.host;
          let physical:
            | {
                exact: boolean;
                terminal: boolean;
                advanced: boolean;
                purged: boolean;
                retained_deleted: boolean;
                replaced: boolean;
              }
            | undefined;
          if (proof.kind === 'vm-stopped') {
            [physical] = await tx<NonNullable<typeof physical>[]>`select
                (vm.vm_id=${key.vmId} and vm.instance_id=${key.instanceId} and vm.lease_epoch=${key.leaseEpoch}) as exact,
                (vm.phase in ('stopped','cold') and vm.stopped_at is not null
                  and vm.egress_receipt is null) as terminal,
                (vm.vm_id=${key.vmId} and vm.lease_epoch>${key.leaseEpoch}
                  and vm.instance_id is distinct from ${key.instanceId}::uuid) as advanced,
                (vm.vm_id=${key.vmId} and vm.phase='deleted' and vm.egress_receipt is null
                  and not vm.disk_retained and vm.lease_epoch>=${key.leaseEpoch}
                  and (
                    (vm.instance_id is null and not vm.native_created)
                    or (vm.instance_id=${key.instanceId} and vm.stopped_at is not null)
                  )) as purged,
                (vm.vm_id=${key.vmId} and vm.phase='deleted' and vm.egress_receipt is null
                  and vm.disk_retained and vm.lease_epoch=${key.leaseEpoch}
                  and vm.instance_id=${key.instanceId} and vm.stopped_at is not null) as retained_deleted,
                (vm.vm_id<>${key.vmId} and vm.lease_epoch>=${key.leaseEpoch}) as replaced
              from person_virtual_machines vm
              where vm.person_id=${key.personId} and vm.organization_id=${key.organizationId}
              for share of vm`;
            if (
              !physical ||
              !(
                (physical.exact && physical.terminal) ||
                physical.advanced ||
                physical.purged ||
                physical.retained_deleted ||
                physical.replaced
              )
            )
              return false;
          }
          const row = await lockHost(tx, proof.host.personId);
          if (!row || !sameDEntryAccountHost(row.key, proof.host)) return false;
          if (
            (proof.kind === 'job-joined' &&
              row.jobId !== null &&
              row.jobId !== proof.jobId) ||
            (proof.kind === 'launch-fenced' && row.jobId !== null) ||
            (row.stopReason === 'idle' && proof.kind !== 'vm-stopped')
          )
            return false;
          await maintenance?.verify(tx);
          if (proof.kind === 'vm-stopped' && physical) {
            // Starting another native instance advances the epoch, and a
            // completed platform purge permanently destroys the prior VM. The
            // exact old A3 key binds its instance, while append-only terminal
            // audits preserve the old cleanup commit after the physical row moves.
            const [audit] = physical.replaced
              ? await tx<{ request_id: string | null }[]>`
                  select ${completedVmPurgeAudit(tx, key)} as request_id`
              : physical.purged
                ? await tx<{ request_id: string | null }[]>`
                    select coalesce((${terminalVmStopAudit(tx, key)}), ${completedVmPurgeAudit(tx, key)}) as request_id`
                : await tx<{ request_id: string | null }[]>`
                    ${terminalVmStopAudit(tx, key)}`;
            const auditReceipt = audit?.request_id ?? null;
            if (
              !(physical.exact && physical.terminal) &&
              auditReceipt !== proof.receiptId
            )
              return false;
            if (auditReceipt) {
              const receiptId =
                physical.exact && physical.terminal
                  ? proof.receiptId
                  : auditReceipt;
              await settleDEntryA2WritesAfterVmStop(tx, key, receiptId);
              await recordJoinedGoalHost(
                tx,
                key,
                'vm-stopped',
                row.jobId,
                receiptId,
              );
            }
          } else if (proof.kind === 'job-joined') {
            await recordJoinedGoalHost(
              tx,
              key,
              'job-joined',
              row.jobId,
              proof.receiptId,
            );
          }
          if (row.phase !== 'stopped')
            await tx`update allrice_d_entry_account_hosts set phase='stopped',
              stop_reason=${row.stopReason ?? 'crash'},stop_receipt=${proof.receiptId}
              where person_id=${proof.host.personId} and generation=${proof.host.generation}`;
          await maintenance?.confirm(tx);
          return true;
        },
        { site: 'account_host_confirm_stopped' },
      );
    },

    async readRecoveryCandidates(key: DEntryAccountHostKey) {
      return sql.begin(async (tx) => {
        await lockCurrentVm(tx, key);
        await exact(tx, key, ['starting', 'running']);
        const rows = await tx<ExecutionRow[]>`select *
          from allrice_d_entry_account_execution_fences
          where ${predecessorRecovery(tx, key)}`;
        return rows.map(execution);
      });
    },

    /** Restore the exact original inbox receipt after the predecessor stops.
     * For retry resumed by that Host, this does not prove its wake succeeded.
     * The next recovery decision still inspects the current inbox cut. */
    async recoverPromptAcceptance(
      key: DEntryAccountHostKey,
      jobId: string,
      prior: DEntryAccountExecutionFence,
      proof: {
        attemptId: string;
        messageId: string;
        cursor: number;
        resumedScopeId?: string;
      },
      signal: AbortSignal,
    ) {
      const resumed = proof.resumedScopeId !== undefined;
      if (
        prior.vmId !== key.vmId ||
        prior.generation === key.generation ||
        (prior.stage !== 'dispatching' && prior.stage !== 'effect-unknown') ||
        (resumed
          ? !UuidSchema.safeParse(proof.resumedScopeId).success ||
            prior.messageId !== proof.messageId ||
            prior.cursor !== proof.cursor
          : prior.messageId !== null || prior.cursor !== null) ||
        !proof.messageId ||
        proof.messageId.length > 256 ||
        !Number.isSafeInteger(proof.cursor) ||
        proof.cursor < 0
      )
        return denied();
      signal.throwIfAborted();
      return sql.begin(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account', signal);
        await lockCurrentVm(tx, key);
        const current = await exact(tx, key, ['starting', 'running']);
        if (
          current.jobId !== jobId ||
          (await lockQuota(tx, key.personId)) === null
        )
          return denied();
        const [ticket] = await tx`update allrice_d_entry_task_queue
          set state='running',native_message_id=${proof.messageId},native_receipt_id=${proof.messageId},
            native_cursor=${proof.cursor},updated_at=clock_timestamp()
            ${
              resumed
                ? tx`,input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${proof.resumedScopeId!}::text))`
                : tx``
            }
          where id=${prior.executionId} and person_id=${key.personId} and organization_id=${key.organizationId}
            and vm_id=${key.vmId} and native_session_id=${prior.nativeSessionId} and source='prompt'
            and state in ('dispatching','uncertain') and claim_generation=${prior.generation}
            and native_generation=${prior.generation} and native_attempt_id=${proof.attemptId}
            and no_acceptance_retryable is null
            ${
              resumed
                ? tx`and native_operation='resume'
                    and input->'request'->>'mode'='queue' and input->'request'->'content'='[]'::jsonb
                    and checkpoint->'source'->>'messageId'=${proof.messageId}
                    and checkpoint->'source'->>'receiptId'=${proof.messageId}
                    and checkpoint->'source'->>'cursor'=${String(proof.cursor)}
                    and checkpoint->>'evidenceId'=${proof.messageId}
                    and coalesce(input->>'nativeDispatchScopeId', case
                      when checkpoint->'source'->>'operation'='dispatch'
                      then checkpoint->'source'->>'attemptId' end)=${proof.resumedScopeId!}
                    and ((native_message_id=${proof.messageId} and native_cursor=${proof.cursor}
                      and native_receipt_id=${proof.messageId}) or
                      (native_message_id is null and native_cursor is null and native_receipt_id is null))`
                : tx`and native_operation='dispatch' and native_message_id is null and native_cursor is null`
            }
          returning id`;
        if (!ticket) return null;
        const [fence] = await tx<
          ExecutionRow[]
        >`update allrice_d_entry_account_execution_fences
          set stage='accepted', message_id=${proof.messageId}, cursor=${proof.cursor}
          where person_id=${key.personId} and organization_id=${key.organizationId} and vm_id=${key.vmId}
            and execution_id=${prior.executionId} and native_session_id=${prior.nativeSessionId}
            and generation=${prior.generation} and stage=${prior.stage}
            and message_id is not distinct from ${prior.messageId}
            and cursor is not distinct from ${prior.cursor}::bigint and superseded_by is null
            and recovery_generation is distinct from ${key.generation} returning *`;
        if (!fence) return denied();
        signal.throwIfAborted();
        return execution(fence);
      });
    },

    async recordRecovery(
      key: DEntryAccountHostKey,
      prior: DEntryAccountExecutionFence,
      decision: DEntryAccountRecoveryDecision,
    ) {
      const cursor =
        decision.state === 'resume-native' ? decision.cursor : null;
      if (
        (prior.vmId !== key.vmId &&
          decision.state !== 'needs-reconciliation') ||
        (decision.state === 'requeue' && prior.stage !== 'claimed') ||
        ((decision.state === 'resume-native' ||
          decision.state === 'finished') &&
          prior.stage !== 'accepted' &&
          prior.stage !== 'streaming') ||
        (cursor !== null &&
          (!Number.isSafeInteger(cursor) ||
            prior.cursor === null ||
            cursor < prior.cursor))
      )
        denied();
      return sql.begin(async (tx) => {
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        await lockCurrentVm(tx, key);
        await exact(tx, key, ['starting', 'running']);
        const [recorded] =
          await tx`update allrice_d_entry_account_execution_fences
          set recovery=${decision.state},recovery_generation=${key.generation},recovery_cursor=${cursor}
          where person_id=${key.personId} and organization_id=${key.organizationId}
            and execution_id=${prior.executionId} and native_session_id=${prior.nativeSessionId}
            and message_id is not distinct from ${prior.messageId}
            and cursor is not distinct from ${prior.cursor}::bigint
            and vm_id=${prior.vmId} and stage=${prior.stage} and generation=${prior.generation}
            and generation<>${key.generation} and superseded_by is null
            and recovery_generation is distinct from ${key.generation} returning execution_id`;
        if (recorded)
          await stageDEntryTaskWake(tx, {
            personId: key.personId,
            kind: 'observe',
            taskId: prior.executionId,
          });
      });
    },

    /** Caller first establishes A1 current session authority and supplies that
     * trusted projection. This status is safe to expose to the session owner. */
    async readRecoveryFor(
      binding: DEntryEmployeeSessionBinding,
      executionId: string,
    ) {
      const [row] = await sql<ExecutionRow[]>`select *
        from allrice_d_entry_account_execution_fences
        where person_id=${binding.personId} and organization_id=${binding.organizationId}
          and vm_id=${binding.vmId} and native_session_id=${binding.nativeSessionId}
          and execution_id=${executionId} and superseded_by is null`;
      if (row?.stage === 'effect-unknown') return 'needs-reconciliation';
      return row?.recovery ?? null;
    },
  };
}

type AccountHostStore = ReturnType<typeof createDEntryAccountHostStore>;
export type DEntryAccountHostStore = Omit<
  AccountHostStore,
  'withReadSnapshot'
> &
  Partial<Pick<AccountHostStore, 'withReadSnapshot'>>;
