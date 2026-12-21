import {
  decodeEmployeeFileMention,
  StorageObjectSchema,
  type DEntryEmployeeSessionBinding,
  type ModelSourceHistoryProof,
  type RequestContext,
  UuidSchema,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { vocationalInputSource } from './d-entry-vocational-input.ts';
import {
  withDEntryDataAction,
  type DEntryDataAction,
} from './d-entry-data-action.ts';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  lockDEntryDerivedFiles,
  readDEntryDelegatedArtifacts,
} from './d-entry-file-lineage.ts';
import { readDEntryMaterialHistory } from './d-entry-material-history.ts';
import {
  dEntryDerivedExportObject,
  privateStorageObjectPredicate,
  returnFileSource,
} from './d-entry-file-protection.ts';
import { DataAccessError } from './data-access-error.ts';

export {
  lockDEntryDerivedFiles,
  mergeDEntryDerivedFileLineage,
  pinDEntryReturnFileProofValidity,
  readDEntryDerivedFileAuthorities,
  readDEntryReturnFileProofBatch,
  readDEntryReturnFileProofs,
  readDEntryReturnFileProofValidity,
  recordDEntryDerivedFileLineage,
} from './d-entry-file-lineage.ts';

const queuedContent = z.object({
  request: z.object({
    content: z.array(
      z.object({ type: z.string(), text: z.string().optional() }),
    ),
  }),
});

export async function readDEntryRunInputFile(
  ...args: Parameters<typeof readRunInputSource>
) {
  return (await readRunInputSource(...args)).object;
}

async function readRunInputSource(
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
    const [member] = await tx<
      { thread_id: string; run_id: string; version_id: string }[]
    >`
      select q.thread_id,q.id as run_id,v.id as version_id from allrice_d_entry_task_queue q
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
      return {
        object: await readDEntryOperationInputFile(
          tx,
          { ...session, threadId: member.thread_id },
          input,
        ),
        threadId: member.thread_id,
        artifactRunId: member.run_id,
        versionId: member.version_id,
      };
  }
  const object = await readDEntryOperationInputFile(tx, session, input);
  const [output] = await tx<
    { run_id: string; version_id: string }[]
  >`select a.run_id,v.id as version_id from allrice_workbench_artifacts a
    join allrice_deliverable_versions v on v.id=a.version_id and v.session_id=${session.threadId}
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
    where a.run_id=any(${[runId, inputRunId]}::uuid[]) and a.organization_id=${session.organizationId}
      and a.workspace_id=${session.workspaceId} and a.owner_id=${session.personId}
      and v.object_id=${object.id} for share of a,v`;
  if (output)
    return {
      object,
      threadId: session.threadId,
      artifactRunId: output.run_id,
      versionId: output.version_id,
    };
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
    if (adoptedUpload)
      return { object, threadId: session.threadId, artifactRunId: null };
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
  return { object, threadId: session.threadId, artifactRunId: null };
}

/** Only the governed Team document tool may use an address from the relay.
 * The legacy UUID parameter remains the wire slot for both input types. */
export async function readDEntryVocationalDocumentFile(
  tx: TransactionSql,
  runId: string,
  claim: Pick<
    DEntryToolOperationClaim,
    'session' | 'taskId' | 'taskClaimId' | 'teamReturn' | 'loginSessionId'
  >,
  input: { objectId: string; checksum?: string },
) {
  try {
    return {
      ...(await readRunInputSource(tx, runId, claim, input)),
      delegated: undefined,
    };
  } catch (error) {
    if (
      !(error instanceof RuntimePolicyError) ||
      error.code !== 'cloud_input_not_authorized' ||
      !claim.teamReturn ||
      claim.session.parentNativeSessionId !== null
    )
      throw error;
    const [artifact] = await readDEntryDelegatedArtifacts(
      tx,
      claim.session,
      { referenceIds: [UuidSchema.parse(input.objectId)] },
      { loginSessionId: claim.loginSessionId, lock: true },
    );
    if (!artifact) throw error;
    const { evidence, object } = artifact;
    if (
      artifact.returnTaskId !== claim.taskId ||
      evidence.issuerRunId !== claim.teamReturn.issuer.runId ||
      evidence.grantEpoch !== claim.teamReturn.authorization.grantEpoch ||
      !claim.teamReturn.memberIds.includes(evidence.memberTaskId) ||
      (input.checksum !== undefined && input.checksum !== object.checksum)
    )
      throw error;
    return {
      object,
      threadId: evidence.sourceThreadId,
      artifactRunId: evidence.artifactRunId,
      versionId: evidence.versionId,
      delegated: artifact,
    };
  }
}

/** Bind a model-quoted protected output to the exact Office witness. The
 * predecessor was already resolved against the receiving root's private files. */
export async function recordDEntryDerivedFileMentions(
  tx: TransactionSql,
  session: DEntryEmployeeSessionBinding,
  runId: string,
  witnessId: string,
  files: readonly {
    objectId: string;
    checksum: string;
    fileThreadId: string;
  }[],
) {
  if (!files.length) return [];
  const payloads = [
    ...new Map(files.map((file) => [file.objectId, file])).values(),
  ].map(({ objectId, checksum, fileThreadId }) => ({
    ...returnFileSource,
    ownerId: session.personId,
    threadId: session.threadId,
    nativeSessionId: session.nativeSessionId,
    sourceWorkspaceId: session.workspaceId,
    objectId,
    checksum,
    fileThreadId,
    witnessId,
  }));
  const existing = await tx<{ id: string; payload: unknown }[]>`
    select id,payload from allrice_run_events where run_id=${runId}
      and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
      and event_type='harness.native' and payload @> ${tx.json({
        ...returnFileSource,
        ownerId: session.personId,
        threadId: session.threadId,
        nativeSessionId: session.nativeSessionId,
        witnessId,
      })}
    order by id`;
  if (existing.length) {
    if (
      existing.length !== payloads.length ||
      payloads.some(
        (payload) =>
          !existing.some((row) => isDeepStrictEqual(row.payload, payload)),
      )
    )
      throw new DataAccessError('authorization_denied');
    return existing.map(({ id }) => id);
  }
  const rows = await tx<{ id: string }[]>`
    insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
    select ${session.organizationId},${session.workspaceId},${runId},
      existing.last_seq+source.ordinality,'harness.native',source.payload
    from jsonb_array_elements(${tx.json(payloads)}::jsonb) with ordinality as source(payload,ordinality)
    cross join (select coalesce(max(sequence),-1) as last_seq from allrice_run_events where run_id=${runId}) existing
    returning id`;
  return rows.map(({ id }) => id);
}

async function lockDEntryFileWitnessRun(
  tx: TransactionSql,
  session: DEntryEmployeeSessionBinding,
  runId: string,
  refuse: () => never,
) {
  const [writer] = await tx`select id from allrice_runs where id=${runId}
    and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
    and owner_id=${session.personId} and state='running' for no key update nowait`;
  if (!writer) refuse();
}

export async function recordDEntryOfficeResultProof(
  sql: Sql,
  input: {
    session: DEntryEmployeeSessionBinding;
    runId: string;
    witnessId: string;
    published: { versionId: string; objectId: string; checksum: string };
    signal: AbortSignal;
  },
  authorize: (tx: TransactionSql) => Promise<unknown>,
  refuse: () => never,
) {
  const { session, runId, witnessId, published, signal } = input;
  return sql.begin(async (tx) => {
    await tx`set local lock_timeout = '1500ms'`;
    await authorize(tx);
    await lockDEntryFileWitnessRun(tx, session, runId, refuse);
    const [version] = await tx<{ fileThreadId: string }[]>`
      select v.session_id as "fileThreadId" from allrice_deliverable_versions v
      join allrice_storage_objects o on o.id=v.object_id
        and o.organization_id=v.organization_id and o.workspace_id=v.workspace_id
        and o.owner_id=v.owner_id and o.immutable and o.checksum=${published.checksum}
        and o.state='ready' and o.deleted_at is null
        and (o.retention_until is null or o.retention_until>clock_timestamp())
      where v.id=${published.versionId} and o.id=${published.objectId}
        and v.organization_id=${session.organizationId} and v.workspace_id=${session.workspaceId}
        and v.owner_id=${session.personId} and v.platform_test_run_id is null
      for share of v,o nowait`;
    if (!version) return refuse();
    const lineage = (
      await lockDEntryDerivedFiles(
        tx,
        session,
        [published.objectId],
        true,
        refuse,
      )
    ).get(published.objectId);
    if (!lineage) return;
    const [proof] = await recordDEntryDerivedFileMentions(
      tx,
      session,
      runId,
      witnessId,
      [{ ...published, ...version }],
    );
    lineage.assertCurrent();
    signal.throwIfAborted();
    if (!proof) return refuse();
    return proof;
  });
}

export async function recordDEntryDelegationFileProofs(
  tx: TransactionSql,
  input: {
    context: RequestContext;
    session: DEntryEmployeeSessionBinding;
    runId: string;
    witnessId: string;
    quotes: readonly ModelSourceHistoryProof[];
  },
  refuse: () => never,
) {
  const { context, session, runId, witnessId, quotes } = input;
  await lockDEntryFileWitnessRun(tx, session, runId, refuse);
  const sources = await readDEntryMaterialHistory(
    tx,
    context,
    session.threadId,
    quotes,
    true,
  );
  if (!quotes.every(sources.allows)) return refuse();
  const ids = await recordDEntryDerivedFileMentions(
    tx,
    session,
    runId,
    witnessId,
    sources.derivedFiles,
  );
  if (!ids.length || !quotes.every(sources.allows)) return refuse();
  return ids;
}

/** Register the exact file backing a delivered result on the authorized Run.
 * The model receives an opaque history pin rather than another file authority. */
export function recordDEntryReturnFileProof(
  tx: TransactionSql,
  action: DEntryDataAction,
  input: { objectId: string; checksum?: string; delegatedReference?: true },
) {
  const { runId, claim } = action;
  if (!claim.teamReturn)
    throw new RuntimePolicyError('d_entry_tool_authority_unavailable');
  const { organizationId, workspaceId, personId, threadId, nativeSessionId } =
    claim.session;
  return withDEntryDataAction(
    tx,
    action,
    'workspace.document.read',
    async () => {
      const source = await readDEntryVocationalDocumentFile(
        tx,
        runId,
        claim,
        input,
      );
      if (Boolean(source.delegated) !== Boolean(input.delegatedReference))
        throw new RuntimePolicyError('cloud_input_not_authorized');
      const [receipt] = await tx<{ id: string }[]>`
      insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
      select ${organizationId},${workspaceId},${runId},coalesce(max(sequence)+1,0),'harness.native',
        ${tx.json({
          ...returnFileSource,
          ownerId: personId,
          threadId,
          nativeSessionId,
          objectId: source.object.id,
          checksum: source.object.checksum,
          fileThreadId: source.threadId,
          sourceWorkspaceId: source.object.workspaceId,
          artifactRunId: source.artifactRunId,
          ...('versionId' in source && { versionId: source.versionId }),
          ...(source.delegated && {
            referenceId: source.delegated.reference.id,
            delegated: source.delegated.evidence,
          }),
          witnessId: claim.witnessId,
        })}
      from allrice_run_events where run_id=${runId} returning id`;
      return receipt!.id;
    },
    true,
  );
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
      derived: boolean;
    }[]
  >`
    select o.id,o.object_key,o.media_type,o.size_bytes,o.checksum,o.retention_until,o.immutable,
      ${dEntryDerivedExportObject(tx, tx`o.id`)} as derived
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
      and ${privateStorageObjectPredicate(tx, tx`o.id`)}
    for share of o,s`;
  if (!row) throw new RuntimePolicyError('cloud_input_not_authorized');
  if (row.derived)
    await lockDEntryDerivedFiles(tx, scope, [row.id], true, () => {
      throw new RuntimePolicyError('cloud_input_not_authorized');
    });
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
