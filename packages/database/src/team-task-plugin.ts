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
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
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
const key = ({ organizationId }: Account) =>
  'vocational.plugin.' + teamTaskPlugin.id + ':' + organizationId;

export class TeamTaskPluginConflict extends Error {}

async function readSetting(
  tx: TransactionSql,
  account: Account,
  lock: 'share' | 'update' | false = false,
): Promise<Setting> {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings
    where scope_type='user' and scope_id=${account.personId} and key=${key(account)}
    ${lock === 'share' ? tx`for share` : lock === 'update' ? tx`for update` : tx``}`;
  return row ? storedSchema.parse(row.value) : uninstalled;
}

/** The worker passes its already authenticated root employee, never a page
 * selector. SHARE serializes command admission with employee disable/uninstall. */
export async function readTeamTaskPluginGrant(
  tx: TransactionSql,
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
  tx: TransactionSql,
  context: RequestContext,
  expected: DEntryIdentity,
  lock: boolean,
) {
  if (
    !context.sessionId ||
    !(await readContentPrincipal(context, tx, lock))?.writable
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

export function readTeamTaskPlugin(
  context: RequestContext,
  identity: DEntryIdentity,
  db: Store = getDatabase(),
) {
  return db.begin(async (tx) => {
    await authorize(tx, context, identity, false);
    return view(await readSetting(tx, identity), identity.workspaceId);
  });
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
    await authorize(tx, context, identity, true);
    const ids =
      change.operation === 'uninstall'
        ? []
        : [...new Set(change.employeeIds)].sort();
    for (const employeeInstanceId of ids) {
      if (employeeInstanceId === identity.employeeInstanceId) continue;
      await requireEmployeePanelsAccess(
        context,
        { workspaceId: identity.workspaceId, employeeInstanceId },
        tx,
      );
    }
    // Concurrent initial installs cannot both allocate revision 1.
    await tx`select pg_advisory_xact_lock(hashtextextended(${key(identity) + ':' + identity.personId},0))`;
    const current = await readSetting(tx, identity, 'update');
    if (
      current.revision !== change.revision ||
      current.installed === (change.operation === 'install')
    )
      throw new TeamTaskPluginConflict();

    const installed = change.operation !== 'uninstall';
    const grants = installed
      ? [
          ...current.grants.filter(
            (grant) => grant.workspaceId !== identity.workspaceId,
          ),
          ...ids.map((id) => ({
            workspaceId: identity.workspaceId,
            employeeInstanceId: id,
            epoch:
              current.grants.find(
                (grant) =>
                  grant.workspaceId === identity.workspaceId &&
                  grant.employeeInstanceId === id,
              )?.epoch ?? randomUUID(),
          })),
        ]
      : [];
    const next = {
      schemaVersion: 1 as const,
      revision: current.revision + 1,
      installed,
      grants,
    };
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
        ${context.requestId},${tx.json({ plugin: teamTaskPlugin.id, revision: next.revision, employeeIds: ids })})`;
    signal.throwIfAborted();
    return view(next, identity.workspaceId);
  });
}
