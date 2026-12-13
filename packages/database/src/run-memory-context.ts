import {
  lockMemoryPrincipal,
  type EmployeeMemoryScope,
  memoryScopeForRun,
  memoryPairDigest,
} from './workspace/employee-memory.ts';
import { touchRecalled } from './workspace/employee-memory-read.ts';
import type postgres from 'postgres';
import {
  RunMemoryContextV2StateSchema,
  EmployeeDocumentsV2Schema,
  PersonalMemoryPairSchema,
  MemoryOrdinalInputSchema,
  hasMemoryIndexReadTool,
  memoryIndexDisclosureOrdinals,
  renderMemoryDetailV2,
  MemoryOrdinalOutsideIndexError,
  MemoryTargetInvalidatedError,
  RememberPersonalMemoryInputSchema,
  MemoryAdoptionSchema,
  type MemoryAdoption,
  type RequestContext,
  type MemoryIndexPin,
  type RunMemoryContextV2State,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';
import { lockEmployeeMemoryInstance } from './employees/employee-instances.ts';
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
  loadMemoryPins,
  prepareMemoryOrigins,
  retryMemorySource,
  type SourceCheck,
} from './memory-pins.ts';
import { applyMemoryAction } from './workspace/memory-action.ts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import { readEmployeeRunSourceKind } from './employees/employee-chat-authority.ts';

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
  const principal = await lockMemoryPrincipal(who, tx);
  if (!principal?.writable) return unavailable();
  await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`employee-content:${who.organizationId}`},0))`;
  return { who, principal };
}

/** Reuse the existing access transaction/lease guard. Serialize on the Run row
 * before reading accounting; no independent scheduler, lock service or ledger. */
async function withRun<T>(
  auth: RunMemoryAuthority,
  operationKey: string | undefined,
  read: (
    tx: Tx,
    state: RunMemoryContextV2State,
    capabilitySnapshot: unknown,
    current: EmployeeMemoryScope,
    check: SourceCheck,
  ) => Promise<T>,
) {
  return withRetryableTransaction(
    getDatabase(),
    async (tx) => {
      await tx`select set_config('statement_timeout','5s',true),set_config('lock_timeout','2s',true)`;
      const { who, principal } = await lockMemoryRunPrincipal(tx, auth.scope);
      const [row] =
        await tx`select er.memory_context_state,er.user_message_id,er.employee_assignment_id,s.employee_instance_id,
        er.execution_snapshot->'capabilitySnapshot' capability_snapshot,
        coalesce((er.execution_snapshot->'persona'->'source') ? 'task',false) task_source
      from allrice_employee_runs er join allrice_chat_sessions s on s.id=er.session_id
      and s.organization_id=er.organization_id and s.workspace_id=er.workspace_id and s.owner_id=er.owner_id
      where er.run_id=${auth.scope.runId} and er.session_id=${auth.scope.sessionId}
        and er.organization_id=${auth.scope.organizationId} and er.workspace_id=${auth.scope.workspaceId}
        and er.owner_id=${auth.scope.ownerId} and s.archived_at is null`;
      if (!row || row.task_source) return unavailable();
      const instanceId = row.employee_instance_id ?? row.employee_assignment_id;
      const employeeId = await lockEmployeeMemoryInstance(
        who,
        row.employee_assignment_id,
        instanceId,
        tx,
      );
      const current = { ...auth.scope, employeeId, instanceId };
      // Archive takes Session before Root/Job. Locate sources first, then
      // use the locked Run's spend, even if another ordinal just completed.
      const before = parseState(row.memory_context_state);
      const check = await prepareMemoryOrigins(
        tx,
        current,
        before.pins.map((p) => p.id),
        undefined,
        operationKey,
        operationKey
          ? { messageId: row.user_message_id, sessionId: auth.scope.sessionId }
          : undefined,
        { ...principal, workspaceId: who.workspaceId },
      );
      const state = parseState(
        await assertMemoryWorker(tx, auth.scope, auth.worker, true),
      );
      if (state.initial.digest !== before.initial.digest) retryMemorySource();
      const result = await read(
        tx,
        state,
        row.capability_snapshot,
        current,
        check,
      );
      await assertMemoryWorker(tx, auth.scope, auth.worker, false);
      return result;
    },
    { site: 'employee-memory-run' },
  ).catch((error: unknown) => {
    // Keep the public memory refusal contract when the memory-owned lease
    // guard rejects; callers need not know about the retired experience guard.
    if (error instanceof MemoryWorkerAuthorityError) return unavailable();
    // The SQL-only transaction has rolled back on every attempt. Preserve
    // the public NOWAIT refusal instead of leaking a driver error to callers.
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === '55P03'
    )
      throw new EmployeeAccessBusyError();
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
  return withRun(
    auth,
    undefined,
    async (tx, state, capabilitySnapshot, current, check) => {
      assertFrozenDocument(document, state);
      await assertMemoryIndexCurrent(
        tx,
        auth.scope,
        current,
        state,
        {
          document,
          capabilitySnapshot,
        },
        [],
        check,
      );
      return [];
    },
  );
}

async function assertMemoryIndexCurrent(
  sql: ReturnType<typeof getDatabase> | Tx,
  scope: MemoryRunScope,
  current: EmployeeMemoryScope,
  state: RunMemoryContextV2State,
  projection?: { document: string; capabilitySnapshot: unknown },
  requested: readonly number[] = [],
  check?: SourceCheck,
) {
  const disclosure = memoryIndexDisclosureOrdinals(projection?.document ?? '');
  if (
    projection &&
    (disclosure.size || state.toolReads) &&
    !hasMemoryIndexReadTool({
      capabilitySnapshot: projection.capabilitySnapshot,
    })
  )
    return unavailable();
  const { rows, invalid, permitted } = await loadMemoryPins(
    sql,
    current,
    state.pins,
    'run:' + scope.runId,
    unavailable,
    check,
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const pairs = state.pins.map((pin) => {
    const row = byId.get(pin.id);
    if (!row || (row.native_source && disclosure.has(pin.number)))
      return unavailable();
    const pair = requirePinnedPair(
      { summary: row.summary, details: row.details },
      pin,
    );
    const retained =
      state.toolReads > 0 &&
      pin.hasDetails &&
      !row.native_source &&
      (state.readOrdinals
        ? state.readOrdinals.includes(pin.number)
        : Buffer.byteLength(renderMemoryDetailV2(pin.number, pair)) <=
          state.spentBytes - state.initial.bytes);
    if (
      (retained ||
        disclosure.has(pin.number) ||
        requested.includes(pin.number)) &&
      !permitted(row)
    )
      return unavailable();
    return pair;
  });
  if (
    projection &&
    disclosure.size &&
    renderPinnedMemoryIndexV2(pairs, state.pins, undefined, disclosure) !==
      projection.document
  )
    return unavailable();
  return { current, invalid, pairs };
}

export async function rememberRunMemory(
  auth: RunMemoryAuthority,
  context: RequestContext,
  userMessageId: string,
  call: { nativeSessionId: string; callId: string; adoption: MemoryAdoption },
  input: unknown,
) {
  const action = RememberPersonalMemoryInputSchema.parse(input);
  const adoption = MemoryAdoptionSchema.parse(call.adoption);
  const scope = auth.scope;
  const sourceDigest = runtimePolicyDigest([
    scope.runId,
    userMessageId,
    adoption,
    call.nativeSessionId,
    call.callId,
  ]);
  const key = 'run:v3:' + sourceDigest;
  return withRun(auth, key, async (tx, state, snapshot, current, check) => {
    if (
      context.actor.type !== 'user' ||
      context.actor.id !== scope.ownerId ||
      context.organizationId !== scope.organizationId ||
      context.workspaceId !== scope.workspaceId ||
      (await readEmployeeRunSourceKind({ ...scope, userMessageId }, tx)) !==
        'human'
    )
      return unavailable();
    const caps = snapshot as {
      grantedCapabilities: string[];
      bindings: { toolNames: string[] };
    };
    if (
      !caps?.grantedCapabilities?.includes('storage:write') ||
      !caps.bindings.toolNames.includes('workspace.memory.remember') ||
      (action.action !== 'remember' &&
        !hasMemoryIndexReadTool({ capabilitySnapshot: snapshot }))
    )
      return unavailable();
    // A typed steer is eligible only when its journal occurrence matches
    // the consumed command for this precise parent Run.
    let sourceId = userMessageId;
    if (adoption.inputId) {
      const matches = await tx<{ user_message_id: string; run_id: string }[]>`
        select er.user_message_id,er.run_id from allrice_conversation_commands c
        join allrice_employee_runs er on er.run_id=c.followup_run_id and er.organization_id=c.organization_id
         and er.workspace_id=c.workspace_id and er.owner_id=c.owner_id and er.session_id=c.session_id
        join allrice_messages m on m.id=er.user_message_id and m.client_message_id=c.client_user_message_id
          and m.session_id=c.session_id and m.owner_id=c.owner_id and m.organization_id=c.organization_id
          and m.workspace_id=c.workspace_id and m.role='user'
        where c.organization_id=${scope.organizationId} and c.workspace_id=${scope.workspaceId}
         and c.session_id=${scope.sessionId} and c.owner_id=${scope.ownerId} and not er.method_authoring
         and c.client_user_message_id=${adoption.inputId} and c.input_kind='steer_current' and c.state='consumed'
         and c.native_proof->>'status'='adopted' and c.native_proof->>'checkpoint'='step_user_message'
         and c.native_proof->>'inputId'=c.client_user_message_id::text
         and c.native_proof->>'messageId'=${adoption.messageId} and c.native_proof->>'sequence'=${String(adoption.sequence)}
         and (c.native_proof->>'runId'=${scope.runId} or
          (c.native_proof->>'runId' is null and c.native_proof->>'turnId'=c.expected_turn_id
           and exists(select 1 from allrice_run_events e where e.run_id=${scope.runId} and e.event_type='turn.started'
           and e.payload->>'turnId'=c.expected_turn_id and e.payload->>'generation'=c.expected_generation::text)))
         limit 2 for share of er,c`;
      const entry = matches[0];
      if (
        !entry ||
        matches.length !== 1 ||
        (await readEmployeeRunSourceKind(
          {
            ...scope,
            runId: entry.run_id,
            userMessageId: entry.user_message_id,
          },
          tx,
        )) !== 'human'
      )
        return unavailable();
      sourceId = entry.user_message_id;
    }
    const [run] =
      await tx`select er.prompt_snapshot->'employeeDocuments'->>'memory' document
  from allrice_employee_runs er
  where er.run_id=${scope.runId} and er.user_message_id=${userMessageId} and not er.method_authoring
  and not exists(select 1 from allrice_message_attachments where message_id in (${userMessageId},${sourceId}))`;
    if (!run) return unavailable();
    assertFrozenDocument(run.document, state);
    await lockEmployeeMemoryOrder(tx, current);
    return applyMemoryAction(
      tx,
      context,
      current,
      key,
      action,
      {
        sourceDigest,
        sourceId,
        metadata: {},
        factSource: runtimePolicyDigest([scope.sessionId, sourceId]),
      },
      check,
      async () => {
        const { invalid } = await assertMemoryIndexCurrent(
          tx,
          scope,
          current,
          state,
          { document: run.document, capabilitySnapshot: snapshot },
          action.action === 'remember'
            ? []
            : 'keepNumber' in action
              ? [action.number, action.keepNumber]
              : [action.number],
          check,
        );
        return {
          pins: state.pins,
          invalid,
          rootContextRef: 'run:' + scope.runId,
        };
      },
    );
  });
}

/** A single complete decoded text result, admitted atomically on the existing
 * Run ledger. Ordinals never authorize another Run, instance or revision. */
export async function readRunMemoryOrdinal(
  auth: RunMemoryAuthority,
  input: unknown,
) {
  const { number } = MemoryOrdinalInputSchema.parse(input);
  const read = await withRun(
    auth,
    undefined,
    async (tx, state, capabilitySnapshot, current, check) => {
      const [run] =
        await tx`select prompt_snapshot->'employeeDocuments' documents
      from allrice_employee_runs where run_id=${auth.scope.runId}`;
      const documents = EmployeeDocumentsV2Schema.safeParse(run?.documents);
      if (!hasMemoryIndexReadTool({ capabilitySnapshot }) || !documents.success)
        return unavailable();
      assertFrozenDocument(documents.data.memory, state);
      const { pairs, invalid } = await assertMemoryIndexCurrent(
        tx,
        auth.scope,
        current,
        state,
        { document: documents.data.memory, capabilitySnapshot },
        [number],
        check,
      );
      const pin = state.pins[number - 1];
      if (!pin) throw new MemoryOrdinalOutsideIndexError();
      if (invalid.has(number)) throw new MemoryTargetInvalidatedError();
      const text = renderPinnedMemoryDetailV2(
        pin,
        pairs[number - 1]!,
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
      return { text, pin };
    },
  );
  await touchRecalled(read.pin);
  return read.text;
}

/** Read-only companion to the existing live Run/lease admission. An ordinary
 * edit keeps its issued revision. Hold source locks through authorization of
 * the entire document and any detail results retained in the Run. */
export async function assertRunMemoryContextCurrent(
  scope: MemoryRunScope,
  expectedDocument?: string,
) {
  await withRetryableTransaction(
    getDatabase(),
    async (tx) => {
      await tx`set local lock_timeout = '2000ms'`;
      await tx`set local statement_timeout = '5000ms'`;
      await lockMemoryRunPrincipal(tx, scope);
      const current = await memoryScopeForRun(tx, scope);
      if (!current) return unavailable();
      const [run] = await tx`select memory_context_state,
      execution_snapshot->'capabilitySnapshot' capability_snapshot,
      prompt_snapshot->'employeeDocuments'->>'memory' document from allrice_employee_runs
      where run_id=${scope.runId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} and session_id=${scope.sessionId}`;
      const state = parseState(run?.memory_context_state);
      const document = expectedDocument ?? run?.document;
      if (typeof document !== 'string') return unavailable();
      assertFrozenDocument(document, state);
      await assertMemoryIndexCurrent(tx, scope, current, state, {
        document,
        capabilitySnapshot: run?.capability_snapshot,
      });
    },
    { site: 'employee-memory-run-current', retryLockTimeout: false },
  );
}
