import type { RequestContext } from '@allrice/contracts';
import { dEntryAuthorityChannel } from '../d-entry-authority-channel.ts';
import type { ContentSql } from './employee-content-model.ts';

/** Emit the existing hint after the same transaction commits. The hint never
 * substitutes for reading the current scope and package in the Skill provider. */
export async function notifyDEntryWorkflowChange(
  tx: ContentSql,
  context: RequestContext,
  instanceId: string,
) {
  await tx`select pg_notify(${dEntryAuthorityChannel},
    json_build_object('schema',current_schema(),'table','allrice_employee_content_sets',
      'id',${instanceId}::text,'organizationId',${context.organizationId}::text,
      'workspaceId',${context.workspaceId}::text,'personId',${context.actor.id}::text)::text)`;
}
