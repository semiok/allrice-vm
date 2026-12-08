import { randomUUID } from 'node:crypto';
import {
  DEntryAccountWorkbenchRootSchema,
  hasDEntryPersonRelease,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { createAssignedChatSession } from './workspace/service.ts';
import {
  createEmployeeInstance,
  getEmployeeInstance,
} from './employees/employee-instances.ts';
import { readNativeWebEmployeeIds } from './employees/native-web-roster.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { DataAccessError } from './data.ts';
import { accountDelegationPrepared } from './d-entry-delegation.ts';
import { accountBrandMediaRoot } from './brand-media/account-root.ts';
import { observeAccountRead } from './d-entry-account-observation.ts';
import {
  readDEntryEmployeeDirectory,
  requireDEntryNativeIdentity,
} from './d-entry.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';

const denied = () => new DataAccessError('authorization_denied');

/** First use is account-wide. An archived employee or a prior create audit
 * keeps a later empty workspace on the manual creation path. */
export function isDEntryFirstEmployee(
  context: RequestContext,
  workspaceId: string,
  signal?: AbortSignal,
  transaction?: TransactionSql,
) {
  if (transaction)
    return firstEmployeeAvailable(
      context,
      workspaceId,
      transaction,
      true,
      signal,
    );
  return getDatabase().begin((tx) =>
    firstEmployeeAvailable(context, workspaceId, tx, false, signal),
  );
}

async function firstEmployeeAvailable(
  context: RequestContext,
  workspaceId: string,
  tx: TransactionSql,
  lock: boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    (context.workspaceId && context.workspaceId !== workspaceId)
  )
    throw denied();
  const scope = { ...context, workspaceId };
  const owner = {
    personId: context.actor.id,
    organizationId: context.organizationId,
  };
  await assertDEntryCutoverAdmission(tx, 'account');
  if (
    !(await readContentPrincipal(scope, tx, lock ? 'update_user' : false))
      ?.writable ||
    !hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, lock), owner)
  )
    throw denied();
  const [history] = await tx`select 1 where exists (
      select 1 from allrice_employee_instances
      where organization_id=${owner.organizationId} and owner_id=${owner.personId}
    ) or exists (
      select 1 from allrice_audit_events where organization_id=${owner.organizationId}
        and actor_id=${owner.personId} and action='employee.instance.create'
        and resource_type='employee_instance' and decision='allowed'
    )`;
  const available =
    !history &&
    !(await readNativeWebEmployeeIds(tx, owner, false, signal)).size;
  signal?.throwIfAborted();
  return available;
}

/** The existing employee writer and first private thread share the per-user
 * admission lock and one commit. A lost reply returns to ordinary discovery. */
export function createDEntryFirstEmployee(
  context: RequestContext,
  workspaceId: string,
  host: DEntryAccountHostKey,
  jobId: string,
  signal: AbortSignal,
) {
  return getDatabase().begin(async (tx) => {
    if (!(await firstEmployeeAvailable(context, workspaceId, tx, true, signal)))
      return null;
    if (
      host.personId !== context.actor.id ||
      host.organizationId !== context.organizationId
    )
      throw denied();
    const [ready] =
      await tx`select h.generation from allrice_d_entry_account_hosts h
      join person_virtual_machines v using (person_id,organization_id,vm_id,instance_id,lease_epoch)
      where h.person_id=${host.personId} and h.organization_id=${host.organizationId}
        and h.vm_id=${host.vmId} and h.instance_id=${host.instanceId}
        and h.lease_epoch=${host.leaseEpoch} and h.generation=${host.generation}
        and h.job_id=${jobId} and h.phase='running' and v.phase='running'
        and v.lease_owner is null
      for share of h,v nowait`;
    if (!ready) throw new DataAccessError('not_found');
    const scope = { ...context, workspaceId };
    const employee = await createEmployeeInstance(
      scope,
      {
        requestId: randomUUID(),
        workspaceId,
        expectedOwnerId: scope.actor.id,
        profile: {
          name: '小 A',
          appearance: {
            accentColor: 'blue',
            avatarType: 'initials',
            avatarValue: '小',
          },
        },
      },
      tx,
    );
    const thread = await createAssignedChatSession(
      scope,
      {
        workspaceId,
        employeeInstanceId: employee.id,
        employeeAssignmentId: employee.assignmentId,
        title: '新建对话',
      },
      { executionGeneration: '4.0' },
      tx,
    );
    signal.throwIfAborted();
    return {
      workspaceId,
      employeeInstanceId: employee.id,
      threadId: thread.id,
    };
  });
}

function readExistingAccountThread(
  tx: TransactionSql,
  identity: DEntryIdentity,
  operationId?: string,
  brandMedia = false,
) {
  return tx<{ id: string }[]>`
    select id from allrice_chat_sessions s where organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and employee_instance_id=${identity.employeeInstanceId} and execution_generation='4.0'
      and archived_at is null and visibility='private'
      and ${brandMedia}=${accountBrandMediaRoot(tx)}
      ${
        operationId
          ? tx`and id=${operationId}`
          : tx`and not ${accountDelegationPrepared(tx)}`
      }
    order by pinned_at desc nulls last,updated_at desc,id desc limit 1`;
}

export async function findExistingDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
  signal?: AbortSignal,
) {
  const identify = () => requireDEntryNativeIdentity(context, selection);
  const identity = signal
    ? await observeAccountRead(signal, identify)
    : await identify();
  const read = (join?: () => void) =>
    getDatabase().begin(async (tx) => {
      join?.();
      signal?.throwIfAborted();
      if (signal) await tx`set local lock_timeout = '400ms'`;
      await assertDEntryCutoverAdmission(tx, 'account');
      signal?.throwIfAborted();
      const [thread] = await readExistingAccountThread(tx, identity);
      signal?.throwIfAborted();
      return thread?.id ?? null;
    });
  return signal ? observeAccountRead(signal, read) : read();
}

/** Resolve a business thread before exposing its A1 native address. The
 * existing login-row lock serializes explicit creation and retries. */
export async function openDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
  operationId: string | undefined,
  signal: AbortSignal,
  authorizeDelegation?: (tx: TransactionSql) => Promise<void>,
  purpose?: 'brand-media',
) {
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId && context.workspaceId !== selection.workspaceId)
  )
    throw denied();
  if (selection.threadId) {
    if (operationId) throw denied();
    await requireDEntryNativeIdentity(context, selection);
    const sql = getDatabase();
    const [hidden] = await sql`select id from allrice_chat_sessions s
      where id=${selection.threadId} and ${accountBrandMediaRoot(sql)}`;
    if (hidden) throw denied();
    return { ...selection, threadId: selection.threadId };
  }
  if (purpose && (!authorizeDelegation || !operationId)) throw denied();
  const identity = await requireDEntryNativeIdentity(context, selection);
  const scope = { ...context, workspaceId: identity.workspaceId };
  const { threadId } = await getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, 'account');
    if (
      !(await readContentPrincipal(scope, tx, 'update_user'))?.writable ||
      !hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, true), identity)
    )
      throw denied();
    await authorizeDelegation?.(tx);
    const employee = await getEmployeeInstance(
      scope,
      identity.employeeInstanceId,
      tx,
    );
    signal.throwIfAborted();
    // 0249 and 0262 use 4.0 for the DSH execution family. The cutover and
    // account Host use separate generation keys.
    const [existing] = await readExistingAccountThread(
      tx,
      identity,
      operationId,
      purpose === 'brand-media',
    );
    if (!existing && !operationId) throw new DataAccessError('not_found');
    const thread =
      existing ??
      (await createAssignedChatSession(
        scope,
        {
          workspaceId: identity.workspaceId,
          employeeInstanceId: employee.id,
          employeeAssignmentId: employee.assignmentId,
          title: purpose === 'brand-media' ? '品牌自媒体' : '新建对话',
        },
        {
          executionGeneration: '4.0',
          sessionId: operationId,
          accountPurpose: purpose,
        },
        tx,
      ));
    if (authorizeDelegation && !purpose && !existing)
      await tx`insert into allrice_audit_events
        (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
        values (${identity.organizationId},${identity.workspaceId},${identity.personId},
          'session.delegation.prepare',
          'chat_session',${thread.id},'recorded','pending_native_queue_receipt')`;
    signal.throwIfAborted();
    return { threadId: thread.id };
  });
  const current = { ...selection, threadId };
  await requireDEntryNativeIdentity(context, current);
  return current;
}

/** Addresses are intersected with the 4.0 business directory. An ID in this
 * projection carries no promise of future admission. */
export async function readDEntryAccountDirectory(
  context: RequestContext,
  selection: DEntrySelectionInput,
  vmId: string,
  signal: AbortSignal,
  options: { allowArchivedAnchor?: boolean; transaction?: TransactionSql } = {},
) {
  const sql = options.transaction ?? getDatabase();
  if (options.allowArchivedAnchor) {
    // A document can still show its directory after archiving its current
    // thread. The anchor must still name the original private A1 root.
    if (!selection.threadId || context.actor.type !== 'user') throw denied();
    const [origin] = await sql`select thread_id
      from allrice_d_entry_employee_sessions where vm_id=${vmId}
        and organization_id=${context.organizationId} and person_id=${context.actor.id}
        and workspace_id=${selection.workspaceId} and employee_instance_id=${selection.employeeInstanceId}
        and thread_id=${selection.threadId} and parent_native_session_id is null`;
    if (!origin) throw new DataAccessError('not_found');
  }
  const workspace = await readDEntryEmployeeDirectory(
    context,
    options.allowArchivedAnchor
      ? {
          workspaceId: selection.workspaceId,
          employeeInstanceId: selection.employeeInstanceId,
        }
      : selection,
    signal,
    {
      accountVmId: vmId,
      accountWorkspaceOnly: options.allowArchivedAnchor,
      transaction: options.transaction,
    },
  );
  const threads = new Map(
    workspace.sessions.map((session) => [session.id, session]),
  );
  const rows = threads.size
    ? await sql<
        {
          thread_id: string;
          employee_instance_id: string;
          native_workspace_id: string;
          native_session_id: string;
          team_session: boolean;
        }[]
      >`
    select n.thread_id,n.employee_instance_id,n.native_workspace_id,n.native_session_id,
      ${accountDelegationPrepared(sql)} as team_session
    from allrice_d_entry_employee_sessions n
    join allrice_chat_sessions s on s.id=n.thread_id
    where n.vm_id=${vmId} and n.organization_id=${workspace.organizationId}
      and n.workspace_id=${workspace.workspaceId} and n.person_id=${workspace.viewerId}
      and n.thread_id in ${sql([...threads.keys()])} and n.parent_native_session_id is null`
    : [];
  signal.throwIfAborted();
  const teamSessions = new Set(
    rows.filter((row) => row.team_session).map((row) => row.thread_id),
  );
  const roots = rows.flatMap((row) => {
    const thread = threads.get(row.thread_id);
    if (
      !thread ||
      (thread.employeeInstanceId ?? thread.employeeAssignmentId) !==
        row.employee_instance_id
    )
      return [];
    return [
      DEntryAccountWorkbenchRootSchema.parse({
        vmId,
        organizationId: workspace.organizationId,
        workspaceId: workspace.workspaceId,
        personId: workspace.viewerId,
        threadId: row.thread_id,
        employeeInstanceId: row.employee_instance_id,
        nativeWorkspaceId: row.native_workspace_id,
        nativeSessionId: row.native_session_id,
      }),
    ];
  });
  return {
    workspace: {
      ...workspace,
      sessions: workspace.sessions.map((session) => {
        if (session.visibility !== 'private' || session.archivedAt !== null)
          throw denied();
        return {
          ...session,
          visibility: 'private' as const,
          archivedAt: null,
          ...(teamSessions.has(session.id) && { teamSession: true }),
        };
      }),
    },
    roots,
  };
}
