import { randomUUID } from 'node:crypto';
import {
  sameDEntryIdentity,
  UuidSchema,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  TeamTaskPluginChangeSchema,
  teamTaskPlugin,
  type TeamTaskPluginChange,
  type TeamTaskPluginView,
} from '@allrice/contracts/team-task-plugin';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  dEntryAuthorityChannel,
  dEntryTeamTaskPluginChange,
} from './d-entry-authority-channel.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';

const grantSchema = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  epoch: UuidSchema,
});
const storedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.number().int().nonnegative(),
  installed: z.boolean(),
  grants: z.array(grantSchema),
});
const uninstalled: z.infer<typeof storedSchema> = {
  schemaVersion: 1,
  revision: 0,
  installed: false,
  grants: [],
};

type Account = Pick<DEntryIdentity, 'organizationId' | 'personId'>;
type Employee = Account &
  Pick<DEntryIdentity, 'workspaceId' | 'employeeInstanceId'>;
type Setting = z.infer<typeof storedSchema>;
type Store = ReturnType<typeof getDatabase>;
export const teamTaskPluginSettingKey = ({ organizationId }: Account) =>
  'vocational.plugin.' + teamTaskPlugin.id + ':' + organizationId;

export class TeamTaskPluginConflict extends Error {}

async function readSetting(
  tx: Store | TransactionSql,
  account: Account,
  lock: 'share' | 'update' | false = false,
): Promise<Setting> {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings
    where scope_type='user' and scope_id=${account.personId} and key=${teamTaskPluginSettingKey(account)}
    ${lock === 'share' ? tx`for share` : lock === 'update' ? tx`for update` : tx``}`;
  return row ? storedSchema.parse(row.value) : uninstalled;
}

/** The worker passes its already authenticated root employee, never a page
 * selector. SHARE serializes command admission with employee disable/uninstall. */
export async function readTeamTaskPluginGrant(
  tx: TransactionSql | Sql,
  employee: Employee,
  lock = false,
) {
  const state = await readSetting(tx, employee, lock ? 'share' : false);
  return state.installed
    ? (state.grants.find(
        (grant) =>
          grant.workspaceId === employee.workspaceId &&
          grant.employeeInstanceId === employee.employeeInstanceId,
      )?.epoch ?? null)
    : null;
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

function view(state: Setting, workspaceId: string): TeamTaskPluginView {
  return {
    revision: state.revision,
    installed: state.installed,
    enabledEmployeeIds: state.installed
      ? state.grants
          .filter((grant) => grant.workspaceId === workspaceId)
          .map((grant) => grant.employeeInstanceId)
      : [],
  };
}

async function authorize(
  context: RequestContext,
  expected: DEntryIdentity,
  db: Store,
  tx?: TransactionSql,
) {
  if (
    !context.sessionId ||
    !(await readContentPrincipal(context, tx ?? db, tx !== undefined))?.writable
  )
    throw new DataAccessError('authorization_denied');
  const actual = await requireEmployeePanelsAccess(
    context,
    {
      workspaceId: expected.workspaceId,
      employeeInstanceId: expected.employeeInstanceId,
    },
    tx,
  );
  if (!sameDEntryIdentity(expected, actual))
    throw new DataAccessError('authorization_denied');
}

export async function readTeamTaskPlugin(
  context: RequestContext,
  identity: DEntryIdentity,
  db: Store = getDatabase(),
) {
  // The GET path checks current ownership without taking employee row locks.
  await authorize(context, identity, db);
  return view(await readSetting(db, identity), identity.workspaceId);
}

export function changeTeamTaskPlugin(
  context: RequestContext,
  identity: DEntryIdentity,
  input: TeamTaskPluginChange,
  signal: AbortSignal,
  db: Store = getDatabase(),
) {
  const change = TeamTaskPluginChangeSchema.parse(input);
  return db.begin(async (tx) => {
    signal.throwIfAborted();
    await authorize(context, identity, db, tx);
    const changes =
      change.operation === 'install'
        ? [...new Set(change.employeeIds)].map((employeeId) => ({
            employeeId,
            enabled: true,
          }))
        : change.operation === 'configure'
          ? change.employeeChanges
          : [];
    for (const { employeeId } of [...changes].sort((a, b) =>
      a.employeeId.localeCompare(b.employeeId),
    )) {
      if (employeeId === identity.employeeInstanceId) continue;
      await requireEmployeePanelsAccess(
        context,
        { workspaceId: identity.workspaceId, employeeInstanceId: employeeId },
        tx,
      );
    }
    // Concurrent initial installs cannot both allocate revision 1.
    await tx`select pg_advisory_xact_lock(hashtextextended(${teamTaskPluginSettingKey(identity) + ':' + identity.personId},0))`;
    const current = await readSetting(tx, identity, 'update');
    if (
      current.revision !== change.revision ||
      current.installed === (change.operation === 'install')
    )
      throw new TeamTaskPluginConflict();

    const installed = change.operation !== 'uninstall';
    const grants = installed ? [...current.grants] : [];
    for (const { employeeId, enabled } of changes) {
      const existing = grants.findIndex(
        (grant) =>
          grant.workspaceId === identity.workspaceId &&
          grant.employeeInstanceId === employeeId,
      );
      if (enabled && existing === -1) {
        grants.push({
          workspaceId: identity.workspaceId,
          employeeInstanceId: employeeId,
          epoch: randomUUID(),
        });
      } else if (!enabled && existing !== -1) {
        grants.splice(existing, 1);
      }
    }
    const next = {
      schemaVersion: 1 as const,
      revision: current.revision + 1,
      installed,
      grants,
    };
    signal.throwIfAborted();
    const [setting] = await tx<{ id: string }[]>`
      insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values('user',${identity.personId},${teamTaskPluginSettingKey(identity)},${tx.json(next)},${identity.personId})
      on conflict(scope_type,scope_id,key) do update
      set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()
      returning id`;
    await tx`select pg_notify(${dEntryAuthorityChannel}, jsonb_build_object(
      'schema',current_schema(),'table',${dEntryTeamTaskPluginChange}::text,'id',null,
      'organizationId',${identity.organizationId}::text,'workspaceId',null,
      'personId',${identity.personId}::text)::text)`;
    await tx`insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${identity.organizationId},${identity.workspaceId},${identity.personId},
        ${'vocational.plugin.' + change.operation},'setting',${setting!.id},'recorded','account_owner',
        ${context.requestId},${tx.json({ plugin: teamTaskPlugin.id, revision: next.revision, employeeChanges: changes })})`;
    signal.throwIfAborted();
    return view(next, identity.workspaceId);
  });
}
