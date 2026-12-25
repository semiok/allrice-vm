import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import type { RequestContext } from '@allrice/contracts';
import {
  ThreadDiagnosticRow,
  type ThreadDiagnosticsQuery,
} from '@allrice/contracts/thread-diagnostics';
import { getDiagnosticsDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import {
  lockCurrentPlatformAdminSession,
  requireCurrentPlatformAdmin,
} from '../platform-authority.ts';
import { withDEntryAccountReadPublication } from '../d-entry-account-host.ts';

export { recordThreadDiagnostic, threadDiagnosticScope } from './collector.ts';

const pageSize = 40;
type Db = ReturnType<typeof getDiagnosticsDatabase>;
type Row = Omit<ThreadDiagnosticRow, 'at'> & { at: Date };
type Metadata = Row & {
  source: ThreadDiagnosticRow['source'];
  stage: string | null;
  durationMs: number | null;
  phases: Record<string, number>;
};
type DetailRow = Metadata & {
  workspaceId: string | null;
  personId: string | null;
  vmId: string | null;
};

const formatRow = (row: Row): ThreadDiagnosticRow =>
  ThreadDiagnosticRow.parse({
    id: row.id,
    at: row.at.toISOString(),
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    threadId: row.threadId,
    category: row.category,
    status: row.status,
    code: row.code,
    source: row.source,
  });

function diagnosticPeriod(db: Db, input: ThreadDiagnosticsQuery) {
  return db`d.occurred_at >= (${input.from}::date::timestamp at time zone 'Asia/Shanghai')
    and d.occurred_at < ((${input.through}::date + 1)::timestamp at time zone 'Asia/Shanghai')
    and d.category is not null`;
}

/** Shared by the administration query and its isolated EXPLAIN evidence. */
export function threadDiagnosticsPageQuery(
  db: Db,
  input: ThreadDiagnosticsQuery,
) {
  return db<(Row & { count: number })[]>`
    with latest as (
      select distinct on (d.organization_id, d.workspace_id, d.person_id,
        d.thread_id, case when d.thread_id is null then d.id end)
        d.id, d.occurred_at, d.organization_id, d.thread_id, d.category,
        d.status, d.code, d.source
      from allrice_thread_diagnostics d
      where ${diagnosticPeriod(db, input)}
        ${input.organizationId ? db`and d.organization_id = ${input.organizationId}` : db``}
        ${input.category ? db`and d.category = ${input.category}` : db``}
      order by d.organization_id, d.workspace_id, d.person_id,
        d.thread_id, case when d.thread_id is null then d.id end,
        d.occurred_at desc, d.id desc
    ), counted as (
      select *, count(*) over ()::int as count from latest
      ${input.status ? db`where status = ${input.status}` : db``}
    )
    select d.id, d.occurred_at as at, d.organization_id as "organizationId",
      o.name as "organizationName", d.thread_id as "threadId",
      d.category, d.status, d.code, d.source, d.count
    from counted d
    left join allrice_organizations o on o.id=d.organization_id
    ${input.cursor ? db`where (d.occurred_at, d.id) < (${input.cursor.at}::timestamptz, ${input.cursor.id})` : db``}
    order by d.occurred_at desc, d.id desc limit ${pageSize + 1}
  `;
}

export async function listThreadDiagnostics(
  context: RequestContext,
  input: ThreadDiagnosticsQuery,
  db: Db = getDiagnosticsDatabase(),
) {
  await requireCurrentPlatformAdmin(context, db, false);
  const totals = input.summary
    ? await db<{ category: ThreadDiagnosticRow['category']; count: number }[]>`
    select d.category, count(distinct (d.organization_id, d.workspace_id, d.person_id,
      d.thread_id, case when d.thread_id is null then d.id end))::int as count
    from allrice_thread_diagnostics d where ${diagnosticPeriod(db, input)}
    group by d.category`
    : null;
  const rows = await threadDiagnosticsPageQuery(db, input);
  await requireCurrentPlatformAdmin(context, db, false);
  const visible = rows.slice(0, pageSize);
  const last = visible.at(-1);
  return {
    totals,
    count: visible[0]?.count ?? 0,
    rows: visible.map(formatRow),
    next:
      rows.length > pageSize && last
        ? { at: last.at.toISOString(), id: last.id }
        : null,
  };
}

export async function readThreadDiagnosticTarget(
  context: RequestContext,
  id: string,
  db: Db = getDiagnosticsDatabase(),
) {
  await requireCurrentPlatformAdmin(context, db, false);
  const [row] = await db<DetailRow[]>`
    select d.id, d.occurred_at as at, d.organization_id as "organizationId",
      o.name as "organizationName", d.workspace_id as "workspaceId",
      d.thread_id as "threadId", d.person_id as "personId", d.vm_id as "vmId",
      d.source, d.category, d.status, d.code, d.stage, d.duration_ms as "durationMs",
      d.phases
    from allrice_thread_diagnostics d
    left join allrice_organizations o on o.id=d.organization_id
    where d.id=${id} and d.category is not null
  `;
  if (!row) throw new DataAccessError('not_found');
  const diagnostic = formatRow(row);
  const recent =
    row.threadId && row.organizationId && row.workspaceId && row.personId
      ? await db<
          Pick<
            Metadata,
            'id' | 'source' | 'at' | 'code' | 'stage' | 'durationMs' | 'phases'
          >[]
        >`
      select id, source, occurred_at as at, code, stage, duration_ms as "durationMs", phases
      from allrice_thread_diagnostics
      where organization_id=${row.organizationId} and workspace_id=${row.workspaceId}
        and person_id=${row.personId} and thread_id=${row.threadId}
        and (occurred_at, id) <= (${row.at}, ${row.id})
        and id<>${row.id}
      order by occurred_at desc, id desc limit 127
    `
      : [];
  // Exact owner and root are resolved separately. No request may supply a native id or path.
  return { diagnostic, scope: row, observations: [...recent.reverse(), row] };
}

export type ThreadDiagnosticTarget = Awaited<
  ReturnType<typeof readThreadDiagnosticTarget>
>;

/** A diagnostics row never confers authority over its native name or any disk.
 * The immutable root and retained VM must still have the same full scope. */
export async function readThreadJournalPin(
  diagnosticId: string,
  db: postgres.ISql = getDiagnosticsDatabase(),
  forPublication = false,
) {
  const pins = await db<
    {
      vmId: string;
      organizationId: string;
      personId: string;
      nativeSessionId: string;
      cwd: string;
      phase: string;
      diskTier: 'warm' | 'cold';
      leaseEpoch: string;
      instanceId: string | null;
      leased: boolean;
      egress: boolean;
    }[]
  >`
    select s.vm_id as "vmId", s.organization_id as "organizationId",
      s.person_id as "personId", s.native_session_id as "nativeSessionId", s.cwd,
      v.phase, v.disk_tier as "diskTier", v.lease_epoch::text as "leaseEpoch",
      v.instance_id as "instanceId",
      (v.lease_owner is not null) as leased,
      (v.egress_receipt is not null) as egress
    from allrice_thread_diagnostics d
    join allrice_d_entry_employee_sessions s on s.thread_id=d.thread_id
      and s.organization_id=d.organization_id and s.workspace_id=d.workspace_id
      and s.person_id=d.person_id and (d.vm_id is null or d.vm_id=s.vm_id)
      and s.parent_native_session_id is null
    join allrice_workspaces w on w.id=s.workspace_id and w.organization_id=s.organization_id
      and w.archived_at is null
    join person_virtual_machines v on v.vm_id=s.vm_id and v.person_id=s.person_id
      and v.organization_id=s.organization_id and v.disk_retained
    join allrice_chat_sessions c on c.id=s.thread_id and c.organization_id=s.organization_id
      and c.workspace_id=s.workspace_id and c.owner_id=s.person_id
      and c.employee_instance_id=s.employee_instance_id and c.archived_at is null
      and c.visibility='private' and c.execution_generation='4.0'
    join allrice_organizations o on o.id=s.organization_id and o.archived_at is null
    where d.id=${diagnosticId} and d.category is not null
    limit 2
    ${forPublication ? db`for share of o,w,v,c,s nowait` : db``}
  `;
  return pins.length === 1 ? pins[0]! : null;
}
export type ThreadJournalPin = NonNullable<
  Awaited<ReturnType<typeof readThreadJournalPin>>
>;

/** Internal publication proof. No address fields travel to the browser. */
export function threadJournalPublicationKey(pin: ThreadJournalPin) {
  return createHash('sha256').update(JSON.stringify(pin)).digest('hex');
}

export async function publishThreadTrajectory(
  context: RequestContext,
  diagnosticId: string,
  pin: string | null,
  portalExpiresAt: number | undefined,
  signal: AbortSignal,
  enqueue: () => void,
) {
  return publishThreadDiagnostics(
    context,
    portalExpiresAt,
    signal,
    enqueue,
    pin ? { diagnosticId, pin } : undefined,
  );
}

export async function publishThreadDiagnostics(
  context: RequestContext,
  portalExpiresAt: number | undefined,
  signal: AbortSignal,
  enqueue: () => void,
  target?: { diagnosticId: string; pin: string },
) {
  await withDEntryAccountReadPublication(
    getDiagnosticsDatabase(),
    signal,
    async (tx, publication) => {
      const expiresAt = await lockCurrentPlatformAdminSession(context, tx);
      if (target) {
        // Platform operator first. Target locks fail immediately if a tenant or
        // VM writer holds conflicting locks. No socket wait occurs in this scope.
        const current = await readThreadJournalPin(
          target.diagnosticId,
          tx,
          true,
        );
        if (!current || threadJournalPublicationKey(current) !== target.pin)
          throw new DataAccessError('not_found');
      }
      publication.publish(() => {
        if (
          performance.now() >= expiresAt ||
          (portalExpiresAt !== undefined && Date.now() >= portalExpiresAt)
        )
          throw new DataAccessError('authentication_required');
        enqueue();
      });
    },
  );
}
