import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import {
  DEntryEmployeeSessionBindingSchema,
  dEntryEmployeeAgentPresetId,
  sameDEntryEmployeeSessionTarget,
  type DEntryEmployeePresetSnapshot,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryEmployeeSessionTarget,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  createLinkedAbortSignal,
  type PersonVmBinding,
} from '@allrice/person-vm';
import { createDedicatedDatabase, getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readCurrentPersonVmWakeEmployee } from './capabilities/person-vm-scheduled-wake.ts';
import { getEmployeeInstance } from './employees/employee-instances.ts';
import { joinCallerSave } from './business-runtime/caller-transaction.ts';
import { nativeRootDigest } from './conversation/native-identity-digest.ts';
import {
  assertDEntryNativeDistribution,
  dEntryChildBirthArtifact,
  DEntryNativeBirthArtifactSchema,
  projectDEntryEmployeeOrigin,
  type DEntryEmployeeOriginRow,
  type DEntryNativeBirthArtifact,
} from './d-entry-native-root.ts';

function deny(): never {
  throw new DataAccessError('authorization_denied');
}

type OriginRow = DEntryEmployeeOriginRow & {
  instructions: string;
};

type OriginWithRootRow = OriginRow & {
  root_native_session_id: string | null;
};

export function parseOriginRow(row: OriginRow) {
  const binding = projectDEntryEmployeeOrigin(row);
  return {
    binding,
    preset: { ...binding.preset, instructions: row.instructions },
  };
}

/** Trusted Host lookup. The record identifies the resource; it is not a grant. */
export async function readDEntryEmployeeSessionOrigin(
  address: DEntryEmployeeSessionAddress,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
  expectedBirth?: DEntryNativeBirthArtifact,
) {
  const [row] = await sql<OriginRow[]>`
    select s.*,p.employee_revision,p.employee_version_id,p.instructions
    from allrice_d_entry_employee_sessions s
    join allrice_d_entry_employee_presets p on p.id=s.preset_id
    where s.vm_id=${address.vmId} and s.native_session_id=${address.nativeSessionId}
      and s.organization_id=${address.organizationId} and s.person_id=${address.personId}`;
  if (!row) return null;
  const checked = parseOriginRow(row);
  if (expectedBirth) {
    const persisted = DEntryNativeBirthArtifactSchema.safeParse(
      row.birth_artifact,
    );
    if (
      !persisted.success ||
      persisted.data.artifactId !== expectedBirth.artifactId ||
      persisted.data.birthGeneration !== expectedBirth.birthGeneration
    )
      throw Error('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_CONFLICT');
  }
  assertDEntryNativeDistribution(checked.binding, row.birth_artifact);
  return checked;
}

/** Trusted Host lookup that resolves both the session origin and its immutable
 * thread root in one O(1) indexed query. Migrations 0262/0283 enforce
 * immutability, single-root-per-(thread,vm) (one_root unique index), and
 * composite self-FK equality on (vm_id, thread_id, native_workspace_id, preset_id). */
export async function readDEntryEmployeeSessionOriginWithRoot(
  address: DEntryEmployeeSessionAddress,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const [row] = await sql<OriginWithRootRow[]>`
    select s.*,p.employee_revision,p.employee_version_id,p.instructions,
      r.native_session_id as root_native_session_id
    from allrice_d_entry_employee_sessions s
    join allrice_d_entry_employee_presets p on p.id=s.preset_id
    left join allrice_d_entry_employee_sessions r
      on r.thread_id=s.thread_id
     and r.vm_id=s.vm_id
     and r.organization_id=s.organization_id
     and r.person_id=s.person_id
     and r.workspace_id=s.workspace_id
     and r.employee_instance_id=s.employee_instance_id
     and r.native_workspace_id=s.native_workspace_id
     and r.preset_id=s.preset_id
     and r.parent_native_session_id is null
    where s.vm_id=${address.vmId} and s.native_session_id=${address.nativeSessionId}
      and s.organization_id=${address.organizationId} and s.person_id=${address.personId}`;
  if (!row) return null;
  const checked = parseOriginRow(row);
  assertDEntryNativeDistribution(checked.binding, row.birth_artifact);
  return { ...checked, rootNativeSessionId: row.root_native_session_id };
}

/** Batch variant of readDEntryEmployeeSessionOriginWithRoot using = any($1::text[]). */
export async function readDEntryEmployeeSessionOriginsWithRoots(
  scope: Omit<DEntryEmployeeSessionAddress, 'nativeSessionId'>,
  nativeSessionIds: readonly string[],
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const unique = [...new Set(nativeSessionIds)];
  const results = new Map<
    string,
    ReturnType<typeof parseOriginRow> & { rootNativeSessionId: string | null }
  >();
  if (!unique.length) return results;
  const rows = await sql<OriginWithRootRow[]>`
    select s.*,p.employee_revision,p.employee_version_id,p.instructions,
      r.native_session_id as root_native_session_id
    from allrice_d_entry_employee_sessions s
    join allrice_d_entry_employee_presets p on p.id=s.preset_id
    left join allrice_d_entry_employee_sessions r
      on r.thread_id=s.thread_id
     and r.vm_id=s.vm_id
     and r.organization_id=s.organization_id
     and r.person_id=s.person_id
     and r.workspace_id=s.workspace_id
     and r.employee_instance_id=s.employee_instance_id
     and r.native_workspace_id=s.native_workspace_id
     and r.preset_id=s.preset_id
     and r.parent_native_session_id is null
    where s.vm_id=${scope.vmId} and s.native_session_id=any(${unique}::text[])
      and s.organization_id=${scope.organizationId} and s.person_id=${scope.personId}`;
  for (const row of rows) {
    const checked = parseOriginRow(row);
    assertDEntryNativeDistribution(checked.binding, row.birth_artifact);
    results.set(row.native_session_id, {
      ...checked,
      rootNativeSessionId: row.root_native_session_id,
    });
  }
  return results;
}

/** Run only a bounded Host admission or native inbox ACK in this callback.
 * The existing account/employee/lease writer fences are held until it joins. */
// Keep the existing public authorization denial while allowing a trusted
// scheduler to distinguish a temporary VM fence from missing user authority.
export class DEntryEmployeeVmUnavailableError extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

export async function withDEntryEmployeeSessionAuthority<T>(
  context: RequestContext,
  host: PersonVmBinding,
  target: DEntryEmployeeSessionTarget,
  signal: AbortSignal,
  operation: (
    tx: TransactionSql,
    current: Pick<DEntryIdentity, 'employeeRevision' | 'employeeVersionId'>,
    active: AbortSignal,
  ) => Promise<T>,
  sql = getDatabase(),
  nativeDispatch = false,
): Promise<T> {
  if (
    !context.sessionId ||
    context.actor.type !== 'user' ||
    context.actor.id !== target.personId ||
    context.organizationId !== target.organizationId ||
    (context.workspaceId !== null &&
      context.workspaceId !== target.workspaceId) ||
    host.vmId !== target.vmId ||
    host.personId !== target.personId ||
    host.organizationId !== target.organizationId
  )
    return deny();

  signal.throwIfAborted();
  const connectionEnded = new AbortController();
  using link = createLinkedAbortSignal([signal, connectionEnded.signal], {
    timeoutMs: 3_000,
  });
  const active = link.signal;
  async function admit(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    // A4 and Gateway completion both acquire the physical row before the
    // account's task or login locks. Guest I/O uses the committed arm.
    const [vm] = await tx`select vm_id from person_virtual_machines
      where vm_id=${target.vmId} and organization_id=${target.organizationId}
        and person_id=${target.personId} and instance_id=${host.instanceId}
        and lease_epoch=${host.leaseEpoch} and phase='running'
        and disk_retained and lease_owner is null for share`;
    if (!vm) throw new DEntryEmployeeVmUnavailableError();
    const scope = { ...context, workspaceId: target.workspaceId };
    if (!(await readContentPrincipal(scope, tx, true))?.writable) return deny();
    // Lock the authoritative revision before the domain read. A legitimate
    // edit completing between two reads cannot turn into a permanent denial.
    const currentRoster = await readCurrentPersonVmWakeEmployee(
      tx,
      host,
      target.employeeInstanceId,
      'dispatch',
    );
    const employee = await getEmployeeInstance(
      scope,
      target.employeeInstanceId,
      tx,
    );
    const current = {
      employeeRevision: employee.revision,
      employeeVersionId: employee.source.employeeVersionId,
    };
    if (
      !currentRoster ||
      currentRoster.workspaceId !== target.workspaceId ||
      currentRoster.employeeRevision !== current.employeeRevision ||
      currentRoster.employeeVersionId !== current.employeeVersionId
    )
      return deny();
    const [thread] = await tx`select id from allrice_chat_sessions
      where id=${target.threadId} and organization_id=${target.organizationId}
        and workspace_id=${target.workspaceId} and owner_id=${target.personId}
        and employee_instance_id=${target.employeeInstanceId}
        and archived_at is null and visibility='private' and execution_generation='4.0'
      for share`;
    if (!thread) return deny();
    active.throwIfAborted();
    return operation(tx, current, active);
  }
  // Legacy dispatch callbacks keep their original dedicated connection.
  const dedicated = nativeDispatch ? createDedicatedDatabase(sql) : undefined;
  let joined: Promise<T> | undefined;
  try {
    const result = (dedicated ?? sql)
      .begin(async (tx) => ({ value: await (joined = admit(tx)) }))
      .then(({ value }) => value)
      .catch((error: unknown) => {
        connectionEnded.abort(error);
        throw error;
      });
    return await joinCallerSave(result, () => joined);
  } finally {
    await dedicated?.end({ timeout: 5 });
  }
}

/** A page retry learns the committed root from the business thread. */
export async function readDEntryEmployeeSessionRoot(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
) {
  const [row] = await tx<OriginRow[]>`
    select s.*,p.employee_revision,p.employee_version_id,p.instructions
    from allrice_d_entry_employee_sessions s
    join allrice_d_entry_employee_presets p on p.id=s.preset_id
    where s.thread_id=${target.threadId} and s.vm_id=${target.vmId}
      and s.organization_id=${target.organizationId} and s.person_id=${target.personId}
      and s.parent_native_session_id is null`;
  if (!row) return null;
  const checked = parseOriginRow(row);
  assertDEntryNativeDistribution(checked.binding, row.birth_artifact);
  return checked;
}

/** The caller receives its exclusive dispatch right only after commit ACK. */
export async function claimDEntryEmployeeSessionRoot(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  snapshot: DEntryEmployeePresetSnapshot,
) {
  const claim = await claimEmployeeSessionRoot(tx, target, snapshot);
  return claim?.operationId ?? null;
}

/** Commit the fixed claim and its Guest authorization together. A resumed
 * caller can reuse that exact authorization even if the first COMMIT or
 * Guest reply was lost. An older unproven claim is never promoted here. */
export async function claimDEntryDelegatedEmployeeSessionRoot(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  snapshot: DEntryEmployeePresetSnapshot,
  operationId: string,
  birth: DEntryNativeBirthArtifact,
) {
  const claim = await claimEmployeeSessionRoot(
    tx,
    target,
    snapshot,
    operationId,
  );
  if (!claim) return null;
  const metadata = delegatedBirthMetadata(
    target,
    operationId,
    claim.snapshot,
    birth,
  );
  if (!claim.fresh) {
    await requireDelegatedGuest(tx, target, metadata, true);
    // Once a second caller can write, the first caller alone cannot
    // certify that nothing reached the Guest.
    await recordDelegatedRootFact(tx, target, metadata, 'recover');
    return claim;
  }
  await recordDelegatedRootFact(tx, target, metadata, 'dispatch');
  return claim;
}

const delegatedRootReasons = {
  dispatch: 'verified_guest_create',
  recover: 'fixed_guest_create_recovery',
  unsent: 'before_guest_write',
} as const;
type DelegatedRootFact = keyof typeof delegatedRootReasons;

function delegatedBirthAuditId(
  target: DEntryEmployeeSessionTarget,
  operationId: string,
  action: string,
) {
  // The immutable claim is unique per thread and VM. Address the fact by PK
  // so retries under the Host writer never scan the tenant's audit history.
  const digest = nativeRootDigest([
    action,
    target.threadId,
    target.vmId,
    operationId,
  ]).slice(7);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function delegatedBirthMetadata(
  target: DEntryEmployeeSessionTarget,
  operationId: string,
  snapshot: DEntryEmployeePresetSnapshot,
  birth: DEntryNativeBirthArtifact,
) {
  return {
    ...DEntryNativeBirthArtifactSchema.parse(birth),
    operationId,
    nativeSessionId: operationId,
    vmId: target.vmId,
    nativeWorkspaceId: target.nativeWorkspaceId,
    employeeInstanceId: target.employeeInstanceId,
    agentPreset: snapshot.agentPreset,
  };
}

async function readDelegatedRootFact(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  metadata: ReturnType<typeof delegatedBirthMetadata>,
  fact: DelegatedRootFact,
  lock = false,
) {
  const action = 'd_entry_root.' + fact;
  const [record] = await tx`select 1 from allrice_audit_events
      where id=${delegatedBirthAuditId(target, metadata.operationId, action)}
        and organization_id=${target.organizationId} and workspace_id=${target.workspaceId}
        and actor_id=${target.personId} and resource_type='chat_session'
        and resource_id=${target.threadId} and action=${action}
        and reason=${delegatedRootReasons[fact]} and decision='recorded' and metadata=${tx.json(metadata)}
      ${lock ? tx`for no key update` : tx``}`;
  return Boolean(record);
}

async function recordDelegatedRootFact(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  metadata: ReturnType<typeof delegatedBirthMetadata>,
  fact: DelegatedRootFact,
) {
  const action = 'd_entry_root.' + fact;
  const [inserted] = await tx`insert into allrice_audit_events
    (id,organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
    values (${delegatedBirthAuditId(target, metadata.operationId, action)},${target.organizationId},${target.workspaceId},${target.personId},
      ${action},'chat_session',${target.threadId},'recorded',${delegatedRootReasons[fact]},${tx.json(metadata)})
    on conflict (id) do nothing returning id`;
  if (!inserted && !(await readDelegatedRootFact(tx, target, metadata, fact)))
    return deny();
}

async function requireDelegatedGuest(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  metadata: ReturnType<typeof delegatedBirthMetadata>,
  lock = false,
) {
  if (!(await readDelegatedRootFact(tx, target, metadata, 'dispatch', lock)))
    throw Error('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_MISSING');
}

/** The first committed creator calls this only when write authorization
 * failed before the transport handoff. Keep the claim and original audit.
 * Recovery admission serializes on that audit row before it can send. */
export async function recordUnsentDEntryDelegatedEmployeeSessionRoot(
  target: DEntryEmployeeSessionTarget,
  operationId: string,
  snapshot: DEntryEmployeePresetSnapshot,
  birth: DEntryNativeBirthArtifact,
) {
  if (operationId !== target.threadId) return deny();
  const metadata = delegatedBirthMetadata(target, operationId, snapshot, birth);
  await getDatabase().begin(async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    await tx`set local statement_timeout='1500ms'`;
    if (!(await readDelegatedRootFact(tx, target, metadata, 'dispatch', true)))
      return deny();
    if (await readDelegatedRootFact(tx, target, metadata, 'recover')) return;
    const [claim] =
      await tx`select 1 from allrice_d_entry_employee_root_claims c
      where c.thread_id=${target.threadId} and c.vm_id=${target.vmId}
        and c.operation_id=${operationId} and c.native_workspace_id=${target.nativeWorkspaceId}
        and c.preset_id=${snapshot.agentPreset}
        and not exists (select 1 from allrice_d_entry_employee_sessions s
          where s.thread_id=c.thread_id and s.vm_id=c.vm_id and s.parent_native_session_id is null)`;
    if (claim) await recordDelegatedRootFact(tx, target, metadata, 'unsent');
  });
}

/** Read the fixed preset of a previous attempt before native preparation.
 * A first attempt leaves no durable claim until its final authority check. */
export async function readDEntryDelegatedEmployeeSessionRootClaim(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  operationId: string,
  birth: DEntryNativeBirthArtifact,
) {
  const claim = await findDelegatedRootClaim(tx, target, operationId);
  if (claim)
    await requireDelegatedGuest(
      tx,
      target,
      delegatedBirthMetadata(target, operationId, claim.snapshot, birth),
    );
  return claim;
}

async function claimEmployeeSessionRoot(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  snapshot: DEntryEmployeePresetSnapshot,
  delegatedOperationId?: string,
) {
  const { agentPreset, employeeRevision, employeeVersionId, instructions } =
    snapshot;
  if (
    agentPreset !==
    dEntryEmployeeAgentPresetId(
      target.employeeInstanceId,
      employeeRevision,
      employeeVersionId,
    )
  )
    return deny();
  // Targetless ON CONFLICT DO NOTHING lets PostgreSQL arbitrate both pkey(id)
  // and the composite superkey unique(id, organization_id, workspace_id, person_id, employee_instance_id).
  // The readback below verifies every immutable column before proceeding.
  await tx`insert into allrice_d_entry_employee_presets
    (id,organization_id,workspace_id,person_id,employee_instance_id,employee_revision,employee_version_id,instructions)
    values (${agentPreset},${target.organizationId},${target.workspaceId},${target.personId},${target.employeeInstanceId},
      ${employeeRevision},${employeeVersionId},${instructions})
    on conflict do nothing`;
  const [material] = await tx`select id from allrice_d_entry_employee_presets
    where id=${agentPreset} and organization_id=${target.organizationId}
      and workspace_id=${target.workspaceId} and person_id=${target.personId}
      and employee_instance_id=${target.employeeInstanceId}
      and employee_revision=${employeeRevision}
      and employee_version_id=${employeeVersionId}
      and instructions=${instructions}`;
  if (!material) return deny();
  // The 0283 BEFORE INSERT guard takes the thread SHARE lock, then
  // the advisory lock, after this VM lock (also for direct SQL writers).
  const operationId = delegatedOperationId ?? randomUUID();
  const [claim] = await tx`
    with vm_lock as materialized (
      select vm.vm_id, vm.phase, vm.disk_retained
      from person_virtual_machines vm
      where vm.person_id=${target.personId}
        and vm.organization_id=${target.organizationId}
      for share of vm
    ),
    guard as materialized (
      select coalesce(bool_or(
          vm_lock.vm_id=${target.vmId}
            and vm_lock.disk_retained
            and vm_lock.phase<>'deleted'
        ), false) as vm_active
      from vm_lock
    ),
    prior as materialized (
      select prev.vm_id from guard
      join allrice_d_entry_employee_root_claims prev
        on prev.thread_id=${target.threadId} and prev.vm_id<>${target.vmId}
      union
      select prev.vm_id from guard
      join allrice_d_entry_employee_sessions prev
        on prev.thread_id=${target.threadId} and prev.vm_id<>${target.vmId}
    )
    insert into allrice_d_entry_employee_root_claims
      (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
    select ${target.threadId},${operationId},${target.vmId},${target.nativeWorkspaceId},${agentPreset}
    from guard
    where guard.vm_active
      and not exists (
        select 1 from allrice_audit_events e
        where e.resource_type='person_vm'
          and e.action='person_vm.platform.purge-disk.succeeded'
          and e.organization_id=${target.organizationId}
          and e.resource_id=${target.vmId}
          and e.metadata @> ${tx.json({ personId: target.personId })}
        union all
        select 1 from person_vm_audit a
        where a.vm_id=${target.vmId}
          and a.person_id=${target.personId}
          and a.organization_id=${target.organizationId}
          and a.action='delete-disk'
          and a.result='succeeded'
      ) and (
        not exists (select 1 from prior)
        or not exists (
          select 1 from prior p
          where not exists (
            select 1 from allrice_audit_events e
            where e.resource_type='person_vm'
              and e.action='person_vm.platform.purge-disk.succeeded'
              and e.organization_id=${target.organizationId}
              and e.resource_id=p.vm_id
              and e.metadata @> ${tx.json({ personId: target.personId })}
            union all
            select 1 from person_vm_audit a
            where a.vm_id=p.vm_id
              and a.person_id=${target.personId}
              and a.organization_id=${target.organizationId}
              and a.action='delete-disk'
              and a.result='succeeded'
          )
        )
      )
    on conflict do nothing returning thread_id`;
  if (claim) return { operationId, fresh: true, snapshot };
  if (!delegatedOperationId) return null;
  return findDelegatedRootClaim(tx, target, operationId);
}

async function findDelegatedRootClaim(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
  operationId: string,
) {
  // Delegated opens reuse only an unpinned claim whose operation_id matches
  // the delegated threadId on the same active non-purged VM. Ordinary claims
  // (including pre-0283 rows) never auto-retry and fail closed without deletion.
  const [original] = await tx<
    {
      id: string;
      employee_revision: number;
      employee_version_id: string;
      instructions: string;
    }[]
  >`
    select p.id, p.employee_revision, p.employee_version_id, p.instructions
    from allrice_d_entry_employee_root_claims c
    join allrice_d_entry_employee_presets p on p.id=c.preset_id
    where c.thread_id=${target.threadId} and c.operation_id=${operationId}
      and c.vm_id=${target.vmId} and c.native_workspace_id=${target.nativeWorkspaceId}
      and p.organization_id=${target.organizationId} and p.workspace_id=${target.workspaceId}
      and p.person_id=${target.personId} and p.employee_instance_id=${target.employeeInstanceId}
      and not exists (
        select 1 from allrice_d_entry_employee_sessions s
        where s.thread_id=c.thread_id and s.vm_id=c.vm_id and s.parent_native_session_id is null
      )
      and exists (
        select 1 from person_virtual_machines vm
        where vm.person_id=${target.personId}
          and vm.organization_id=${target.organizationId}
          and vm.vm_id=${target.vmId}
          and vm.disk_retained
          and vm.phase<>'deleted'
      )
      and not exists (
        select 1 from allrice_audit_events e
        where e.resource_type='person_vm'
          and e.action='person_vm.platform.purge-disk.succeeded'
          and e.organization_id=${target.organizationId}
          and e.resource_id=${target.vmId}
          and e.metadata @> ${tx.json({ personId: target.personId })}
        union all
        select 1 from person_vm_audit a
        where a.vm_id=${target.vmId}
          and a.person_id=${target.personId}
          and a.organization_id=${target.organizationId}
          and a.action='delete-disk'
          and a.result='succeeded'
      )
    for share of c,p`;
  if (!original) return null;
  return {
    operationId,
    fresh: false,
    snapshot: {
      agentPreset: original.id,
      employeeRevision: original.employee_revision,
      employeeVersionId: original.employee_version_id,
      instructions: original.instructions,
    },
  };
}

/** The dispatch owner calls this only if its actual native create was never
 * invoked. An aborted signal after dispatch is not an unsent receipt. */
export async function releaseUnsentDEntryEmployeeSessionRoot(
  target: DEntryEmployeeSessionTarget,
  operationId: string,
  tx?: TransactionSql,
) {
  const sql = tx ?? getDatabase();
  await sql`delete from allrice_d_entry_employee_root_claims c
    where c.thread_id=${target.threadId} and c.vm_id=${target.vmId}
      and c.native_workspace_id=${target.nativeWorkspaceId} and c.operation_id=${operationId}
      and not exists (
        select 1 from allrice_d_entry_employee_sessions s
        where s.thread_id=c.thread_id and s.vm_id=c.vm_id
      )`;
}

/** Persist only a verified native receipt while the trusted owner is current.
 * An idempotent repeat must describe the exact original birth. */
export async function pinDEntryEmployeeSession(
  tx: TransactionSql,
  proposed: DEntryEmployeeSessionBinding,
  birth?: DEntryNativeBirthArtifact,
) {
  const pin = DEntryEmployeeSessionBindingSchema.parse(proposed);
  const { preset } = pin;
  birth ??= dEntryChildBirthArtifact(pin);
  const birthArtifact = birth
    ? tx.json(DEntryNativeBirthArtifactSchema.parse(birth))
    : null;
  // Targetless ON CONFLICT DO NOTHING lets PostgreSQL arbitrate pkey(vm_id, native_session_id),
  // the composite superkey, and the partial one_root(thread_id, vm_id) unique index during concurrent pins.
  // For root pins, guard against delayed pins to a purged VM (while letting already-pinned
  // historical rows fall through cleanly to the exact full-column idempotent readback below).
  if (pin.parentNativeSessionId === null) {
    await tx`
      with vm_lock as materialized (
        select vm.vm_id, vm.phase, vm.disk_retained
        from person_virtual_machines vm
        where vm.person_id=${pin.personId}
          and vm.organization_id=${pin.organizationId}
        for share of vm
      ),
      guard as materialized (
        select coalesce(bool_or(
            vm_lock.vm_id=${pin.vmId}
              and vm_lock.disk_retained
              and vm_lock.phase<>'deleted'
          ), false) as vm_active
        from vm_lock
      ),
      prior as materialized (
        select prev.vm_id from guard
        join allrice_d_entry_employee_root_claims prev
          on prev.thread_id=${pin.threadId} and prev.vm_id<>${pin.vmId}
        union
        select prev.vm_id from guard
        join allrice_d_entry_employee_sessions prev
          on prev.thread_id=${pin.threadId} and prev.vm_id<>${pin.vmId}
      )
      insert into allrice_d_entry_employee_sessions
        (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
          native_workspace_id,cwd,preset_id,parent_native_session_id${birth ? tx`, birth_artifact` : tx``})
      select ${pin.vmId},${pin.nativeSessionId},${pin.organizationId},${pin.workspaceId},${pin.personId},
        ${pin.employeeInstanceId},${pin.threadId},${pin.nativeWorkspaceId},${pin.cwd},${preset.agentPreset},
        ${pin.parentNativeSessionId}${birth ? tx`, ${birthArtifact}` : tx``}
      from guard
      where not exists (
        select 1 from allrice_d_entry_employee_sessions existing
        where existing.vm_id=${pin.vmId} and existing.native_session_id=${pin.nativeSessionId}
      ) and guard.vm_active
      and not exists (
        select 1 from allrice_audit_events e
        where e.resource_type='person_vm'
          and e.action='person_vm.platform.purge-disk.succeeded'
          and e.organization_id=${pin.organizationId}
          and e.resource_id=${pin.vmId}
          and e.metadata @> ${tx.json({ personId: pin.personId })}
        union all
        select 1 from person_vm_audit a
        where a.vm_id=${pin.vmId}
          and a.person_id=${pin.personId}
          and a.organization_id=${pin.organizationId}
          and a.action='delete-disk'
          and a.result='succeeded'
      ) and (
        not exists (select 1 from prior)
        or not exists (
          select 1 from prior p
          where not exists (
            select 1 from allrice_audit_events e
            where e.resource_type='person_vm'
              and e.action='person_vm.platform.purge-disk.succeeded'
              and e.organization_id=${pin.organizationId}
              and e.resource_id=p.vm_id
              and e.metadata @> ${tx.json({ personId: pin.personId })}
            union all
            select 1 from person_vm_audit a
            where a.vm_id=p.vm_id
              and a.person_id=${pin.personId}
              and a.organization_id=${pin.organizationId}
              and a.action='delete-disk'
              and a.result='succeeded'
          )
        )
      )
      on conflict do nothing`;
  } else {
    await tx`insert into allrice_d_entry_employee_sessions
      (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
        native_workspace_id,cwd,preset_id,parent_native_session_id${birth ? tx`, birth_artifact` : tx``})
      values (${pin.vmId},${pin.nativeSessionId},${pin.organizationId},${pin.workspaceId},${pin.personId},
        ${pin.employeeInstanceId},${pin.threadId},${pin.nativeWorkspaceId},${pin.cwd},${preset.agentPreset},
        ${pin.parentNativeSessionId}${birth ? tx`, ${birthArtifact}` : tx``})
      on conflict do nothing`;
  }

  const stored = await readDEntryEmployeeSessionOrigin(pin, tx, birth);
  if (
    !stored ||
    !sameDEntryEmployeeSessionTarget(pin, stored.binding) ||
    stored.binding.parentNativeSessionId !== pin.parentNativeSessionId ||
    stored.preset.agentPreset !== preset.agentPreset ||
    stored.preset.employeeRevision !== preset.employeeRevision ||
    stored.preset.employeeVersionId !== preset.employeeVersionId
  )
    return deny();
  return stored.binding;
}
