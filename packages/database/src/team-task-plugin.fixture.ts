// Replays pre-U1-B settings in isolated regression fixtures.
import { randomUUID } from 'node:crypto';
import {
  sameDEntryIdentity,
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
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  dEntryAuthorityChannel,
  dEntryTeamTaskPluginChange,
} from './d-entry-authority-channel.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';
import {
  LegacyTeamTaskSettingSchema,
  TeamTaskPluginConflict,
  teamTaskPluginSettingKey,
} from './team-task-plugin.ts';
import type { z } from 'zod';
type Store = ReturnType<typeof getDatabase>;
type Setting = z.infer<typeof LegacyTeamTaskSettingSchema>;

async function readSetting(
  tx: Store | TransactionSql,
  account: DEntryIdentity,
  lock?: 'update',
) {
  const [row] =
    await tx`select value from allrice_settings where scope_type='user'
    and scope_id=${account.personId} and key=${teamTaskPluginSettingKey(account)}
    ${lock ? tx`for update` : tx``}`;
  return LegacyTeamTaskSettingSchema.parse(
    row?.value ?? {
      schemaVersion: 1,
      revision: 0,
      installed: false,
      grants: [],
    },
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
