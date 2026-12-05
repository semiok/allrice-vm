import {
  memoryInstanceForRun,
  memoryScopeForRun,
  memoryPairDigest,
} from './workspace/employee-memory.ts';
import { personalMemoryIndexReadPredicate } from './workspace/employee-memory-read.ts';
import type postgres from 'postgres';
import {
  RunMemoryContextV2StateSchema,
  EmployeeDocumentsV2Schema,
  PersonalMemoryPairSchema,
  MemoryOrdinalInputSchema,
  hasMemoryIndexReadTool,
  memoryIndexDisclosureOrdinals,
  renderMemoryDetailV2,
  type MemoryIndexPin,
  type RunMemoryContextV2State,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { employeeAccessTransaction } from './employees/employee-access-cancellation.ts';
import { resolveEmployeeSessionInstance } from './employees/employee-instances.ts';
import {
  assertMemoryWorker,
  MemoryWorkerAuthorityError,
  type MemoryRunScope,
  type MemoryWorker,
} from './memory-worker-authority.ts';
import { runtimePolicyDigest } from './runtime-policy.ts';
import {
  renderPinnedMemoryDetailV2,
  renderPinnedMemoryIndexV2,
} from './memory-context-render.ts';
import {
  canDiscloseLegacyRunMemory,
  nativeMemoryMetadataKey,
  type LegacyMemoryDisclosureOrigin,
} from './memory-native-source.ts';

export class MemoryContextError extends Error {
  constructor(
    public readonly code:
      'MEMORY_CONTEXT_UNAVAILABLE' | 'MEMORY_CONTEXT_BUDGET_EXHAUSTED',
  ) {
    super(code);
  }
}
const unavailable = (): never => {
  throw new MemoryContextError('MEMORY_CONTEXT_UNAVAILABLE');
};
function parseState(raw: unknown) {
  const indexed = RunMemoryContextV2StateSchema.safeParse(raw);
  if (indexed.success) {
    if (runtimePolicyDigest(indexed.data.pins) !== indexed.data.initial.digest)
      return unavailable();
    return indexed.data;
  }
  return unavailable();
}
type Tx = postgres.TransactionSql;
export type RunMemoryAuthority = {
  scope: MemoryRunScope;
  worker: MemoryWorker;
};

async function lockMemoryRunPrincipal(tx: Tx, scope: MemoryRunScope) {
  const who = {
    actor: { type: 'user' as const, id: scope.ownerId },
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
  };
  if (!(await readContentPrincipal(who, tx, true))) return unavailable();
  await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`employee-content:${who.organizationId}`},0))`;
  return who;
}

/** Reuse the existing access transaction/lease guard. Serialize on the Run row
 * before reading accounting; no independent scheduler, lock service or ledger. */
async function withRun<T>(
  auth: RunMemoryAuthority,
  read: (tx: Tx, state: unknown, capabilitySnapshot: unknown) => Promise<T>,
) {
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    await tx`set local statement_timeout='5s'`;
    await assertMemoryWorker(tx, auth.scope, auth.worker, true);
    const who = await lockMemoryRunPrincipal(tx, auth.scope);
    const [row] =
      await tx`select er.memory_context_state,er.employee_assignment_id,s.employee_instance_id,
        er.execution_snapshot->'capabilitySnapshot' capability_snapshot,
        coalesce((er.execution_snapshot->'persona'->'source') ? 'task',false) task_source
      from allrice_employee_runs er join allrice_chat_sessions s on s.id=er.session_id
      and s.organization_id=er.organization_id and s.workspace_id=er.workspace_id and s.owner_id=er.owner_id
      where er.run_id=${auth.scope.runId} and s.archived_at is null`;
    if (!row || row.task_source) return unavailable();
    await resolveEmployeeSessionInstance(
      who,
      row.employee_assignment_id,
      row.employee_instance_id ?? undefined,
      tx,
    );
    const result = await read(
      tx,
      row.memory_context_state,
      row.capability_snapshot,
    );
    await assertMemoryWorker(tx, auth.scope, auth.worker, true);
    return result;
  }).catch((error: unknown) => {
    // Keep the public memory refusal contract when the memory-owned lease
    // guard rejects; callers need not know about the retired experience guard.
    if (error instanceof MemoryWorkerAuthorityError) return unavailable();
    throw error;
  });
}

async function save(tx: Tx, runId: string, state: RunMemoryContextV2State) {
  parseState(state);
  await tx`update allrice_employee_runs set memory_context_state=${tx.json(state)} where run_id=${runId}`;
}

function assertFrozenDocument(
  document: string,
  state: RunMemoryContextV2State,
) {
  if (
    runtimePolicyDigest(document) !== state.initial.documentDigest ||
    Buffer.byteLength(document, 'utf8') !== state.initial.bytes
  )
    return unavailable();
}

type StoredPair = { summary: string | null; details: string | null };
type PinnedSource = StoredPair & LegacyMemoryDisclosureOrigin;

function requirePinnedPair(row: StoredPair | undefined, pin: MemoryIndexPin) {
  const pair = PersonalMemoryPairSchema.safeParse(row);
  if (
    !row ||
    !pair.success ||
    pair.data.summary !== row.summary ||
    pair.data.details !== row.details ||
    memoryPairDigest(pair.data) !== pin.pairDigest ||
    (pair.data.details !== null) !== pin.hasDetails
  )
    return unavailable();
  return pair.data;
}

/** Initial assembly is frozen once. A resumed Worker cannot reset tool spend or
 * replace selected content with a new, unaccounted set. Current auth still runs. */
export async function prepareRunMemoryContext(
  auth: RunMemoryAuthority,
  document: string,
) {
  return withRun(auth, async (tx, raw, capabilitySnapshot) => {
    const state = parseState(raw);
    assertFrozenDocument(document, state);
    await assertMemoryIndexCurrent(tx, auth.scope, state, {
      document,
      capabilitySnapshot,
    });
    return [];
  });
}

async function assertMemoryIndexCurrent(
  sql: ReturnType<typeof getDatabase> | Tx,
  scope: MemoryRunScope,
  state: RunMemoryContextV2State,
  projection?: { document: string; capabilitySnapshot: unknown },
) {
  const current = await memoryScopeForRun(sql, scope);
  if (!current) return unavailable();
  const disclosure = memoryIndexDisclosureOrdinals(projection?.document ?? '');
  if (projection && (disclosure.size > 0 || state.toolReads > 0)) {
    // A revision reference permits reuse, so it needs the same authority
    // proof as an inline detail. Ordinary edits keep the issued revision.
    if (
      !hasMemoryIndexReadTool({
        capabilitySnapshot: projection.capabilitySnapshot,
      })
    )
      return unavailable();
    const pinned = await sql<(PinnedSource & { id: string })[]>`
      select m.id,r.summary,r.details,m.source_type,m.source_id,
      m.metadata ? ${nativeMemoryMetadataKey} native_source from
      unnest(${state.pins.map((pin) => pin.id)}::uuid[],
        ${state.pins.map((pin) => pin.revision)}::integer[]) p(id,revision)
      join allrice_memories m on m.id=p.id
      join allrice_memory_revisions r on r.memory_id=m.id
        and r.organization_id=m.organization_id and r.workspace_id=m.workspace_id
        and r.revision=p.revision
      where ${personalMemoryIndexReadPredicate(sql, current)}
      order by m.id for share of m,r`;
    const byId = new Map(pinned.map((row) => [row.id, row]));
    const pairs = state.pins.map((pin) => {
      const row = byId.get(pin.id);
      return requirePinnedPair(
        row && { summary: row.summary, details: row.details },
        pin,
      );
    });
    if (
      disclosure.size > 0 &&
      renderPinnedMemoryIndexV2(pairs, state.pins, undefined, disclosure) !==
        projection.document
    )
      return unavailable();
    // A historical counter without receipts cannot identify a specific read.
    // A result larger than the whole historical spend cannot have been read.
    const retainedOrdinals = state.readOrdinals && new Set(state.readOrdinals);
    const readBytes = state.spentBytes - state.initial.bytes;
    for (const pin of state.pins) {
      const emitted = disclosure.has(pin.number);
      const origin = byId.get(pin.id)!;
      const retained =
        state.toolReads > 0 &&
        pin.hasDetails &&
        !origin.native_source &&
        (retainedOrdinals
          ? retainedOrdinals.has(pin.number)
          : Buffer.byteLength(
              renderMemoryDetailV2(pin.number, pairs[pin.number - 1]!),
              'utf8',
            ) <= readBytes);
      if (
        (emitted || retained) &&
        !(await canDiscloseLegacyRunMemory(sql, current, origin))
      )
        return unavailable();
    }
    return current;
  }
  if (!state.pins.length) return current;
  const rows = await sql<{ id: string }[]>`select m.id from allrice_memories m
    where m.id=any(${state.pins.map((pin) => pin.id)}::uuid[])
      and ${personalMemoryIndexReadPredicate(sql, current)}`;
  if (new Set(rows.map((row) => row.id)).size !== state.pins.length)
    return unavailable();
  return current;
}

/** A single complete decoded text result, admitted atomically on the existing
 * Run ledger. Ordinals never authorize another Run, instance or revision. */
export async function readRunMemoryOrdinal(
  auth: RunMemoryAuthority,
  input: unknown,
) {
  const { number } = MemoryOrdinalInputSchema.parse(input);
  return withRun(auth, async (tx, raw, capabilitySnapshot) => {
    const state = parseState(raw);
    const [run] = await tx`select prompt_snapshot->'employeeDocuments' documents
      from allrice_employee_runs where run_id=${auth.scope.runId}`;
    const documents = EmployeeDocumentsV2Schema.safeParse(run?.documents);
    if (!hasMemoryIndexReadTool({ capabilitySnapshot }) || !documents.success)
      return unavailable();
    assertFrozenDocument(documents.data.memory, state);
    const pin = state.pins.find((entry) => entry.number === number);
    if (!pin) return unavailable();
    const current = await assertMemoryIndexCurrent(tx, auth.scope, state);
    const [row] = await tx<PinnedSource[]>`
      select r.summary,r.details,m.source_type,m.source_id,
        m.metadata ? ${nativeMemoryMetadataKey} native_source from allrice_memories m
      join allrice_memory_revisions r on r.memory_id=m.id and r.organization_id=m.organization_id
        and r.workspace_id=m.workspace_id and r.revision=${pin.revision}
      where m.id=${pin.id} and ${personalMemoryIndexReadPredicate(tx, current)}`;
    // Native-origin records keep the existing explicit ordinal path in a
    // legacy Run. Their automatically disclosed content requires the native gate.
    if (
      !row ||
      (!row.native_source &&
        !(await canDiscloseLegacyRunMemory(tx, current, row)))
    )
      return unavailable();
    const text = renderPinnedMemoryDetailV2(
      pin,
      requirePinnedPair({ summary: row.summary, details: row.details }, pin),
      documents.data.memory,
    );
    const bytes = Buffer.byteLength(text, 'utf8');
    if (
      state.toolReads >= state.limits.maximumToolReads ||
      bytes > state.limits.maximumResponseBytes ||
      state.spentBytes + bytes > state.limits.maximumRunBytes
    )
      throw new MemoryContextError('MEMORY_CONTEXT_BUDGET_EXHAUSTED');
    const readOrdinals =
      state.readOrdinals ?? (state.toolReads === 0 ? [] : undefined);
    await save(tx, auth.scope.runId, {
      ...state,
      spentBytes: state.spentBytes + bytes,
      toolReads: state.toolReads + 1,
      ...(readOrdinals && { readOrdinals: [...readOrdinals, number] }),
    });
    return text;
  });
}

/** Read-only companion to the existing live Run/lease admission. An ordinary
 * edit keeps its issued revision. Hold source locks through authorization of
 * the entire document and any detail results retained in the Run. */
export async function assertRunMemoryContextCurrent(
  scope: MemoryRunScope,
  expectedDocument?: string,
) {
  await employeeAccessTransaction(
    getDatabase(),
    async (tx) => {
      await tx`set local lock_timeout = '2000ms'`;
      await tx`set local statement_timeout = '5000ms'`;
      await lockMemoryRunPrincipal(tx, scope);
      const instanceId = await memoryInstanceForRun(tx, scope);
      if (!instanceId) return unavailable();
      const [run] = await tx`select memory_context_state,
      execution_snapshot->'capabilitySnapshot' capability_snapshot,
      prompt_snapshot->'employeeDocuments'->>'memory' document from allrice_employee_runs
      where run_id=${scope.runId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} and session_id=${scope.sessionId}`;
      const state = parseState(run?.memory_context_state);
      const document = expectedDocument ?? run?.document;
      if (typeof document !== 'string') return unavailable();
      assertFrozenDocument(document, state);
      await assertMemoryIndexCurrent(tx, scope, state, {
        document,
        capabilitySnapshot: run?.capability_snapshot,
      });
    },
    { retryLockBusy: () => false },
  );
}
