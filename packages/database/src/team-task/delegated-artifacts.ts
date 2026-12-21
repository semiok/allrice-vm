import {
  DelegatedArtifactReferenceSchema,
  StorageObjectSchema,
  type DEntryEmployeeSessionBinding,
  type DelegatedArtifactReference,
  type StorageObject,
} from '@allrice/contracts';
import type { Fragment, TransactionSql } from 'postgres';
import { DataAccessError } from '../data.ts';
import {
  delegatedExportRequestSuffix,
  readDEntryDerivedFileAuthorities,
  readDEntryReturnFileProofBatch,
} from '../d-entry-operation-files.ts';
import {
  currentDEntryDelegationEvidence,
  lockDEntryTeamEmployees,
  readDEntryActiveDelegationSessions,
} from '../d-entry-delegation.ts';
import {
  dEntryTeamReturnRequestId,
  type DEntryTeamReturn,
} from '../d-entry-team-returns.ts';
import { readDEntryTeamEpochs } from '../team-task-plugin.ts';

const source = 'dsh-delegated-artifact-v1';
type Recipient = Pick<
  DEntryEmployeeSessionBinding,
  | 'organizationId'
  | 'personId'
  | 'vmId'
  | 'workspaceId'
  | 'employeeInstanceId'
  | 'threadId'
  | 'nativeSessionId'
>;

type ArtifactEvidence = {
  source: typeof source;
  organizationId: string;
  personId: string;
  loginSessionId: string;
  grantEpoch: string;
  issuerRunId: string;
  recipientWorkspaceId: string;
  recipientThreadId: string;
  recipientNativeSessionId: string;
  memberTaskId: string;
  sourceWorkspaceId: string;
  sourceEmployeeId: string;
  sourceThreadId: string;
  sourceNativeSessionId: string;
  artifactRunId: string;
  versionId: string;
  objectId: string;
  checksum: string;
  immutable: true;
};

function evidence(tx: TransactionSql) {
  return tx`jsonb_build_object(
    'source', ${source}::text,
    'organizationId', lead.organization_id,
    'personId', lead.person_id,
    'loginSessionId', lead.login_session_id,
    'grantEpoch', q.input->'teamReturnAuthorization'->>'grantEpoch',
    'issuerRunId', lead.id,
    'recipientWorkspaceId', lead.workspace_id,
    'recipientThreadId', lead.thread_id,
    'recipientNativeSessionId', lead.native_session_id,
    'memberTaskId', q.id,
    'sourceWorkspaceId', q.workspace_id,
    'sourceEmployeeId', q.employee_instance_id,
    'sourceThreadId', q.thread_id,
    'sourceNativeSessionId', q.native_session_id,
    'artifactRunId', a.run_id,
    'versionId', v.id,
    'objectId', o.id,
    'checksum', o.checksum,
    'immutable', o.immutable
  )`;
}

function officialArtifacts(tx: TransactionSql, versionId?: Fragment) {
  const artifacts = versionId
    ? tx`lateral (
        select * from allrice_workbench_artifacts
        where version_id=${versionId} limit 1
      )`
    : tx`allrice_workbench_artifacts`;
  return tx`
    join allrice_runs completed on completed.id=q.id
      and completed.organization_id=q.organization_id
      and completed.workspace_id=q.workspace_id and completed.owner_id=q.person_id
      and completed.state='succeeded' and completed.visibility='private'
      and completed.execution_spec->>'generation'='4.0'
    join ${artifacts} a on a.run_id=completed.id
      and a.organization_id=q.organization_id and a.workspace_id=q.workspace_id
      and a.owner_id=q.person_id and a.kind in ('file','document')
      and a.provenance #>> '{scienceBundle,detachedHistory}' is distinct from 'true'
      and (
        (a.request_id like 'dsh-delivery:%' and a.provenance->>'kind'='tool_result')
        or (a.request_id like 'd-entry-data:%' and a.provenance->>'kind'='model_proposal')
      )
    join lateral (
      select * from allrice_deliverable_versions where id=a.version_id limit 1
    ) v on v.session_id=q.thread_id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
      and v.owner_id=a.owner_id and v.platform_test_run_id is null
    join lateral (
      select * from allrice_storage_objects where id=v.object_id limit 1
    ) o on o.organization_id=v.organization_id and o.workspace_id=v.workspace_id
      and o.owner_id=v.owner_id and o.state='ready' and o.deleted_at is null
      and o.visibility='private' and o.category in ('exports','artifacts')
      and o.immutable and o.checksum is not null
      and (o.retention_until is null or o.retention_until>clock_timestamp())`;
}

function latestPrivateObject(tx: TransactionSql) {
  // Seek by series and version before applying the tenant predicates.
  return tx`
    not exists (
      select from (
        select organization_id,workspace_id,owner_id from allrice_deliverable_versions
        where series_id=v.series_id and version>v.version
        offset 0
      ) newer where newer.organization_id=v.organization_id
        and newer.workspace_id=v.workspace_id and newer.owner_id=v.owner_id
    )
    and not exists (select from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
    and not exists (select from allrice_knowledge_revisions r where r.file_object_id=o.id)
    and not exists (select from allrice_company_asset_materials m where m.object_id=o.id)
    and not exists (select from allrice_company_run_assets r where r.material_object_id=o.id)`;
}

/** Allocate addresses while preparing the relay. The sealed return receipt
 * is checked separately at every use, including before the first model write. */
export async function recordDEntryDelegatedArtifactReferences(
  tx: TransactionSql,
  host: Pick<Recipient, 'organizationId' | 'personId' | 'vmId'>,
  delivery: DEntryTeamReturn,
  memberIds: readonly string[],
): Promise<Map<string, DelegatedArtifactReference[]>> {
  const wanted = new Set(memberIds);
  const eligible = delivery.members.flatMap((member) =>
    wanted.has(member.id) &&
    member.workspaceId !== delivery.workspaceId &&
    member.state === 'succeeded'
      ? [member.id]
      : [],
  );
  if (!eligible.length) return new Map();

  // Run sequence writers use this existing row fence. Only the exact terminal
  // issuer can receive new reference events. A retry reuses the same addresses.
  const [issuer] = await tx`
    select id from allrice_runs
    where id=${delivery.runId} and organization_id=${host.organizationId}
      and workspace_id=${delivery.workspaceId} and owner_id=${host.personId}
      and visibility='private' and state in ('succeeded','failed')
      and execution_spec->>'generation'='4.0'
    for no key update nowait`;
  if (!issuer) return new Map();
  const rows = await tx<
    { id: string; memberTaskId: string; fileName: string; format: string }[]
  >`
    with candidates as materialized (
      select v.id as version_id,v.file_name,v.format,q.id as member_id,${evidence(tx)} as payload
      from allrice_d_entry_task_queue lead
      join allrice_d_entry_task_queue q on q.id=any(${eligible}::uuid[])
        and q.organization_id=lead.organization_id and q.person_id=lead.person_id and q.vm_id=lead.vm_id
        and q.workspace_id<>lead.workspace_id and q.employee_instance_id<>lead.employee_instance_id
        and q.login_session_id=lead.login_session_id
        and q.input->'delegation'->>'runId'=lead.id::text
        and q.input->'delegation'->>'nativeSessionId'=lead.native_session_id
        and q.input->'teamReturnAuthorization'=${tx.json(delivery.authorization)}
        and q.source='delegation' and q.state='succeeded'
        and q.native_message_id is not null and q.native_receipt_id is not null
      ${officialArtifacts(tx)}
      where lead.id=${delivery.runId} and lead.organization_id=${host.organizationId}
        and lead.person_id=${host.personId} and lead.vm_id=${host.vmId}
        and lead.workspace_id=${delivery.workspaceId} and lead.thread_id=${delivery.threadId}
        and lead.native_session_id=${delivery.nativeSessionId}
        and lead.login_session_id=${delivery.loginSessionId}
        and lead.source='prompt' and lead.state in ('succeeded','failed')
        and lead.input->>'teamReturnDismissed' is distinct from 'true'
        and ${latestPrivateObject(tx)}
    ), existing as materialized (
      select event.id,event.payload
      from allrice_run_events event
      where event.run_id=${delivery.runId} and event.organization_id=${host.organizationId}
        and event.workspace_id=${delivery.workspaceId} and event.event_type='harness.native'
        and event.payload->>'source'=${source}
    ), added as (
      insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
      select ${host.organizationId},${delivery.workspaceId},${delivery.runId},
        (select coalesce(max(sequence),-1) from allrice_run_events where run_id=${delivery.runId})
          + row_number() over (order by candidate.version_id),
        'harness.native',candidate.payload
      from candidates candidate
      where not exists (select from existing where existing.payload=candidate.payload)
      returning id,payload
    )
    select events.id,c.member_id as "memberTaskId",c.file_name as "fileName",c.format
    from candidates c join (
      select * from existing union all select * from added
    ) events on events.payload=c.payload
    order by c.member_id,c.file_name,c.version_id`;
  const references = new Map<string, DelegatedArtifactReference[]>();
  for (const { memberTaskId, ...row } of rows) {
    const reference = DelegatedArtifactReferenceSchema.parse({
      kind: 'delegated-artifact',
      ...row,
    });
    const previous = references.get(memberTaskId);
    if (previous) previous.push(reference);
    else references.set(memberTaskId, [reference]);
  }
  return references;
}

type ReturnOffer = {
  taskId: string;
  claimId: string;
  generation: string;
  attemptId: string;
  memberIds: readonly string[];
};

type Lookup =
  | { referenceIds: readonly string[]; memberTaskIds?: never }
  | { memberTaskIds: readonly string[]; referenceIds?: never };

type ArtifactRequest = {
  recipient: Recipient;
  lookup: Lookup;
  loginSessionId?: string;
};

type AuthorizedDelegatedArtifact = {
  reference: DelegatedArtifactReference;
  evidence: ArtifactEvidence;
  deadline: number;
  returnTaskId: string;
  object: StorageObject;
};

type ArtifactRow = {
  id: string;
  recipientIndex: number;
  evidence: ArtifactEvidence;
  returnRequestId: string;
  returnTaskId: string;
  fileName: string;
  format: string;
  key: string;
  sizeBytes: string;
  mediaType: string;
  retentionUntil: Date | null;
  loginExpiresAt: Date;
  derived: boolean;
  forwardedFileProofIds: string[] | null;
};

function readArtifactRows(
  tx: TransactionSql,
  account: Pick<Recipient, 'organizationId' | 'personId'>,
  requests: readonly ArtifactRequest[],
  lock: boolean,
  offer?: ReturnOffer,
) {
  const { organizationId, personId } = account;
  const byReference = requests[0]?.lookup.referenceIds !== undefined;
  const scoped = requests.map(
    ({ recipient, lookup, loginSessionId }, index) => ({
      index,
      vm: recipient.vmId,
      workspace: recipient.workspaceId,
      employee: recipient.employeeInstanceId,
      thread: recipient.threadId,
      native_session: recipient.nativeSessionId,
      login: loginSessionId ?? null,
      reference_ids: lookup.referenceIds ? [...lookup.referenceIds] : null,
      member_ids: lookup.memberTaskIds ? [...lookup.memberTaskIds] : null,
    }),
  );
  return tx<ArtifactRow[]>`
    with receiving as materialized (
      select * from jsonb_to_recordset(${tx.json(scoped)}::jsonb) as r(
        index int,vm uuid,workspace uuid,employee uuid,thread uuid,
        native_session text,login uuid,reference_ids uuid[],member_ids uuid[])
    ), refs as materialized (
      select ref.id,ref.run_id,ref.payload,r.index,
        (ref.payload->>'memberTaskId')::uuid as member_id,
        (ref.payload->>'versionId')::uuid as version_id
      from receiving r join allrice_run_events ref on ref.workspace_id=r.workspace
      where ref.organization_id=${organizationId}
        and ref.event_type='harness.native' and ref.payload->>'source'=${source}
        and ref.payload->>'recipientThreadId'=r.thread::text
        ${
          byReference
            ? tx`and ref.id=any(r.reference_ids)`
            : tx`and ref.run_id in (
            select (member.input->'delegation'->>'runId')::uuid
            from allrice_d_entry_task_queue member where member.id=any(r.member_ids)
              and member.organization_id=${organizationId} and member.person_id=${personId}
              and member.vm_id=r.vm and member.source='delegation' and member.state='succeeded'
              and member.input->'delegation'->>'nativeSessionId'=r.native_session
              and pg_input_is_valid(member.input->'delegation'->>'runId','uuid')
          ) and (ref.payload->>'memberTaskId')::uuid=any(r.member_ids)`
        }
    ), members as materialized (
      select distinct run_id,member_id,index from refs
    ), disclosures as materialized (
      select lead as issuer,q as member,r.index,login.expires_at as "loginExpiresAt",
        receipt.request_id as "returnRequestId",receipt.id as "returnTaskId"
      from members join receiving r on r.index=members.index
      join lateral (
        select * from allrice_d_entry_task_queue where id=members.run_id limit 1
      ) lead on lead.organization_id=${organizationId} and lead.person_id=${personId}
        and lead.vm_id=r.vm and lead.workspace_id=r.workspace
        and lead.employee_instance_id=r.employee and lead.thread_id=r.thread
        and lead.native_session_id=r.native_session and lead.source='prompt'
        and lead.state in ('succeeded','failed') and lead.native_receipt_id is not null
        and lead.input->>'teamReturnDismissed' is distinct from 'true'
      join allrice_sessions login on login.id=lead.login_session_id and login.user_id=lead.person_id
        and login.revoked_at is null and login.expires_at>clock_timestamp()
        and (r.login is null or login.id=r.login)
      join lateral (
        select * from allrice_d_entry_task_queue where id=members.member_id limit 1
      ) q on q.organization_id=lead.organization_id and q.person_id=lead.person_id and q.vm_id=lead.vm_id
        and q.workspace_id<>lead.workspace_id and q.employee_instance_id<>lead.employee_instance_id
        and q.login_session_id=lead.login_session_id and q.source='delegation' and q.state='succeeded'
        and q.native_receipt_id is not null and q.native_message_id is not null
        and q.input->'delegation'->>'runId'=lead.id::text
        and q.input->'delegation'->>'nativeSessionId'=lead.native_session_id
        and q.input ? 'teamReturnAuthorization'
      join allrice_d_entry_task_queue receipt on receipt.organization_id=lead.organization_id
        and receipt.person_id=lead.person_id and receipt.vm_id=lead.vm_id
        and receipt.workspace_id=lead.workspace_id and receipt.employee_instance_id=lead.employee_instance_id
        and receipt.thread_id=lead.thread_id and receipt.native_session_id=lead.native_session_id
        and receipt.login_session_id=lead.login_session_id and receipt.source='delegation'
        ${
          offer
            ? tx`and receipt.id=${offer.taskId} and receipt.claim_id=${offer.claimId}
              and receipt.claim_generation=${offer.generation} and receipt.native_attempt_id=${offer.attemptId}
              and receipt.state='dispatching' and q.id=any(${[...offer.memberIds]}::uuid[])`
            : tx`and receipt.state in ('running','succeeded','failed','cancelled')
              and receipt.native_receipt_id is not null and receipt.native_message_id is not null
              and receipt.input->'teamReturnDisclosedMemberIds' ? q.id::text`
        }
        and receipt.input->>'teamReturnToLead'='true'
        and receipt.input->'teamReturnAuthorization'=q.input->'teamReturnAuthorization'
        and receipt.input->'delegation'->>'runId'=lead.id::text
        and receipt.input->'delegation'->>'nativeSessionId'=lead.native_session_id
        and receipt.input->'delegation'->>'callId'=receipt.request_id
      join allrice_chat_sessions recipient_thread on recipient_thread.id=lead.thread_id
        and recipient_thread.organization_id=lead.organization_id and recipient_thread.workspace_id=lead.workspace_id
        and recipient_thread.owner_id=lead.person_id and recipient_thread.employee_instance_id=lead.employee_instance_id
        and recipient_thread.visibility='private' and recipient_thread.archived_at is null
        and recipient_thread.execution_generation='4.0'
      join lateral (
        select * from allrice_chat_sessions where id=q.thread_id limit 1
      ) source_thread on source_thread.organization_id=q.organization_id and source_thread.workspace_id=q.workspace_id
        and source_thread.owner_id=q.person_id and source_thread.employee_instance_id=q.employee_instance_id
        and source_thread.visibility='private' and source_thread.archived_at is null
        and source_thread.execution_generation='4.0'
      join allrice_d_entry_employee_sessions received on received.native_session_id=lead.native_session_id
        and received.organization_id=lead.organization_id and received.person_id=lead.person_id
        and received.workspace_id=lead.workspace_id and received.vm_id=lead.vm_id
        and received.employee_instance_id=lead.employee_instance_id and received.thread_id=lead.thread_id
        and received.parent_native_session_id is null
      join allrice_d_entry_employee_sessions submitted on submitted.native_session_id=q.native_session_id
        and submitted.organization_id=q.organization_id and submitted.person_id=q.person_id
        and submitted.workspace_id=q.workspace_id and submitted.vm_id=q.vm_id
        and submitted.employee_instance_id=q.employee_instance_id and submitted.thread_id=q.thread_id
        and submitted.parent_native_session_id is null
      where ${currentDEntryDelegationEvidence(tx, account)}
      order by q.id,receipt.id
      ${lock ? tx`for share of login,lead,q,receipt,recipient_thread,source_thread,received,submitted nowait` : tx``}
    )
    select ref.id,ref.index as "recipientIndex",ref.payload as evidence,disclosed."returnRequestId",disclosed."returnTaskId",disclosed."loginExpiresAt",
      v.file_name as "fileName",v.format,
      o.object_key as key,o.size_bytes as "sizeBytes",o.media_type as "mediaType",
      o.retention_until as "retentionUntil",
      q.input->'returnFileProofIds' as "forwardedFileProofIds",
      a.request_id like ${'d-entry-data:%' + delegatedExportRequestSuffix} as derived
    from refs ref
    join disclosures disclosed on disclosed.index=ref.index and (disclosed.issuer).id=ref.run_id and (disclosed.member).id=ref.member_id
    cross join lateral (select (disclosed.issuer).*) lead
    cross join lateral (select (disclosed.member).*) q
    ${officialArtifacts(tx, tx`ref.version_id`)}
    left join lateral (
      select p.object_id,p.owner_id,p.organization_id,p.reference_source_id,p.revision
      from allrice_workbench_file_policies p
      where p.object_id=o.id or (p.organization_id=v.organization_id and p.series_id=v.series_id)
      order by p.object_id limit 1
    ) sharing on true
    left join lateral (
      select k.status from allrice_knowledge_sources k
      where k.id=sharing.reference_source_id
        and k.organization_id=sharing.organization_id and k.publication_kind is not null
      ${lock ? tx`for share of k nowait` : tx``}
    ) publication on true
    where ref.payload=${evidence(tx)}
      and (sharing.owner_id is null or (sharing.owner_id=o.owner_id and sharing.organization_id=o.organization_id))
      and (publication.status is null or publication.status='active')
      ${
        lock
          ? tx`and (sharing.object_id is null or exists (
              select from allrice_workbench_file_policies policy
              where policy.object_id=sharing.object_id and policy.revision=sharing.revision
                and policy.reference_source_id is not distinct from sharing.reference_source_id
                and (publication.status is null or publication.status='active')
              for share of policy nowait
            ))`
          : tx``
      }
      and ${latestPrivateObject(tx)}
    order by q.id,v.id,ref.id
    ${lock ? tx`for share of completed,a,v,o nowait` : tx``}`;
}

type ReadOptions = {
  loginSessionId?: string;
  lock?: boolean;
  signal?: AbortSignal;
  pinnedEmployees?: ReadonlyMap<string, { workspaceId: string }>;
};

/** An address is resolved only at its receiving root after disclosure. */
export function readDEntryDelegatedArtifacts(
  tx: TransactionSql,
  recipient: Recipient,
  lookup: Lookup,
  options: ReadOptions = {},
) {
  return resolveDelegatedArtifacts(
    tx,
    [{ recipient, lookup, loginSessionId: options.loginSessionId }],
    options.lock,
    options,
  );
}

export function readDEntryDelegatedArtifactBatch(
  tx: TransactionSql,
  requests: readonly {
    recipient: Recipient;
    referenceIds: readonly string[];
  }[],
  lock: boolean,
) {
  return resolveDelegatedArtifacts(
    tx,
    requests.map(({ recipient, referenceIds }) => ({
      recipient,
      lookup: { referenceIds },
    })),
    lock,
    {},
  );
}

/** The existing dispatch fence is held. Use this only to trim the report
 * before the native offer, which does not receive the report or its IDs. */
export function readDEntryDelegatedArtifactOffer(
  tx: TransactionSql,
  recipient: Recipient,
  ids: readonly string[],
  offer: ReturnOffer,
  options: Pick<ReadOptions, 'loginSessionId' | 'signal'>,
) {
  return resolveDelegatedArtifacts(
    tx,
    [
      {
        recipient,
        lookup: { referenceIds: ids },
        loginSessionId: options.loginSessionId,
      },
    ],
    true,
    options,
    offer,
  );
}

async function resolveDelegatedArtifacts(
  tx: TransactionSql,
  requested: readonly ArtifactRequest[],
  lock: boolean | undefined,
  { signal, pinnedEmployees }: Pick<ReadOptions, 'signal' | 'pinnedEmployees'>,
  offer?: ReturnOffer,
): Promise<AuthorizedDelegatedArtifact[]> {
  const requests = requested.filter(
    ({ lookup }) => (lookup.referenceIds ?? lookup.memberTaskIds).length,
  );
  const account = requests[0]?.recipient;
  if (!account) return [];
  if (
    requests.some(
      ({ recipient }) =>
        recipient.organizationId !== account.organizationId ||
        recipient.personId !== account.personId,
    )
  )
    throw new DataAccessError('authorization_denied');
  signal?.throwIfAborted();
  const discovered = await readArtifactRows(
    tx,
    account,
    requests,
    false,
    offer,
  );
  if (!discovered.length) return [];

  if (lock) {
    const workspaces = [
      ...new Set(discovered.map(({ evidence }) => evidence.sourceWorkspaceId)),
    ].sort();
    // All native and Office version writers take storage quota first. Pin
    // those same keys without waiting while the caller holds its own fences.
    // A fresh snapshot below checks the series heads after acquiring them.
    const writers = await tx<{ locked: boolean }[]>`
      select pg_try_advisory_xact_lock_shared(
        hashtextextended(${account.organizationId}::text || ':' || workspace_id::text, 42)) as locked
      from unnest(${workspaces}::uuid[]) with ordinality as source(workspace_id, position)
      order by position`;
    if (writers.some(({ locked }) => !locked))
      throw Object.assign(
        new Error('Delegated artifact version is being published'),
        {
          code: '55P03',
        },
      );
  }

  const pinned =
    pinnedEmployees ??
    (lock
      ? await lockDEntryTeamEmployees(
          tx,
          account,
          [
            ...requests.map(({ recipient }) => recipient.employeeInstanceId),
            ...discovered.map(({ evidence }) => evidence.sourceEmployeeId),
          ],
          signal ?? AbortSignal.timeout(1_500),
          true,
        )
      : undefined);
  const { epoch } = await readDEntryTeamEpochs(tx, account, lock ?? false);
  const discoveredIds = new Map<number, string[]>();
  for (const row of discovered) {
    const ids = discoveredIds.get(row.recipientIndex);
    if (ids) ids.push(row.id);
    else discoveredIds.set(row.recipientIndex, [row.id]);
  }
  const rows = lock
    ? await readArtifactRows(
        tx,
        account,
        requests.map((request, index) => ({
          ...request,
          lookup: { referenceIds: discoveredIds.get(index) ?? [] },
        })),
        true,
        offer,
      )
    : discovered;
  const { allowedIds } = await readDEntryActiveDelegationSessions(
    tx,
    account,
    [
      ...requests.map(({ recipient }) => recipient.nativeSessionId),
      ...rows.map(({ evidence }) => evidence.sourceNativeSessionId),
    ],
    signal,
    [...new Set(requests.map(({ recipient }) => recipient.vmId))],
  );
  const active = new Set(allowedIds);
  if (!rows.length) return [];

  const inherited = await readDEntryDerivedFileAuthorities(
    tx,
    { organizationId: account.organizationId, personId: account.personId },
    rows.flatMap(({ derived, evidence }) =>
      derived ? [evidence.objectId] : [],
    ),
    lock,
  );
  const proofIds = new Map<number, Set<string>>();
  for (const row of rows) {
    if (!row.forwardedFileProofIds?.length) continue;
    const ids = proofIds.get(row.recipientIndex) ?? new Set<string>();
    for (const id of row.forwardedFileProofIds) ids.add(id);
    proofIds.set(row.recipientIndex, ids);
  }
  const forwarded = await readDEntryReturnFileProofBatch(
    tx,
    [...proofIds].map(([index, ids]) => ({
      root: { ...requests[index]!.recipient, parentNativeSessionId: null },
      ids: [...ids],
    })),
    lock ?? false,
  );
  const result = [];
  for (const row of rows) {
    const { evidence: binding } = row;
    const { recipient } = requests[row.recipientIndex]!;
    const sources = forwarded.get(recipient.nativeSessionId);
    const deadline = Math.min(
      row.loginExpiresAt.getTime(),
      row.retentionUntil?.getTime() ?? Infinity,
      ...(row.forwardedFileProofIds ?? []).map(
        (id) => sources?.get(id)?.deadline ?? -Infinity,
      ),
      row.derived
        ? (inherited.allowed.get(binding.objectId)?.deadline ?? -Infinity)
        : Infinity,
    );
    if (
      binding.grantEpoch !== epoch(recipient) ||
      !active.has(recipient.nativeSessionId) ||
      !active.has(binding.sourceNativeSessionId) ||
      (pinned &&
        (pinned.get(recipient.employeeInstanceId)?.workspaceId !==
          recipient.workspaceId ||
          pinned.get(binding.sourceEmployeeId)?.workspaceId !==
            binding.sourceWorkspaceId)) ||
      row.returnRequestId !== dEntryTeamReturnRequestId(binding.issuerRunId) ||
      Date.now() >= deadline
    )
      continue;
    result.push({
      reference: DelegatedArtifactReferenceSchema.parse({
        kind: 'delegated-artifact',
        id: row.id,
        fileName: row.fileName,
        format: row.format,
      }),
      evidence: binding,
      returnTaskId: row.returnTaskId,
      deadline,
      object: StorageObjectSchema.parse({
        id: binding.objectId,
        organizationId: binding.organizationId,
        workspaceId: binding.sourceWorkspaceId,
        ownerId: binding.personId,
        key: row.key,
        mediaType: row.mediaType,
        sizeBytes: Number(row.sizeBytes),
        checksum: binding.checksum,
        retentionUntil: row.retentionUntil?.toISOString() ?? null,
        deletedAt: null,
        immutable: binding.immutable,
      }),
    });
  }
  signal?.throwIfAborted();
  return result;
}

export async function requireDEntryDelegatedArtifacts(
  tx: TransactionSql,
  recipient: Recipient,
  referenceIds: readonly string[],
  options: Parameters<typeof readDEntryDelegatedArtifacts>[3],
) {
  const ids = [...new Set(referenceIds)];
  const artifacts = await readDEntryDelegatedArtifacts(
    tx,
    recipient,
    { referenceIds: ids },
    options,
  );
  if (
    new Set(artifacts.map(({ reference }) => reference.id)).size !== ids.length
  )
    throw new DataAccessError('authorization_denied');
  return artifacts;
}
