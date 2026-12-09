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
import { z } from 'zod';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  EmployeeMemoryContractChanged,
  EmployeeMemoryLimitReached,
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
      row.lifecycle_state === 'durable' && row.trust_level === 'user_confirmed'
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

export async function employeeMemoryCounts(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  const [counts] = await tx<{ active: number; pending: number }[]>`
    select count(*) filter(where m.lifecycle_state='durable' and m.trust_level='user_confirmed')::integer active,
      count(*) filter(where not (m.lifecycle_state='durable' and m.trust_level='user_confirmed'))::integer pending
    from allrice_memories m where ${ordinaryMemoryPredicate(tx, scope)}
      and m.archived_at is null and (m.expires_at is null or m.expires_at>clock_timestamp())`;
  if (counts!.active > 100) throw new EmployeeMemoryContractChanged();
  return EmployeeMemoryCountsSchema.parse({ ...counts, maxActive: 100 });
}

/** Caller holds the existing same-scope foreground serial point. Background
 * candidate producers never acquire that lock or consume an active place. */
export async function assertEmployeeMemoryAdmission(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  const counts = await employeeMemoryCounts(tx, scope);
  if (counts.active === 100) throw new EmployeeMemoryLimitReached();
}

type ManagedMemoryRow = PersonalMemoryRow & {
  source_type: string;
  source_label: string;
};

async function readManagedRows(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId?: string,
) {
  return tx<
    ManagedMemoryRow[]
  >`select m.id,m.summary,m.details,m.revision,m.lifecycle_state,m.trust_level,m.captured_at,m.updated_at,m.source_type,m.source_label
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
) {
  const rows = await readManagedRows(tx, scope, memoryId);
  if (memoryId) {
    if (!rows[0]) throw new DataAccessError('not_found');
    return {
      schemaVersion: 2 as const,
      memory: mapEmployeeMemoryRecord(rows[0]),
    };
  }
  const projected = rows.map(projectEmployeeMemoryRow);
  const active = projected.filter((row) => row.state === 'active');
  const pending = projected.filter((row) => row.state === 'pending');
  if (active.length > 100) throw new EmployeeMemoryContractChanged();
  return EmployeeMemoryListSchema.parse({
    schemaVersion: 2,
    workspaceId: scope.workspaceId,
    instanceId: scope.instanceId,
    counts: { active: active.length, pending: pending.length, maxActive: 100 },
    active,
    pending,
  });
}

export async function listPersonalEmployeeMemories(
  context: RequestContext,
  workspaceInput: string,
  instanceInput: string,
  query: unknown = {},
) {
  const { pendingCursor } = EmployeeMemoryPendingPageQuerySchema.parse(query);
  const [capturedAt, beforeId] = pendingCursor?.split('/') ?? [];
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const scope = await employeeMemoryScope(
        context,
        UuidSchema.parse(workspaceInput),
        UuidSchema.parse(instanceInput),
        tx,
      );
      const selected = tx`m.id,m.summary,m.details,m.revision,m.lifecycle_state,m.trust_level,m.captured_at,m.updated_at`;
      const scoped = tx`${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null
        and (m.expires_at is null or m.expires_at>transaction_timestamp())`;
      const candidates = tx`${scoped}
        and not (m.lifecycle_state='durable' and m.trust_level='user_confirmed')`;
      // Hold all three projections to the same authority/expiry snapshot.
      const active = await tx<PersonalMemoryRow[]>`
        select ${selected} from allrice_memories m where ${scoped}
          and m.lifecycle_state='durable' and m.trust_level='user_confirmed'
        order by m.updated_at desc,m.id desc limit 101`;
      if (active.length > 100) throw new EmployeeMemoryContractChanged();
      // Detect replacements and edits between otherwise independent pages
      // in the same scan that supplies the exact pending total.
      const [catalog] = await tx<{ pending: number; version: string }[]>`
        select count(*)::integer pending,
          lpad(to_hex(coalesce(bit_xor(hashtextextended(
            m.id::text || '/' || m.revision::text || '/' || m.captured_at::text, 0
          )), 0)), 16, '0') version
        from allrice_memories m
        where ${candidates}`;
      // Keep the cursor parameter as text on the wire. Binding it as a
      // timestamptz makes postgres.js round it through a JavaScript Date.
      const pending = await tx<
        (PersonalMemoryRow & { cursor_timestamp: string })[]
      >`
        select ${selected},
          to_char(m.captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cursor_timestamp
        from allrice_memories m where ${candidates}
          ${pendingCursor ? tx`and (m.captured_at,m.id) < (${capturedAt!}::text::timestamptz,${beforeId!}::uuid)` : tx``}
        order by m.captured_at desc,m.id desc limit ${employeeMemoryPendingPageSize + 1}`;
      const hasMore = pending.length > employeeMemoryPendingPageSize;
      if (hasMore) pending.pop();
      const last = pending.at(-1);
      return EmployeeMemoryListSchema.parse({
        schemaVersion: 2,
        workspaceId: scope.workspaceId,
        instanceId: scope.instanceId,
        counts: {
          active: active.length,
          pending: catalog!.pending,
          maxActive: 100,
        },
        active: active.map(projectEmployeeMemoryRow),
        pending: pending.map(projectEmployeeMemoryRow),
        ...((hasMore || pendingCursor) && {
          pendingCatalogVersion: catalog!.version,
          nextPendingCursor:
            hasMore && last ? `${last.cursor_timestamp}/${last.id}` : null,
        }),
      });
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
        : await readManaged(tx, scope, memoryId);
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
  z.object({}).strict().parse(query);
  return EmployeeMemoryListSchema.parse(
    await readAdmin(context, organizationInput, ownerInput, instanceInput),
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
