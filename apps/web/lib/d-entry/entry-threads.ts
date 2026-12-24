import {
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  assertDEntryCutoverAdmission,
  createAssignedChatSession,
  getDatabase,
  findWritableOrganizationWorkspace,
  getEmployeeInstance,
  readContentPrincipal,
  readDEntryOrganizationRelease,
  resolveEmployeeSessionInstance,
} from '@allrice/database';
import { z } from 'zod';

export { findDEntryEmployee } from '@allrice/database';

const employeeSelection = DEntrySelectionInputSchema.omit({ threadId: true });
export const dEntryThreadRequest = z
  .object({
    selection: employeeSelection,
    operationId: DEntrySelectionInputSchema.shape.threadId,
  })
  .strict();

export async function isDEntryPersonReleased(context: RequestContext) {
  return (
    context.actor.type === 'user' &&
    (
      await readDEntryOrganizationRelease({
        organizationId: context.organizationId,
        personId: context.actor.id,
      })
    ).released
  );
}

/** Resolve an authorized creation workspace without provisioning an employee. */
export async function findDEntryCreationWorkspace(context: RequestContext) {
  if (!(await isDEntryPersonReleased(context))) return null;
  return findWritableOrganizationWorkspace(context);
}

/** A first entry reopens existing business work, including a thread whose native
 * root has not been pinned yet. Explicit New uses the existing fixed-ID writer. */
export async function openDEntryThread(
  context: RequestContext,
  { selection, operationId }: z.infer<typeof dEntryThreadRequest>,
  signal: AbortSignal,
) {
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId && context.workspaceId !== selection.workspaceId)
  )
    throw new DataAccessError('authorization_denied');
  const scope = { ...context, workspaceId: selection.workspaceId };
  const personId = context.actor.id;
  signal.throwIfAborted();
  return getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, 'legacy');
    // Use the existing per-user admission lock for simultaneous first entry
    // and explicit fixed-ID retries. Readbacks do not log duplicate creates.
    const principal = await readContentPrincipal(scope, tx, 'update_user');
    if (!principal?.writable) throw new DataAccessError('authorization_denied');
    const candidate = await getEmployeeInstance(
      scope,
      selection.employeeInstanceId,
      tx,
    );
    const instance = await resolveEmployeeSessionInstance(
      scope,
      candidate.assignmentId,
      candidate.id,
      tx,
    );
    const identity = DEntryIdentitySchema.parse({
      organizationId: scope.organizationId,
      workspaceId: selection.workspaceId,
      personId,
      employeeInstanceId: instance.id,
      employeeRevision: instance.revision,
      employeeVersionId: instance.source.employeeVersionId,
      threadId: null,
    });
    if (!(await readDEntryOrganizationRelease(identity, tx, true)).released)
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    const [existing] = await tx<{ id: string }[]>`
        select id from allrice_chat_sessions
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and owner_id=${personId}
          and coalesce(employee_instance_id,employee_assignment_id)=${instance.id}
          and execution_generation='4.0' and archived_at is null and visibility='private'
          and (${operationId ?? null}::uuid is null or id=${operationId ?? null}::uuid)
        order by pinned_at desc nulls last,updated_at desc,id desc limit 1`;
    const session =
      existing ??
      (await createAssignedChatSession(
        scope,
        {
          ...selection,
          employeeAssignmentId: instance.assignmentId,
          title: '新建对话',
        },
        { executionGeneration: '4.0', sessionId: operationId },
        tx,
      ));
    if (!(await readContentPrincipal(scope, tx))?.writable)
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    return { ...selection, threadId: session.id };
  });
}
