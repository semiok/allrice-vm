import {
  qualifiedResidentRows,
  residentCandidates,
  touchRecalled,
} from './workspace/employee-memory-read.ts';
/** Memory-owned native operations. Workflow's original dedicated caller owns
 * begin/commit/rollback/end; its private source binding owns G5 join/cleanup.
 * No SQL/tx/registry/factory is exported through the business port. Native
 * Worker installation remains explicit. */
import {
  ActualNativeCallSelectorProjectionSchema,
  ActualNativeExecutionSelectorProjectionSchema,
  AdoptedHumanSourceProjectionSchema,
  type AdoptedHumanSourceProjection,
  CurrentEmployeeBusinessProjectionSchema,
  BuiltinEmployeeModuleRequirementProjectionSchema,
  LogicalExecutionBindingProjectionSchema,
  OriginalExecutionSelectorProjectionSchema,
  PersonalMemoryPairSchema,
  RememberPersonalMemoryInputSchema,
  MemoryClassSchema,
  NativeMemoryFactProofSchema,
  nativeMemoryActionFields,
  nativeMemoryRememberVersion,
  type MemoryIndexPin,
  RunMemoryContextV2StateSchema,
  StoredHumanSourceSelectorProjectionSchema,
  UuidSchema,
  memoryIndexPolicy,
  type CurrentEmployeeBusinessProjection,
  type EmployeeBusinessTargetProjection,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { retrySqlTransaction } from './core/transaction-retries.ts';
import { prepareMemoryOrigins } from './memory-pins.ts';
import { getDatabase } from './core/client.ts';
import {
  bindCallerSourceQueries,
  closeCallerSourceQueries,
  withDedicatedCallerTransaction,
  withDedicatedCallerWriter,
} from './business-runtime/caller-transaction.ts';
import { DataAccessError } from './data.ts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import { renderNativeMemoryIndexV2 } from './memory-context-render.ts';
import {
  prepareMemoryContext,
  issueMemoryContextStorage,
  readMemoryContextStorageOrdinal,
  restoreMemoryContextStorage,
  type MemoryContextStorageDraft,
} from './memory-context-store.ts';
import {
  memoryBusinessScope,
  nativeMemoryMetadataKey,
  nativeMemorySource,
  requireStoredNativeMemorySource,
  sameMemoryBusinessScope,
  sourceMetadata,
  type NativeMemorySource,
} from './memory-native-source.ts';
import {
  MemoryRuntimeModuleOriginSchema,
  requireMemoryRuntimeAssembly,
  type MemoryRuntimeAssembly,
  type MemoryRuntimeExecution,
  type MemoryRuntimeOwnerReads,
} from './memory-runtime-binding.ts';
import {
  locateNativeMemoryTool,
  workflowMemoryRuntime,
  type NativeMemoryRootObservation,
  type NativeMemoryToolObservation,
} from './memory-runtime-workflow.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { MemoryContextError } from './run-memory-context.ts';
import {
  EmployeeMemoryContractChanged,
  employeeMemoryAccess,
  memoryContentDigest,
  type EmployeeMemoryScope,
} from './workspace/employee-memory.ts';
import {
  memoryPairDigest,
  memoryScopePredicate,
} from './workspace/employee-memory-primitives.ts';
import {
  applyMemoryAction,
  originalOperation,
} from './workspace/memory-action.ts';

/** Host selector only, never model input or transferable authority. Builtin
 * availability is application policy, not an independently released module.
 * Original current rights and actual config/execution remain separate facts. */
const memoryModule = BuiltinEmployeeModuleRequirementProjectionSchema.extend({
  moduleId: z.literal('employee-memory'),
}).strict();
export const NativeMemoryTargetSchema =
  ActualNativeExecutionSelectorProjectionSchema.extend({
    module: memoryModule,
  }).strict();
export type NativeMemoryTarget = z.input<typeof NativeMemoryTargetSchema>;
type NativeMemoryToolTarget = Omit<NativeMemoryTarget, 'module'>;
const nativeMemoryModule = {
  kind: 'builtin',
  moduleId: 'employee-memory',
} as const;
const NativeMemoryRestoreTargetSchema =
  OriginalExecutionSelectorProjectionSchema.extend({ module: memoryModule });
export type NativeMemoryRestoreTarget = z.input<
  typeof NativeMemoryRestoreTargetSchema
>;
export const NativeMemoryReconcileTargetSchema =
  StoredHumanSourceSelectorProjectionSchema.extend({
    module: memoryModule,
  }).strict();
export type NativeMemoryReconcileTarget = z.input<
  typeof NativeMemoryReconcileTargetSchema
>;

const CandidateReceiptSchema = z
  .object({
    id: UuidSchema,
    revision: z.number().int().positive(),
    pairDigest: z.string(),
    summary: PersonalMemoryPairSchema.shape.summary,
    memoryClass: MemoryClassSchema,
    state: z.literal('pending'),
    requiresConfirmation: z.literal(true),
  })
  .strict();
/** The owner write has completed, but its result was not delivered. Retain the
 * original operation key for reconciliation; this is not a definitive denial.
 * The ordinary Error maps through existing HTTP INTERNAL_ERROR (500), while
 * cause preserves the original validation/access/cancellation failure locally.
 * Native cancellation remains on the caller's unchanged AbortSignal. */
export class EmployeeMemoryWriteOutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super('employee_memory_write_outcome_unknown', { cause });
    this.name = 'EmployeeMemoryWriteOutcomeUnknown';
  }
}

const denied = (): never => {
  throw new DataAccessError('authorization_denied');
};
const unavailable = (): never => {
  throw new MemoryContextError('MEMORY_CONTEXT_UNAVAILABLE');
};
const ExecutionFactSchema = z
  .object({
    binding: LogicalExecutionBindingProjectionSchema,
    nativeOwnerRef: z.string().min(1),
    nativeProfileRef: z.string().min(1),
    nativeSessionRef: z.string().min(1),
    parentSessionRef: z.string().min(1).nullable(),
    moduleConfigRevisionRef: z.string().min(1),
    moduleOrigin: MemoryRuntimeModuleOriginSchema,
    memoryFact: NativeMemoryFactProofSchema.optional(),
  })
  .strict();

function currentTarget(
  target:
    | z.output<typeof NativeMemoryTargetSchema>
    | z.output<typeof NativeMemoryRestoreTargetSchema>
    | z.output<typeof NativeMemoryReconcileTargetSchema>,
): EmployeeBusinessTargetProjection {
  return {
    workspaceId:
      'scope' in target ? target.scope.workspaceId : target.workspaceId,
    employeeInstanceId:
      'scope' in target
        ? target.scope.employeeInstanceId
        : target.employeeInstanceId,
    threadId: target.threadId,
    access: 'execute',
    module: target.module,
  };
}
function requireCurrent(
  context: RequestContext,
  target: EmployeeBusinessTargetProjection,
  input: unknown,
) {
  const fact = CurrentEmployeeBusinessProjectionSchema.parse(input);
  if (
    context.actor.type !== 'user' ||
    fact.scope.organizationId !== context.organizationId.toLowerCase() ||
    fact.scope.ownerId !== context.actor.id.toLowerCase() ||
    (context.workspaceId !== null &&
      fact.scope.workspaceId !== context.workspaceId.toLowerCase()) ||
    fact.scope.workspaceId !== target.workspaceId ||
    fact.scope.employeeInstanceId !== target.employeeInstanceId ||
    fact.threadId !== target.threadId ||
    fact.access !== 'execute' ||
    fact.executionGeneration !== '4.0' ||
    fact.module.kind !== 'builtin' ||
    target.module.kind !== 'builtin' ||
    fact.module.moduleId !== 'employee-memory' ||
    target.module.moduleId !== fact.module.moduleId
  )
    return denied();
  return fact;
}
function requireExecution(
  scope: EmployeeMemoryScope,
  target: EmployeeBusinessTargetProjection,
  input: MemoryRuntimeExecution,
) {
  const execution = ExecutionFactSchema.parse(input),
    binding = execution.binding;
  if (
    !sameMemoryBusinessScope(binding.scope, memoryBusinessScope(scope)) ||
    binding.threadId !== target.threadId ||
    (binding.nativeCall !== null &&
      (binding.nativeCall.sessionRef !== execution.nativeSessionRef ||
        binding.nativeCall.parentSessionRef !== execution.parentSessionRef))
  )
    return denied();
  return execution;
}
function callSelector(execution: MemoryRuntimeExecution) {
  const binding = execution.binding;
  if (!binding.nativeCall || binding.nativeCall.toolId !== 'memory_remember')
    return denied();
  return ActualNativeCallSelectorProjectionSchema.parse({
    scope: binding.scope,
    threadId: binding.threadId,
    b: binding.b,
    executionBoundaryRef: binding.executionBoundaryRef,
    rootOriginRef: binding.rootOriginRef,
    nativeCall: binding.nativeCall,
  });
}
function requireSource(
  selector: z.output<typeof ActualNativeCallSelectorProjectionSchema>,
  input: unknown,
) {
  const source = AdoptedHumanSourceProjectionSchema.parse(input);
  const observed = ActualNativeCallSelectorProjectionSchema.parse({
    scope: source.scope,
    threadId: source.threadId,
    b: source.b,
    executionBoundaryRef: source.executionBoundaryRef,
    rootOriginRef: source.rootOriginRef,
    nativeCall: source.nativeCall,
  });
  const expected = ActualNativeCallSelectorProjectionSchema.parse({
    scope: selector.scope,
    threadId: selector.threadId,
    b: selector.b,
    executionBoundaryRef: selector.executionBoundaryRef,
    rootOriginRef: selector.rootOriginRef,
    nativeCall: selector.nativeCall,
  });
  if (JSON.stringify(observed) !== JSON.stringify(expected)) return denied();
  return source;
}

/** Independent native namespace. Content, source proof and current revisions
 * do not change this original-call key. Opaque original refs retain all bytes.
 * This is memory's operation identity, not a claimed producer key format. */
export function nativeMemoryOperationKey(source: NativeMemorySource) {
  const c = source.nativeCall;
  return `candidate:native:v1:${memoryContentDigest(
    JSON.stringify([
      source.canonicalTool,
      source.b,
      source.nativeOwnerRef,
      source.nativeProfileRef,
      source.threadId,
      source.executionBoundaryRef,
      source.rootOriginRef,
      c.rootSessionRef,
      c.parentSessionRef,
      c.sessionRef,
      c.callRef,
      c.toolId,
      c.toolVersion,
    ]),
  )}`;
}

type BoundMemory = {
  principal: Awaited<ReturnType<typeof employeeMemoryAccess>>['principal'];
  tx: Sql;
  active: AbortSignal;
  scope: EmployeeMemoryScope;
  reads: MemoryRuntimeOwnerReads;
  sources: ReturnType<typeof bindCallerSourceQueries>;
  current: CurrentEmployeeBusinessProjection;
};
type MemoryOrigin = {
  id: string;
  source_type: string;
  source_id: string | null;
  metadata: unknown;
};
async function caller<T>(
  context: RequestContext,
  target: EmployeeBusinessTargetProjection,
  signal: AbortSignal,
  work: (bound: BoundMemory) => Promise<T>,
  scopeLock: true | 'read' = true,
  ownerAssembly?: MemoryRuntimeAssembly,
  operation?: 'dispatch',
) {
  signal.throwIfAborted();
  const assembly = ownerAssembly ?? requireMemoryRuntimeAssembly();
  // No business SQL is started if the real external module/current producer
  // is unavailable. A DTO precheck is not used as the transaction's authority.
  const preflight = await assembly.current(context, target, signal);
  signal.throwIfAborted();
  const db = getDatabase();
  let deniedAudit: (() => Promise<void>) | undefined;
  async function bind(tx: Sql, active: AbortSignal) {
    if (operation === 'dispatch') {
      // An occupied pin must not hold a socket or the foreground memory
      // order indefinitely after its caller has left.
      await tx`set local lock_timeout = '2000ms'`;
      await tx`set local statement_timeout = '3000ms'`;
    }
    const { scope, principal } = await employeeMemoryAccess(
      context,
      target.workspaceId,
      target.employeeInstanceId,
      tx,
      scopeLock,
    );
    const reads = await assembly.bind(
      tx,
      context,
      target,
      active,
      preflight,
      (record) => {
        deniedAudit = record;
      },
    );
    const current = requireCurrent(context, target, await reads.current());
    if (!sameMemoryBusinessScope(current.scope, memoryBusinessScope(scope)))
      return denied();
    active.throwIfAborted();
    // Execution evidence locks the current session and Run before memory order.
    const sources = bindCallerSourceQueries(tx, scope, active);
    let failure: { error: unknown } | null = null;
    try {
      return await work({
        tx,
        active,
        scope,
        principal,
        reads,
        sources,
        current,
      });
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      await closeCallerSourceQueries(sources, failure);
    }
  }
  try {
    return await (operation === 'dispatch'
      ? withDedicatedCallerWriter(db, signal, (tx, active) =>
          bind(tx as unknown as Sql, active),
        )
      : retrySqlTransaction(
          () =>
            withDedicatedCallerTransaction(
              db,
              (tx) => bind(tx, signal),
              signal,
            ),
          { site: 'native-employee-memory', signal, retryLockTimeout: false },
        ));
  } finally {
    // The denial must survive rollback without borrowing a second socket while locked.
    await deniedAudit?.();
  }
}
function qualifier(bound: BoundMemory, signal: AbortSignal) {
  return async (rows: MemoryOrigin[], roots: ReadonlyMap<string, unknown>) => {
    const stored = rows.flatMap((row) => {
      const x = nativeMemorySource(row.metadata, true);
      return x ? [x] : [];
    });
    const allowed = new Set<string>();
    if (!stored.length) return { allowed, principal: bound.principal };
    const keys = new Map(
      stored.map((x) => [
        x.nativeCall.callRef,
        StoredHumanSourceSelectorProjectionSchema.strip().parse(x),
      ]),
    );
    const current = await bound.reads.storedSources([...keys.values()], roots);
    const byRef = new Map(current.map((x) => [x.nativeCall.callRef, x]));
    for (const row of rows) {
      try {
        if (
          await requireStoredNativeMemorySource(
            {
              async storedSource(s) {
                return byRef.get(s.nativeCall.callRef) ?? denied();
              },
            },
            bound.scope,
            row,
            signal,
          )
        )
          allowed.add(row.id);
      } catch (error) {
        if (
          !(error instanceof z.ZodError) &&
          !(
            error instanceof DataAccessError &&
            error.code === 'authorization_denied'
          )
        )
          throw error;
      }
    }
    return { allowed, principal: bound.principal };
  };
}
async function executionFor(
  bound: BoundMemory,
  target: z.output<typeof NativeMemoryTargetSchema>,
  signal: AbortSignal,
  read: 'actual' | 'firstContext' = 'actual',
) {
  const selector = ActualNativeExecutionSelectorProjectionSchema.parse({
    workspaceId: target.workspaceId,
    employeeInstanceId: target.employeeInstanceId,
    threadId: target.threadId,
    nativeRequestRef: target.nativeRequestRef,
  });
  const execution = requireExecution(
    bound.scope,
    currentTarget(target),
    await bound.reads[read](selector),
  );
  signal.throwIfAborted();
  return execution;
}
function storageKey(bound: BoundMemory, execution: MemoryRuntimeExecution) {
  return {
    ...bound.scope,
    threadId: execution.binding.threadId,
    budgetRef: execution.binding.b,
  };
}
function contextOrigin(
  execution: MemoryRuntimeExecution,
): MemoryContextStorageDraft['origin'] {
  return {
    executionGeneration: '4.0',
    nativeOwnerRef: execution.nativeOwnerRef,
    nativeProfileRef: execution.nativeProfileRef,
    rootNativeSessionRef: execution.binding.rootSessionRef,
    moduleRelease: execution.moduleOrigin,
    moduleConfigRevisionRef: execution.moduleConfigRevisionRef,
  };
}
function requireRootContext(execution: MemoryRuntimeExecution) {
  if (
    execution.binding.nativeCall !== null ||
    execution.parentSessionRef !== null ||
    execution.nativeSessionRef !== execution.binding.rootSessionRef
  )
    return denied();
}
function requireOriginalContextOrigin(
  origin: MemoryContextStorageDraft['origin'],
  execution: MemoryRuntimeExecution,
) {
  if (
    runtimePolicyDigest(origin) !==
    runtimePolicyDigest(contextOrigin(execution))
  )
    return unavailable();
}
async function draft(
  bound: BoundMemory,
  execution: MemoryRuntimeExecution,
  signal: AbortSignal,
): Promise<MemoryContextStorageDraft> {
  const candidates = await residentCandidates(bound.tx, bound.scope);
  const ordinary = await qualifiedResidentRows(
    bound.tx,
    bound.scope,
    candidates,
    qualifier(bound, signal),
    { lock: true, keepFileForStrictPinCheck: true },
  );
  signal.throwIfAborted();
  const pairs = ordinary.map((row) => {
    const pair = PersonalMemoryPairSchema.parse({
      summary: row.summary,
      details: row.details,
    });
    if (pair.summary !== row.summary || pair.details !== row.details)
      return unavailable();
    return pair;
  });
  const pins = ordinary.map((row, i) => ({
    number: i + 1,
    id: row.id,
    revision: row.revision,
    pairDigest: memoryPairDigest(pairs[i]!),
    hasDetails: row.details !== null,
    ...(row.sourceArchive && { sourceArchive: row.sourceArchive }),
  }));
  const document = renderNativeMemoryIndexV2(pairs, pins);
  const bytes = Buffer.byteLength(document, 'utf8');
  if (bound.current.module.kind !== 'builtin') return denied();
  return {
    origin: contextOrigin(execution),
    candidates: candidates.map(({ id, revision }) => ({ id, revision })),
    document,
    state: RunMemoryContextV2StateSchema.parse({
      schemaVersion: 2,
      meter: 'utf8_bytes',
      limits: memoryIndexPolicy,
      initial: {
        digest: runtimePolicyDigest(pins),
        documentDigest: runtimePolicyDigest(document),
        bytes,
      },
      pins,
      spentBytes: bytes,
      toolReads: 0,
    }),
  };
}

export async function issueNativeEmployeeMemoryContext(
  context: RequestContext,
  ...[input, signal, mode, assembly]:
    | [NativeMemoryTarget, AbortSignal, 'issue', MemoryRuntimeAssembly?]
    | [
        NativeMemoryRestoreTarget,
        AbortSignal,
        'restore',
        MemoryRuntimeAssembly?,
      ]
) {
  if (mode === 'restore')
    return restoreNativeEmployeeMemoryContext(context, input, signal, assembly);
  if (mode !== 'issue') return denied();
  const target = NativeMemoryTargetSchema.parse(input);
  const document = await caller(
    context,
    currentTarget(target),
    signal,
    async (bound) => {
      const execution = await executionFor(
        bound,
        target,
        signal,
        'firstContext',
      );
      requireRootContext(execution);
      const saved = await issueMemoryContextStorage(
        bound.tx,
        storageKey(bound, execution),
        () => draft(bound, execution, signal),
        signal,
        qualifier(bound, signal),
      );
      requireOriginalContextOrigin(saved.origin, execution);
      return saved.document;
    },
    assembly ? 'read' : true,
    assembly,
  );
  signal.throwIfAborted();
  return document;
}
/** Reopen the original B without issuing or charging. The trusted Host also
 * calls this at final dispatch, before incorporating and hashing the document.
 * Never dispatch an earlier publication or a cached recovery result. */
async function restoreNativeEmployeeMemoryContext(
  context: RequestContext,
  input: NativeMemoryRestoreTarget,
  signal: AbortSignal,
  assembly?: MemoryRuntimeAssembly,
  dispatch?: {
    codex?: NativeMemoryCodexRoute;
    start(document: string, tx: Sql, active: AbortSignal): Promise<void> | void;
  },
) {
  const target = NativeMemoryRestoreTargetSchema.parse(input);
  const { module, ...selector } = target;
  const authority = currentTarget({ ...selector, module });
  const document = await caller(
    context,
    authority,
    signal,
    async (bound) => {
      const execution = requireExecution(
        bound.scope,
        authority,
        await bound.reads.stored(selector),
      );
      if (execution.binding.b !== selector.b) return denied();
      requireRootContext(execution);
      const saved = await restoreMemoryContextStorage(
        bound.tx,
        storageKey(bound, execution),
        bound.active,
        qualifier(bound, bound.active),
      );
      requireOriginalContextOrigin(saved.origin, execution);
      if (dispatch) {
        if (dispatch.codex)
          await lockNativeMemoryCodexDispatch(bound.tx, dispatch.codex);
        bound.active.throwIfAborted();
        await dispatch.start(saved.document, bound.tx, bound.active);
      }
      return saved.document;
    },
    'read',
    assembly,
    dispatch ? 'dispatch' : undefined,
  );
  signal.throwIfAborted();
  return document;
}

type NativeMemoryCodexRoute = Readonly<{
  connectionId: string;
  slot: 1 | 2;
  revision: string;
}>;

export async function lockNativeMemoryCodexDispatch(
  tx: Sql | TransactionSql,
  route: NativeMemoryCodexRoute,
) {
  // Lock the exact ready generation after every awaited memory read. A
  // concurrent administrative write must win or fail the send, never queue
  // behind a lock waiter keeping the memory pin and foreground order held.
  const [selected] = await tx<{ allowed: boolean }[]>`
    select true as allowed
    from allrice_codex_subscriptions s
    join allrice_model_connections c on c.id=${route.connectionId}
    join allrice_model_providers p on p.id=c.provider_id
    where s.slot=${route.slot} and s.enabled
      and extract(epoch from s.updated_at)::text=${route.revision}
      and c.scope='platform' and c.status='ready'
      and c.credential_reference='deployment:codex-default' and c.base_url is null
      and p.enabled and p.provider_key in ('codex','openai-codex')
      and p.auth_mode='chatgpt_subscription'
    for share of s,c,p nowait`;
  if (!selected?.allowed) return denied();
}

export async function readNativeEmployeeMemoryOrdinal(
  context: RequestContext,
  input: NativeMemoryTarget,
  ordinal: unknown,
  signal: AbortSignal,
  assembly?: MemoryRuntimeAssembly,
) {
  const target = NativeMemoryTargetSchema.parse(input);
  let recalled: MemoryIndexPin | undefined;
  const text = await caller(
    context,
    currentTarget(target),
    signal,
    async (bound) => {
      const execution = await executionFor(bound, target, signal);
      if (execution.binding.nativeCall?.toolId !== 'memory_read')
        return denied();
      return readMemoryContextStorageOrdinal(
        bound.tx,
        storageKey(bound, execution),
        ordinal,
        signal,
        qualifier(bound, signal),
        {
          nativeOwnerRef: execution.nativeOwnerRef,
          nativeProfileRef: execution.nativeProfileRef,
          rootNativeSessionRef: execution.binding.rootSessionRef,
        },
        (pin) => {
          recalled = pin;
        },
      );
    },
    assembly ? 'read' : true,
    assembly,
  );
  signal.throwIfAborted();
  await touchRecalled(recalled);
  return text;
}
export async function rememberNativeEmployeeMemory(
  context: RequestContext,
  input: NativeMemoryTarget,
  content: unknown,
  signal: AbortSignal,
  assembly?: MemoryRuntimeAssembly,
) {
  const target = NativeMemoryTargetSchema.parse(input),
    pair = RememberPersonalMemoryInputSchema.parse(content);
  return caller(
    context,
    currentTarget(target),
    signal,
    async (bound) => {
      const execution = await executionFor(bound, target, signal);
      const selector = callSelector(execution);
      const hasFactProof =
        execution.memoryFact?.actionDigest ===
        runtimePolicyDigest(nativeMemoryActionFields(pair));
      if (
        selector.nativeCall.toolVersion === nativeMemoryRememberVersion &&
        !hasFactProof
      )
        return denied();
      const source = requireSource(
        selector,
        await bound.reads.adopted(selector),
      );
      signal.throwIfAborted();
      const metadata = sourceMetadata(source, execution);
      if (
        execution.parentSessionRef !== null ||
        execution.nativeSessionRef !== execution.binding.rootSessionRef
      )
        return denied();
      const qualify = qualifier(bound, signal);
      const { check } = await prepareMemoryContext(
        bound.tx,
        storageKey(bound, execution),
        qualify,
        undefined,
        nativeMemoryOperationKey(metadata),
      );
      await lockEmployeeMemoryOrder(bound.tx, bound.scope);
      return applyMemoryAction(
        bound.tx,
        context,
        bound.scope,
        nativeMemoryOperationKey(metadata),
        pair,
        {
          sourceId: null,
          metadata: { [nativeMemoryMetadataKey]: metadata },
          sourceDigest: runtimePolicyDigest(metadata),
          factSource: runtimePolicyDigest([source.threadId, source.sourceRef]),
          ...(hasFactProof &&
            pair.action !== 'forget' &&
            pair.rememberInstruction && { reauthorizedBy: source.b }),
        },
        check,
        async () => {
          const saved = await restoreMemoryContextStorage(
            bound.tx,
            storageKey(bound, execution),
            signal,
            qualify,
            { check, orderHeld: true },
          );
          requireOriginalContextOrigin(saved.origin, execution);
          // The transaction bound the login, employee and call to the same
          // scope. Only the adopted ordinary root message can authorize
          // changing its exact numbered, versioned owner record.
          const pin =
            source.kind === 'ordinary-human-message' && 'number' in pair
              ? saved.state.pins[pair.number - 1]
              : undefined;
          return {
            rootContextRef: 'native:' + saved.id,
            pins: saved.state.pins,
            invalid: saved.invalid,
            ...(pin &&
              'number' in pair &&
              pin.number === pair.number && {
                ownerMutation: { action: pair.action, pin },
              }),
          };
        },
      );
    },
    assembly ? 'read' : true,
    assembly,
  );
}

/** Host-only named operations. No SQL or transaction capability crosses the
 * package boundary. Worker still has to explicitly register the sealed tools. */
export function createNativeEmployeeMemoryHost() {
  return Object.freeze({
    async root(
      context: RequestContext,
      input: NativeMemoryRootObservation,
      signal: AbortSignal,
    ) {
      const { workspaceId, employeeInstanceId, threadId, mode } = input;
      const runId = UuidSchema.parse(input.runId);
      const target = {
        workspaceId,
        employeeInstanceId,
        threadId,
        module: nativeMemoryModule,
      };
      const assembly = workflowMemoryRuntime({ root: input });
      const memoryIndexDocument =
        mode === 'issue'
          ? await issueNativeEmployeeMemoryContext(
              context,
              { ...target, nativeRequestRef: input.nativeRequestRef },
              signal,
              mode,
              assembly,
            )
          : mode === 'restore'
            ? await issueNativeEmployeeMemoryContext(
                context,
                { ...target, b: runId },
                signal,
                mode,
                assembly,
              )
            : denied();
      signal.throwIfAborted();
      return { executionRef: runId, memoryIndexDocument };
    },
    async dispatchRoot(
      context: RequestContext,
      input: Extract<NativeMemoryRootObservation, { mode: 'restore' }>,
      signal: AbortSignal,
      codex: NativeMemoryCodexRoute | undefined,
      start: (
        root: {
          executionRef: string;
          memoryIndexDocument: string;
        },
        tx: Sql,
        active: AbortSignal,
      ) => Promise<void> | void,
    ) {
      const { workspaceId, employeeInstanceId, threadId } = input;
      const runId = UuidSchema.parse(input.runId);
      await restoreNativeEmployeeMemoryContext(
        context,
        {
          workspaceId,
          employeeInstanceId,
          threadId,
          module: nativeMemoryModule,
          b: runId,
        },
        signal,
        workflowMemoryRuntime({ root: input, dispatch: true }),
        {
          codex,
          start: (memoryIndexDocument, tx, active) =>
            start({ executionRef: runId, memoryIndexDocument }, tx, active),
        },
      );
    },
    async call(
      context: RequestContext,
      input: NativeMemoryToolObservation,
      signal: AbortSignal,
    ) {
      const target = await locateNativeMemoryTool(
        context,
        input.nativeRequestRef,
        signal,
      );
      await caller(
        context,
        currentTarget(target),
        signal,
        (bound) => executionFor(bound, target, signal),
        'read',
        workflowMemoryRuntime({ call: input }),
      );
      signal.throwIfAborted();
      return { nativeRequestRef: target.nativeRequestRef };
    },
    // The sealed tool body must supply its original Host-bound scope. The
    // occurrence UUID selects an event inside that scope, never a new caller.
    async readOrdinal(
      context: RequestContext,
      target: NativeMemoryToolTarget,
      input: unknown,
      signal: AbortSignal,
    ) {
      return readNativeEmployeeMemoryOrdinal(
        context,
        { ...target, module: nativeMemoryModule },
        input,
        signal,
        workflowMemoryRuntime(),
      );
    },
    async remember(
      context: RequestContext,
      target: NativeMemoryToolTarget,
      input: unknown,
      signal: AbortSignal,
    ) {
      const receipt = await rememberNativeEmployeeMemory(
        context,
        { ...target, module: nativeMemoryModule },
        input,
        signal,
        workflowMemoryRuntime(),
      );
      try {
        signal.throwIfAborted();
        return receipt;
      } catch (cause) {
        throw new EmployeeMemoryWriteOutcomeUnknown(cause);
      }
    },
    async reconcileRemember(
      context: RequestContext,
      input: NativeMemoryToolTarget & { b: string },
      signal: AbortSignal,
    ) {
      return readStoredCall(
        context,
        input,
        signal,
        workflowMemoryRuntime(),
        recordedNativeMemory,
      );
    },
  });
}

async function readStoredCall<T>(
  context: RequestContext,
  input: NativeMemoryToolTarget & { b: string },
  signal: AbortSignal,
  assembly: MemoryRuntimeAssembly,
  read: (...args: Parameters<typeof recordedNativeMemory>) => Promise<T>,
) {
  const { b, ...locators } = input;
  const originalB = UuidSchema.parse(b);
  const target = NativeMemoryTargetSchema.parse({
    ...locators,
    module: nativeMemoryModule,
  });
  const selection = currentTarget(target);
  const result = await caller(
    context,
    selection,
    signal,
    async (bound) => {
      if (!bound.reads.storedCall) return denied();
      const record = await bound.reads.storedCall(
        originalB,
        target.nativeRequestRef,
      );
      const execution = requireExecution(
        bound.scope,
        selection,
        record.execution,
      );
      const source = requireSource(callSelector(execution), record.source);
      return read(bound, execution, source, signal);
    },
    'read',
    assembly,
  );
  signal.throwIfAborted();
  return result;
}

/** Only an original V3 operation can answer a Web receipt query. A miss
 * after the serial point is unknown. Do not fetch a legacy candidate body. */
export function checkNativeMemoryEffect(
  context: RequestContext,
  input: NativeMemoryToolTarget & { b: string },
  signal: AbortSignal,
) {
  return readStoredCall(
    context,
    input,
    signal,
    workflowMemoryRuntime({ receipt: true }),
    async (...args) => (await nativeOperation(...args)).result,
  );
}

/** Current authorized original-call query. Waits the SAME operation serial
 * point, never replays a write. Absence is unavailable, never a zero-effect or
 * rollback claim. A changed/confirmed/withdrawn row is reported without the old
 * candidate body or receipt masquerading as current state. */
export async function reconcileNativeEmployeeMemory(
  context: RequestContext,
  input: NativeMemoryReconcileTarget,
  signal: AbortSignal,
) {
  const target = NativeMemoryReconcileTargetSchema.parse(input);
  const result = await caller(
    context,
    currentTarget(target),
    signal,
    async (bound) => {
      const execution = requireExecution(
        bound.scope,
        currentTarget(target),
        await bound.reads.stored({
          workspaceId: target.scope.workspaceId,
          employeeInstanceId: target.scope.employeeInstanceId,
          threadId: target.threadId,
          b: target.b,
        }),
      );
      if (
        execution.binding.b !== target.b ||
        execution.binding.rootOriginRef !== target.rootOriginRef ||
        execution.binding.executionBoundaryRef !==
          target.executionBoundaryRef ||
        execution.binding.rootSessionRef !== target.nativeCall.rootSessionRef ||
        !sameMemoryBusinessScope(target.scope, memoryBusinessScope(bound.scope))
      )
        return denied();
      const selector = StoredHumanSourceSelectorProjectionSchema.parse({
        scope: target.scope,
        threadId: target.threadId,
        b: target.b,
        executionBoundaryRef: target.executionBoundaryRef,
        rootOriginRef: target.rootOriginRef,
        nativeCall: target.nativeCall,
        sourceRef: target.sourceRef,
      });
      const source = requireSource(
        selector,
        await bound.reads.storedSource(selector),
      );
      if (source.sourceRef !== selector.sourceRef) return denied();
      return recordedNativeMemory(bound, execution, source, signal);
    },
  );
  signal.throwIfAborted();
  return result;
}

/** A current projection of an already recorded outcome. No mutation or retry
 * of the original write is performed. */
async function nativeOperation(
  bound: BoundMemory,
  execution: MemoryRuntimeExecution,
  source: AdoptedHumanSourceProjection,
  signal: AbortSignal,
) {
  const metadata = sourceMetadata(source, execution),
    key = nativeMemoryOperationKey(metadata),
    s = bound.scope;
  const check = await prepareMemoryOrigins(
    bound.tx,
    s,
    [],
    qualifier(bound, signal),
    key,
  );
  await lockEmployeeMemoryOrder(bound.tx, s);
  const result = await originalOperation(
    bound.tx,
    s,
    key,
    runtimePolicyDigest(metadata),
    undefined,
    check,
    true,
  );
  return { metadata, key, check, result };
}

async function recordedNativeMemory(
  bound: BoundMemory,
  execution: MemoryRuntimeExecution,
  source: AdoptedHumanSourceProjection,
  signal: AbortSignal,
) {
  const { metadata, key, check, result } = await nativeOperation(
    bound,
    execution,
    source,
    signal,
  );
  const s = bound.scope;
  if (result)
    return {
      status: 'recorded' as const,
      originalReceiptCurrent: result.current,
      effect: result,
    };
  const [row] = await bound.tx<
    {
      id: string;
      revision: number;
      lifecycle_state: string;
      trust_level: string;
      archived_at: Date | null;
      eligible: boolean;
      response: unknown;
      source_type: string;
      source_id: string | null;
      metadata: unknown;
    }[]
  >`select m.id,m.revision,m.lifecycle_state,m.trust_level,m.archived_at,
    (m.expires_at is null or m.expires_at>clock_timestamp()) eligible,op.response,
    m.source_type,m.source_id,m.metadata
  from allrice_employee_memory_operations op join allrice_memories m on m.id=op.memory_id
    and m.organization_id=op.organization_id and m.workspace_id=op.workspace_id
    and m.owner_id=op.owner_id and m.instance_id=op.instance_id
  where op.organization_id=${s.organizationId} and op.workspace_id=${s.workspaceId}
    and op.owner_id=${s.ownerId} and op.instance_id=${s.instanceId} and op.operation_key=${key}
    and ${memoryScopePredicate(bound.tx, s)} for share of m`;
  if (!row) return unavailable();
  if (!row.eligible) return unavailable();
  const stored = nativeMemorySource(row.metadata);
  if (
    !stored ||
    JSON.stringify(stored) !== JSON.stringify(metadata) ||
    !check({ ...row, native_source: true })
  )
    return denied();
  const receipt = CandidateReceiptSchema.safeParse(row.response);
  if (!receipt.success) throw new EmployeeMemoryContractChanged();
  return {
    status: 'recorded' as const,
    id: row.id,
    revision: row.revision,
    state: row.archived_at
      ? ('withdrawn' as const)
      : row.lifecycle_state === 'durable' &&
          row.trust_level === 'user_confirmed'
        ? ('active' as const)
        : ('pending' as const),
    originalReceiptCurrent:
      row.archived_at === null && row.revision === receipt.data.revision,
  };
}
