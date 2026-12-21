import {
  dEntryDelegatedFileProofId,
  dEntryDelegatedFileRequestId,
  DelegatedArtifactReferenceSchema,
  StorageObjectSchema,
  DEntryTeamReturnAuthorizationSchema,
  type DEntryEmployeeSessionBinding,
  UuidSchema,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { DataAccessError } from './data-access-error.ts';
import {
  currentDEntryDelegationEvidence,
  lockTeamParticipantsAndEpochs,
} from './d-entry-delegation-participants.ts';
import {
  readArtifactRows,
  type Lookup,
  type Recipient,
  type ReturnOffer,
  type AuthorizedDelegatedArtifact,
  type ArtifactRequest,
} from './team-task/delegated-artifacts.ts';
import { dEntryTeamReturnRequestId } from './d-entry-team-returns.ts';
import {
  dEntryDerivedExportObject,
  delegatedExportRequestSuffix,
  privateStorageObjectPredicate,
  returnFileSource,
} from './d-entry-file-protection.ts';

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
  const participants = receivers.concat(discovered.map(({ root }) => root));
  const { active, pinned, rows, epochs } = await lockTeamParticipantsAndEpochs(
    tx,
    account,
    {
      lock,
      employeeIds: participants.map(
        ({ employeeInstanceId }) => employeeInstanceId,
      ),
      discovered,
      readPinnedRows: () => readRows(true),
      nativeSessionIds: participants.map(
        ({ nativeSessionId }) => nativeSessionId,
      ),
      vmIds: [...new Set(participants.map(({ vmId }) => vmId))],
    },
  );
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
  const proofRows = (pin: boolean) => tx<
    {
      id: string;
      rootIndex: number;
      referenceId: string | null;
      delegated: unknown;
      retentionUntil: Date | null;
      objectId: string | null;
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
    select event.id,event.index,o.id as object_id,o.retention_until,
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
          ${pin ? tx`for share of f nowait` : tx``}))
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
              ${pin ? tx`for share of a nowait` : tx``}))
          ${pin ? tx`for share of v nowait` : tx``})
      )
      and ${privateStorageObjectPredicate(tx, tx`o.id`)}
    order by o.id,event.id ${pin ? tx`for share of o,s nowait` : tx``}
    )
    select id,index as "rootIndex",null::text as "referenceId",null::jsonb as delegated,
      retention_until as "retentionUntil",object_id as "objectId",derived_object_id as "derivedObjectId" from same_workspace
    ${
      pin
        ? tx``
        : tx`union all
    select id,index,payload->>'referenceId',payload->'delegated',null::timestamptz,null::uuid,null::uuid from proofs
    where pg_input_is_valid(payload->>'referenceId','uuid')`
    }`;
  const discovered = await proofRows(false);
  const refs = new Map<number, Set<string>>();
  for (const { referenceId, rootIndex } of discovered) {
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
  for (const { root } of requests) result.set(root.nativeSessionId, new Map());
  for (const { id, rootIndex, referenceId, delegated } of discovered) {
    if (!referenceId) continue;
    const source = byId.get(referenceId);
    if (!source || !isDeepStrictEqual(delegated, source.evidence)) continue;
    result.get(requests[rootIndex]!.root.nativeSessionId)!.set(id, {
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

  const inherited = await readDEntryDerivedFileAuthorities(
    tx,
    { organizationId: account.organizationId, personId: account.personId },
    discovered.flatMap(({ derivedObjectId }) =>
      derivedObjectId ? [derivedObjectId] : [],
    ),
    lock,
  );
  // Resolve the cross-workspace and inherited authority before taking any
  // same-workspace storage/session pins. Recheck local facts while pinning.
  const local = new Map(
    discovered
      .filter(({ objectId }) => objectId !== null)
      .map((row) => [row.rootIndex + ':' + row.id, row]),
  );
  const pinned = lock && local.size ? await proofRows(true) : local.values();
  for (const {
    id,
    rootIndex,
    objectId,
    retentionUntil,
    derivedObjectId,
  } of pinned) {
    const previous = local.get(rootIndex + ':' + id);
    if (
      !previous ||
      previous.objectId !== objectId ||
      previous.derivedObjectId !== derivedObjectId
    )
      continue;
    const upstream = derivedObjectId
      ? inherited.allowed.get(derivedObjectId)
      : undefined;
    if (derivedObjectId && !upstream) continue;
    const proofs = result.get(requests[rootIndex]!.root.nativeSessionId)!;
    if (proofs.has(id)) continue;
    proofs.set(id, {
      id,
      referenceId: null,
      deadline: Math.min(
        upstream?.deadline ?? Infinity,
        retentionUntil?.getTime() ?? Infinity,
      ),
      derived: Boolean(upstream),
    });
  }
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
): Promise<{
  allowed: Map<string, DerivedFileAuthority>;
  denied: Set<string>;
}> {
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

type ReadOptions = {
  loginSessionId?: string;
  lock?: boolean;
  signal?: AbortSignal;
  pinnedEmployees?: ReadonlyMap<string, { workspaceId: string }>;
};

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

  const discoveredIds = new Map<number, string[]>();
  for (const row of discovered) {
    const ids = discoveredIds.get(row.recipientIndex);
    if (ids) ids.push(row.id);
    else discoveredIds.set(row.recipientIndex, [row.id]);
  }
  const {
    active,
    pinned,
    rows,
    epochs: { epoch },
  } = await lockTeamParticipantsAndEpochs(tx, account, {
    lock: lock ?? false,
    employeeIds: [
      ...requests.map(({ recipient }) => recipient.employeeInstanceId),
      ...discovered.map(({ evidence }) => evidence.sourceEmployeeId),
    ],
    signal,
    pinnedEmployees,
    discovered,
    readPinnedRows: () =>
      readArtifactRows(
        tx,
        account,
        requests.map((request, index) => ({
          ...request,
          lookup: { referenceIds: discoveredIds.get(index) ?? [] },
        })),
        true,
        offer,
      ),
    nativeSessionIds: [
      ...requests.map(({ recipient }) => recipient.nativeSessionId),
      ...discovered.map(({ evidence }) => evidence.sourceNativeSessionId),
    ],
    vmIds: [...new Set(requests.map(({ recipient }) => recipient.vmId))],
  });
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

function readDEntryDelegatedArtifactBatch(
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
