import {
  DEntryAccountWorkbenchRootSchema,
  hasDEntryPersonRelease,
  type DEntryIdentity,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { createAssignedChatSession } from './workspace/service.ts';
import { getEmployeeInstance } from './employees/employee-instances.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { DataAccessError } from './data.ts';
import {
  readDEntryEmployeeDirectory,
  requireDEntryNativeIdentity,
} from './d-entry.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';

const denied = () => new DataAccessError('authorization_denied');

function readExistingAccountThread(
  tx: TransactionSql,
  identity: DEntryIdentity,
  operationId?: string,
) {
  return tx<{ id: string }[]>`
    select id from allrice_chat_sessions where organization_id=${identity.organizationId}
      and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
      and employee_instance_id=${identity.employeeInstanceId} and execution_generation='4.0'
      and archived_at is null and visibility='private'
      and (${operationId ?? null}::uuid is null or id=${operationId ?? null}::uuid)
    order by pinned_at desc nulls last,updated_at desc,id desc limit 1`;
}

export async function findExistingDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
) {
  const identity = await requireDEntryNativeIdentity(context, selection);
  return getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, 'account');
    const [thread] = await readExistingAccountThread(tx, identity);
    return thread?.id ?? null;
  });
}

/** Resolve a business thread before exposing its A1 native address. The
 * existing login-row lock serializes explicit creation and retries. */
export async function openDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
  operationId: string | undefined,
  signal: AbortSignal,
) {
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId && context.workspaceId !== selection.workspaceId)
  )
    throw denied();
  if (selection.threadId) {
    if (operationId) throw denied();
    await requireDEntryNativeIdentity(context, selection);
    return { ...selection, threadId: selection.threadId };
  }
  const identity = await requireDEntryNativeIdentity(context, selection);
  const scope = { ...context, workspaceId: identity.workspaceId };
  const { threadId } = await getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, 'account');
    if (
      !(await readContentPrincipal(scope, tx, 'update_user'))?.writable ||
      !hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, true), identity)
    )
      throw denied();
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
          title: '新建对话',
        },
        { executionGeneration: '4.0', sessionId: operationId },
        tx,
      ));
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
  options: { allowArchivedAnchor?: boolean } = {},
) {
  if (options.allowArchivedAnchor) {
    // A document can still show its directory after archiving its current
    // thread. The anchor must still name the original private A1 root.
    if (!selection.threadId || context.actor.type !== 'user') throw denied();
    const [origin] = await getDatabase()`select thread_id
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
    { accountVmId: vmId, accountWorkspaceOnly: options.allowArchivedAnchor },
  );
  const threads = new Map(
    workspace.sessions.map((session) => [session.id, session]),
  );
  const sql = getDatabase();
  const rows = threads.size
    ? await sql<
        {
          thread_id: string;
          employee_instance_id: string;
          native_workspace_id: string;
          native_session_id: string;
        }[]
      >`
    select thread_id,employee_instance_id,native_workspace_id,native_session_id
    from allrice_d_entry_employee_sessions
    where vm_id=${vmId} and organization_id=${workspace.organizationId}
      and workspace_id=${workspace.workspaceId} and person_id=${workspace.viewerId}
      and thread_id in ${sql([...threads.keys()])} and parent_native_session_id is null`
    : [];
  signal.throwIfAborted();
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
        return { ...session, visibility: 'private' as const, archivedAt: null };
      }),
    },
    roots,
  };
}
