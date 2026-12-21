import { randomUUID } from 'node:crypto';
import {
  sameDEntryIdentity,
  UuidSchema,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  EmployeeApplicationPluginChangeSchema,
  subagentPlugin,
  type EmployeeApplicationPluginChange,
} from '@allrice/contracts/employee-application-plugin';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';
import { listEmployeeInstances } from './employees/employee-instances.ts';

const settingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().nonnegative(),
  installed: z.boolean(),
  defaultEpoch: UuidSchema.nullable(),
  overrides: z.array(
    z.strictObject({
      employeeInstanceId: UuidSchema,
      workspaceId: UuidSchema,
      epoch: UuidSchema.nullable(),
    }),
  ),
});
type Setting = z.infer<typeof settingSchema>;
type Store = ReturnType<typeof getDatabase>;
type Account = Pick<DEntryIdentity, 'organizationId' | 'personId'>;
type Employee = Account &
  Pick<DEntryIdentity, 'employeeInstanceId' | 'workspaceId'>;

// The implicit default is only available before the first uninstall. Later
// grants receive distinct epochs, even if the same employee is re-enabled.
const preinstalled: Setting = {
  schemaVersion: 1,
  revision: 0,
  installed: true,
  defaultEpoch: '00000000-0000-4000-8000-000000000001',
  overrides: [],
};
const key = ({ organizationId }: Account) =>
  'vocational.plugin.' + subagentPlugin.id + ':' + organizationId;
const lockKey = (account: Account) => key(account) + ':' + account.personId;

export class SubagentPluginConflict extends Error {}

export class SubagentPluginReadBusy extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

async function readSetting(tx: Store | TransactionSql, account: Account) {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings
    where scope_type='user' and scope_id=${account.personId} and key=${key(account)}`;
  return row ? settingSchema.parse(row.value) : preinstalled;
}

function epoch(state: Setting, employee: Employee) {
  if (!state.installed) return null;
  const override = state.overrides.find(
    (entry) =>
      entry.workspaceId === employee.workspaceId &&
      entry.employeeInstanceId === employee.employeeInstanceId,
  );
  return override ? override.epoch : state.defaultEpoch;
}

/** The caller authenticates the exact employee. The shared lock also covers
 * an absent setting row, so the implicit first grant can be revoked safely. */
export async function readSubagentPluginGrant(
  tx: TransactionSql,
  employee: Employee,
  lock: boolean | 'bounded' = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (lock === 'bounded') {
    // The read publication has already set a local lock timeout.
    await tx`select pg_advisory_xact_lock_shared(hashtextextended(${lockKey(employee)},0))`;
  } else if (lock) {
    const [row] = await tx<{ held: boolean }[]>`
      select pg_try_advisory_xact_lock_shared(hashtextextended(${lockKey(employee)},0)) as held`;
    if (!row?.held) throw new SubagentPluginReadBusy();
  }
  signal?.throwIfAborted();
  return epoch(await readSetting(tx, employee), employee);
}

function view(
  state: Setting,
  identity: DEntryIdentity,
  employees: readonly { id: string }[],
) {
  return {
    revision: state.revision,
    installed: state.installed,
    enabledEmployeeIds: employees
      .filter(({ id }) => epoch(state, { ...identity, employeeInstanceId: id }))
      .map(({ id }) => id),
  };
}

async function authorize(
  context: RequestContext,
  expected: DEntryIdentity,
  db: Store | TransactionSql,
  write = false,
) {
  if (
    !context.sessionId ||
    !(await readContentPrincipal(context, db, write))?.writable
  )
    throw new DataAccessError('authorization_denied');
  const actual = await requireEmployeePanelsAccess(
    context,
    {
      workspaceId: expected.workspaceId,
      employeeInstanceId: expected.employeeInstanceId,
    },
    write ? db : undefined,
  );
  if (!sameDEntryIdentity(expected, actual))
    throw new DataAccessError('authorization_denied');
  return listEmployeeInstances(context, expected.workspaceId, db);
}

export async function readSubagentPlugin(
  context: RequestContext,
  identity: DEntryIdentity,
  db: Store = getDatabase(),
) {
  const employees = await authorize(context, identity, db);
  return view(await readSetting(db, identity), identity, employees);
}

export function changeSubagentPlugin(
  context: RequestContext,
  identity: DEntryIdentity,
  input: EmployeeApplicationPluginChange,
  signal: AbortSignal,
  db: Store = getDatabase(),
) {
  const change = EmployeeApplicationPluginChangeSchema.parse(input);
  return db.begin(async (tx) => {
    signal.throwIfAborted();
    const employees = await authorize(context, identity, tx, true);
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
        {
          workspaceId: identity.workspaceId,
          employeeInstanceId: employeeId,
        },
        tx,
      );
    }
    // Follow identity locks with the exclusive side of model admission.
    await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey(identity)},0))`;
    const current = await readSetting(tx, identity);
    if (
      current.revision !== change.revision ||
      current.installed === (change.operation === 'install')
    )
      throw new SubagentPluginConflict();
    const installed = change.operation !== 'uninstall';
    const next: Setting = {
      schemaVersion: 1,
      revision: current.revision + 1,
      installed,
      defaultEpoch: installed ? current.defaultEpoch : null,
      overrides: installed ? [...current.overrides] : [],
    };
    for (const { employeeId, enabled } of changes) {
      const employee = { ...identity, employeeInstanceId: employeeId };
      const existing = epoch(next, employee);
      if (enabled === (existing !== null)) continue;
      next.overrides = next.overrides.filter(
        (row) =>
          row.employeeInstanceId !== employeeId ||
          row.workspaceId !== identity.workspaceId,
      );
      if (enabled || next.defaultEpoch)
        next.overrides.push({
          employeeInstanceId: employeeId,
          workspaceId: identity.workspaceId,
          epoch: enabled ? randomUUID() : null,
        });
    }
    signal.throwIfAborted();
    const [setting] = await tx<{ id: string }[]>`
      insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values('user',${identity.personId},${key(identity)},${tx.json(next)},${identity.personId})
      on conflict(scope_type,scope_id,key) do update
      set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()
      returning id`;
    await tx`insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${identity.organizationId},${identity.workspaceId},${identity.personId},
        ${'vocational.plugin.' + change.operation},'setting',${setting!.id},'recorded','account_owner',
        ${context.requestId},${tx.json({ plugin: subagentPlugin.id, revision: next.revision, employeeChanges: changes })})`;
    signal.throwIfAborted();
    return view(next, identity, employees);
  });
}
