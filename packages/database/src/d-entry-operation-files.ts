import {
  decodeEmployeeFileMention,
  StorageObjectSchema,
  UuidSchema,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { vocationalInputSource } from './d-entry-vocational-input.ts';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';
import { z } from 'zod';

const queuedContent = z.object({
  request: z.object({
    content: z.array(
      z.object({ type: z.string(), text: z.string().optional() }),
    ),
  }),
});

export async function readDEntryRunInputFile(
  tx: TransactionSql,
  runId: string,
  claim: Pick<
    DEntryToolOperationClaim,
    'session' | 'taskId' | 'taskClaimId' | 'teamReturn'
  >,
  input: { objectId: string; checksum?: string },
) {
  const { session, taskId, taskClaimId, teamReturn } = claim;
  const originalTaskId = teamReturn?.issuer.runId ?? taskId;
  const inputRunId = teamReturn?.issuer.runId ?? runId;
  // A disclosed member's published delivery is useable in the return only
  // within this workspace. The Team authority has pinned these roots.
  if (teamReturn?.memberIds.length) {
    const [member] = await tx<{ thread_id: string }[]>`
      select q.thread_id from allrice_d_entry_task_queue q
      join allrice_workbench_artifacts a on a.run_id=q.id
        and a.organization_id=q.organization_id and a.workspace_id=q.workspace_id and a.owner_id=q.person_id
      join allrice_deliverable_versions v on v.id=a.version_id and v.session_id=q.thread_id
        and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
      where q.id=any(${teamReturn.memberIds}::uuid[]) and q.source='delegation'
        and q.input->'delegation'->>'runId'=${teamReturn.issuer.runId}
        and q.input->'delegation'->>'nativeSessionId'=${session.nativeSessionId}
        and q.input->'teamReturnAuthorization'=${tx.json(teamReturn.authorization)}
        and q.person_id=${session.personId} and q.organization_id=${session.organizationId}
        and q.workspace_id=${session.workspaceId} and q.vm_id=${session.vmId}
        and v.object_id=${input.objectId} and v.platform_test_run_id is null
      order by q.id limit 1 for share of q,a,v`;
    if (member)
      return readDEntryOperationInputFile(
        tx,
        { ...session, threadId: member.thread_id },
        input,
      );
  }
  const object = await readDEntryOperationInputFile(tx, session, input);
  const [output] =
    await tx`select a.version_id from allrice_workbench_artifacts a
    join allrice_deliverable_versions v on v.id=a.version_id and v.session_id=${session.threadId}
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
    where a.run_id=any(${[runId, inputRunId]}::uuid[]) and a.organization_id=${session.organizationId}
      and a.workspace_id=${session.workspaceId} and a.owner_id=${session.personId}
      and v.object_id=${object.id} for share of a,v`;
  if (output) return object;
  const [task] = await tx<
    { input: unknown; native_message_id: string | null }[]
  >`select input,native_message_id from allrice_d_entry_task_queue
    where id=${originalTaskId}
      ${teamReturn ? tx`and state in ('succeeded','failed')` : tx`and claim_id=${taskClaimId}`}
      and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
      and person_id=${session.personId} and employee_instance_id=${session.employeeInstanceId}
      and thread_id=${session.threadId} and native_session_id=${session.nativeSessionId}
      and source='prompt' and native_receipt_id is not null for share`;
  if (task?.native_message_id) {
    const [adoptedUpload] = await tx`select id from allrice_run_events
      where run_id=${inputRunId} and organization_id=${session.organizationId}
        and workspace_id=${session.workspaceId} and event_type='harness.native'
        and payload @> ${tx.json({
          source: vocationalInputSource,
          taskId: originalTaskId,
          messageId: task.native_message_id,
          nativeSessionId: session.nativeSessionId,
          employeeInstanceId: session.employeeInstanceId,
          threadId: session.threadId,
          objectId: object.id,
          checksum: object.checksum,
        })}`;
    if (adoptedUpload) return object;
  }
  const content = queuedContent.safeParse(task?.input);
  const selected =
    content.success &&
    content.data.request.content.some(
      ({ type, text }) =>
        type === 'text' &&
        text?.split('\n').some((line) => {
          const mention = decodeEmployeeFileMention(line.trim());
          return (
            mention?.threadId === session.threadId &&
            mention.pin.kind === 'deliverable' &&
            mention.pin.objectId === object.id &&
            mention.pin.checksum === object.checksum
          );
        }),
    );
  if (!selected) throw new RuntimePolicyError('cloud_input_not_authorized');
  return object;
}

/** Cloud input objects must belong to the admitted thread. A private object
 * from another employee is not authorized by possession of its ID or digest. */
export async function readDEntryOperationInputFile(
  tx: TransactionSql,
  scope: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    threadId: string;
  },
  input: { objectId: string; checksum?: string },
) {
  const [row] = await tx<
    {
      id: string;
      object_key: string;
      media_type: string;
      size_bytes: string;
      checksum: string;
      retention_until: Date | null;
      immutable: boolean;
    }[]
  >`
    select o.id,o.object_key,o.media_type,o.size_bytes,o.checksum,o.retention_until,o.immutable
    from allrice_storage_objects o
    join allrice_chat_sessions s on s.id=${scope.threadId}
      and s.organization_id=o.organization_id and s.workspace_id=o.workspace_id
      and s.owner_id=o.owner_id and s.archived_at is null and s.execution_generation='4.0'
    where o.id=${UuidSchema.parse(input.objectId)} and o.organization_id=${scope.organizationId}
      and o.workspace_id=${scope.workspaceId} and o.owner_id=${scope.personId}
      and o.state='ready' and o.deleted_at is null and o.immutable
      and (${input.checksum ?? null}::text is null or o.checksum=${input.checksum ?? null})
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and (
        (o.category='uploads' and exists (
          select 1 from allrice_file_references ref where ref.object_id=o.id
            and ref.session_id=s.id and ref.owner_id=o.owner_id
            and ref.organization_id=o.organization_id and ref.workspace_id=o.workspace_id for share
        ))
        or exists (
          select 1 from allrice_deliverable_versions v
          where v.object_id=o.id and v.session_id=s.id and v.owner_id=o.owner_id
            and v.organization_id=o.organization_id and v.workspace_id=o.workspace_id
            and v.platform_test_run_id is null for share
        )
      )
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
    for share of o,s`;
  if (!row) throw new RuntimePolicyError('cloud_input_not_authorized');
  return StorageObjectSchema.parse({
    id: row.id,
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    ownerId: scope.personId,
    key: row.object_key,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    checksum: row.checksum,
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: null,
    immutable: row.immutable,
  });
}
