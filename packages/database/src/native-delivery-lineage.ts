import { posix } from 'node:path';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { MATERIALS_SCIENCE_PACK_ID, UuidSchema } from '@allrice/contracts';
import type { CapturedDEntryDeliveryFile } from './d-entry-native-delivery.ts';
import type { DEntryNativeRunCandidate } from './d-entry-native-execution.ts';
import {
  CreateScienceRevisionDraftInputSchema,
  ScienceReviewBoardError,
} from './science-review-board.ts';

// A path identifies the series, but a revision may have advanced its head
// under another name. Keep the original path's allocated display name.
export async function nativeDeliveryHead(
  tx: TransactionSql,
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    threadId: string;
  },
  prefix: string,
) {
  const { organizationId, workspaceId, ownerId, threadId } = scope;
  const [head] = await tx<
    { id: string; series_id: string; version: number; file_name: string }[]
  >`
    with matched as (
      select d.series_id, d.file_name from allrice_deliverable_versions d
      join allrice_workbench_artifacts a on a.version_id=d.id
      where d.organization_id=${organizationId} and d.workspace_id=${workspaceId}
        and d.owner_id=${ownerId} and d.session_id=${threadId}
        and left(a.request_id, ${prefix.length})=${prefix}
      order by d.version desc limit 1
    )
    select v.id, v.series_id, v.version, m.file_name from matched m
    join allrice_deliverable_versions v on v.series_id=m.series_id
    where v.organization_id=${organizationId} and v.workspace_id=${workspaceId}
      and v.owner_id=${ownerId} and v.session_id=${threadId}
    order by v.version desc limit 1`;
  return head;
}

const declaration = z.object({
  seriesId: UuidSchema.toLowerCase(),
  parentVersionId: UuidSchema.toLowerCase(),
  replacesFeedbackIds:
    CreateScienceRevisionDraftInputSchema.shape.annotationIds,
});

function invalid(): never {
  throw new ScienceReviewBoardError('invalid_annotation_state');
}

// The manifest is untrusted data in this exact capture, never a path to reopen.
// With no public primary-file selector only one sibling is unambiguous.
export function capturedScienceRevision(
  files: readonly CapturedDEntryDeliveryFile[],
) {
  for (const manifest of files) {
    if (posix.basename(manifest.path).toLowerCase() !== 'manifest.json')
      continue;
    let input: unknown;
    try {
      input = JSON.parse(manifest.bytes.toString('utf8'));
    } catch {
      continue;
    }
    if (
      !input ||
      typeof input !== 'object' ||
      !('replacesFeedbackIds' in input)
    )
      continue;
    if (
      Array.isArray(input.replacesFeedbackIds) &&
      !input.replacesFeedbackIds.length
    )
      continue;
    const parsed = declaration.safeParse(input);
    const target = files.find((file) => file !== manifest);
    if (
      !parsed.success ||
      files.length !== 2 ||
      !target ||
      posix.dirname(target.path) !== posix.dirname(manifest.path) ||
      posix.basename(target.path).toLowerCase() === 'manifest.json'
    )
      invalid();
    return {
      target,
      provenance: {
        ...parsed.data,
        manifestObjectId: manifest.object.id,
        manifestChecksum: manifest.object.checksum,
      },
    };
  }
}

type Revision = NonNullable<ReturnType<typeof capturedScienceRevision>>;

// Under the workspace quota mutex. Check before storing bytes, then recheck
// in the publication transaction. Only the latter locks the immutable parent
// and submitted feedback, in the board's version -> feedback (PK) order.
export async function scienceRevisionParent(
  tx: TransactionSql,
  candidate: DEntryNativeRunCandidate,
  revision: z.infer<typeof declaration>,
  publish: boolean,
) {
  const { organizationId, workspaceId, ownerId, prompt, attempt } = candidate;
  const { seriesId, parentVersionId, replacesFeedbackIds } = revision;
  const rows = await tx<{ id: string; series_id: string; version: number }[]>`
    select d.id, d.series_id, d.version
    from allrice_deliverable_versions d
    join allrice_chat_sessions c on c.id=d.session_id and c.owner_id=d.owner_id
      and c.archived_at is null and coalesce(c.employee_instance_id,c.employee_assignment_id)=${prompt.employeeInstanceId}
    join allrice_workbench_artifacts a on a.version_id=d.id and a.owner_id=d.owner_id
    join allrice_run_events e on e.run_id=a.run_id and e.id::text=a.provenance->>'stepId'
      and e.event_type='step.started' and e.payload->>'sessionId'=${attempt.sessionId}
    join allrice_science_delivery_receipts r on r.deliverable_version_id=d.id
      and r.organization_id=d.organization_id and r.workspace_id=d.workspace_id
      and r.owner_id=d.owner_id and r.thread_id=d.session_id and r.run_id=a.run_id
      and r.request_id=a.request_id and r.pack_id=${MATERIALS_SCIENCE_PACK_ID}
    join allrice_storage_objects o on o.id=d.object_id and o.owner_id=d.owner_id
      and o.state='ready' and o.deleted_at is null and o.checksum=r.candidate_digest
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    join allrice_artifact_feedback f on f.artifact_id=d.id and f.checksum=o.checksum
      and f.organization_id=d.organization_id and f.workspace_id=d.workspace_id
      and f.actor_id=d.owner_id and f.state='submitted'
      and f.comments->0->>'kind'='science_annotation_v1' and f.comments->0->>'id'=f.id::text
    where d.organization_id=${organizationId} and d.workspace_id=${workspaceId}
      and d.owner_id=${ownerId} and d.session_id=${prompt.threadId}
      and d.id=${parentVersionId} and d.series_id=${seriesId}
      and not exists (select 1 from allrice_deliverable_versions v
                      where v.series_id=d.series_id and v.version>d.version)
      and f.id=any(${replacesFeedbackIds}::uuid[])
    order by f.id
    ${publish ? tx`for share of d nowait for update of f nowait` : tx``}`;
  if (rows.length !== replacesFeedbackIds.length || !rows[0]) invalid();
  return rows[0];
}

export async function addressScienceRevision(
  tx: TransactionSql,
  revision: Revision,
  resultVersionId: string,
) {
  const { seriesId, parentVersionId, replacesFeedbackIds } =
    revision.provenance;
  const recorded = await tx`
    with addressed as (
      update allrice_artifact_feedback
      set state='addressed', result_artifact_id=${resultVersionId},
          resolution='修订产物已通过交付清单关联此批注。', updated_at=clock_timestamp()
      where id=any(${replacesFeedbackIds}::uuid[]) and artifact_id=${parentVersionId}
        and state='submitted'
      returning id, organization_id, workspace_id, actor_id
    )
    insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
    select organization_id,workspace_id,actor_id,'science.annotation.addressed',
      'artifact_feedback',id,'recorded','science_revision_manifest',
      ${tx.json({ seriesId, sourceVersionId: parentVersionId, resultVersionId })}
    from addressed order by id returning resource_id`;
  if (recorded.length !== replacesFeedbackIds.length) invalid();
}
