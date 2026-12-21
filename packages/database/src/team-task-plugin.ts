import { createHash } from 'node:crypto';
import {
  UuidSchema,
  type DEntryIdentity,
  type DEntryEmployeeSessionAddress,
  type DEntryTeamReturnAuthorization,
} from '@allrice/contracts';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { getDatabase } from './core/client.ts';
import { activeAssignmentPredicate } from './employees/employee-instance-policy.ts';
const grantSchema = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  epoch: UuidSchema,
});
export const LegacyTeamTaskSettingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.number().int().nonnegative(),
  installed: z.boolean(),
  grants: z.array(grantSchema),
});
const uninstalled: z.infer<typeof LegacyTeamTaskSettingSchema> = {
  schemaVersion: 1,
  revision: 0,
  installed: false,
  grants: [],
};

type Account = Pick<DEntryIdentity, 'organizationId' | 'personId'>;
type Employee = Account &
  Pick<DEntryIdentity, 'workspaceId' | 'employeeInstanceId'>;
type Setting = z.infer<typeof LegacyTeamTaskSettingSchema>;
type Store = ReturnType<typeof getDatabase>;
export const teamTaskPluginSettingKey = ({ organizationId }: Account) =>
  'vocational.plugin.' + teamTaskPlugin.id + ':' + organizationId;

export class TeamTaskPluginConflict extends Error {}

function settingQuery(
  tx: Store | TransactionSql,
  account: Account,
  lock: 'share' | 'share-nowait' | false,
) {
  return tx`select value from allrice_settings
    where scope_type='user' and scope_id=${account.personId} and key=${teamTaskPluginSettingKey(account)}
    ${lock === 'share-nowait' ? tx`for share nowait` : lock === 'share' ? tx`for share` : tx``}`;
}

function legacyEpoch(state: Setting, employee: Employee) {
  return state.installed
    ? (state.grants.find(
        (grant) =>
          grant.workspaceId === employee.workspaceId &&
          grant.employeeInstanceId === employee.employeeInstanceId,
      )?.epoch ?? null)
    : null;
}

export async function readTeamTaskPluginGrant(
  tx: TransactionSql | Sql,
  employee: Employee,
  lock = false,
) {
  const [row] = await settingQuery(tx, employee, lock ? 'share' : false);
  return legacyEpoch(
    row ? LegacyTeamTaskSettingSchema.parse(row.value) : uninstalled,
    employee,
  );
}

// Existing roots with an effective legacy epoch keep the same history
// correlation key. A derived epoch is an identifier, never a credential.
function builtInEpoch(employee: Employee) {
  const bytes = createHash('sha256')
    .update(
      JSON.stringify([
        'allrice-built-in-team-v1',
        employee.organizationId,
        employee.personId,
        employee.workspaceId,
        employee.employeeInstanceId,
      ]),
    )
    .digest();
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex', 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** The caller pins the exact employee, root, and current 4.0 release. This
 * projection replaces the lease's legacy grant statement. Candidate identity
 * and names stay in PG. List, dispatch and disclosure still pin actual people. */
export async function readDEntryTeamAccess(
  tx: TransactionSql | Sql,
  employee: Employee &
    Pick<DEntryEmployeeSessionAddress, 'vmId' | 'nativeSessionId'>,
  lock = false,
) {
  const {
    organizationId,
    personId,
    employeeInstanceId,
    vmId,
    nativeSessionId,
  } = employee;
  const [row] = await tx<
    {
      value: unknown;
      available: boolean;
      builtInHistory: boolean;
      legacyHistory: boolean;
    }[]
  >`
    with settings as materialized (${settingQuery(tx, employee, lock ? 'share' : false)})
    select (select value from settings) as value,
      exists (
        select 1 from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
          and a.user_id=i.owner_id and a.organization_id=i.organization_id
          and a.workspace_id=i.workspace_id
        join allrice_employees e on e.id=a.employee_id and e.organization_id=i.organization_id
          and e.workspace_id=i.workspace_id
        join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=e.id
          and v.organization_id=i.organization_id and v.workspace_id=i.workspace_id
        join allrice_workspaces w on w.id=i.workspace_id and w.organization_id=i.organization_id
          and w.archived_at is null
        where i.organization_id=${organizationId} and i.owner_id=${personId}
          and i.id<>${employeeInstanceId} and i.archived_at is null
          and ${activeAssignmentPredicate(tx)}
          and exists (select 1 from allrice_memberships m
            where m.organization_id=i.organization_id and m.user_id=i.owner_id
              and m.active and m.role in ('admin','member')
              and (m.workspace_id is null or m.workspace_id=i.workspace_id))
      ) as available,
      exists (
        select 1 from allrice_d_entry_task_queue q
        where q.person_id=${personId} and q.organization_id=${organizationId} and q.vm_id=${vmId}
          and q.source='delegation' and q.input->>'teamReturnToLead' is distinct from 'true'
          and q.input->'delegation'->>'nativeSessionId'=${nativeSessionId}
          and q.input->'teamReturnAuthorization'->>'kind'='built-in'
      ) as "builtInHistory",
      exists (
        select 1 from allrice_d_entry_task_queue q
        where q.person_id=${personId} and q.organization_id=${organizationId} and q.vm_id=${vmId}
          and q.source='delegation' and q.input->>'teamReturnToLead' is distinct from 'true'
          and q.input->'delegation'->>'nativeSessionId'=${nativeSessionId}
          and q.input->'teamReturnAuthorization'->>'kind' is distinct from 'built-in'
      ) as "legacyHistory"`;
  const legacy = legacyEpoch(
    LegacyTeamTaskSettingSchema.safeParse(row?.value).data ?? uninstalled,
    employee,
  );
  const available = row?.available === true;
  const history =
    row?.builtInHistory === true || Boolean(legacy && row?.legacyHistory);
  return {
    legacy,
    available,
    history,
    epoch: available || history ? (legacy ?? builtInEpoch(employee)) : null,
  };
}

/** This only resolves a correlation key. Use it after the caller's normal
 * identity/locking checks, and preserve original legacy epoch comparisons. */
export async function readDEntryTeamEpoch(
  tx: TransactionSql | Sql,
  employee: Employee,
  lock = false,
) {
  return (await readDEntryTeamEpochs(tx, employee, lock)).epoch(employee);
}

export async function readDEntryTeamEpochs(
  tx: TransactionSql | Sql,
  account: Account,
  lock: boolean,
  nowait = false,
) {
  const [row] = await settingQuery(
    tx,
    account,
    lock ? (nowait ? 'share-nowait' : 'share') : false,
  );
  const state =
    LegacyTeamTaskSettingSchema.safeParse(row?.value).data ?? uninstalled;
  return {
    epoch: (employee: Employee) =>
      legacyEpoch(state, employee) ?? builtInEpoch(employee),
    legacy: (employee: Employee) => legacyEpoch(state, employee),
  };
}

export async function matchesDEntryTeamAuthorization(
  tx: TransactionSql | Sql,
  employee: Employee,
  authorization: DEntryTeamReturnAuthorization,
  lock = false,
) {
  const epoch =
    authorization.kind === 'built-in'
      ? await readDEntryTeamEpoch(tx, employee, lock)
      : await readTeamTaskPluginGrant(tx, employee, lock);
  return epoch === authorization.grantEpoch;
}

function teamTaskEmployeeLockKey(employee: Employee) {
  return JSON.stringify([
    'team-task-employee',
    employee.organizationId,
    employee.personId,
    employee.workspaceId,
    employee.employeeInstanceId,
  ]);
}

type TeamTaskEmployeeFence = {
  version?: number;
  writing: boolean;
  readbacks: number;
  writers: {
    grant(): void;
  }[];
  readbackWaiters: {
    grant(): void;
  }[];
};

const maxCompletedTeamTaskVersions = 4096;
let globalTeamTaskMutationSeq = 0;
let teamTaskVersionFloor = 0;
const activeTeamTaskEmployeeFences = new Map<string, TeamTaskEmployeeFence>();
const completedTeamTaskEmployeeVersions = new Map<string, number>();

function readTeamTaskEmployeeVersionByKey(key: string) {
  return (
    activeTeamTaskEmployeeFences.get(key)?.version ??
    completedTeamTaskEmployeeVersions.get(key) ??
    teamTaskVersionFloor
  );
}

function recordCompletedTeamTaskVersion(key: string, version: number) {
  completedTeamTaskEmployeeVersions.delete(key);
  completedTeamTaskEmployeeVersions.set(key, version);
  while (
    completedTeamTaskEmployeeVersions.size > maxCompletedTeamTaskVersions
  ) {
    const oldest = completedTeamTaskEmployeeVersions.entries().next().value;
    if (!oldest) break;
    completedTeamTaskEmployeeVersions.delete(oldest[0]);
    if (oldest[1] > teamTaskVersionFloor) teamTaskVersionFloor = oldest[1];
  }
}

function pumpTeamTaskEmployeeFence(key: string, fence: TeamTaskEmployeeFence) {
  if (fence.writing) return;
  if (fence.readbacks === 0 && fence.writers.length > 0) {
    const next = fence.writers.shift()!;
    fence.writing = true;
    if (fence.version !== undefined)
      fence.version = (globalTeamTaskMutationSeq += 2) - 1;
    next.grant();
    return;
  }
  if (fence.writers.length === 0 && fence.readbackWaiters.length > 0) {
    const waiters = fence.readbackWaiters.splice(0);
    fence.readbacks += waiters.length;
    for (const waiter of waiters) waiter.grant();
    return;
  }
  if (
    fence.readbacks === 0 &&
    fence.writers.length === 0 &&
    fence.readbackWaiters.length === 0
  ) {
    activeTeamTaskEmployeeFences.delete(key);
  }
}

async function acquireTeamTaskEmployeeFence(
  key: string,
  mode: 'mutation' | 'readback',
  signal: AbortSignal,
  versioned = true,
) {
  signal.throwIfAborted();
  let fence = activeTeamTaskEmployeeFences.get(key);
  if (!fence) {
    fence = {
      ...(versioned && { version: readTeamTaskEmployeeVersionByKey(key) }),
      writing: false,
      readbacks: 0,
      writers: [],
      readbackWaiters: [],
    };
    activeTeamTaskEmployeeFences.set(key, fence);
  }
  const acquiredImmediately =
    mode === 'mutation'
      ? !fence.writing && fence.readbacks === 0 && fence.writers.length === 0
      : !fence.writing && fence.writers.length === 0;
  if (acquiredImmediately) {
    if (mode === 'mutation') {
      fence.writing = true;
      if (fence.version !== undefined)
        fence.version = (globalTeamTaskMutationSeq += 2) - 1;
    } else {
      fence.readbacks += 1;
    }
  } else {
    const queue = mode === 'mutation' ? fence.writers : fence.readbackWaiters;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter = {
        grant() {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = queue.indexOf(waiter);
        if (index !== -1) queue.splice(index, 1);
        pumpTeamTaskEmployeeFence(key, fence!);
        reject(signal.reason);
      };
      queue.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (mode === 'mutation') {
      fence!.writing = false;
      if (fence!.version !== undefined) {
        const finished = (globalTeamTaskMutationSeq += 2);
        fence!.version = finished;
        recordCompletedTeamTaskVersion(key, finished);
      }
    } else {
      fence!.readbacks -= 1;
    }
    pumpTeamTaskEmployeeFence(key, fence!);
  };
  if (signal.aborted) {
    release();
    signal.throwIfAborted();
  }
  return release;
}

/** Monotonic in-process seqlock version for an employee's Team preference.
 * Odd values indicate an in-flight mutation; even values indicate idle state. */
export function readTeamTaskEmployeeVersion(employee: Employee) {
  return readTeamTaskEmployeeVersionByKey(teamTaskEmployeeLockKey(employee));
}

/** Fence changes to an employee's opt-in against model dispatch and delegation
 * in every one of that employee's conversations. */
export async function lockTeamTaskEmployee(
  tx: TransactionSql | Sql,
  employee: Employee,
  mutate = false,
) {
  const key = teamTaskEmployeeLockKey(employee);
  if (mutate) {
    await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    return true;
  }
  const before = activeTeamTaskEmployeeFences.get(key);
  if (before && (before.writing || before.writers.length > 0)) return false;
  const [row] = await tx<{ held: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) as held`;
  if (row?.held !== true) return false;
  const after = activeTeamTaskEmployeeFences.get(key);
  if (after && (after.writing || after.writers.length > 0)) return false;
  return true;
}

async function drainTeamTaskEmployeePgReaders(
  employee: Employee,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const key = teamTaskEmployeeLockKey(employee);
  try {
    await getDatabase().begin(async (tx) => {
      signal.throwIfAborted();
      await tx`set local lock_timeout = '3500ms'`;
      const query = tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const onAbort = () => {
        void query.cancel();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (signal.aborted) onAbort();
        await query;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
  signal.throwIfAborted();
}

export async function withTeamTaskEmployeeMutation<T>(
  employee: Employee,
  signal: AbortSignal,
  invoke: () => Promise<T>,
) {
  const key = teamTaskEmployeeLockKey(employee);
  const release = await acquireTeamTaskEmployeeFence(key, 'mutation', signal);
  try {
    // Drain any in-flight short PG transactions holding shared advisory locks
    // before invoking the Guest RPC, then commit immediately so ZERO PG
    // connections or advisory locks are held while awaiting the Guest.
    await drainTeamTaskEmployeePgReaders(employee, signal);
    return await invoke();
  } finally {
    release();
  }
}

export async function withTeamTaskEmployeeReadback<T>(
  employee: Employee,
  signal: AbortSignal,
  invoke: () => Promise<T>,
) {
  const key = teamTaskEmployeeLockKey(employee);
  const release = await acquireTeamTaskEmployeeFence(key, 'readback', signal);
  try {
    return await invoke();
  } finally {
    release();
  }
}

/** Coordinate the root's durable Guest preference with new prompt admission.
 * The real plugin grant remains a SQL row lock; no PG lock spans Guest I/O. */
export async function withTeamTaskRootPreference<T>(
  employee: Employee & { nativeSessionId: string },
  mode: 'mutation' | 'readback',
  signal: AbortSignal,
  use: () => Promise<T>,
) {
  const key = JSON.stringify([
    teamTaskEmployeeLockKey(employee),
    employee.nativeSessionId,
  ]);
  const release = await acquireTeamTaskEmployeeFence(key, mode, signal, false);
  try {
    return await use();
  } finally {
    release();
  }
}
