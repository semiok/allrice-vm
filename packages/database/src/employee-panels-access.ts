import type { Sql, TransactionSql } from 'postgres';
import {
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  RequestContextSchema,
  type RequestContext,
} from '@allrice/contracts';
import { DataAccessError } from './data.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import {
  getEmployeeInstance,
  resolveEmployeeSessionInstance,
} from './employees/employee-instances.ts';
import {
  hasDEntryEligibleRelease,
  readDEntryReleasePolicy,
} from './d-entry-release-policy.ts';
import { isPlatformAdmin } from './platform-authority.ts';
import {
  authorizeSessionHistoryOwner,
  authorizeSessionOwner,
  getSessionExecutionGeneration,
} from './workspace/service.ts';

/** Resolve live panel authority from the same snapshot as the business read.
 * This path takes no row locks and never lends authority from a prior read. */
export async function readLiveEmployeePanelIdentity(
  tx: TransactionSql,
  context: Omit<RequestContext, 'sessionId'> & { sessionId?: string },
  input: unknown,
) {
  const selection = DEntrySelectionInputSchema.parse(input);
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    context.workspaceId !== selection.workspaceId ||
    !selection.threadId ||
    !(await readContentPrincipal(context, tx))?.writable ||
    (await isPlatformAdmin(context, tx))
  )
    throw new DataAccessError('authorization_denied');
  const employee = await getEmployeeInstance(
    context,
    selection.employeeInstanceId,
    tx,
  );
  const [thread] = await tx`select id from allrice_chat_sessions
    where id=${selection.threadId} and organization_id=${context.organizationId}
      and workspace_id=${selection.workspaceId} and owner_id=${context.actor.id}
      and coalesce(employee_instance_id,employee_assignment_id)=${employee.id}
      and execution_generation='4.0' and archived_at is null`;
  const identity = DEntryIdentitySchema.parse({
    organizationId: employee.organizationId,
    workspaceId: employee.workspaceId,
    personId: employee.ownerId,
    employeeInstanceId: employee.id,
    employeeRevision: employee.revision,
    employeeVersionId: employee.source.employeeVersionId,
    threadId: selection.threadId,
  });
  if (
    !thread ||
    !(await hasDEntryEligibleRelease(
      await readDEntryReleasePolicy(tx),
      identity,
      tx,
    ))
  )
    throw new DataAccessError('authorization_denied');
  return identity;
}

/** Browser management authority, independent of a VM, B, MCP call or native
 * receipt. Owner ACLs remain responsible for each resource and writable action.
 * Selectors never establish actor, organization, employee ownership or release. */
export async function requireEmployeePanelsAccess(
  contextInput: RequestContext,
  input: unknown,
  transaction?: TransactionSql | Sql,
  options?: { activeThread: true },
) {
  const context = RequestContextSchema.parse(contextInput);
  const selection = DEntrySelectionInputSchema.parse(input);
  if (
    context.actor.type !== 'user' ||
    context.workspaceId !== selection.workspaceId
  )
    throw new DataAccessError('authorization_denied');
  let employee = await getEmployeeInstance(
    context,
    selection.employeeInstanceId,
    transaction,
  );
  if (transaction)
    employee = await resolveEmployeeSessionInstance(
      context,
      employee.assignmentId,
      employee.id,
      transaction,
      'read',
    );
  if (
    employee.ownerId !== context.actor.id ||
    employee.organizationId !== context.organizationId ||
    employee.workspaceId !== selection.workspaceId
  )
    throw new DataAccessError('authorization_denied');
  if (selection.threadId) {
    if (transaction) {
      const [thread] = await transaction`select id from allrice_chat_sessions
        where id=${selection.threadId} and organization_id=${context.organizationId}
          and workspace_id=${selection.workspaceId} and owner_id=${context.actor.id}
          and coalesce(employee_instance_id,employee_assignment_id)=${employee.id}
          and execution_generation='4.0'
          ${options?.activeThread ? transaction`and archived_at is null` : transaction``}
          for share`;
      if (!thread) throw new DataAccessError('authorization_denied');
    } else {
      const readThread = options?.activeThread
        ? authorizeSessionOwner
        : authorizeSessionHistoryOwner;
      const thread = await readThread(
        context,
        selection.workspaceId,
        selection.threadId,
      );
      if (
        (thread.employeeInstanceId ?? thread.employeeAssignmentId) !==
          employee.id ||
        (await getSessionExecutionGeneration(
          context,
          selection.workspaceId,
          selection.threadId,
        )) !== '4.0'
      )
        throw new DataAccessError('authorization_denied');
    }
  }
  const identity = DEntryIdentitySchema.parse({
    organizationId: context.organizationId,
    workspaceId: selection.workspaceId,
    personId: context.actor.id,
    employeeInstanceId: employee.id,
    employeeRevision: employee.revision,
    employeeVersionId: employee.source.employeeVersionId,
    threadId: selection.threadId ?? null,
  });
  if (
    !(await hasDEntryEligibleRelease(
      await readDEntryReleasePolicy(transaction, transaction !== undefined),
      identity,
      transaction,
    ))
  )
    throw new DataAccessError('authorization_denied');
  return identity;
}
