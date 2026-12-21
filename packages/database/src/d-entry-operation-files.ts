import {
  decodeEmployeeFileMention,
  dEntryDelegatedFileProofId,
  dEntryDelegatedFileRequestId,
  DEntryTeamReturnAuthorizationSchema,
  StorageObjectSchema,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
  UuidSchema,
} from '@allrice/contracts';
import type { Fragment, Sql, TransactionSql } from 'postgres';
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
  readDEntryDelegatedArtifacts,
  readDEntryDelegatedArtifactBatch,
} from './team-task/delegated-artifacts.ts';
import { DataAccessError } from './data.ts';
import { getDatabase, withDatabaseShortRead } from './core/client.ts';
import {
  currentDEntryDelegationEvidence,
  lockDEntryTeamEmployees,
  readDEntryActiveDelegationSessions,
} from './d-entry-delegation.ts';
import { readDEntryTeamEpochs } from './team-task-plugin.ts';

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

const returnFileSource = {
  source: 'dsh-native-tool-operation-v1',
  kind: 'return-document',
} as const;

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

const fileProofRootSchema = z.strictObject({
  organizationId: UuidSchema,
  personId: UuidSchema,
  vmId: UuidSchema,
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  threadId: UuidSchema,
  nativeSessionId: z.string().min(1),
  parentNativeSessionId: z.null(),
});
type FileProofRoot = z.infer<typeof fileProofRootSchema>;
const derivedFileSource = 'dsh-delegated-artifact-export-v1';
export const delegatedExportRequestSuffix = ':delegated-sources';

export function dEntryDerivedExportObject(
  tx: Sql | TransactionSql,
  objectId: Fragment,
) {
  return tx`exists (
    select from allrice_deliverable_versions dv
    join allrice_workbench_artifacts a on a.version_id=dv.id
      and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id
      and a.owner_id=dv.owner_id
    where dv.object_id=${objectId}
      and a.request_id like ${'d-entry-data:%' + delegatedExportRequestSuffix}
  )`;
}
const derivedFileLineage = z
  .array(
    z.strictObject({
      root: fileProofRootSchema,
      returnFileProofIds: z.array(UuidSchema).min(1),
    }),
  )
  .min(1);
type DerivedFileLineage = z.infer<typeof derivedFileLineage>;

type DerivedFileScope = {
  organizationId: string;
  personId: string;
  workspaceId?: string | null;
};

type ReturnFileProof = {
  id: string;
  referenceId: string | null;
  deadline: number;
  derived: boolean;
};
type FileProofRequest = {
  root: FileProofRoot | DEntryEmployeeSessionBinding;
  ids: readonly string[];
};

function proofInputs(requests: readonly FileProofRequest[]) {
  return requests.map(({ root, ids }, index) => ({
    index,
    vm: root.vmId,
    workspace: root.workspaceId,
    employee: root.employeeInstanceId,
    thread: root.threadId,
    native_session: root.nativeSessionId,
    ids: [...ids],
  }));
}

/** The queued delegation is the receipt from the sender to the new root.
 * Follow only its admitted file IDs, using the issuing root as their scope. */
async function readForwardedReturnFileProofs(
  tx: TransactionSql,
  account: FileProofRequest['root'],
  requests: readonly FileProofRequest[],
  result: Map<string, Map<string, ReturnFileProof>>,
  lock: boolean,
) {
  const inputs = proofInputs(requests).map((input) => ({
    ...input,
    ids: input.ids.map(dEntryDelegatedFileRequestId),
  }));
  const readRows = (pin: boolean) => tx<
    {
      requestId: string;
      recipientIndex: number;
      root: FileProofRoot;
      authorization: unknown;
      ids: unknown;
      expiresAt: Date;
    }[]
  >`
    with receiving as materialized (
      select * from jsonb_to_recordset(${tx.json(inputs)}::jsonb) as r(
        index int,vm uuid,workspace uuid,employee uuid,thread uuid,native_session text,ids text[])
    )
    select r.index as "recipientIndex",q.request_id as "requestId", q.input->'returnFileProofIds' as ids,
      q.input->'teamReturnAuthorization' as authorization, login.expires_at as "expiresAt",
      jsonb_build_object('organizationId',lead.organization_id,'personId',lead.person_id,
        'vmId',lead.vm_id,'workspaceId',lead.workspace_id,'employeeInstanceId',lead.employee_instance_id,
        'threadId',lead.thread_id,'nativeSessionId',lead.native_session_id,'parentNativeSessionId',null) as root
    from receiving r join allrice_d_entry_task_queue q on q.vm_id=r.vm
      and q.workspace_id=r.workspace and q.employee_instance_id=r.employee
      and q.thread_id=r.thread and q.native_session_id=r.native_session and q.request_id=any(r.ids)
    join allrice_d_entry_task_queue lead on lead.id=case
        when pg_input_is_valid(q.input->'delegation'->>'runId','uuid')
        then (q.input->'delegation'->>'runId')::uuid end
      and lead.organization_id=q.organization_id and lead.person_id=q.person_id and lead.vm_id=q.vm_id
      and lead.native_session_id=q.input->'delegation'->>'nativeSessionId' and lead.source='prompt'
      and lead.login_session_id=q.login_session_id and lead.native_message_id is not null
      and lead.position<q.position and lead.state<>'cancelled'
    join allrice_sessions login on login.id=q.login_session_id and login.user_id=q.person_id
      and login.revoked_at is null and login.expires_at>clock_timestamp()
    join allrice_d_entry_employee_sessions issuer on issuer.native_session_id=lead.native_session_id
      and issuer.organization_id=lead.organization_id and issuer.person_id=lead.person_id
      and issuer.vm_id=lead.vm_id and issuer.workspace_id=lead.workspace_id
      and issuer.employee_instance_id=lead.employee_instance_id and issuer.thread_id=lead.thread_id
      and issuer.parent_native_session_id is null
    join allrice_chat_sessions thread on thread.id=issuer.thread_id and thread.archived_at is null
    where q.person_id=${account.personId} and q.organization_id=${account.organizationId}
      and q.source='delegation' and q.input->>'teamReturnToLead' is distinct from 'true'
      and q.input ? 'returnFileProofIds' and q.input ? 'teamReturnAuthorization'
      and ((q.native_receipt_id is not null and q.native_message_id is not null
        and q.state in ('running','succeeded','failed'))
        ${lock ? tx`` : tx`or (q.state='dispatching' and q.native_attempt_id is not null)`})
      and ${currentDEntryDelegationEvidence(tx, account)}
    order by q.id ${pin ? tx`for share of login,lead,q,issuer,thread nowait` : tx``}`;
  const discovered = await readRows(false);
  if (!discovered.length) return;
  const receivers = requests.map(({ root }) => root);
  const senders = discovered.map(({ root }) => root);
  const participants = receivers.concat(senders);
  const pinned = lock
    ? await lockDEntryTeamEmployees(
        tx,
        account,
        participants.map(({ employeeInstanceId }) => employeeInstanceId),
        AbortSignal.timeout(1_500),
        true,
      )
    : undefined;
  const epochs = await readDEntryTeamEpochs(tx, account, lock);
  const rows = lock ? await readRows(true) : discovered;
  const { allowedIds } = await readDEntryActiveDelegationSessions(
    tx,
    account,
    participants.map(({ nativeSessionId }) => nativeSessionId),
    undefined,
    [...new Set(participants.map(({ vmId }) => vmId))],
  );
  const active = new Set(allowedIds);
  const isActive = (root: FileProofRequest['root']) =>
    active.has(root.nativeSessionId) &&
    (!pinned ||
      pinned.get(root.employeeInstanceId)?.workspaceId === root.workspaceId);
  const sources = new Map<string, { root: FileProofRoot; ids: Set<string> }>();
  const candidates = rows.flatMap((row) => {
    const receiver = receivers[row.recipientIndex]!;
    const grant = DEntryTeamReturnAuthorizationSchema.safeParse(
      row.authorization,
    );
    const ids = z.array(UuidSchema).min(1).safeParse(row.ids);
    const id = dEntryDelegatedFileProofId(row.requestId);
    if (
      !id ||
      !ids.success ||
      !grant.success ||
      !isActive(receiver) ||
      !isActive(row.root) ||
      (grant.data.kind === 'built-in'
        ? epochs.epoch(row.root)
        : epochs.legacy(row.root)) !== grant.data.grantEpoch
    )
      return [];
    const group = sources.get(row.root.nativeSessionId) ?? {
      root: row.root,
      ids: new Set<string>(),
    };
    for (const proof of ids.data) group.ids.add(proof);
    sources.set(row.root.nativeSessionId, group);
    return [
      { id, ids: ids.data, root: row.root, receiver, expiresAt: row.expiresAt },
    ];
  });
  const proofs = await readDEntryReturnFileProofBatch(
    tx,
    [...sources.values()].map(({ root, ids }) => ({ root, ids: [...ids] })),
    lock,
  );
  for (const candidate of candidates) {
    const checked = proofs.get(candidate.root.nativeSessionId);
    const deadline = Math.min(
      candidate.expiresAt.getTime(),
      ...candidate.ids.map((id) => checked?.get(id)?.deadline ?? -Infinity),
    );
    if (Date.now() < deadline)
      result.get(candidate.receiver.nativeSessionId)!.set(candidate.id, {
        id: candidate.id,
        referenceId: null,
        deadline,
        derived: true,
      });
  }
}

/** Check the exact backing relation and immutable object in one batch.
 * Team and skill lineage are checked independently by their existing fences. */
export async function readDEntryReturnFileProofValidity(
  tx: TransactionSql,
  session: FileProofRoot | DEntryEmployeeSessionBinding,
  ids: readonly string[],
  lock = false,
): Promise<ReturnFileProof[]> {
  return [
    ...((
      await readDEntryReturnFileProofBatch(tx, [{ root: session, ids }], lock)
    )
      .get(session.nativeSessionId)
      ?.values() ?? []),
  ];
}

/** One proof lookup per frontier. Width is carried by paired root and proof
 * inputs, so files from sibling conversations use the same PG snapshot. */
export async function readDEntryReturnFileProofBatch(
  tx: TransactionSql,
  requested: readonly FileProofRequest[],
  lock: boolean,
): Promise<Map<string, Map<string, ReturnFileProof>>> {
  const requests = requested.filter(
    ({ root, ids }) => ids.length && root.parentNativeSessionId === null,
  );
  const account = requests[0]?.root;
  const result = new Map<string, Map<string, ReturnFileProof>>();
  if (!account) return result;
  if (
    requests.some(
      ({ root }) =>
        root.organizationId !== account.organizationId ||
        root.personId !== account.personId,
    )
  )
    throw new DataAccessError('authorization_denied');
  const rows = await tx<
    {
      id: string;
      rootIndex: number;
      referenceId: string | null;
      delegated: unknown;
      retentionUntil: Date | null;
      derivedObjectId: string | null;
    }[]
  >`
    with requested as materialized (
      select * from jsonb_to_recordset(${tx.json(proofInputs(requests))}::jsonb) as r(
        index int,workspace uuid,thread uuid,native_session text,ids uuid[])
    ), proofs as materialized (
      select event.id,event.organization_id,event.workspace_id,event.payload,r.index
      from requested r join allrice_run_events event on event.id=any(r.ids) and event.workspace_id=r.workspace
      where event.organization_id=${account.organizationId}
        and event.event_type='harness.native'
        and event.payload->>'threadId'=r.thread::text and event.payload->>'nativeSessionId'=r.native_session
        and event.payload @> ${tx.json({
          ...returnFileSource,
          ownerId: account.personId,
        })}
    ), same_workspace as (
    select event.id,event.index,o.retention_until,
      case when ${dEntryDerivedExportObject(tx, tx`o.id`)} then o.id else null end as derived_object_id
    from proofs event
    join allrice_storage_objects o on o.id=(event.payload->>'objectId')::uuid
      and o.organization_id=event.organization_id and o.workspace_id=event.workspace_id
      and o.owner_id=${account.personId} and o.checksum=event.payload->>'checksum'
      and o.state='ready' and o.deleted_at is null and o.immutable
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    join allrice_chat_sessions s on s.id=(event.payload->>'fileThreadId')::uuid
      and s.organization_id=o.organization_id and s.workspace_id=o.workspace_id
      and s.owner_id=o.owner_id and s.archived_at is null and s.execution_generation='4.0'
    where event.payload->>'referenceId' is null
      and (event.payload->>'sourceWorkspaceId' is null
        or event.payload->>'sourceWorkspaceId'=event.workspace_id::text)
      and (
        (event.payload->>'artifactRunId' is null and o.category='uploads' and exists (
          select 1 from allrice_file_references f where f.object_id=o.id and f.session_id=s.id
            and f.organization_id=o.organization_id and f.workspace_id=o.workspace_id and f.owner_id=o.owner_id
          ${lock ? tx`for share of f` : tx``}))
        or exists (
          select 1 from allrice_deliverable_versions v
          where v.object_id=o.id and v.session_id=s.id and v.owner_id=o.owner_id
            and v.organization_id=o.organization_id and v.workspace_id=o.workspace_id
            and v.platform_test_run_id is null
            and (event.payload->>'versionId' is null or v.id::text=event.payload->>'versionId')
            and (event.payload->>'artifactRunId' is null or exists (
              select 1 from allrice_workbench_artifacts a where a.version_id=v.id
                and a.run_id=(event.payload->>'artifactRunId')::uuid
                and a.organization_id=o.organization_id and a.workspace_id=o.workspace_id and a.owner_id=o.owner_id
              ${lock ? tx`for share of a` : tx``}))
          ${lock ? tx`for share of v` : tx``})
      )
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
    order by o.id,event.id ${lock ? tx`for share of o,s` : tx``}
    )
    select id,index as "rootIndex",null::text as "referenceId",null::jsonb as delegated,
      retention_until as "retentionUntil",derived_object_id as "derivedObjectId" from same_workspace
    union all
    select id,index,payload->>'referenceId',payload->'delegated',null::timestamptz,null::uuid from proofs
    where pg_input_is_valid(payload->>'referenceId','uuid')`;
  const refs = new Map<number, Set<string>>();
  for (const { referenceId, rootIndex } of rows) {
    if (!referenceId) continue;
    const ids = refs.get(rootIndex) ?? new Set<string>();
    ids.add(referenceId);
    refs.set(rootIndex, ids);
  }
  const current = await readDEntryDelegatedArtifactBatch(
    tx,
    [...refs].map(([index, ids]) => ({
      recipient: requests[index]!.root,
      referenceIds: [...ids],
    })),
    lock,
  );
  const byId = new Map(current.map((item) => [item.reference.id, item]));
  const inherited = await readDEntryDerivedFileAuthorities(
    tx,
    { organizationId: account.organizationId, personId: account.personId },
    rows.flatMap(({ derivedObjectId }) =>
      derivedObjectId ? [derivedObjectId] : [],
    ),
    lock,
  );
  for (const { root } of requests) result.set(root.nativeSessionId, new Map());
  for (const {
    id,
    rootIndex,
    referenceId,
    delegated,
    retentionUntil,
    derivedObjectId,
  } of rows) {
    const proofs = result.get(requests[rootIndex]!.root.nativeSessionId)!;
    if (referenceId === null) {
      const upstream = derivedObjectId
        ? inherited.allowed.get(derivedObjectId)
        : undefined;
      if (derivedObjectId && !upstream) continue;
      proofs.set(id, {
        id,
        referenceId,
        deadline: Math.min(
          upstream?.deadline ?? Infinity,
          retentionUntil?.getTime() ?? Infinity,
        ),
        derived: Boolean(upstream),
      });
      continue;
    }
    const source = byId.get(referenceId);
    if (!source || !isDeepStrictEqual(delegated, source.evidence)) continue;
    proofs.set(id, {
      id,
      referenceId,
      deadline: source.deadline,
      derived: true,
    });
  }
  const forwarded = requests.flatMap(({ root, ids }) => {
    const forwardedIds = ids.filter((id) => id[14] === '8');
    return forwardedIds.length ? [{ root, ids: forwardedIds }] : [];
  });
  if (forwarded.length)
    await readForwardedReturnFileProofs(tx, account, forwarded, result, lock);
  return result;
}

export async function pinDEntryReturnFileProofValidity(
  tx: TransactionSql,
  root: FileProofRoot | DEntryEmployeeSessionBinding,
  proofIds: readonly string[],
  refuse: () => never,
  lock = true,
) {
  const ids = [...new Set(proofIds)];
  const proofs = await readDEntryReturnFileProofValidity(tx, root, ids, lock);
  if (proofs.length !== ids.length) return refuse();
  const deadline = Math.min(...proofs.map((proof) => proof.deadline));
  const assertCurrent = () => {
    if (Date.now() >= deadline) return refuse();
  };
  assertCurrent();
  return { proofs, assertCurrent };
}

export async function readDEntryReturnFileProofs(
  tx: TransactionSql,
  session: DEntryEmployeeSessionBinding,
  ids: readonly string[],
  lock = false,
) {
  const proofs = await readDEntryReturnFileProofValidity(
    tx,
    session,
    ids,
    lock,
  );
  const now = Date.now();
  return proofs.filter(({ deadline }) => now < deadline).map(({ id }) => id);
}

/** Flatten a revision's inherited sources so later reads have one immutable
 * lineage record. The source proofs still point to their original roots. */
export function mergeDEntryDerivedFileLineage(
  parent: DerivedFileLineage | undefined,
  session: DEntryEmployeeSessionBinding,
  ids: readonly string[] | undefined,
): DerivedFileLineage {
  const groups = new Map<string, DerivedFileLineage[number]>();
  for (const source of parent ?? []) {
    groups.set(source.root.nativeSessionId, source);
  }
  if (ids?.length) {
    const {
      organizationId,
      personId,
      vmId,
      workspaceId,
      employeeInstanceId,
      threadId,
      nativeSessionId,
      parentNativeSessionId,
    } = session;
    const root = fileProofRootSchema.parse({
      organizationId,
      personId,
      vmId,
      workspaceId,
      employeeInstanceId,
      threadId,
      nativeSessionId,
      parentNativeSessionId,
    });
    const inherited = groups.get(nativeSessionId);
    if (inherited && !isDeepStrictEqual(inherited.root, root))
      throw new DataAccessError('authorization_denied');
    groups.set(nativeSessionId, {
      root,
      returnFileProofIds: [
        ...new Set([...(inherited?.returnFileProofIds ?? []), ...ids]),
      ].sort(),
    });
  }
  return [...groups.values()];
}

/** Called while holding the publishing Run lock, in the transaction that
 * registers the private version and its immutable storage object. */
export async function recordDEntryDerivedFileLineage(
  tx: TransactionSql,
  runId: string,
  recipient: DEntryEmployeeSessionBinding,
  output: { versionId: string; objectId: string; checksum: string },
  sources: DerivedFileLineage,
) {
  if (!sources.length) return;
  await tx`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
    select ${recipient.organizationId},${recipient.workspaceId},${runId},
      coalesce(max(sequence)+1,0),'harness.native',${tx.json({
        source: derivedFileSource,
        ownerId: recipient.personId,
        threadId: recipient.threadId,
        ...output,
        sources,
      })}
    from allrice_run_events where run_id=${runId}`;
}

type DerivedFileAuthority = {
  sources: DerivedFileLineage;
  deadline: number;
  assertCurrent(): void;
};

export async function readDEntryDerivedFileAuthorities(
  tx: TransactionSql,
  scope: DerivedFileScope,
  objectIds: readonly string[],
  lock = false,
) {
  const allowed = new Map<string, DerivedFileAuthority>();
  const denied = new Set<string>();
  if (!objectIds.length) return { allowed, denied };
  const rows = await tx<
    {
      objectId: string;
      matches: boolean;
      retentionUntil: Date | null;
      sources: unknown;
    }[]
  >`
    select o.id as "objectId",o.retention_until as "retentionUntil",
      (event.id is not null and jsonb_typeof(event.payload->'sources')='array'
        and o.owner_id=${scope.personId} and o.immutable and o.state='ready' and o.deleted_at is null
        and event.payload->>'ownerId'=o.owner_id::text
        and event.payload->>'checksum'=o.checksum
        and event.payload->>'threadId'=v.session_id::text
        and event.payload->>'versionId'=v.id::text) as matches,
      event.payload->'sources' as sources
    from allrice_storage_objects o
    join allrice_deliverable_versions v on v.object_id=o.id
      and v.organization_id=o.organization_id and v.workspace_id=o.workspace_id
      and v.owner_id=o.owner_id
    join allrice_workbench_artifacts a on a.version_id=v.id
      and a.organization_id=v.organization_id and a.workspace_id=v.workspace_id
      and a.owner_id=v.owner_id
    left join allrice_run_events event on event.run_id=a.run_id
      and event.organization_id=a.organization_id and event.workspace_id=a.workspace_id
      and event.event_type='harness.native' and event.payload->>'source'=${derivedFileSource}
      and event.payload->>'objectId'=o.id::text
    where o.id=any(${[...new Set(objectIds)]}::uuid[]) and o.organization_id=${scope.organizationId}
      and (${scope.workspaceId ?? null}::uuid is null or o.workspace_id=${scope.workspaceId ?? null})
      and a.request_id like ${'d-entry-data:%' + delegatedExportRequestSuffix}
    order by o.id,v.id,event.id`;
  const groups = new Map<
    string,
    { root: FileProofRoot; proofIds: Set<string> }
  >();
  const outputs = new Map<
    string,
    { sources: DerivedFileLineage; retentionDeadline: number }
  >();
  for (const row of rows) {
    const parsed = derivedFileLineage.safeParse(row.sources);
    if (!row.matches || !parsed.success || outputs.has(row.objectId)) {
      denied.add(row.objectId);
      continue;
    }
    const sources = parsed.data;
    outputs.set(row.objectId, {
      sources,
      retentionDeadline: row.retentionUntil?.getTime() ?? Infinity,
    });
    for (const { root, returnFileProofIds } of sources) {
      if (
        root.personId !== scope.personId ||
        root.organizationId !== scope.organizationId
      ) {
        denied.add(row.objectId);
        break;
      }
      const group = groups.get(root.nativeSessionId);
      if (group) {
        if (!isDeepStrictEqual(group.root, root)) {
          denied.add(row.objectId);
          break;
        }
        for (const id of returnFileProofIds) group.proofIds.add(id);
      } else
        groups.set(root.nativeSessionId, {
          root,
          proofIds: new Set(returnFileProofIds),
        });
    }
  }
  const active = await readDEntryReturnFileProofBatch(
    tx,
    [...groups.values()].map(({ root, proofIds }) => ({
      root,
      ids: [...proofIds],
    })),
    lock,
  );
  const now = Date.now();
  for (const [objectId, { sources, retentionDeadline }] of outputs) {
    if (denied.has(objectId)) continue;
    const deadline = Math.min(
      retentionDeadline,
      ...sources.flatMap(({ root, returnFileProofIds }) =>
        returnFileProofIds.map(
          (id) =>
            active.get(root.nativeSessionId)?.get(id)?.deadline ?? -Infinity,
        ),
      ),
    );
    if (now >= deadline) denied.add(objectId);
    else
      allowed.set(objectId, {
        sources,
        deadline,
        assertCurrent() {
          if (Date.now() >= deadline) throw new DataAccessError('not_found');
        },
      });
  }
  return { allowed, denied };
}

export async function lockDEntryDerivedFiles(
  tx: TransactionSql,
  scope: DerivedFileScope,
  objectIds: readonly string[],
  lock = true,
  refuse: () => never = () => {
    throw new DataAccessError('not_found');
  },
) {
  const { allowed, denied } = await readDEntryDerivedFileAuthorities(
    tx,
    scope,
    objectIds,
    lock,
  );
  if (denied.size) return refuse();
  return allowed;
}

/** Ordinary download retains its existing file authorization. Protected
 * Office exports also require their original sources at each delivery edge. */
export async function authorizeDEntryDerivedDownload(
  context: RequestContext,
  objectId: string,
  signal: AbortSignal,
) {
  const check = await withDatabaseShortRead(
    signal,
    async (tx) =>
      (
        await lockDEntryDerivedFiles(
          tx,
          {
            organizationId: context.organizationId,
            workspaceId: context.workspaceId,
            personId: context.actor.id,
          },
          [objectId],
          false,
        )
      ).get(objectId),
    getDatabase(),
    { repeatableRead: true },
  );
  if (check && Date.now() >= check.deadline)
    throw new DataAccessError('not_found');
  return Boolean(check);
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
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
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
