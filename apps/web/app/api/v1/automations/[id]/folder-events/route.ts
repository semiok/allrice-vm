import {
  DataAccessError,
  listFolderTriggerHistory,
  readContentPrincipal,
} from '@allrice/database';
import { getRequestContext } from '../../../../../../lib/identity/session';
import { storageErrorResponse } from '../../../../../../lib/storage/responses';
export const runtime = 'nodejs';
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const workspaceId = new URL(request.url).searchParams.get('workspaceId');
    if (!workspaceId) throw new DataAccessError('not_found');
    if (
      !context.memberships.some(
        (membership) =>
          membership.active &&
          membership.userId === context.actor.id &&
          membership.organizationId === context.organizationId &&
          (membership.workspaceId === null ||
            membership.workspaceId === workspaceId),
      )
    )
      throw new DataAccessError('authorization_denied');
    const history = await listFolderTriggerHistory(
      context,
      workspaceId,
      (await params).id,
    );
    if (!(await readContentPrincipal({ ...context, workspaceId })))
      throw new DataAccessError('authorization_denied');
    return Response.json(history, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
