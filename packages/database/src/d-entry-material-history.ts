import {
  ContentOwnershipSchema,
  supportsEmployeeMaterialMention,
  type ContentPrincipal,
  type EmployeeFileMentionPin,
  type ModelSourceHistoryProof,
  decodeEmployeeFileMention,
  readModelDeliverableMention,
  parseReferenceLink,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import {
  readContentPrincipal,
  type ContentIdentity,
} from './content-maintenance.ts';
import {
  projectReferenceReadCapabilities,
  readDeliverableReferenceRevisions,
} from './reference-library.ts';
import { DataAccessError } from './data.ts';
import { readDEntryDerivedFileAuthorities } from './d-entry-operation-files.ts';
import { referenceReadCapabilities } from './reference-image.ts';
import { readWorkbenchFilePolicies } from './workbench-file-access.ts';

type MaterialPin = Extract<EmployeeFileMentionPin, { kind: 'material' }>;
type MaterialLocation =
  NonNullable<ReturnType<typeof parseReferenceLink>> | MaterialPin;

async function readDerivedMentions(
  tx: TransactionSql,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  pins: readonly {
    proof: ModelSourceHistoryProof;
    objectId: string;
    checksum: string;
  }[],
  lock: boolean,
) {
  const permitted = new Map<
    string,
    {
      objectId: string;
      checksum: string;
      fileThreadId: string;
      deadline: number;
    }
  >();
  if (!pins.length) return permitted;
  const rows = await tx<
    { id: string; checksum: string; fileThreadId: string }[]
  >`
    select o.id,o.checksum,s.id as "fileThreadId" from allrice_storage_objects o
    join allrice_deliverable_versions v on v.object_id=o.id and v.organization_id=o.organization_id
      and v.workspace_id=o.workspace_id and v.owner_id=o.owner_id and v.platform_test_run_id is null
    join allrice_chat_sessions s on s.id=v.session_id and s.organization_id=o.organization_id
      and s.workspace_id=o.workspace_id and s.owner_id=o.owner_id and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
    where o.id=any(${pins.map(({ objectId }) => objectId)}::uuid[]) and o.organization_id=${scope.organizationId}
      and o.owner_id=${scope.ownerId} and o.workspace_id=${scope.workspaceId}
      and o.immutable and o.state='ready' and o.deleted_at is null
    order by o.id,v.id ${lock ? tx`for share of o,v,s nowait` : tx``}`;
  const { allowed } = await readDEntryDerivedFileAuthorities(
    tx,
    {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      personId: scope.ownerId,
    },
    rows.map(({ id }) => id),
    lock,
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const { proof, objectId, checksum } of pins) {
    const row = byId.get(objectId);
    const source = allowed.get(objectId);
    if (row?.checksum === checksum && source)
      permitted.set(JSON.stringify(proof), {
        objectId,
        checksum,
        fileThreadId: row.fileThreadId,
        deadline: source.deadline,
      });
  }
  return permitted;
}

/** Pin actual resource keys in the same order for retained Brand content and
 * for ordinary material-derived replies. Each read batches its known sources. */
export async function readReferenceHistorySources(
  tx: TransactionSql,
  context: ContentIdentity,
  principal: ContentPrincipal,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  refIds: string[],
  files: string[],
  lock: boolean,
  readKind?: 'quote-original',
) {
  const plannedSources = refIds.length
    ? await tx<{ id: string }[]>`
      select distinct s.id from allrice_knowledge_revisions r
      join allrice_knowledge_sources s on s.id=r.knowledge_source_id
      where r.id=any(${refIds}::uuid[]) and r.status='published'
        and (s.organization_id=${scope.organizationId}
          or (s.publication_kind is null and s.ownership->>'scope'='platform'))`
    : [];
  const sourceIds = plannedSources.map(({ id }) => id);
  // Legacy publication locks the template before the Knowledge source.
  if (lock && refIds.length)
    await tx`select a.id from allrice_company_assets a
      join allrice_company_asset_publications p on a.id=p.asset_id
      join allrice_knowledge_revisions r on r.legacy_company_revision_id=p.revision_id
        and r.legacy_company_asset_id=a.id
      where r.id=any(${refIds}::uuid[]) order by a.id for share of a,p nowait`;
  if (lock && (sourceIds.length || files.length)) {
    // Bound/legacy origins precede the reference. Published copies have their
    // own policy, taken after the source row like referenceSourceAccess.
    const origins = sourceIds.length
      ? await tx<{ id: string }[]>`
      select origin_object_id as id from allrice_workbench_reference_bindings
        where source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
      union
      select v.object_id from allrice_knowledge_revisions r join allrice_deliverable_versions v
        on v.id=r.source_artifact_version_id and v.organization_id=r.organization_id
        where r.knowledge_source_id=any(${sourceIds}::uuid[]) and v.organization_id=${scope.organizationId}`
      : [];
    const originIds = origins.map(({ id }) => id);
    const fileIds = [...new Set([...files, ...originIds])];
    if (originIds.length)
      await tx`select m.id from allrice_memberships m
        where m.user_id=${scope.ownerId} and m.organization_id=${scope.organizationId} and m.active
          and m.workspace_id<>${scope.workspaceId}
          and exists(select 1 from allrice_storage_objects o where o.id=any(${originIds}::uuid[])
            and o.workspace_id=m.workspace_id and o.organization_id=m.organization_id)
        order by m.id for share nowait`;
    if (fileIds.length)
      await tx`select object_id from allrice_workbench_file_policies
        where organization_id=${scope.organizationId} and (
          object_id=any(${fileIds}::uuid[])
          or reference_source_id in (select knowledge_source_id
            from allrice_knowledge_revisions where file_object_id=any(${fileIds}::uuid[]))
          or series_id in (select series_id from allrice_deliverable_versions where object_id=any(${fileIds}::uuid[]))
        ) order by object_id for share nowait`;
    if (originIds.length)
      await tx`select o.id from allrice_storage_objects o join allrice_workspaces w on w.id=o.workspace_id
        where o.id=any(${originIds}::uuid[]) and o.organization_id=${scope.organizationId}
        order by o.id for share of o,w nowait`;
    if (sourceIds.length) {
      await tx`select source_id from allrice_workbench_reference_bindings
        where source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
        order by source_id for share nowait`;
      const sources = await tx<{ ownership: unknown }[]>`
        select ownership from allrice_knowledge_sources
        where id=any(${sourceIds}::uuid[]) or id in (
          select knowledge_source_id from allrice_knowledge_revisions
          where file_object_id=any(${originIds}::uuid[]) and organization_id=${scope.organizationId}
        ) order by id for share nowait`;
      const departments = new Set(
        principal.departmentId ? [principal.departmentId] : [],
      );
      for (const { ownership } of sources) {
        const current = ContentOwnershipSchema.safeParse(ownership).data;
        if (
          current?.scope === 'department' &&
          current.organizationId === scope.organizationId
        )
          departments.add(current.departmentId);
      }
      if (departments.size)
        await tx`select id from allrice_departments where organization_id=${scope.organizationId}
          and id=any(${[...departments]}::uuid[]) order by id for share nowait`;
      await tx`select object_id from allrice_workbench_file_policies
        where reference_source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
        order by object_id for share nowait`;
      await tx`select id from allrice_knowledge_revisions
        where id=any(${refIds}::uuid[]) and knowledge_source_id=any(${sourceIds}::uuid[])
        order by id for share nowait`;
    }
  }
  const processing =
    refIds.length && !readKind
      ? await tx<{ revision_id: string; state: string }[]>`
    select revision_id,state from allrice_knowledge_processing
    where revision_id=any(${refIds}::uuid[]) order by revision_id
    ${lock ? tx`for share nowait` : tx``}`
      : [];
  const states = new Map(
    processing.map(({ revision_id, state }) => [revision_id, state]),
  );
  const references = refIds.length
    ? await tx<
        {
          id: string;
          source_id: string;
          publication: boolean;
          bound: boolean;
          definition: unknown;
          revision: number;
          digest: string;
          checksum: string;
          size_bytes: number;
          media_type: string;
          file_name: string;
          object_id: string;
          object_key: string;
          object_owner_id: string;
          object_workspace_id: string;
          object_organization_id: string;
          retention_until: Date | null;
        }[]
      >`
    select r.id,s.id as source_id,exists(select 1
      from allrice_workbench_file_policies p
      where p.reference_source_id=s.id and p.object_id=r.file_object_id
        and s.publication_kind is not null and not exists(
          select 1 from allrice_knowledge_revisions newer
          where newer.knowledge_source_id=r.knowledge_source_id and newer.status='published'
            and newer.revision>r.revision)) as publication,
      (s.publication_kind is null and s.legacy_company_asset_id is null
        and exists(
          select 1 from allrice_workbench_reference_bindings b
          where b.source_id=s.id and b.organization_id=s.organization_id
        )) as bound,
      r.definition,r.revision,r.checksum as digest,r.file_name,o.checksum,o.size_bytes,o.media_type,
      o.id as object_id,o.object_key,o.owner_id as object_owner_id,o.workspace_id as object_workspace_id,
      o.organization_id as object_organization_id,o.retention_until
    from allrice_knowledge_revisions r
    join allrice_knowledge_sources s on s.id=r.knowledge_source_id and s.status='active'
    join allrice_storage_objects o on o.id=r.file_object_id and o.state='ready'
      and o.deleted_at is null and o.immutable
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    where r.id=any(${refIds}::uuid[]) and r.status='published'
      and (s.organization_id=${scope.organizationId}
        or (s.publication_kind is null and s.ownership->>'scope'='platform'))
      ${
        readKind
          ? tx`and s.publication_kind is not null and s.organization_id=o.organization_id
        and s.workspace_id=o.workspace_id and s.ownership is not null`
          : tx``
      }
      and (s.legacy_company_asset_id is null or exists(
        select 1 from allrice_company_assets a join allrice_company_asset_publications p
          on p.asset_id=a.id and p.revision_id=r.legacy_company_revision_id
        join allrice_company_asset_revisions cr on cr.asset_id=a.id and cr.id=p.revision_id
          where a.id=r.legacy_company_asset_id and a.id=s.legacy_company_asset_id
            and a.kind='template' and a.state='published' and cr.snapshot_object_id=o.id
            and o.organization_id=cr.organization_id and o.retention_until is null
            and cr.file_metadata->>'checksum'=o.checksum
            and (cr.file_metadata->>'sizeBytes')::bigint=o.size_bytes
            and cr.file_metadata->>'mediaType'=o.media_type
      ))
    order by s.id,r.id ${lock ? tx`for share of o nowait` : tx``}`
    : [];
  const publishedPolicies = readKind
    ? await readWorkbenchFilePolicies(tx, principal, [
        ...new Set(
          references
            .filter(({ publication }) => publication)
            .map(({ object_id }) => object_id),
        ),
      ])
    : undefined;
  const currentSources = !readKind
    ? new Set(
        (
          await readDeliverableReferenceRevisions(
            tx,
            { ...context, workspaceId: scope.workspaceId },
            principal,
            sourceIds,
          )
        )
          .filter(({ status }) => status === 'active')
          .map(({ sourceId }) => sourceId),
      )
    : undefined;
  const referenceById = new Map(references.map((row) => [row.id, row]));
  const readableRefs = new Set(
    references
      .filter(
        (row) =>
          currentSources?.has(row.source_id) &&
          Object.values(
            projectReferenceReadCapabilities(
              true,
              row.publication,
              {
                ...row,
                state: states.get(row.id),
              },
              row.bound,
            ),
          ).some(Boolean),
      )
      .map((row) => row.source_id + ':' + row.id),
  );

  return {
    readableRefs,
    material(location: MaterialLocation) {
      const row = referenceById.get(location.revisionId.toLowerCase());
      if (
        !row?.publication ||
        (location.sourceId &&
          row.source_id !== location.sourceId.toLowerCase()) ||
        ('kind' in location &&
          (row.revision !== location.revision ||
            row.checksum !== location.checksum ||
            (location.digest && row.digest !== location.digest)))
      )
        return;
      if (publishedPolicies) {
        // Explicit original quotes predate, and do not depend on, indexing.
        const access = publishedPolicies.get(row.object_id);
        if (
          !access?.canRead ||
          access.policy?.reference_source_id !== row.source_id
        )
          return;
      } else if (!currentSources?.has(row.source_id)) return;
      const readCapabilities = readKind
        ? referenceReadCapabilities({
            publication: true,
            available: true,
            textReady: false,
            quoteOriginal: true,
            definition: row.definition,
            checksum: row.checksum,
            sizeBytes: Number(row.size_bytes),
          })
        : projectReferenceReadCapabilities(true, true, {
            ...row,
            state: states.get(row.id),
          });
      if (
        !supportsEmployeeMaterialMention({
          mediaType: row.media_type,
          sizeBytes: Number(row.size_bytes),
          readCapabilities,
        })
      )
        return;
      return { ...row, readCapabilities };
    },
  };
}

/** Check the exact durable revision for each disclosure, on the caller's
 * transaction. Each verdict remains independent after the batch is pinned. */
export async function readDEntryMaterialHistory(
  tx: TransactionSql,
  context: ContentIdentity,
  threadId: string,
  history: readonly ModelSourceHistoryProof[],
  lock: boolean,
  readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
) {
  const scope = {
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    ownerId: context.actor.id,
  };
  if (!scope.workspaceId) throw new DataAccessError('authorization_denied');
  const locators = history.flatMap<{
    proof: ModelSourceHistoryProof;
    location: MaterialLocation;
  }>((proof) => {
    if (proof.kind === 'link') {
      const location = parseReferenceLink(proof.url);
      return location &&
        (!location.organizationId ||
          location.organizationId === scope.organizationId)
        ? [{ proof, location }]
        : [];
    }
    if (proof.kind !== 'quote') return [];
    try {
      const mention = decodeEmployeeFileMention(proof.encoded);
      return mention?.threadId === threadId && mention.pin.kind === 'material'
        ? [{ proof, location: mention.pin }]
        : [];
    } catch {
      return [];
    }
  });
  const filePins = history.flatMap((proof) => {
    const mention = readModelDeliverableMention(proof);
    return mention?.threadId === threadId ? [{ proof, ...mention.pin }] : [];
  });
  if (!locators.length && !filePins.length)
    return { allows: () => false, derivedFiles: [] };
  const principal = await (lock && readLockedPrincipal
    ? readLockedPrincipal()
    : readContentPrincipal(context, tx, lock));
  if (
    principal?.userId !== scope.ownerId ||
    principal.organizationId !== scope.organizationId
  )
    return { allows: () => false, derivedFiles: [] };
  const derived = await readDerivedMentions(
    tx,
    { ...scope, workspaceId: scope.workspaceId },
    filePins,
    lock,
  );
  const references = locators.length
    ? await readReferenceHistorySources(
        tx,
        context,
        principal,
        { ...scope, workspaceId: scope.workspaceId },
        [...new Set(locators.map(({ location }) => location.revisionId))],
        [],
        lock,
      )
    : undefined;
  const retained = new Map(
    locators.flatMap(({ proof, location }) => {
      const source = references?.material(location);
      return source ? [[JSON.stringify(proof), source.id] as const] : [];
    }),
  );
  const revisions = [...new Set(retained.values())];
  const started = performance.now();
  const deadlines =
    lock && revisions.length
      ? await tx<{ id: string; ms: number }[]>`
    select r.id, extract(epoch from (min(o.retention_until)-clock_timestamp()))::float8 * 1000 as ms
    from allrice_knowledge_revisions r
    left join allrice_workbench_reference_bindings b on b.source_id=r.knowledge_source_id
    join allrice_storage_objects o on o.id in (r.file_object_id,b.origin_object_id)
    where r.id=any(${revisions}::uuid[]) and o.retention_until is not null group by r.id`
      : [];
  const expiry = new Map(deadlines.map(({ id, ms }) => [id, started + ms]));
  return {
    derivedFiles: [...derived.values()],
    allows(proof: ModelSourceHistoryProof) {
      const key = JSON.stringify(proof);
      const file = derived.get(key);
      if (file) return Date.now() < file.deadline;
      const id = retained.get(key);
      return (
        id !== undefined && performance.now() < (expiry.get(id) ?? Infinity)
      );
    },
  };
}
