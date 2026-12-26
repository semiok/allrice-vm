import { setTimeout as delay } from 'node:timers/promises';
import {
  sameDEntryEmployeeSessionTarget,
  type DEntryAccountHostKey,
  type DEntryAccountVm,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { readCurrentPersonVmWakeEmployee } from './capabilities/person-vm-scheduled-wake.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { activeDEntryA2Write } from './d-entry-a2-write-activity.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';

export type DEntryA2RevocationScope = { organizationId: string } & (
  | { kind: 'instance'; workspaceId: string; employeeInstanceId: string }
  | { kind: 'assignment'; workspaceId: string; employeeId: string }
  | { kind: 'member'; workspaceId: string | null; personId: string }
);

function denied(): never {
  throw new DataAccessError('authorization_denied');
}

// The public denial stays the same. Team return recovery must distinguish
// a revoker that is still draining writes from a committed access change.
export class DEntryA2WriteFrozenError extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

function scopeAddress(scope: DEntryA2RevocationScope) {
  return JSON.stringify([
    scope.organizationId.toLowerCase(),
    scope.kind,
    scope.workspaceId?.toLowerCase() ?? null,
    subject(scope).toLowerCase(),
  ]);
}

function orderingKey(scope: DEntryA2RevocationScope) {
  return `allrice-d-entry-a2-write:${scopeAddress(scope)}`;
}

async function readEmployeeAssignment(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  pinRoot: boolean | 'nowait' = false,
  pinAccount = false,
) {
  const lockWait = pinRoot === 'nowait' ? tx`nowait` : tx``;
  const [target] = await tx<{ employee_id: string }[]>`
    select a.employee_id from allrice_chat_sessions s
    join allrice_employee_instances i on i.id=s.employee_instance_id
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id
      and i.owner_id=s.owner_id and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    ${pinAccount ? tx`join allrice_users u on u.id=s.owner_id and u.status='active'` : tx``}
    where s.id=${binding.threadId} and s.organization_id=${binding.organizationId}
      and s.workspace_id=${binding.workspaceId} and s.owner_id=${binding.personId}
      and s.employee_instance_id=${binding.employeeInstanceId}
      and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'
      ${pinRoot ? tx`for share of s ${lockWait}` : tx``}
      ${pinAccount ? tx`for share of u nowait` : tx``}`;
  if (!target) return denied();

  return target.employee_id;
}

type WriteScopeEmployee = Pick<
  DEntryEmployeeSessionBinding,
  'organizationId' | 'workspaceId' | 'employeeInstanceId' | 'personId'
>;

function writeScopes(
  binding: WriteScopeEmployee,
  employeeId: string,
): readonly DEntryA2RevocationScope[] {
  const { organizationId, workspaceId, employeeInstanceId, personId } = binding;
  return [
    { kind: 'instance', organizationId, workspaceId, employeeInstanceId },
    { kind: 'assignment', organizationId, workspaceId, employeeId },
    { kind: 'member', organizationId, workspaceId: null, personId },
    { kind: 'member', organizationId, workspaceId, personId },
  ];
}

type A2WriteTargetOptions = {
  pinRoot: true;
  publication?: true | 'model-read' | 'dispatch';
  signal?: AbortSignal;
};

/** Pin the same scopes used by revokers after the employee and Root rows
 * have been locked. A caller must still check already-committed freezes. */
export async function lockDEntryA2WriteScopes(
  tx: Sql | TransactionSql,
  binding: WriteScopeEmployee,
  employeeId: string,
  signal?: AbortSignal,
) {
  const keys = writeScopes(binding, employeeId).map(orderingKey).sort();
  const scopes = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(key, 0)) as locked
    from unnest(${keys}::text[]) with ordinality as scope(key, position)
    order by position`;
  signal?.throwIfAborted();
  if (scopes.some(({ locked }) => !locked))
    throw new DEntryA2WriteFrozenError();
}

async function currentWriteTarget(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  lockedEmployeeId?: string,
  options?: A2WriteTargetOptions,
) {
  // A bounded grant publication additionally pins the session until delivery.
  // A2 registration repeats these reads under its matching scope locks.
  const signal = options?.signal;
  const publication = options?.publication;
  const dispatch = publication === 'dispatch';
  const lock = dispatch ? 'dispatch' : publication ? 'publication' : false;
  signal?.throwIfAborted();
  const assertEmployee = async () => {
    const employee = await readCurrentPersonVmWakeEmployee(
      tx,
      binding,
      binding.employeeInstanceId,
      lock,
      signal,
    );
    if (employee?.workspaceId !== binding.workspaceId) return denied();
    return employee;
  };
  // Revocation takes its row locks before ordering on the advisory keys.
  // Acquire the employee locks before taking shared scope locks as well.
  const pinnedEmployee = lock ? await assertEmployee() : undefined;
  const employeeId = await readEmployeeAssignment(
    tx,
    binding,
    dispatch ? 'nowait' : options?.pinRoot,
  );
  signal?.throwIfAborted();
  if (lockedEmployeeId !== undefined && lockedEmployeeId !== employeeId)
    return denied();

  if (publication === true || dispatch) {
    // An in-flight revocation either finishes first or prevents publication.
    // Use try-locks to preserve the writer order and avoid holding Host
    // locks while another employee's authorization is changing.
    await lockDEntryA2WriteScopes(tx, binding, employeeId, signal);
  }

  // Legacy model selection publishes the current binding and model policy.
  // Its eventual request still needs the independently guarded A2 write.
  if (publication !== 'model-read') {
    const [frozen] =
      await tx`select 1 from allrice_d_entry_a2_revocation_freezes f
    where f.organization_id=${binding.organizationId}
    and (
      (f.scope_kind='instance' and f.workspace_id=${binding.workspaceId}
        and f.subject_id=${binding.employeeInstanceId})
      or (f.scope_kind='assignment' and f.workspace_id=${binding.workspaceId}
        and f.subject_id=${employeeId})
      or (f.scope_kind='member' and f.subject_id=${binding.personId}
        and (f.workspace_id is null or f.workspace_id=${binding.workspaceId}))
    )
    and (f.retry_until > clock_timestamp() or exists (
      select 1 from allrice_d_entry_a2_write_operations w
      where w.organization_id=f.organization_id
        and ${activeDEntryA2Write(tx, 'w')} and w.registration_seq <= f.cutoff
        and (
          (f.scope_kind='instance' and w.workspace_id=f.workspace_id
            and w.employee_instance_id=f.subject_id)
          or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id
            and w.employee_id=f.subject_id)
          or (f.scope_kind='member' and w.person_id=f.subject_id
            and (f.workspace_id is null or w.workspace_id=f.workspace_id))
        )
    ))
    limit 1`;
    signal?.throwIfAborted();
    if (frozen) throw new DEntryA2WriteFrozenError();
  }

  const origin = await readDEntryEmployeeSessionOrigin(binding, tx);
  signal?.throwIfAborted();
  if (
    !origin ||
    !sameDEntryEmployeeSessionTarget(binding, origin.binding) ||
    origin.binding.parentNativeSessionId !== binding.parentNativeSessionId ||
    origin.binding.preset.agentPreset !== binding.preset.agentPreset ||
    origin.binding.preset.employeeVersionId !==
      binding.preset.employeeVersionId ||
    origin.binding.preset.employeeRevision !== binding.preset.employeeRevision
  )
    return denied();
  return { employeeId, employee: pinnedEmployee ?? (await assertEmployee()) };
}

export async function assertDEntryA2WriteOpen(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  options?: A2WriteTargetOptions,
): Promise<void> {
  await currentWriteTarget(tx, binding, undefined, options);
}

/** The effective assignment and the root's immutable preset can have
 * different revisions. Return the employee protected by this A2 grant. */
export async function readDEntryA2WritePublicationEmployee(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  signal: AbortSignal,
) {
  const { employee } = await currentWriteTarget(tx, binding, undefined, {
    pinRoot: true,
    publication: true,
    signal,
  });
  return {
    employeeRevision: employee.employeeRevision,
    employeeVersionId: employee.employeeVersionId,
  };
}

function physicalScope(
  tx: ReturnType<typeof getDatabase> | TransactionSql,
  vm: DEntryAccountVm,
) {
  return tx`organization_id=${vm.organizationId} and person_id=${vm.personId}
    and vm_id=${vm.vmId} and instance_id=${vm.instanceId} and lease_epoch=${vm.leaseEpoch}`;
}

function hostScope(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
) {
  return tx`${physicalScope(tx, host)} and generation=${host.generation} and job_id=${jobId}`;
}

/** A Host restart on the same physical VM retains the predecessor's active writes. */
export async function hasUnfinishedDEntryA2Writes(
  binding: DEntryAccountVm,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
): Promise<boolean> {
  const [open] = await sql`select 1 from allrice_d_entry_a2_write_operations w
    where ${physicalScope(sql, binding)} and ${activeDEntryA2Write(sql, 'w')} limit 1`;
  return Boolean(open);
}

/** Read alongside A4 release under the same Host writer as A2 registration.
 * The immutable thread pin includes every delegated Session in the root. */
export async function hasUnfinishedDEntryTaskWrites(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  root: {
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    nativeSessionId: string;
  },
  allowCurrentPageTerminals: boolean,
): Promise<boolean> {
  const [pending] = await tx`select 1 from allrice_d_entry_a2_write_operations w
    where w.organization_id=${host.organizationId} and w.person_id=${host.personId}
      and w.vm_id=${host.vmId} and w.workspace_id=${root.workspaceId}
      and w.employee_instance_id=${root.employeeInstanceId} and ${activeDEntryA2Write(tx, 'w')}
      and (w.native_session_id=${root.nativeSessionId} or exists (
        select 1 from allrice_d_entry_employee_sessions s
        where s.vm_id=w.vm_id and s.native_session_id=w.native_session_id and s.thread_id=${root.threadId}
          and s.organization_id=w.organization_id and s.person_id=w.person_id
          and s.workspace_id=w.workspace_id and s.employee_instance_id=w.employee_instance_id
      ))
      and not (${allowCurrentPageTerminals} and w.page_terminal and w.generation=${host.generation}
        and w.instance_id=${host.instanceId} and w.lease_epoch=${host.leaseEpoch})
    limit 1`;
  return Boolean(pending);
}

// Serialize reconciliation against the original registration even when its
// connection reported a failure at COMMIT. This key authorizes no file write.
export async function lockDEntryA2AttachmentOperation(
  tx: TransactionSql,
  operationId: string,
) {
  await tx`select pg_advisory_xact_lock(hashtextextended(${'a2-attachment:' + operationId}, 0))`;
}

/** The caller holds the A3 writer (physical and Host rows) through commit.
 * Registration is write-ahead. Only a newly committed row permits a spawn. */
export async function recordDEntryA2Write(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  operationId: string,
  source?: 'page-terminal',
): Promise<void> {
  await registerDEntryA2Write(tx, host, jobId, binding, operationId, source);
}

export async function recordDEntryA2ModelSync(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  operationId: string,
  signal?: AbortSignal,
) {
  await lockDEntryA2AttachmentOperation(tx, operationId);
  signal?.throwIfAborted();
  return registerDEntryA2Write(tx, host, jobId, binding, operationId);
}

async function registerDEntryA2Write(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  operationId: string,
  source?: 'page-terminal',
) {
  const employeeId = await authorizeWriteRegistration(tx, host, binding);
  return insertWriteRegistration(
    tx,
    host,
    jobId,
    binding,
    employeeId,
    operationId,
    source === 'page-terminal',
    tx`from allrice_d_entry_account_hosts where ${hostScope(tx, host, jobId)} and phase='running'`,
  );
}

async function authorizeWriteRegistration(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
) {
  if (
    host.organizationId !== binding.organizationId ||
    host.personId !== binding.personId ||
    host.vmId !== binding.vmId
  )
    return denied();
  // The Host writer already has its Host row. Pin the person with NOWAIT
  // before taking the shared A2 locks so account freeze can snapshot every
  // unfinished registration without waiting on a Host row.
  const observedEmployeeId = await readEmployeeAssignment(
    tx,
    binding,
    false,
    true,
  );
  await lockDEntryA2WriteScopes(tx, binding, observedEmployeeId);
  const { employeeId } = await currentWriteTarget(
    tx,
    binding,
    observedEmployeeId,
  );
  return employeeId;
}

async function insertWriteRegistration(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  employeeId: string,
  operationId: string,
  pageTerminal: boolean,
  hostCheck: ReturnType<typeof hostScope>,
) {
  const [accepted] = await tx<
    { registration_seq: string }[]
  >`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
        vm_id,instance_id,lease_epoch,generation,job_id,native_session_id,page_terminal)
    select ${operationId},${binding.organizationId},${binding.workspaceId},${binding.personId},
      ${binding.employeeInstanceId},${employeeId},${host.vmId},${host.instanceId},${host.leaseEpoch},
      ${host.generation},${jobId},${binding.nativeSessionId},${pageTerminal}
    ${hostCheck}
    on conflict (operation_id) do nothing returning registration_seq::text`;
  if (!accepted) return denied();
  return accepted.registration_seq;
}

/** The A3 writer already pinned the exact running Host and Guest job, and
 * holds the attempt and session operation locks until both rows commit. */
export async function recordLockedDEntryA2ScheduleWrite(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  occurrenceId: string,
  attemptId: string,
): Promise<void> {
  const employeeId = await authorizeWriteRegistration(tx, host, binding);
  const insert = (id: string) =>
    insertWriteRegistration(
      tx,
      host,
      jobId,
      binding,
      employeeId,
      id,
      false,
      tx``,
    );
  await insert(occurrenceId);
  await finishDEntryA2Write(
    tx,
    host,
    jobId,
    binding.nativeSessionId,
    occurrenceId,
  );
  await insert(attemptId);
}

/** Settle only the original model-sync registration. The sequence is
 * returned inside the insert transaction, before its commit can lose ACK. */
export async function settleDEntryA2ModelSync(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  registration: { sessionId: string; operationId: string; sequence: string },
  outcome: 'not-sent' | 'joined',
): Promise<void> {
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  await lockDEntryA2AttachmentOperation(tx, registration.operationId);
  const row = tx`operation_id=${registration.operationId}
    and registration_seq=${registration.sequence}::bigint
    and native_session_id=${registration.sessionId} and not page_terminal
    and ${hostScope(tx, host, jobId)}`;
  if (outcome === 'not-sent') {
    // Positive pre-send proof releases this task ID for the ordinary A4 retry.
    await tx`delete from allrice_d_entry_a2_write_operations where ${row}`;
  } else {
    await tx`update allrice_d_entry_a2_write_operations
      set finished_at=clock_timestamp(), completion_kind='guest-joined'
      where ${row} and finished_at is null`;
  }
}

/** Safe to repeat with the original receipt after business or Host revocation.
 * The transport must have authenticated the original Guest namespace join. */
export async function finishDEntryA2Write(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  nativeSessionId: string,
  operationId: string,
  attachmentRegistration?: 'possibly-committed',
): Promise<void> {
  if (attachmentRegistration) {
    await tx`set local lock_timeout = '500ms'`;
    await lockDEntryA2AttachmentOperation(tx, operationId);
  }
  const [finished] = await tx`update allrice_d_entry_a2_write_operations
    set finished_at=coalesce(finished_at, clock_timestamp()),
      completion_kind=coalesce(completion_kind, 'guest-joined')
    where operation_id=${operationId} and native_session_id=${nativeSessionId}
      and ${hostScope(tx, host, jobId)}
    returning operation_id`;
  if (!finished && !attachmentRegistration) return denied();
}

/** A3 verifies the latest acknowledged Host and positive physical stop
 * under lock. A VM stop also ends namespaces from any of its prior jobs.
 * Their original job and generation remain on the registration. */
export async function settleDEntryA2WritesAfterVmStop(
  tx: TransactionSql,
  vm: DEntryAccountVm,
  receiptId: string,
) {
  await tx`update allrice_d_entry_a2_write_operations
    set finished_at=clock_timestamp(),completion_kind='vm-stopped',stop_receipt=${receiptId}
    where ${physicalScope(tx, vm)} and finished_at is null`;
}

function subject(scope: DEntryA2RevocationScope) {
  switch (scope.kind) {
    case 'instance':
      return scope.employeeInstanceId;
    case 'assignment':
      return scope.employeeId;
    case 'member':
      return scope.personId;
  }
}

function scopeRows(
  tx: TransactionSql,
  scopes: readonly DEntryA2RevocationScope[],
) {
  return tx`jsonb_to_recordset(${tx.json(
    scopes.map((scope) => ({
      organization_id: scope.organizationId,
      scope_kind: scope.kind,
      workspace_id: scope.workspaceId,
      subject_id: subject(scope),
    })),
  )}) as scope(organization_id uuid, scope_kind text, workspace_id uuid, subject_id uuid)`;
}

async function openWriteCutoff(
  tx: TransactionSql,
  scopes: readonly DEntryA2RevocationScope[],
) {
  const [open] = await tx<{ cutoff: string | null }[]>`
    select max(open.registration_seq) as cutoff
    from ${scopeRows(tx, scopes)}
    cross join lateral (
      select max(registration_seq) as registration_seq from allrice_d_entry_a2_write_operations w
      where scope.scope_kind='instance' and w.organization_id=scope.organization_id
        and w.workspace_id=scope.workspace_id and w.employee_instance_id=scope.subject_id
        and ${activeDEntryA2Write(tx, 'w')}
      union all
      select max(registration_seq) from allrice_d_entry_a2_write_operations w
      where scope.scope_kind='assignment' and w.organization_id=scope.organization_id
        and w.workspace_id=scope.workspace_id and w.employee_id=scope.subject_id
        and ${activeDEntryA2Write(tx, 'w')}
      union all
      select max(registration_seq) from allrice_d_entry_a2_write_operations w
      where scope.scope_kind='member' and w.organization_id=scope.organization_id
        and w.person_id=scope.subject_id and ${activeDEntryA2Write(tx, 'w')}
        and (scope.workspace_id is null or w.workspace_id=scope.workspace_id)
    ) open`;
  return open?.cutoff ?? null;
}

async function orderRevocation(
  tx: TransactionSql,
  scopes: readonly DEntryA2RevocationScope[],
) {
  const keys = scopes.map(orderingKey).sort();
  await tx`select pg_advisory_xact_lock(hashtextextended(key, 0))
    from unnest(${keys}::text[]) with ordinality as lock_key(key, position)
    order by position`;
}

async function releaseFreezes(
  tx: TransactionSql,
  scopes: readonly DEntryA2RevocationScope[],
) {
  await tx`delete from allrice_d_entry_a2_revocation_freezes f
    using ${scopeRows(tx, scopes)}
    where f.organization_id=scope.organization_id and f.scope_kind=scope.scope_kind
      and f.workspace_id is not distinct from scope.workspace_id
      and f.subject_id=scope.subject_id`;
}

const drainWaitMs = 2_500;
const mutationScopes = new WeakMap<
  TransactionSql,
  {
    checked: DEntryA2RevocationScope[];
    committed: ReadonlyMap<string, DEntryA2RevocationScope>;
  }
>();

class PendingA2WriteDrain extends Error {
  constructor(readonly scopes: readonly DEntryA2RevocationScope[]) {
    super('A2 write drain pending');
  }
}

/** Call after the original authorization and CAS, before any business writes.
 * Its caller must use withDEntryA2RevocationDrain to commit a pending freeze. */
export async function requireDEntryA2RevocationDrain(
  tx: TransactionSql,
  scope: DEntryA2RevocationScope | readonly DEntryA2RevocationScope[],
): Promise<void> {
  const pending = mutationScopes.get(tx);
  if (!pending) throw new Error('A2 write drain transaction required');
  // A former membership can drop out of the open-write query after its last
  // writer settles. Include its committed marker in the final ordered thaw.
  const allScopes = new Map(pending.committed);
  for (const current of 'kind' in scope ? [scope] : scope)
    allScopes.set(scopeAddress(current), current);
  const scopes = [...allScopes.values()];
  await orderRevocation(tx, scopes);
  const cutoff = await openWriteCutoff(tx, scopes);
  if (cutoff !== null) {
    await tx`insert into allrice_d_entry_a2_revocation_freezes
      (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
      select organization_id,scope_kind,workspace_id,subject_id,
        ${cutoff}::bigint,clock_timestamp()+${drainWaitMs}::double precision*interval '1 millisecond'
      from ${scopeRows(tx, scopes)}
      order by organization_id,scope_kind,workspace_id,subject_id
      on conflict (organization_id,scope_kind,workspace_id,subject_id) do update set
        cutoff=excluded.cutoff,retry_until=excluded.retry_until`;
    throw new PendingA2WriteDrain(scopes);
  }
  pending.checked.push(...scopes);
}

type DrainAttempt<T> =
  | { type: 'committed'; value: T }
  | { type: 'pending'; scopes: readonly DEntryA2RevocationScope[] };

type TransactionRunner = <T>(
  operation: (tx: TransactionSql) => Promise<{ value: T }>,
) => Promise<{ value: T }>;

/** Wait without a transaction. The final attempt repeats the full mutation
 * authorization and commits the business change and matching thaw together. */
export async function withDEntryA2RevocationDrain<T>(
  run: TransactionRunner,
  mutate: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + drainWaitMs;
  const committedFreezes = new Map<string, DEntryA2RevocationScope>();
  for (;;) {
    let outcome: DrainAttempt<T>;
    let mutationFailure: { error: unknown } | undefined;
    try {
      ({ value: outcome } = await run<DrainAttempt<T>>(async (tx) => {
        const scopes: DEntryA2RevocationScope[] = [];
        mutationFailure = undefined;
        mutationScopes.set(tx, {
          checked: scopes,
          committed: committedFreezes,
        });
        try {
          const value = await mutate(tx);
          if (scopes.length) await releaseFreezes(tx, scopes);
          return { value: { type: 'committed', value } };
        } catch (error) {
          if (error instanceof PendingA2WriteDrain)
            return { value: { type: 'pending', scopes: error.scopes } };
          mutationFailure = { error };
          throw error;
        } finally {
          mutationScopes.delete(tx);
        }
      }));
    } catch (error) {
      // Only a definite callback failure can end this attempt. A transaction
      // or COMMIT of unknown outcome cannot release the old marker.
      if (
        mutationFailure &&
        Object.is(error, mutationFailure.error) &&
        committedFreezes.size
      ) {
        const scopes = [...committedFreezes.values()];
        try {
          await run(async (tx) => {
            await tx`set local lock_timeout = '500ms'`;
            await orderRevocation(tx, scopes);
            if ((await openWriteCutoff(tx, scopes)) === null)
              await releaseFreezes(tx, scopes);
            return { value: undefined };
          });
        } catch {
          console.warn('[d-entry-a2] revocation freeze cleanup unconfirmed');
        }
      }
      throw error;
    }
    if (outcome.type === 'committed') return outcome.value;
    const { scopes } = outcome;
    for (const scope of scopes)
      committedFreezes.set(scopeAddress(scope), scope);
    do {
      if (performance.now() >= deadline) throw new EmployeeAccessBusyError();
      await delay(50);
    } while (
      (await run(async (tx) => ({ value: await openWriteCutoff(tx, scopes) })))
        .value !== null
    );
  }
}
