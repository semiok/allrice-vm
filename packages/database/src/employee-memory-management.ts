import type { Sql, TransactionSql } from 'postgres';
import {
  EmployeeMemoryCountsSchema,
  EmployeeMemoryDetailResponseSchema,
  EmployeeMemoryListSchema,
  EmployeeMemoryPendingPageQuerySchema,
  EmployeeMemoryRecordSchema,
  MemorySourceViewProjectionSchema,
  UuidSchema,
  employeeMemoryPendingPageSize,
  type RequestContext,
} from '@allrice/contracts';
import {
  activeMemory,
  qualifiedResidentRows,
  residentCandidates,
} from './workspace/employee-memory-read.ts';
import { residentNativeSourceQualifier } from './memory-runtime-workflow.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  EmployeeMemoryContractChanged,
  EmployeeMemoryConflict,
  employeeMemoryScope,
  memoryPairDigest,
  ordinaryMemoryPredicate,
  type EmployeeMemoryScope,
} from './workspace/employee-memory.ts';
export { ordinaryMemoryPredicate } from './workspace/employee-memory.ts';
import {
  requireTenantAdministrationAuthority,
  requireTenantAdministrationTarget,
} from './tenant-administration.ts';

export type PersonalMemoryRow = {
  id: string;
  summary: string | null;
  details: string | null;
  revision: number;
  lifecycle_state: string;
  trust_level: string;
  metadata?: Record<string, unknown>;
  source_label?: string;
  captured_at: Date;
  updated_at: Date;
};

export function mapEmployeeMemoryRecord(row: PersonalMemoryRow) {
  if (row.summary === null) throw new EmployeeMemoryContractChanged();
  return EmployeeMemoryRecordSchema.parse({
    id: row.id,
    summary: row.summary,
    details: row.details,
    hasDetails: row.details !== null,
    state:
      row.lifecycle_state === 'durable' &&
      (row.trust_level === 'user_confirmed' ||
        (row.trust_level === 'derived' &&
          row.metadata?.memoryWriteVersion === 3))
        ? 'active'
        : 'pending',
    revision: row.revision,
    pairDigest: memoryPairDigest({
      summary: row.summary,
      details: row.details,
    }),
    capturedAt: row.captured_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
}

function projectEmployeeMemoryRow(row: PersonalMemoryRow) {
  const { details, ...record } = mapEmployeeMemoryRecord(row);
  return { ...record, hasDetails: details !== null };
}

export async function lockEmployeeMemoryOrder(
  tx: Sql | TransactionSql,
  scope: EmployeeMemoryScope,
) {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`memory-order:${scope.organizationId}:${scope.ownerId}:${scope.instanceId}`},0))`;
}

export function collectionPredicate(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  return tx`${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null`;
}
export async function memoryCatalog(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  const [row] = await tx<
    { active: number; pending: number; version: string; ordering: string }[]
  >`
 select count(*) filter(where ${activeMemory(tx)})::int active,count(*) filter(where (${activeMemory(tx)}) is not true)::int pending,
 'sha256:'||encode(sha256(convert_to(coalesce(string_agg(m.id::text||'/'||m.revision::text,',' order by m.id),''),'UTF8')),'hex') version,
 coalesce(bit_xor(hashtextextended(m.id::text||'/'||greatest(m.updated_at,m.last_recalled_at)::text||'/'||m.captured_at::text,0)),0)::text ordering
 from allrice_memories m where ${collectionPredicate(tx, scope)}`;
  return row!;
}
export async function employeeMemoryCounts(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  const [counts] =
    await tx`select count(*) filter(where ${activeMemory(tx)})::int active,
 count(*) filter(where (${activeMemory(tx)}) is not true)::int pending from allrice_memories m where ${collectionPredicate(tx, scope)}`;
  return EmployeeMemoryCountsSchema.parse(counts);
}
type ManagedMemoryRow = PersonalMemoryRow & {
  source_type: string;
  source_label: string;
};

async function readManagedRows(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId: string,
) {
  return tx<
    ManagedMemoryRow[]
  >`select m.id,m.summary,m.details,m.revision,m.lifecycle_state,m.trust_level,m.captured_at,m.updated_at,m.source_type,m.source_label,m.metadata
    from allrice_memories m where ${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null
      and (m.expires_at is null or m.expires_at>clock_timestamp())
      ${memoryId ? tx`and m.id=${memoryId}` : tx``}
    order by case when m.lifecycle_state='durable' and m.trust_level='user_confirmed' then m.updated_at else m.captured_at end desc,m.id desc`;
}

async function readManagedSource(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId: string,
) {
  const [row] = await readManagedRows(tx, scope, memoryId);
  if (!row) throw new DataAccessError('not_found');
  // Preserve detail's V2 record validation without exposing its body or CAS.
  const memory = mapEmployeeMemoryRecord(row);
  const source = MemorySourceViewProjectionSchema.safeParse({
    sourceType: row.source_type,
    sourceLabel: row.source_label,
    capturedAt: memory.capturedAt,
  });
  if (!source.success) throw new EmployeeMemoryContractChanged();
  return source.data;
}

async function readManaged(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId?: string,
  query: unknown = {},
) {
  if (memoryId) {
    const [row] = await readManagedRows(tx, scope, memoryId);
    if (!row) throw new DataAccessError('not_found');
    return { schemaVersion: 2 as const, memory: mapEmployeeMemoryRecord(row) };
  }
  const {
    activeCursor,
    pendingCursor,
    search = '',
    pageVersion: expected,
  } = EmployeeMemoryPendingPageQuerySchema.parse(query);
  const { active, pending, version, ordering } = await memoryCatalog(tx, scope);
  const pageVersion = runtimePolicyDigest({ version, ordering, scope, search });
  if ((activeCursor || pendingCursor) && expected !== pageVersion)
    throw new EmployeeMemoryConflict();
  const resident = await qualifiedResidentRows(
    tx,
    scope,
    await residentCandidates(tx, scope),
    residentNativeSourceQualifier(tx, scope, false),
    { lock: false },
  );
  const selected = new Set(resident.map((row) => row.id));
  function page(isActive: boolean, cursor?: string) {
    const [time, id] = cursor?.split('/') ?? [];
    const order = isActive
      ? tx`greatest(m.updated_at,m.last_recalled_at)`
      : tx`m.captured_at`;
    return tx`
 select ${isActive}::boolean as live,m.id,m.summary,m.details,m.revision,m.lifecycle_state,m.trust_level,m.captured_at,m.updated_at,m.source_label,m.metadata,
 to_char(${order} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') stamp
 from allrice_memories m where ${collectionPredicate(tx, scope)}
 and (m.expires_at is null or m.expires_at>transaction_timestamp())
 and ${isActive ? activeMemory(tx) : tx`not (m.lifecycle_state='durable' and m.trust_level='user_confirmed') and (${activeMemory(tx)}) is not true`}
 ${search ? tx`and (strpos(lower(m.summary),lower(${search}))>0 or strpos(lower(m.details),lower(${search}))>0)` : tx``}
 ${cursor ? tx`and (${order},m.id)<(${time!}::text::timestamptz,${id!}::uuid)` : tx``}
 order by ${order} desc,m.id desc limit ${employeeMemoryPendingPageSize + 1}`;
  }
  // One round trip for both independent keysets. Order the bounded union explicitly.
  const both = await tx<
    (ManagedMemoryRow & { stamp: string; live: boolean })[]
  >`
    (${page(true, activeCursor)}) union all (${page(false, pendingCursor)}) order by stamp desc,id desc`;
  function project(isActive: boolean) {
    const rows = both.filter((row) => row.live === isActive);
    const more = rows.length > employeeMemoryPendingPageSize;
    if (more) rows.pop();
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        ...projectEmployeeMemoryRow(row),
        resident: selected.has(row.id),
        sourceLabel: isActive
          ? row.trust_level === 'user_confirmed'
            ? '我添加'
            : 'AI 记住'
          : '历史草稿',
      })),
      cursor: more && last ? last.stamp + '/' + last.id : null,
    };
  }
  const a = project(true),
    b = project(false);
  return EmployeeMemoryListSchema.parse({
    schemaVersion: 2,
    workspaceId: scope.workspaceId,
    instanceId: scope.instanceId,
    counts: { active, pending },
    active: a.items,
    pending: b.items,
    nextActiveCursor: a.cursor,
    nextPendingCursor: b.cursor,
    collectionVersion: version,
    pageVersion,
  });
}
export async function listPersonalEmployeeMemories(
  context: RequestContext,
  workspaceInput: string,
  instanceInput: string,
  query: unknown = {},
) {
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const scope = await employeeMemoryScope(
        context,
        UuidSchema.parse(workspaceInput),
        UuidSchema.parse(instanceInput),
        tx,
      );
      return EmployeeMemoryListSchema.parse(
        await readManaged(tx, scope, undefined, query),
      );
    },
  );
}

export async function getPersonalEmployeeMemory(
  context: RequestContext,
  workspaceInput: string,
  instanceInput: string,
  memoryInput: string,
) {
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const scope = await employeeMemoryScope(
        context,
        UuidSchema.parse(workspaceInput),
        UuidSchema.parse(instanceInput),
        tx,
      );
      return EmployeeMemoryDetailResponseSchema.parse(
        await readManaged(tx, scope, UuidSchema.parse(memoryInput)),
      );
    },
  );
}

export async function getPersonalEmployeeMemorySource(
  context: RequestContext,
  workspaceInput: string,
  instanceInput: string,
  memoryInput: string,
) {
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const scope = await employeeMemoryScope(
        context,
        UuidSchema.parse(workspaceInput),
        UuidSchema.parse(instanceInput),
        tx,
      );
      return readManagedSource(tx, scope, UuidSchema.parse(memoryInput));
    },
  );
}

/** Real administrator authority, never a forged owner context. Every successful
 * list/detail/source read writes its own body-free audit in the transaction. */
async function readAdmin(
  context: RequestContext,
  organizationInput: string,
  ownerInput: string,
  instanceInput: string,
  memoryInput?: string,
  view: 'memory' | 'source' = 'memory',
  query: unknown = {},
) {
  const organizationId = UuidSchema.parse(organizationInput),
    ownerId = UuidSchema.parse(ownerInput),
    instanceId = UuidSchema.parse(instanceInput);
  const memoryId =
    memoryInput === undefined ? undefined : UuidSchema.parse(memoryInput);
  return getDatabase().begin('isolation level repeatable read', async (tx) => {
    await requireTenantAdministrationAuthority(context, tx);
    await requireTenantAdministrationTarget(tx, organizationId, null);
    const [instance] = await tx<
      { workspace_id: string; employee_id: string }[]
    >`
      select i.workspace_id,a.employee_id from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      join allrice_workspaces w on w.id=i.workspace_id and w.organization_id=i.organization_id
      where i.id=${instanceId} and i.organization_id=${organizationId} and i.owner_id=${ownerId} and w.archived_at is null
        and exists(select 1 from allrice_memberships m where m.organization_id=i.organization_id and m.user_id=i.owner_id)`;
    if (!instance) throw new DataAccessError('not_found');
    const scope = {
      organizationId,
      ownerId,
      instanceId,
      workspaceId: instance.workspace_id,
      employeeId: instance.employee_id,
    };
    const result =
      view === 'source'
        ? await readManagedSource(tx, scope, UuidSchema.parse(memoryId))
        : await readManaged(tx, scope, memoryId, query);
    const returnedCount =
      'active' in result ? result.active.length + result.pending.length : 1;
    await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${organizationId},${instance.workspace_id},${context.actor.id},'employee_memory.admin_read',${memoryId ? 'memory' : 'employee_instance'},${memoryId ?? instanceId},'recorded','administrator_memory_read',${context.requestId},
        ${tx.json({ ownerId, instanceId, schemaVersion: 2, returnedCount, ...(memoryId ? { memoryId } : {}) })})`;
    return result;
  });
}

export async function listAdminEmployeeMemories(
  context: RequestContext,
  organizationInput: string,
  ownerInput: string,
  instanceInput: string,
  query: unknown = {},
) {
  return EmployeeMemoryListSchema.parse(
    await readAdmin(
      context,
      organizationInput,
      ownerInput,
      instanceInput,
      undefined,
      'memory',
      query,
    ),
  );
}
export async function getAdminEmployeeMemory(
  context: RequestContext,
  organizationInput: string,
  ownerInput: string,
  instanceInput: string,
  memoryInput: string,
) {
  return EmployeeMemoryDetailResponseSchema.parse(
    await readAdmin(
      context,
      organizationInput,
      ownerInput,
      instanceInput,
      memoryInput,
    ),
  );
}

export async function getAdminEmployeeMemorySource(
  context: RequestContext,
  organizationInput: string,
  ownerInput: string,
  instanceInput: string,
  memoryInput: string,
) {
  return MemorySourceViewProjectionSchema.parse(
    await readAdmin(
      context,
      organizationInput,
      ownerInput,
      instanceInput,
      memoryInput,
      'source',
    ),
  );
}
