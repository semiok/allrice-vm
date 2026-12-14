import {
  memoryIndexMaxPins,
  memoryResidentPrefix,
  PersonalMemoryPairSchema,
  type MemoryIndexPin,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { getDatabase } from '../core/client.ts';
import { ordinaryMemoryPredicate } from './employee-memory-primitives.ts';
import type { EmployeeMemoryScope } from './employee-memory.ts';
import { qualifyMemoryOrigins, type SourceQualifier } from '../memory-pins.ts';
type Query = Sql | TransactionSql;
export function activeMemory(sql: Query) {
  return sql`m.lifecycle_state='durable' and (m.trust_level='user_confirmed' or
  (m.trust_level='derived' and m.metadata->>'memoryWriteVersion'='3'))`;
}
export function personalMemoryIndexReadPredicate(
  sql: Query,
  scope: EmployeeMemoryScope,
) {
  return sql`${ordinaryMemoryPredicate(sql, scope)} and m.archived_at is null and ${activeMemory(sql)}
 and (m.expires_at is null or m.expires_at>clock_timestamp())`;
}
type Light = {
  id: string;
  revision: number;
  summary: string;
  hasDetails: boolean;
};
export async function residentPrefix(
  sql: Query,
  scope: EmployeeMemoryScope,
  native = true,
) {
  const rows = await sql<
    Light[]
  >`select m.id,m.revision,m.summary,m.details is not null "hasDetails"
 from allrice_memories m where ${personalMemoryIndexReadPredicate(sql, scope)}
 order by greatest(m.updated_at,m.last_recalled_at) desc,m.id desc limit ${memoryIndexMaxPins + 1}`;
  const prefix = memoryResidentPrefix(
    rows,
    native ? 'mcp__allrice__memory_read' : 'workspace_memory_read',
  );
  return { prefix, overflow: prefix.length < rows.length };
}
export async function residentRows(
  sql: Query,
  scope: EmployeeMemoryScope,
  native: boolean,
) {
  const { prefix, overflow } = await residentPrefix(sql, scope, native);
  const rows = prefix.length
    ? await sql<
        (Light & {
          details: string | null;
          source_type: string;
          source_id: string | null;
          native_source: boolean;
          metadata: Record<string, unknown>;
        })[]
      >`
 select m.id,m.summary,m.revision,m.details,m.source_id,m.source_type,m.metadata,m.metadata ? 'allriceEmployeeMemoryV4' native_source
 from unnest(${prefix.map((p) => p.id)}::uuid[],${prefix.map((p) => p.revision)}::int[]) with ordinality p(id,revision,n)
 join allrice_memories m on m.id=p.id and m.revision=p.revision
 where ${personalMemoryIndexReadPredicate(sql, scope)} order by p.n`
    : [];
  if (rows.length !== prefix.length) throw Error('MEMORY_CONTEXT_UNAVAILABLE');
  return { rows, overflow };
}

export async function residentCandidates(
  sql: Query,
  scope: EmployeeMemoryScope,
  id?: string,
) {
  return sql<
    (Light & {
      details: string | null;
      source_type: string;
      source_id: string | null;
      native_source: boolean;
      metadata: Record<string, unknown>;
    })[]
  >`
  select m.id,m.revision,m.summary,m.details,m.details is not null "hasDetails",
    m.source_type,m.source_id,m.metadata,m.metadata ? 'allriceEmployeeMemoryV4' native_source
  from allrice_memories m join allrice_memory_revisions r
    on r.memory_id=m.id and r.organization_id=m.organization_id and r.workspace_id=m.workspace_id
    and r.revision=m.revision and r.summary=m.summary and r.details is not distinct from m.details
  where ${personalMemoryIndexReadPredicate(sql, scope)}
    ${id ? sql`and m.id=${id}` : sql``}
  order by greatest(m.updated_at,m.last_recalled_at) desc,m.id desc limit ${memoryIndexMaxPins + 1}`;
}

/** Only new resident selections may admit a proven independent archive.
 * Apply proof and pair validation before numbering or spending byte budget. */
export async function qualifiedResidentRows(
  sql: Query,
  scope: EmployeeMemoryScope,
  candidates: Awaited<ReturnType<typeof residentCandidates>>,
  {
    qualify,
    lock,
    lockedPrincipal,
    keepFileForStrictPinCheck = false,
  }: (
    { lock: false; qualify?: never } | { lock: true; qualify: SourceQualifier }
  ) & {
    lockedPrincipal?: Parameters<
      typeof qualifyMemoryOrigins
    >[3]['lockedPrincipal'];
    keepFileForStrictPinCheck?: boolean;
  },
) {
  const { permitted, archive } = await qualifyMemoryOrigins(
    sql,
    scope,
    candidates,
    {
      qualify,
      sourceMode: 'resident',
      lock,
      lockedPrincipal,
    },
  );
  const eligible = candidates.filter((row) => {
    if (
      !permitted(row) &&
      !(
        keepFileForStrictPinCheck &&
        !row.native_source &&
        row.source_type === 'file'
      )
    )
      return false;
    const pair = PersonalMemoryPairSchema.safeParse({
      summary: row.summary,
      details: row.details,
    });
    return (
      pair.success &&
      pair.data.summary === row.summary &&
      pair.data.details === row.details
    );
  });
  const prefix = memoryResidentPrefix(eligible, 'mcp__allrice__memory_read');
  return eligible.slice(0, prefix.length).map((row) => ({
    ...row,
    sourceArchive: row.native_source ? archive(row) : undefined,
  }));
}

// Run after the reader released its connection. Recency is advisory.
export async function touchRecalled(pin: MemoryIndexPin | undefined) {
  if (!pin) return;
  try {
    await getDatabase()`with target as (select id from allrice_memories where id=${pin.id}
 and revision=${pin.revision} and archived_at is null for update nowait)
 update allrice_memories m set last_recalled_at=clock_timestamp(),recall_count=recall_count+1 from target t where m.id=t.id`;
  } catch (error) {
    if ((error as { code?: string }).code !== '55P03') throw error;
  }
}
