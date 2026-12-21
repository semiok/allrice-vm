import type { Fragment, TransactionSql } from 'postgres';
import {
  ContentOwnershipSchema,
  UuidSchema,
  type ContentOwnership,
  type Visibility,
  type ContentPrincipal,
  type WorkbenchFileSharing,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { readDEntryDerivedFileAuthorities } from './d-entry-file-lineage.ts';
import { dEntryDerivedExportObject } from './d-entry-file-protection.ts';
import {
  brandMediaAiDeliveryPattern,
  brandMediaAiObject,
} from './brand-media/account-root.ts';
import {
  readContentPrincipal,
  getContentAccess,
  readContentOwnershipAccess,
  readContentWorkspaceMemberships,
  type ContentIdentity,
} from './content-maintenance.ts';

const readySchemas = new WeakSet<object>();
const readyScienceReceiptSchemas = new WeakSet<object>();

export async function workbenchFileSchemaReady(sql: FilePolicyDatabase) {
  if (readySchemas.has(sql)) return true;
  const [row] = await sql<{ ready: boolean }[]>`
    select to_regclass('allrice_workbench_file_policies') is not null as ready
  `;
  if (row?.ready) readySchemas.add(sql);
  return row?.ready === true;
}

export async function scienceReceiptSchemaReady(sql: FilePolicyDatabase) {
  if (readyScienceReceiptSchemas.has(sql)) return true;
  const [row] = await sql<{ ready: boolean }[]>`
    select to_regclass('allrice_science_delivery_receipts') is not null as ready
  `;
  if (row?.ready) readyScienceReceiptSchemas.add(sql);
  return row?.ready === true;
}

export type FilePolicyDatabase =
  ReturnType<typeof getDatabase> | TransactionSql;
export interface StorageObjectRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  object_key: string;
  category: string;
  media_type: string;
  size_bytes: number | string;
  checksum: string;
  visibility: Visibility;
  state: 'pending' | 'ready' | 'deleted';
  retention_until: Date | null;
  immutable: boolean;
  created_at: Date;
  deleted_at: Date | null;
}

/** The same scoped, ordinary-file lookup used by getStoredFile. Callers
 * still check current file policy before using this metadata. */
export async function readOrdinaryReadyStorageObject(
  context: Pick<ContentIdentity, 'organizationId' | 'workspaceId'>,
  objectId: string,
  sql: FilePolicyDatabase,
  purpose?: 'brand-media',
) {
  const [row] = await readOrdinaryReadyStorageObjects(
    context,
    [objectId],
    sql,
    purpose,
  );
  return row;
}

export async function readOrdinaryReadyStorageObjects(
  context: Pick<ContentIdentity, 'organizationId' | 'workspaceId'>,
  objectIds: readonly string[],
  sql: FilePolicyDatabase,
  purpose?: 'brand-media',
) {
  if (!objectIds.length) return [];
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  return sql<StorageObjectRow[]>`
    select o.* from allrice_storage_objects o
    where id=any(${objectIds.map((id) => UuidSchema.parse(id))}::uuid[])
      and organization_id = ${context.organizationId}
      and (${context.workspaceId}::uuid is null or workspace_id = ${context.workspaceId})
      and state = 'ready'
      and deleted_at is null
      and (retention_until is null or retention_until>clock_timestamp())
      and (${purpose === 'brand-media'} or not ${brandMediaAiObject(sql, 'o')})
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : sql``}
  `;
}

export interface WorkbenchFilePolicy {
  object_id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  series_id: string | null;
  file_name: string;
  scope: WorkbenchFileSharing['scope'];
  department_ids: string[];
  reference_source_id: string | null;
  reference_enabled: boolean;
  revision: number;
}

function selectFilePolicy(
  sql: FilePolicyDatabase,
  objectId: string | Fragment,
  lock: 'share' | 'share-nowait' | 'update' | false = false,
) {
  return sql`select p.* from allrice_workbench_file_policies p
    where p.object_id=${objectId}
      or p.series_id in (select d.series_id from allrice_deliverable_versions d where d.object_id=${objectId})
      or p.reference_source_id in (select r.knowledge_source_id from allrice_knowledge_revisions r where r.file_object_id=${objectId})
    order by p.object_id limit 1
    ${lock === 'update' ? sql`for update` : lock === 'share-nowait' ? sql`for share nowait` : lock === 'share' ? sql`for share` : sql``}`;
}

export async function readWorkbenchFilePolicy(
  objectId: string,
  sql: FilePolicyDatabase = getDatabase(),
  lock: 'share' | 'update' | false = false,
) {
  if (!(await workbenchFileSchemaReady(sql))) return null;
  const [policy] = await sql<
    WorkbenchFilePolicy[]
  >`${selectFilePolicy(sql, objectId, lock)}`;
  return policy ?? null;
}

export function evaluateWorkbenchFilePolicy(
  principal: ContentPrincipal | null,
  policy: WorkbenchFilePolicy,
) {
  if (!principal || principal.organizationId !== policy.organization_id)
    return { canRead: false, canMaintain: false };
  const owner = principal.userId === policy.owner_id;
  return { canRead: owner, canMaintain: owner && principal.writable };
}

/** null means this is a legacy resource and its existing authority applies. */
export async function workbenchFileAccess(
  context: ContentIdentity,
  objectId: string,
  sql: FilePolicyDatabase = getDatabase(),
  lockForWrite = false,
) {
  // Identity/department locks precede file locks, like content maintenance.
  const policy = await readWorkbenchFilePolicy(objectId, sql);
  if (!policy) return null;
  const principal = await readContentPrincipal(context, sql, lockForWrite);
  const [publication] = policy.reference_source_id
    ? await sql<
        { status: string }[]
      >`select status from allrice_knowledge_sources
        where id=${policy.reference_source_id} and publication_kind is not null
          and organization_id=${policy.organization_id}
        ${lockForWrite ? sql`for share` : sql``}`
    : [];
  const current = lockForWrite
    ? await readWorkbenchFilePolicy(objectId, sql, 'share')
    : policy;
  if (!current) return null;
  const departments = current.department_ids.length
    ? await sql<{ id: string; name: string }[]>`
        select id,name from allrice_departments
        where organization_id=${current.organization_id}
          and id in ${sql(current.department_ids)}
          and archived_at is null order by id
        ${lockForWrite ? sql`for share` : sql``}`
    : [];
  return evaluateFileAccess(
    principal,
    current,
    departments,
    publication?.status,
  );
}

function evaluateFileAccess(
  principal: ContentPrincipal | null,
  policy: WorkbenchFilePolicy,
  departments: { id: string; name: string }[],
  publicationStatus?: string,
) {
  // Publication policies govern the retained copy only. Tenant maintenance
  // levels do not grant publisher rights or membership in another department.
  const publicationOwner = principal?.userId === policy.owner_id;
  const publicationRead =
    publicationStatus === 'active' &&
    principal?.organizationId === policy.organization_id &&
    (publicationOwner ||
      policy.scope === 'company' ||
      (policy.scope === 'departments' &&
        principal.departmentId !== null &&
        departments.some((d) => d.id === principal.departmentId)));
  return {
    ...(publicationStatus !== undefined
      ? {
          canRead: !!publicationRead,
          canMaintain: !!(
            publicationRead &&
            publicationOwner &&
            principal?.writable
          ),
        }
      : evaluateWorkbenchFilePolicy(principal, policy)),
    policy,
    departments,
  };
}

const denied = { canRead: false, canMaintain: false } as const;
type FileAccess =
  | ReturnType<typeof evaluateFileAccess>
  | (typeof denied & { policy?: undefined; departments: [] });

export async function readDerivedOrigins(
  sql: FilePolicyDatabase,
  scope: {
    organizationId: string;
    personId: string;
    workspaceId?: string | null;
  },
  ids: readonly string[],
  lock: boolean,
): ReturnType<typeof readDEntryDerivedFileAuthorities> {
  if (!ids.length) return { allowed: new Map(), denied: new Set() };
  // postgres exposes begin only on its root API. Dedicated transactions have
  // their own marker because their guarded SQL handle exposes queries only.
  // Load the marker after initialization since caller owners also read files.
  const { isDedicatedCallerTransaction } =
    await import('./business-runtime/caller-transaction.ts');
  if (isDedicatedCallerTransaction(sql) || !('begin' in sql))
    return readDEntryDerivedFileAuthorities(
      sql as TransactionSql,
      scope,
      ids,
      lock,
    );
  return sql.begin('isolation level repeatable read read only', (tx) =>
    readDEntryDerivedFileAuthorities(tx, scope, ids),
  );
}

/**
 * Same policy selection and evaluation, on IDs already scoped to the current
 * directory page or its published copies. The caller owns the read snapshot.
 */
export async function readWorkbenchFilePolicies(
  tx: FilePolicyDatabase,
  principal: ContentPrincipal,
  objectIds: readonly string[],
  lock = false,
  lineageOptions?: {
    deadlines: Map<string, number>;
    lock: boolean;
    workspaceId?: string;
  },
) {
  const result = new Map<string, FileAccess>();
  if (!objectIds.length) return result;
  const requestedIds = [...objectIds].sort();
  const requested = lineageOptions?.workspaceId
    ? tx`select o.id from allrice_storage_objects o
        where o.id=any(${requestedIds}::uuid[]) and o.organization_id=${principal.organizationId}
          and o.workspace_id=${lineageOptions.workspaceId} and o.owner_id=${principal.userId}`
    : tx`select id from unnest(${requestedIds}::uuid[]) as wanted(id)`;
  if (lock && lineageOptions)
    await tx`select s.id from allrice_knowledge_sources s where s.publication_kind is not null and s.id in (
      select p.reference_source_id from (${requested}) requested
      cross join lateral (${selectFilePolicy(tx, tx`requested.id`)}) p
      where s.organization_id=p.organization_id
    ) order by s.id for share of s nowait`;
  const policyLock = lock ? (lineageOptions ? 'share-nowait' : 'share') : false;
  const policies =
    policyLock === 'share-nowait'
      ? tx`with candidates as materialized (
        select requested.id,p.object_id
        from (${requested}) requested
        cross join lateral (${selectFilePolicy(tx, tx`requested.id`)}) p
      ), pinned as materialized (
        select p.* from allrice_workbench_file_policies p
        where p.object_id in (select object_id from candidates)
        order by p.object_id for share of p nowait
      )`
      : tx``;
  const rows = await tx<
    {
      id: string;
      policy: WorkbenchFilePolicy | null;
      publication_status: string | null;
      departments: { id: string; name: string }[];
      derived: boolean;
    }[]
  >`
    ${policies}
    select requested.id, to_jsonb(p) as policy, s.status as publication_status,
      coalesce(departments.items, '[]'::jsonb) as departments,
      ${dEntryDerivedExportObject(tx, tx`requested.id`)} as derived
    from (${requested}) requested
    ${
      policyLock === 'share-nowait'
        ? tx`left join candidates c on c.id=requested.id left join pinned p on p.object_id=c.object_id`
        : tx`left join lateral (${selectFilePolicy(tx, tx`requested.id`, policyLock)}) p on true`
    }
    left join allrice_knowledge_sources s on s.id=p.reference_source_id
      and s.organization_id=p.organization_id and s.publication_kind is not null
    left join lateral (
      select jsonb_agg(jsonb_build_object('id',d.id,'name',d.name) order by d.id) as items
      from allrice_departments d
      where d.organization_id=p.organization_id and d.id=any(p.department_ids)
        and d.archived_at is null
    ) departments on true`;
  const derivedIds = rows.flatMap(({ id, derived }) => (derived ? [id] : []));
  const lineage = derivedIds.length
    ? await readDerivedOrigins(
        tx,
        {
          organizationId: principal.organizationId,
          personId: principal.userId,
        },
        derivedIds,
        lineageOptions?.lock ?? lock,
      )
    : undefined;
  const now = Date.now();
  for (const { id, policy, derived, departments, publication_status } of rows) {
    const deadline = lineage?.allowed.get(id)?.deadline;
    if (derived && (deadline ?? -Infinity) <= now)
      result.set(id, { ...denied, departments: [] });
    else {
      const access =
        policy &&
        evaluateFileAccess(
          principal,
          policy,
          departments,
          publication_status ?? undefined,
        );
      if (access) result.set(id, access);
      if (deadline !== undefined && (!access || access.canRead))
        lineageOptions?.deadlines.set(id, deadline);
    }
  }
  return result;
}

function selectOriginReference(
  sql: FilePolicyDatabase,
  objectId: string | Fragment,
) {
  return sql`select s.ownership,s.status,s.legacy_company_asset_id
    from allrice_knowledge_revisions r join allrice_knowledge_sources s on s.id=r.knowledge_source_id
    where r.file_object_id=${objectId} and s.ownership is not null limit 1`;
}

type OriginFileAccess = {
  canRead: boolean;
  canMaintain: boolean;
  derivedDeadline?: number;
};

/** Evaluate the original immutable file, never the snapshot creator's role. */
export async function workbenchOriginFileAccess(
  context: ContentIdentity,
  originObjectId: string,
  sql: FilePolicyDatabase,
  lockForWrite = false,
): Promise<OriginFileAccess> {
  if (lockForWrite) await readContentPrincipal(context, sql, true);
  // Read policy/identity locks before storage locks throughout this module.
  const current = await workbenchFileAccess(
    context,
    originObjectId,
    sql,
    lockForWrite,
  );
  const [origin] = await sql<
    {
      id: string;
      owner_id: string;
      workspace_id: string;
      derived: boolean;
      brand_media: { ticket: unknown } | null;
    }[]
  >`
    select o.id,o.owner_id,o.workspace_id,${dEntryDerivedExportObject(sql, sql`o.id`)} as derived,(
      select jsonb_build_object('ticket',q.input->'brandMediaAi')
      from allrice_deliverable_versions v
      join allrice_workbench_artifacts a on a.version_id=v.id
        and a.organization_id=v.organization_id and a.workspace_id=v.workspace_id and a.owner_id=v.owner_id
      left join allrice_d_entry_task_queue q on q.id=a.run_id and q.source='prompt'
        and q.organization_id=a.organization_id and q.workspace_id=a.workspace_id and q.person_id=a.owner_id
      where v.object_id=o.id and v.organization_id=o.organization_id and v.workspace_id=o.workspace_id
        and v.owner_id=o.owner_id and a.request_id like ${brandMediaAiDeliveryPattern}
      limit 1
    ) as brand_media from allrice_storage_objects o
    join allrice_workspaces w on w.id=o.workspace_id and w.archived_at is null
    where o.id=${originObjectId} and o.organization_id=${context.organizationId}
      and o.state='ready' and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    ${lockForWrite ? sql`for share of o,w` : sql``}
  `;
  if (!origin) return denied;
  const verifyDerivedOrigin = async (access: {
    canRead: boolean;
    canMaintain: boolean;
  }) => {
    if (!access.canRead || !origin.derived) return access;
    if (origin.owner_id !== context.actor.id) return denied;
    const { allowed } = await readDerivedOrigins(
      sql,
      {
        organizationId: context.organizationId,
        workspaceId: origin.workspace_id,
        personId: context.actor.id,
      },
      [origin.id],
      lockForWrite,
    );
    const derivedDeadline = allowed.get(origin.id)?.deadline ?? -Infinity;
    return derivedDeadline > Date.now()
      ? { ...access, derivedDeadline }
      : denied;
  };
  if (origin.brand_media) {
    const { canReadBrandMediaDelivery } =
      await import('./brand-media/delivery-access.ts');
    const permitted = await canReadBrandMediaDelivery(
      sql,
      context,
      origin.id,
      origin.brand_media.ticket,
      lockForWrite,
    );
    if (!permitted) return denied;
  }
  if (current) {
    const principal = await readContentPrincipal(
      { ...context, workspaceId: origin.workspace_id },
      sql,
      lockForWrite,
    );
    const owner = principal?.userId === origin.owner_id;
    return verifyDerivedOrigin({
      canRead: owner && current.canRead,
      canMaintain: owner && current.canMaintain,
    });
  }
  const [reference] = await sql<
    {
      ownership: unknown;
      status: string;
      legacy_company_asset_id: string | null;
    }[]
  >`
    ${selectOriginReference(sql, origin.id)}
  `;
  if (reference) {
    if (reference.status !== 'active' || reference.legacy_company_asset_id)
      return denied;
    const access = await getContentAccess(
      context,
      ContentOwnershipSchema.parse(reference.ownership),
      sql,
      lockForWrite,
    );
    return verifyDerivedOrigin({
      canRead: access.canRead,
      canMaintain: access.canMaintain,
    });
  }
  const principal = await readContentPrincipal(
    { ...context, workspaceId: origin.workspace_id },
    sql,
    lockForWrite,
  );
  if (!principal) return denied;
  const owner = origin.owner_id === principal.userId;
  return verifyDerivedOrigin({
    canRead: owner,
    canMaintain: owner && principal.writable,
  });
}

function selectReferenceBinding(
  sql: FilePolicyDatabase,
  sourceId: string | Fragment,
  organizationId: string,
) {
  return sql`select b.origin_object_id from allrice_workbench_reference_bindings b
    join allrice_knowledge_sources s on s.id=b.source_id and s.organization_id=b.organization_id
    where b.source_id=${sourceId} and b.organization_id=${organizationId}
      and s.publication_kind is null and s.legacy_company_asset_id is null`;
}

// Older artifact snapshots predate workbench bindings. Use the exact
// version/policy relation, whose owner can differ from the copy's creator.
function selectLegacyReferenceOrigins(
  sql: FilePolicyDatabase,
  sourceId: string | Fragment,
  organizationId: string,
) {
  return sql`select o.owner_id,o.workspace_id from allrice_knowledge_sources s
    join allrice_knowledge_revisions r on r.knowledge_source_id=s.id
    join allrice_deliverable_versions v on v.id=r.source_artifact_version_id
      and v.organization_id=s.organization_id
    join allrice_storage_objects o on o.id=v.object_id and o.organization_id=s.organization_id
    where s.id=${sourceId} and s.organization_id=${organizationId}
      and s.publication_kind is null and s.legacy_company_asset_id is null
    union
    select o.owner_id,o.workspace_id from allrice_knowledge_sources s
    join allrice_workbench_file_policies p on p.reference_source_id=s.id
      and p.organization_id=s.organization_id
    join allrice_storage_objects o on o.id=p.object_id and o.organization_id=s.organization_id
    where s.id=${sourceId} and s.organization_id=${organizationId}
      and s.publication_kind is null and s.legacy_company_asset_id is null`;
}

/** Directory links use the same bound or historical origins within one snapshot.
 * Brand files are outside this surface and cannot own ordinary reference bindings. */
export async function readDeliverableReferenceAccess(
  tx: TransactionSql,
  principal: ContentPrincipal,
  workspaceId: string,
  sourceIds: readonly string[],
) {
  const result = new Map<string, { canRead: boolean; canMaintain: boolean }>();
  if (!sourceIds.length) return result;
  const { organizationId, userId } = principal;
  const rows = await tx<
    {
      source_id: string;
      bound: boolean;
      object_id: string | null;
      owner_id: string | null;
      workspace_id: string | null;
      ownership: unknown;
      status: string | null;
      legacy_company_asset_id: string | null;
    }[]
  >`
    select requested.id as source_id,b.origin_object_id is not null as bound,
      o.id as object_id,coalesce(o.owner_id,old.owner_id) as owner_id,
      coalesce(o.workspace_id,old.workspace_id) as workspace_id,ref.*
    from unnest(${[...sourceIds]}::uuid[]) as requested(id)
    left join lateral (${selectReferenceBinding(tx, tx`requested.id`, organizationId)}) b on true
    left join allrice_storage_objects o on o.id=b.origin_object_id and o.organization_id=${organizationId}
      and o.state='ready' and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
      and exists(select 1 from allrice_workspaces w where w.id=o.workspace_id and w.archived_at is null)
      and not ${brandMediaAiObject(tx, 'o')}
    left join lateral (${selectOriginReference(tx, tx`o.id`)}) ref on true
    left join lateral (${selectLegacyReferenceOrigins(tx, tx`requested.id`, organizationId)}) old
      on b.origin_object_id is null
  `;
  const memberships = await readContentWorkspaceMemberships(tx, principal, [
    ...new Set(
      rows.flatMap((row) =>
        row.workspace_id && row.workspace_id !== workspaceId
          ? [row.workspace_id]
          : [],
      ),
    ),
  ]);
  memberships.set(workspaceId, principal.writable);
  const policies = await readWorkbenchFilePolicies(tx, principal, [
    ...new Set(rows.flatMap((row) => (row.object_id ? [row.object_id] : []))),
  ]);
  const retainedOrigins = new Map<string, ContentOwnership>();
  for (const row of rows) {
    if (
      row.object_id &&
      !policies.has(row.object_id) &&
      row.ownership &&
      row.status === 'active' &&
      !row.legacy_company_asset_id
    )
      retainedOrigins.set(
        row.object_id,
        ContentOwnershipSchema.parse(row.ownership),
      );
  }
  const retainedAccess = await readContentOwnershipAccess(tx, principal, [
    ...retainedOrigins.values(),
  ]);
  for (const row of rows) {
    if (!row.bound && !row.owner_id) continue;
    const writable = row.workspace_id
      ? memberships.get(row.workspace_id)
      : undefined;
    const owner = row.owner_id === userId && writable !== undefined;
    let access = { canRead: owner, canMaintain: owner && writable === true };
    if (row.object_id) {
      const policy = policies.get(row.object_id);
      if (policy) {
        access = {
          canRead: owner && policy.canRead,
          canMaintain: owner && policy.canMaintain,
        };
      } else if (row.ownership) {
        const ownership = retainedOrigins.get(row.object_id);
        const retained = ownership && retainedAccess.get(ownership);
        access = {
          canRead: retained ? retained.canRead : false,
          canMaintain: retained ? retained.canMaintain : false,
        };
      }
    }
    const prior = result.get(row.source_id);
    result.set(row.source_id, {
      canRead: access.canRead && (prior?.canRead ?? true),
      canMaintain: access.canMaintain && (prior?.canMaintain ?? true),
    });
  }
  return result;
}

/** Explicit snapshots do not become a durable authorization bypass. */
export async function workbenchReferenceAccess(
  context: ContentIdentity,
  sourceId: string,
  sql: FilePolicyDatabase,
  lockForWrite = false,
) {
  if (!(await workbenchFileSchemaReady(sql))) return null;
  const [binding] = await sql<{ origin_object_id: string }[]>`
    ${selectReferenceBinding(sql, sourceId, context.organizationId)}
  `;
  if (binding)
    return workbenchOriginFileAccess(
      context,
      binding.origin_object_id,
      sql,
      lockForWrite,
    );
  const origins = await sql<{ owner_id: string; workspace_id: string }[]>`
    ${selectLegacyReferenceOrigins(sql, sourceId, context.organizationId)}
  `;
  if (!origins.length) return null;
  let canMaintain = true;
  for (const origin of origins) {
    const principal = await readContentPrincipal(
      { ...context, workspaceId: origin.workspace_id },
      sql,
      lockForWrite,
    );
    if (principal?.userId !== origin.owner_id)
      return { canRead: false, canMaintain: false };
    canMaintain &&= principal.writable;
  }
  // A finished retained snapshot keeps its existing lifetime even if the
  // original bytes are later deleted; current owner membership still applies.
  return { canRead: true, canMaintain };
}
