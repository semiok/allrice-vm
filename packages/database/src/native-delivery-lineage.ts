import { posix } from 'node:path';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { boundedRaster } from '@allrice/storage';
import { MATERIALS_SCIENCE_PACK_ID, UuidSchema } from '@allrice/contracts';
import type { CapturedDEntryDeliveryFile } from './d-entry-native-delivery.ts';
import type { DEntryNativeRunCandidate } from './d-entry-native-execution.ts';
import { ScienceReviewBoardError } from './science-review-board-error.ts';
import { isScienceRaster, scienceVisualCondition } from './science-visual.ts';

type Owner = Pick<
  DEntryNativeRunCandidate,
  'organizationId' | 'workspaceId' | 'ownerId'
>;
type DeliveryScope = Owner & { threadId: string };

// Resolve the target and companion in one snapshot. The latest version may
// have a new path, but the original path keeps its allocated display name.
export async function nativeDeliveryHeads(
  tx: TransactionSql,
  scope: DeliveryScope,
  prefix: string | readonly string[],
  revision?: { seriesId: string; manifestPrefix: string },
) {
  const { organizationId, workspaceId, ownerId, threadId } = scope;
  const prefixes =
    typeof prefix === 'string'
      ? revision
        ? [prefix, revision.manifestPrefix]
        : [prefix]
      : prefix;
  const prefixLength = prefixes[0]?.length;
  if (!prefixLength) return new Map<string, never>();
  const rows = await tx<
    {
      prefix: string;
      id: string;
      series_id: string;
      version: number;
      captured_at: string;
      file_name: string;
    }[]
  >`
    with matched as (
      select distinct on (prefix)
        left(a.request_id, ${prefixLength}) as prefix, d.series_id, d.file_name
      from allrice_deliverable_versions d
      join allrice_workbench_artifacts a on a.version_id=d.id
      where d.organization_id=${organizationId} and d.workspace_id=${workspaceId}
        and d.owner_id=${ownerId} and d.session_id=${threadId}
        and left(a.request_id, ${prefixLength})=any(${prefixes}::text[])
        and a.provenance #>> '{scienceBundle,detachedHistory}' is distinct from 'true'
      order by prefix, d.version desc
    )
    select m.prefix, v.id, v.series_id, v.version,
      to_char(v.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as captured_at,
      m.file_name from matched m
    cross join lateral (
      select id,series_id,version,created_at from allrice_deliverable_versions
      where series_id=m.series_id and organization_id=${organizationId} and workspace_id=${workspaceId}
        and owner_id=${ownerId} and session_id=${threadId}
      order by version desc limit 1
    ) v`;
  const heads = new Map(rows.map((row) => [row.prefix, row]));
  if (revision && typeof prefix === 'string') {
    const target = heads.get(prefix);
    if (
      (target && target.series_id !== revision.seriesId) ||
      heads.get(revision.manifestPrefix)?.series_id === revision.seriesId
    )
      invalid();
  }
  return heads;
}

export const CreateScienceRevisionDraftInputSchema = z
  .object({
    workspaceId: UuidSchema.transform((v) => v.toLowerCase()),
    annotationIds: z
      .array(UuidSchema.transform((v) => v.toLowerCase()))
      .min(1)
      .max(20),
    extraNote: z.string().trim().max(1000).optional(),
  })
  .strict();

const declaration = z.object({
  seriesId: UuidSchema.toLowerCase(),
  parentVersionId: UuidSchema.toLowerCase(),
  replacesFeedbackIds:
    CreateScienceRevisionDraftInputSchema.shape.annotationIds,
});

export const ScienceRevisionSchema = declaration
  .extend({
    manifestObjectId: UuidSchema,
    manifestChecksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

function invalid(): never {
  throw new ScienceReviewBoardError('invalid_annotation_state');
}

// The manifest is untrusted data in this exact capture, never a path to reopen.
// With no public primary-file selector only one sibling is unambiguous.
export function capturedScienceRevision(
  files: readonly CapturedDEntryDeliveryFile[],
  isVisual: (file: CapturedDEntryDeliveryFile) => boolean = (file) =>
    isScienceRaster(file.format, file.object.mediaType) &&
    boundedRaster(file.bytes, file.object.mediaType, 'science'),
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
      posix.basename(target.path).toLowerCase() === 'manifest.json' ||
      !isVisual(target)
    )
      invalid();
    return {
      target,
      manifest,
      provenance: {
        ...parsed.data,
        manifestObjectId: manifest.object.id,
        manifestChecksum: manifest.object.checksum,
      },
    };
  }
}

type RevisionScope = Owner & {
  prompt: Pick<
    DEntryNativeRunCandidate['prompt'],
    'threadId' | 'employeeInstanceId'
  >;
  attempt: Pick<DEntryNativeRunCandidate['attempt'], 'sessionId'>;
};

// Under the workspace quota mutex. Check before storing bytes, then recheck
// in the publication transaction. Only the latter locks the immutable parent
// and submitted feedback, in the board's version -> feedback (PK) order.
export async function scienceRevisionParent(
  tx: TransactionSql,
  candidate: RevisionScope,
  revision: z.infer<typeof declaration>,
  publish: boolean,
) {
  const { organizationId, workspaceId, ownerId, prompt, attempt } = candidate;
  const { seriesId, parentVersionId, replacesFeedbackIds } = revision;
  const rows = await tx<{ id: string; series_id: string; version: number }[]>`
    select d.id, d.series_id, (
      select max(v.version) from allrice_deliverable_versions v
      where v.series_id=d.series_id
    ) as version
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
      and ${scienceVisualCondition(tx)}
      and not exists (
        select 1
        from allrice_deliverable_versions d
        join allrice_storage_objects o on o.id=d.object_id
          and o.state='ready' and o.deleted_at is null
          and (o.retention_until is null or o.retention_until>clock_timestamp())
        left join allrice_workbench_artifacts a on a.version_id=d.id
        left join allrice_science_delivery_receipts r on r.deliverable_version_id=d.id
          and r.organization_id=d.organization_id and r.workspace_id=d.workspace_id
          and r.owner_id=d.owner_id and r.thread_id=d.session_id and r.candidate_digest=o.checksum
        where d.series_id=${seriesId}
          and d.organization_id=${organizationId} and d.workspace_id=${workspaceId}
          and d.owner_id=${ownerId} and d.session_id=${prompt.threadId}
          and d.version > (
            select v.version from allrice_deliverable_versions v where v.id=${parentVersionId}
          )
          and ${scienceVisualCondition(tx)}
      )
      and f.id=any(${replacesFeedbackIds}::uuid[])
    order by f.id
    ${publish ? tx`for share of d nowait for update of f nowait` : tx``}`;
  if (rows.length !== replacesFeedbackIds.length || !rows[0]) invalid();
  return rows[0];
}

export async function addressScienceRevision(
  tx: TransactionSql,
  scope: Owner,
  revision: z.infer<typeof declaration>,
  resultVersionId: string,
) {
  const { seriesId, parentVersionId, replacesFeedbackIds } = revision;
  const recorded = await tx`
    with addressed as (
      update allrice_artifact_feedback
      set state='addressed', result_artifact_id=${resultVersionId},
          resolution='修订产物已通过交付清单关联此批注。', updated_at=clock_timestamp()
      where id=any(${replacesFeedbackIds}::uuid[]) and artifact_id=${parentVersionId}
        and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and actor_id=${scope.ownerId} and state='submitted'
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
