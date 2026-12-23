import type postgres from 'postgres';
import type { DEntryRolloutPolicy, RequestContext } from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { readDEntryReleasePolicy } from '../d-entry-release-policy.ts';
import { readServicePersonVmEmployeePortSlots } from '../service-build-identity.ts';
import { EmployeeAccessBusyError } from './employee-access-cancellation.ts';
import { EmployeeInstanceError } from './employee-instances.ts';
import {
  readNativeWebEmployeeIdsBatch,
  rosterOwnerKey,
  type NativeWebCapacityEntry,
} from './native-web-roster.ts';

type Tx = postgres.TransactionSql;
type Owner = DEntryRolloutPolicy['selections'][number];

type PreparedNativeWebSlots = () => number;

/** Prepare the sealed default only when the unlocked VM snapshot needs it.
 * Admission reads the current VM under lock and refuses a stale preparation
 * if that read needs a default that was not prepared. */
export async function prepareNativeWebSlots(
  context: RequestContext,
): Promise<PreparedNativeWebSlots> {
  if (context.actor.type !== 'user') return requirePreparedDefaultSlots;

  try {
    const vm = await getDatabase().begin('read only', async (tx) => {
      await tx`set local lock_timeout='500ms'`;
      return readVm(tx, context.actor.id);
    });
    if (
      vm &&
      (vm.organization_id !== context.organizationId.toLowerCase() ||
        vm.verified_web_slot_capacity !== null ||
        isUnsettledVm(vm))
    )
      return requirePreparedDefaultSlots;

    const slots = await readServicePersonVmEmployeePortSlots();
    return () => slots;
  } catch (error) {
    // A committed receipt or a newly verified VM can still settle the write.
    return () => {
      throw error;
    };
  }
}

const rosterRefusals = new WeakSet<Error>();

function refuseRoster(error: Error): never {
  rosterRefusals.add(error);
  throw error;
}

function requirePreparedDefaultSlots(): never {
  return refuseRoster(new EmployeeAccessBusyError());
}

/** Background refresh may defer only the original errors from this gate. */
export function isNativeWebRosterAdmissionError(
  error: unknown,
): error is Error {
  return error instanceof Error && rosterRefusals.has(error);
}

/** The target row is the same global fence used by self-service and live
 * roster reads. The caller may already hold a platform, member or deployment
 * lock. NOWAIT lets that whole authorized transaction settle on contention. */
async function lockPeople(tx: Tx, targets: readonly Owner[]) {
  const people = [...new Set(targets.map(({ personId }) => personId))];
  if (!people.length) return;
  try {
    await tx`select id from allrice_users where id=any(${tx.array(people)}::uuid[])
      order by id for no key update nowait`;
  } catch (error) {
    rethrowLockError(error);
  }
}

type VmCapacityRow = {
  person_id: string;
  organization_id: string;
  phase: string;
  lease_owner: string | null;
  verified_web_slot_capacity: number | null;
};

function isUnsettledVm(vm: VmCapacityRow): boolean {
  return (
    vm.lease_owner !== null ||
    !['stopped', 'cold', 'deleted'].includes(vm.phase)
  );
}

function rethrowLockError(error: unknown): never {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === '55P03'
  )
    refuseRoster(new EmployeeAccessBusyError());
  throw error;
}

async function readVm(
  sql: Tx,
  personId: string,
): Promise<VmCapacityRow | undefined> {
  try {
    const [row] = await sql<
      VmCapacityRow[]
    >`select person_id,organization_id,phase,lease_owner,verified_web_slot_capacity
      from person_virtual_machines where person_id=${personId}`;
    return row;
  } catch (error) {
    rethrowLockError(error);
  }
}

async function readVms(
  tx: Tx,
  personIds: readonly string[],
  lock = true,
): Promise<Map<string, VmCapacityRow>> {
  const unique = [...new Set(personIds.map((id) => id.toLowerCase()))].sort();
  if (!unique.length) return new Map();
  try {
    const rows = await tx<VmCapacityRow[]>`
      select person_id,organization_id,phase,lease_owner,verified_web_slot_capacity
      from person_virtual_machines
      where person_id=any(${tx.array(unique)}::uuid[])
      order by person_id ${lock ? tx`for share nowait` : tx``}`;
    return new Map(rows.map((row) => [row.person_id.toLowerCase(), row]));
  } catch (error) {
    rethrowLockError(error);
  }
}

async function assertCapacities(
  tx: Tx,
  items: readonly { owner: Owner; after: number }[],
  enrolling: boolean,
  preparedDefaultSlots?: number | PreparedNativeWebSlots,
) {
  if (!items.length) return;
  const personIds = items.map(({ owner }) => owner.personId.toLowerCase());
  const vms = await readVms(tx, personIds);
  if (enrolling) {
    const missing = [...new Set(personIds)].filter((id) => !vms.has(id)).sort();
    if (missing.length) {
      // An empty row is not a fence against the first physical owner. Never
      // wait on the VM lock while holding the user row needed by its roster.
      const locks = await tx<{ locked: boolean }[]>`
        select pg_try_advisory_xact_lock_shared(
          hashtextextended('person-vm:' || ordered.id::text, 0)
        ) as locked
        from (
          select id from unnest(${tx.array(missing)}::uuid[]) as id
          order by id
        ) ordered`;
      if (
        locks.length !== missing.length ||
        locks.some((r) => r.locked !== true)
      )
        refuseRoster(new EmployeeAccessBusyError());
      for (const [id, row] of await readVms(tx, missing)) vms.set(id, row);
    }
  }
  let defaultSlots =
    typeof preparedDefaultSlots === 'number' ? preparedDefaultSlots : undefined;
  const readDefaultSlots = async () =>
    (defaultSlots ??=
      typeof preparedDefaultSlots === 'function'
        ? preparedDefaultSlots()
        : await readServicePersonVmEmployeePortSlots());
  for (const { owner, after } of items) {
    const refusal = await nativeWebCapacityRefusal(
      vms.get(owner.personId.toLowerCase()),
      owner,
      after,
      enrolling,
      readDefaultSlots,
    );
    if (refusal) refuseRoster(refusal);
  }
}

async function nativeWebCapacityRefusal(
  vm: VmCapacityRow | undefined,
  owner: Owner,
  after: number,
  enrolling: boolean,
  readDefaultSlots: () => Promise<number> = readServicePersonVmEmployeePortSlots,
) {
  if (vm && vm.organization_id !== owner.organizationId) {
    if (enrolling) return new DataAccessError('authorization_denied');
    vm = undefined;
  }
  if (enrolling && vm?.verified_web_slot_capacity === null && isUnsettledVm(vm))
    return new EmployeeInstanceError(
      'employee_port_slots_full',
      '当前工作台还没确认停机，停机后可以创建更多员工。',
    );
  const capacity = vm?.verified_web_slot_capacity ?? (await readDefaultSlots());
  if (after > capacity)
    return new EmployeeInstanceError(
      'employee_port_slots_full',
      `每人最多 ${capacity} 个员工`,
    );
}

/** Advisory only. The restore transaction confirms capacity under its locks. */
export async function hasNativeWebEmployeeRestoreCapacity(
  owner: Owner,
  tx: Tx,
) {
  const vm = await readVm(tx, owner.personId);
  const roster = await readNativeWebEmployeeIdsBatch(tx, [owner], true);
  return !(await nativeWebCapacityRefusal(
    vm,
    owner,
    roster.get(rosterOwnerKey(owner))!.size + 1,
    true,
  ));
}

/** Self-service already holds the current user's identity and rollout locks. */
export async function assertNativeWebEmployeeCapacity(
  context: RequestContext,
  tx: Tx,
  additions = 1,
  defaultSlots: number | PreparedNativeWebSlots = requirePreparedDefaultSlots,
) {
  const owner = {
    personId: context.actor.id.toLowerCase(),
    organizationId: context.organizationId.toLowerCase(),
  };
  const rosters = await readNativeWebEmployeeIdsBatch(tx, [owner], true);
  await assertCapacities(
    tx,
    [{ owner, after: rosters.get(rosterOwnerKey(owner))!.size + additions }],
    true,
    defaultSlots,
  );
}

type ChangeScope =
  | {
      organizationId: string;
      workspaceId?: string;
      personIds?: readonly string[];
    }
  | { personId: string };

export async function captureNativeWebRosterChange(
  tx: Tx,
  scope: ChangeScope,
  options: {
    recheckWriter?: () => Promise<void>;
    enrolling?: boolean;
    lockBeforeRead?: boolean;
    whenEnabled?: true;
  } = {},
) {
  const policy = await readDEntryReleasePolicy(tx, true);
  const personIds =
    'personIds' in scope && scope.personIds
      ? new Set(scope.personIds.map((id) => id.toLowerCase()))
      : undefined;
  const workspaceId =
    'workspaceId' in scope ? scope.workspaceId?.toLowerCase() : undefined;
  let targets: Owner[];
  if (policy.defaultGeneration === '4.0') {
    if ('personId' in scope) {
      const personId = scope.personId.toLowerCase();
      const orgs = await tx<{ organization_id: string }[]>`
        select distinct m.organization_id
        from allrice_memberships m
        join allrice_organizations o
          on o.id=m.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
        where m.user_id=${personId} and m.active and m.role in ('admin','member')
        order by m.organization_id`;
      targets = orgs.map(({ organization_id }) => ({
        organizationId: organization_id.toLowerCase(),
        personId,
      }));
    } else {
      const organizationId = scope.organizationId.toLowerCase();
      const [tenantOrg] = await tx<{ id: string }[]>`
        select id from allrice_organizations
        where id=${organizationId} and archived_at is null and slug<>'allrice-platform'`;
      if (!tenantOrg) {
        targets = [];
      } else if (personIds) {
        targets = [...personIds]
          .sort()
          .map((personId) => ({ organizationId, personId }));
      } else {
        const members = await tx<{ user_id: string }[]>`
          select distinct m.user_id from allrice_memberships m
          where m.organization_id=${organizationId}
            and m.active and m.role in ('admin','member')
            ${workspaceId ? tx`and (m.workspace_id is null or m.workspace_id=${workspaceId})` : tx``}
          order by m.user_id`;
        targets = members.map(({ user_id }) => ({
          organizationId,
          personId: user_id.toLowerCase(),
        }));
      }
    }
  } else {
    targets = policy.selections.filter((selection) =>
      'personId' in scope
        ? selection.personId === scope.personId.toLowerCase()
        : selection.organizationId === scope.organizationId.toLowerCase() &&
          (!personIds || personIds.has(selection.personId)),
    );
    if (
      targets.length &&
      workspaceId &&
      !personIds &&
      'organizationId' in scope
    ) {
      const members = await tx<{ user_id: string }[]>`
        select distinct m.user_id from allrice_memberships m
        where m.organization_id=${scope.organizationId}
          and m.user_id=any(${tx.array(targets.map(({ personId }) => personId))}::uuid[])
          and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=${workspaceId})`;
      const eligible = new Set(members.map(({ user_id }) => user_id));
      targets = targets.filter(({ personId }) => eligible.has(personId));
    }
  }
  // A membership becoming writable must share the account row fence even
  // when the account is currently disabled and the visible roster is empty.
  if (options.lockBeforeRead) await lockPeople(tx, targets);
  const previousMap = await readNativeWebEmployeeIdsBatch(
    tx,
    targets,
    options.whenEnabled,
  );
  const previous = targets.map((owner) => ({
    owner,
    ids: previousMap.get(rosterOwnerKey(owner)) ?? new Map(),
  }));
  return async (changed?: {
    assignmentIds?: ReadonlySet<string>;
    employeeId?: string;
    grantedPeople?: ReadonlySet<string>;
  }) => {
    if (changed?.assignmentIds?.size === 0 && !changed.grantedPeople?.size)
      return;
    if (!previous.length) return;
    const afterMap = await readNativeWebEmployeeIdsBatch(
      tx,
      targets,
      options.whenEnabled,
    );
    const additions = [];
    for (const { owner, ids } of previous) {
      const wasAdded = (entry: NativeWebCapacityEntry, id: string) =>
        !ids.has(id) &&
        (!changed?.assignmentIds ||
          (entry.assignmentId !== null &&
            changed.assignmentIds.has(entry.assignmentId))) &&
        (!changed?.employeeId || changed.employeeId === entry.employeeId) &&
        (!workspaceId || workspaceId === entry.workspaceId);
      // A new or reactivated assignment is a grant even if the target
      // cannot currently log in. Check its physical owner and legacy phase.
      const granted = changed?.grantedPeople?.has(owner.personId) === true;
      const afterEntries = afterMap.get(rosterOwnerKey(owner)) ?? new Map();
      if (
        granted ||
        [...afterEntries].some(([id, entry]) => wasAdded(entry, id))
      )
        additions.push({ owner, wasAdded, granted });
    }
    if (!additions.length) return;
    await options.recheckWriter?.();
    if (!options.lockBeforeRead)
      await lockPeople(
        tx,
        additions.map(({ owner }) => owner),
      );
    const currentMap = await readNativeWebEmployeeIdsBatch(
      tx,
      additions.map(({ owner }) => owner),
      options.whenEnabled,
    );
    const capacityChecks: { owner: Owner; after: number }[] = [];
    for (const { owner, wasAdded, granted } of additions) {
      const current = currentMap.get(rosterOwnerKey(owner)) ?? new Map();
      if (granted || [...current].some(([id, entry]) => wasAdded(entry, id)))
        capacityChecks.push({ owner, after: current.size });
    }
    await assertCapacities(tx, capacityChecks, options.enrolling !== false);
  };
}

/** The publisher already holds its exact authority and exclusive policy lock. */
export async function assertNativeWebRolloutCapacity(
  tx: Tx,
  previous: DEntryRolloutPolicy,
  next: DEntryRolloutPolicy,
) {
  if (previous.defaultGeneration === '4.0') return;
  const selections = new Set(
    previous.selections.map(
      ({ organizationId, personId }) => `${organizationId}:${personId}`,
    ),
  );
  let targets: Owner[];
  if (next.defaultGeneration === '4.0') {
    const rows = await tx<{ organization_id: string; user_id: string }[]>`
      select distinct m.organization_id, m.user_id
      from allrice_memberships m
      join allrice_organizations o
        on o.id=m.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
      where m.active and m.role in ('admin','member')
      order by m.organization_id, m.user_id`;
    targets = rows
      .map(({ organization_id, user_id }) => ({
        organizationId: organization_id.toLowerCase(),
        personId: user_id.toLowerCase(),
      }))
      .filter(
        ({ organizationId, personId }) =>
          !selections.has(`${organizationId}:${personId}`),
      );
  } else {
    targets = next.selections.filter(
      ({ organizationId, personId }) =>
        !selections.has(`${organizationId}:${personId}`),
    );
  }
  if (!targets.length) return;
  await lockPeople(tx, targets);
  const rosters = await readNativeWebEmployeeIdsBatch(tx, targets, true);
  const checks = targets
    .map((owner) => ({
      owner,
      after: rosters.get(rosterOwnerKey(owner))?.size ?? 0,
    }))
    .filter(({ after }) => after > 0);
  await assertCapacities(tx, checks, false);
}
