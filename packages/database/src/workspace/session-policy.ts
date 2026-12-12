import {
  authorize,
  type RequestContext,
  type Visibility,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import type { ResourcePrincipal } from '../resource-principal.ts';

type SessionPolicyRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  visibility: Visibility;
  archived_at: Date | null;
};

export function requireUser(context: ResourcePrincipal) {
  if (context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  return context.actor.id;
}

export function hasWorkspaceAccess(
  context: ResourcePrincipal,
  workspaceId: string,
) {
  const userId = requireUser(context);
  return context.memberships.some(
    (membership) =>
      membership.active &&
      membership.userId === userId &&
      membership.organizationId === context.organizationId &&
      (membership.workspaceId === null ||
        membership.workspaceId === workspaceId),
  );
}

export async function audit(
  input: {
    context: ResourcePrincipal;
    workspaceId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    decision?: 'allowed' | 'denied' | 'recorded';
    reason: string;
  },
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  await sql`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id
    ) values (
      ${input.context.organizationId}, ${input.workspaceId},
      ${requireUser(input.context)}, ${input.action}, ${input.resourceType},
      ${input.resourceId}, ${input.decision ?? 'allowed'}, ${input.reason},
      ${input.context.requestId}
    )
  `;
}

export function canReadSession(context: RequestContext, row: SessionPolicyRow) {
  return authorize(
    {
      type: 'chat_session',
      id: row.id,
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      visibility: row.visibility,
      archivedAt: row.archived_at?.toISOString() ?? null,
    },
    'resource:read',
    context,
  ).allowed;
}

/** A caller with a locked row uses the same policy and denial audit as sessionRow.
 * Deferred audits run once the caller has released its connection. */
export async function requireSessionRead(
  context: RequestContext,
  row: SessionPolicyRow,
  deferDenialAudit?: (record: () => Promise<void>) => void,
) {
  const workspaceId = row.workspace_id;
  if (!canReadSession(context, row)) {
    const record = () =>
      audit({
        context,
        workspaceId,
        action: 'session.read',
        resourceType: 'chat_session',
        resourceId: row.id,
        decision: 'denied',
        reason: 'resource_policy_denied',
      });
    if (deferDenialAudit) deferDenialAudit(record);
    else await record();
    throw new DataAccessError('authorization_denied');
  }
}
