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
import { withDedicatedCallerTransaction } from './business-runtime/caller-transaction.ts';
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
  const [row] = await tx<{ held: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) as held`;
  return row?.held === true;
}

function withTeamTaskEmployeePreferenceLock<T>(
  employee: Employee,
  signal: AbortSignal,
  mode: 'mutation' | 'readback',
  invoke: () => Promise<T>,
) {
  // The native RPC reads authority through the shared pool. Use a separate
  // connection for the employee lock while that RPC is in flight.
  return withDedicatedCallerTransaction(
    getDatabase(),
    async (tx) => {
      await tx`set local lock_timeout = '3500ms'`;
      if (mode === 'mutation') {
        await lockTeamTaskEmployee(tx, employee, true);
      } else {
        // Join any earlier write while allowing other readers, including
        // model dispatch, to use the same employee's committed preference.
        const key = teamTaskEmployeeLockKey(employee);
        await tx`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
      }
      signal.throwIfAborted();
      return invoke();
    },
    signal,
  );
}

export function withTeamTaskEmployeeMutation<T>(
  employee: Employee,
  signal: AbortSignal,
  invoke: () => Promise<T>,
) {
  return withTeamTaskEmployeePreferenceLock(
    employee,
    signal,
    'mutation',
    invoke,
  );
}

export function withTeamTaskEmployeeReadback<T>(
  employee: Employee,
  signal: AbortSignal,
  invoke: () => Promise<T>,
) {
  return withTeamTaskEmployeePreferenceLock(
    employee,
    signal,
    'readback',
    invoke,
  );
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
    for (const { employeeId } of changes) {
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
