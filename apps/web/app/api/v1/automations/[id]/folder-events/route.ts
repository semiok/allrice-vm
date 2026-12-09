import {
  DataAccessError,
  getDatabase,
  listFolderTriggerHistory,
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
    if (!context || context.actor.type !== 'user')
      throw new DataAccessError('authentication_required');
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
    const { id } = await params;
    const history = await listFolderTriggerHistory(context, workspaceId, id);
    const db = getDatabase();
    const [visible] = await db`select a.id from allrice_automations a
      join allrice_workspaces w on w.id=a.workspace_id and w.organization_id=a.organization_id and w.archived_at is null
      join allrice_organizations o on o.id=a.organization_id and o.archived_at is null
      join allrice_users u on u.id=a.owner_id and u.status='active'
      join allrice_sessions s on s.id=${context.sessionId} and s.user_id=u.id
        and s.revoked_at is null and s.expires_at>clock_timestamp()
      where a.id=${id} and a.workspace_id=${workspaceId} and a.organization_id=${context.organizationId}
        and a.owner_id=${context.actor.id} and a.trigger_type='folder' and a.deleted_at is null
        and exists(select 1 from allrice_memberships m where m.organization_id=o.id and m.user_id=u.id
          and m.active and (m.workspace_id is null or m.workspace_id=w.id))`;
    if (!visible) throw new DataAccessError('authorization_denied');
    return Response.json(history, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return storageErrorResponse(error);
  }
}
