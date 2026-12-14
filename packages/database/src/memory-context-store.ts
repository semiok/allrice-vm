import {
  loadMemoryPins,
  prepareMemoryOrigins,
  type SourceQualifier,
  type SourceCheck,
} from './memory-pins.ts';
/** Memory-owned storage primitives, deliberately absent from the public barrel.
 * These locators/drafts are NOT authority or a proposed 271/273 API. A future
 * qualified owner transaction supplies the COMPLETE ordinary active set and
 * bound source qualification, retaining authority locks through outer commit.
 * No default qualification or production assembly is installed here. */
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  EmployeeModuleReleaseSchema,
  MemoryOrdinalInputSchema,
  MemoryTargetInvalidatedError,
  type MemoryIndexPin,
  MemoryOrdinalOutsideIndexError,
  PersonalMemoryPairSchema,
  RunMemoryContextV2StateSchema,
  UuidSchema,
  type RunMemoryContextV2State,
} from '@allrice/contracts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import {
  matchesStoredNativeMemoryIndexV2,
  renderNativeMemoryIndexV2,
  renderPinnedMemoryDetailV2,
} from './memory-context-render.ts';
import { MemoryContextError } from './run-memory-context.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { MemoryRuntimeModuleOriginSchema } from './memory-runtime-binding.ts';
import {
  residentCandidates,
  residentPrefix,
} from './workspace/employee-memory-read.ts';
import { memoryPairDigest } from './workspace/employee-memory-primitives.ts';

type MemorySql = Sql | TransactionSql;
export type MemoryContextOriginQualifier = SourceQualifier;
// PostgreSQL canonicalizes UUIDs. Normalize once before scope/order/B locks and
// stored-identity comparisons; opaque budget/native references remain exact.
const MemoryContextStorageUuidSchema = UuidSchema.transform((value) =>
  value.toLowerCase(),
);
const MemoryContextStorageKeySchema = z
  .object({
    organizationId: MemoryContextStorageUuidSchema,
    workspaceId: MemoryContextStorageUuidSchema,
    ownerId: MemoryContextStorageUuidSchema,
    instanceId: MemoryContextStorageUuidSchema,
    employeeId: MemoryContextStorageUuidSchema,
    threadId: MemoryContextStorageUuidSchema,
    budgetRef: z.string().min(1),
  })
  .strict();
export type MemoryContextStorageKey = z.infer<
  typeof MemoryContextStorageKeySchema
>;

const MemoryContextStorageOriginSchema = z
  .object({
    executionGeneration: z.literal('4.0'),
    nativeOwnerRef: z.string().min(1),
    nativeProfileRef: z.string().min(1),
    rootNativeSessionRef: z.string().min(1),
    // Retain old row bytes; new native writes pin the original app builtin.
    moduleRelease: z.union([
      EmployeeModuleReleaseSchema,
      MemoryRuntimeModuleOriginSchema,
    ]),
    moduleConfigRevisionRef: z.string().min(1),
  })
  .strict();
export type MemoryContextStorageDraft = {
  origin: z.infer<typeof MemoryContextStorageOriginSchema>;
  document: string;
  state: RunMemoryContextV2State;
  candidates?: ReadonlyArray<Pick<MemoryIndexPin, 'id' | 'revision'>>;
};
type StoredRow = {
  id: string;
  employee_id: string;
  thread_id: string;
  execution_generation: string;
  native_owner_ref: string;
  native_profile_ref: string;
  root_native_session_ref: string;
  module_release: unknown;
  module_config_revision_ref: string;
  document: string;
  state: unknown;
};

const unavailable = (): never => {
  throw new MemoryContextError('MEMORY_CONTEXT_UNAVAILABLE');
};

function parseState(raw: unknown, document: string) {
  const parsed = RunMemoryContextV2StateSchema.safeParse(raw);
  if (!parsed.success) return unavailable();
  const state = parsed.data;
  if (
    runtimePolicyDigest(state.pins) !== state.initial.digest ||
    runtimePolicyDigest(document) !== state.initial.documentDigest ||
    Buffer.byteLength(document, 'utf8') !== state.initial.bytes ||
    (state.toolReads === 0 && state.spentBytes !== state.initial.bytes)
  )
    return unavailable();
  return state;
}

export async function prepareMemoryContext(
  tx: MemorySql,
  key: MemoryContextStorageKey,
  qualify?: SourceQualifier,
  draftInput?:
    MemoryContextStorageDraft | (() => Promise<MemoryContextStorageDraft>),
  operationKey?: string,
  receiptOnly = false,
) {
  const [previous] = await tx<
    StoredRow[]
  >`select state,document from allrice_employee_memory_contexts where organization_id=${key.organizationId} and workspace_id=${key.workspaceId}
 and owner_id=${key.ownerId} and instance_id=${key.instanceId} and budget_ref=${key.budgetRef}`;
  const draft = previous
    ? undefined
    : typeof draftInput === 'function'
      ? await draftInput()
      : draftInput;
  const pins = previous
    ? parseState(previous.state, previous.document).pins
    : (draft?.state.pins ?? []);
  const check = await prepareMemoryOrigins(
    tx,
    key,
    receiptOnly ? [] : pins.map((p) => p.id),
    qualify,
    operationKey,
    undefined,
    undefined,
    pins,
  );
  return { check, draft };
}
async function lockContext(
  tx: MemorySql,
  keyInput: MemoryContextStorageKey,
  signal: AbortSignal,
  orderHeld = false,
) {
  signal.throwIfAborted();
  const key = MemoryContextStorageKeySchema.parse(keyInput);
  // Preserve the existing memory mutation lock order before locking any m/r.
  if (!orderHeld) await lockEmployeeMemoryOrder(tx, key);
  signal.throwIfAborted();
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
    'employee-memory-context',
    key.organizationId,
    key.workspaceId,
    key.ownerId,
    key.instanceId,
    key.budgetRef,
  ])},0))`;
  signal.throwIfAborted();
  const [row] = await tx<StoredRow[]>`
    select * from allrice_employee_memory_contexts
    where organization_id=${key.organizationId} and workspace_id=${key.workspaceId}
      and owner_id=${key.ownerId} and instance_id=${key.instanceId}
      and budget_ref=${key.budgetRef} for update`;
  signal.throwIfAborted();
  if (
    row &&
    (row.employee_id !== key.employeeId || row.thread_id !== key.threadId)
  )
    return unavailable();
  return { key, row };
}

/** Checks memory-owned row qualification and every issued historical pair,
 * then the caller's bound ordinary/source callback when provided. Current
 * principal/module qualification stays with the original caller. In particular,
 * this never queries shared Run/checkpoint/identity tables as a substitute. */
async function currentPairs(
  tx: MemorySql,
  key: MemoryContextStorageKey,
  state: RunMemoryContextV2State,
  document: string,
  signal: AbortSignal,
  issuing = false,
  root?: string,
  check?: SourceCheck,
  qualifyOrigin?: MemoryContextOriginQualifier,
) {
  signal.throwIfAborted();
  const { rows, invalid } = await loadMemoryPins(
    tx,
    key,
    state.pins,
    root,
    unavailable,
    check,
    qualifyOrigin,
  );
  signal.throwIfAborted();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const pairs = state.pins.map((pin) => {
    const row = byId.get(pin.id);
    const parsed = PersonalMemoryPairSchema.safeParse(
      row && { summary: row.summary, details: row.details },
    );
    if (
      !row ||
      !parsed.success ||
      parsed.data.summary !== row.summary ||
      parsed.data.details !== row.details ||
      memoryPairDigest(parsed.data) !== pin.pairDigest ||
      (parsed.data.details !== null) !== pin.hasDetails ||
      (issuing &&
        (row.current_revision !== pin.revision ||
          row.current_summary !== row.summary ||
          row.current_details !== row.details))
    )
      return unavailable();
    return parsed.data;
  });
  const matches = issuing
    ? renderNativeMemoryIndexV2(pairs, state.pins) === document
    : matchesStoredNativeMemoryIndexV2(pairs, document, state.pins);
  if (!matches) return unavailable();
  return { pairs, invalid };
}

async function validateStored(
  tx: MemorySql,
  key: MemoryContextStorageKey,
  row: StoredRow,
  signal: AbortSignal,
  check: SourceCheck,
  qualifyOrigin?: MemoryContextOriginQualifier,
) {
  const origin = MemoryContextStorageOriginSchema.safeParse({
    executionGeneration: row.execution_generation,
    nativeOwnerRef: row.native_owner_ref,
    nativeProfileRef: row.native_profile_ref,
    rootNativeSessionRef: row.root_native_session_ref,
    moduleRelease: row.module_release,
    moduleConfigRevisionRef: row.module_config_revision_ref,
  });
  if (!origin.success) return unavailable();
  const state = parseState(row.state, row.document);
  const { pairs, invalid } = await currentPairs(
    tx,
    key,
    state,
    row.document,
    signal,
    false,
    'native:' + row.id,
    check,
    qualifyOrigin,
  );
  return {
    id: row.id,
    origin: origin.data,
    document: row.document,
    state,
    pairs,
    invalid,
  };
}

/** Initial admission only. An existing (S,B) makes a retry idempotent.
 * Recovery must use restoreMemoryContextStorage and cannot supply a draft. */
export async function issueMemoryContextStorage(
  tx: MemorySql,
  keyInput: MemoryContextStorageKey,
  draftInput:
    MemoryContextStorageDraft | (() => Promise<MemoryContextStorageDraft>),
  signal: AbortSignal,
  qualifyOrigin?: MemoryContextOriginQualifier,
) {
  const { check, draft } = await prepareMemoryContext(
    tx,
    MemoryContextStorageKeySchema.parse(keyInput),
    qualifyOrigin,
    draftInput,
  );
  const { key, row } = await lockContext(tx, keyInput, signal);
  if (row) {
    const { id, origin, document, state, invalid } = await validateStored(
      tx,
      key,
      row,
      signal,
      check,
      qualifyOrigin,
    );
    signal.throwIfAborted();
    return { id, origin, document, state, invalid };
  }
  if (!draft) return unavailable();
  if (typeof draftInput === 'function') {
    const prefix = draft.candidates
      ? await residentCandidates(tx, key)
      : (await residentPrefix(tx, key)).prefix;
    const expected = draft.candidates ?? draft.state.pins;
    if (
      prefix.length !== expected.length ||
      prefix.some(
        (row, i) =>
          row.id !== expected[i]?.id || row.revision !== expected[i]?.revision,
      )
    )
      throw Object.assign(Error('resident selection changed'), {
        code: '40001',
      });
  }
  const origin = MemoryContextStorageOriginSchema.parse(draft.origin);
  const state = parseState(draft.state, draft.document);
  if (state.toolReads !== 0 || state.spentBytes !== state.initial.bytes)
    return unavailable();
  await currentPairs(
    tx,
    key,
    state,
    draft.document,
    signal,
    true,
    undefined,
    check,
    qualifyOrigin,
  );
  signal.throwIfAborted();
  const [inserted] = await tx<{ id: string }[]>`
    insert into allrice_employee_memory_contexts
      (organization_id,workspace_id,owner_id,instance_id,employee_id,budget_ref,
        thread_id,native_owner_ref,native_profile_ref,root_native_session_ref,
        execution_generation,module_release,module_config_revision_ref,document,state)
    values(${key.organizationId},${key.workspaceId},${key.ownerId},${key.instanceId},
      ${key.employeeId},${key.budgetRef},${key.threadId},${origin.nativeOwnerRef},
      ${origin.nativeProfileRef},${origin.rootNativeSessionRef},${origin.executionGeneration},
      ${tx.json(origin.moduleRelease)},${origin.moduleConfigRevisionRef},${draft.document},${tx.json(state)})
    returning id`;
  signal.throwIfAborted();
  return { id: inserted!.id, origin, document: draft.document, state };
}

/** Read-only recovery and final dispatch qualification. Lock against the same
 * context and source writers, and return only the issued document and budget.
 * Absence is terminal for this operation, even when the original Run exists. */
export async function restoreMemoryContextStorage(
  tx: MemorySql,
  keyInput: MemoryContextStorageKey,
  signal: AbortSignal,
  qualifyOrigin: MemoryContextOriginQualifier,
  prepared?: { check: SourceCheck; orderHeld: true },
) {
  const check =
    prepared?.check ??
    (
      await prepareMemoryContext(
        tx,
        MemoryContextStorageKeySchema.parse(keyInput),
        qualifyOrigin,
      )
    ).check;
  const { key, row } = await lockContext(
    tx,
    keyInput,
    signal,
    prepared?.orderHeld,
  );
  if (!row) return unavailable();
  const { id, origin, document, state, invalid } = await validateStored(
    tx,
    key,
    row,
    signal,
    check,
    qualifyOrigin,
  );
  signal.throwIfAborted();
  return { id, origin, document, state, invalid };
}

/** No implicit issue, repair, reset or alternative budget key on refusal. Every
 * successful repeated ordinal disclosure costs its complete decoded UTF-8 text.
 * tx is internal to memory; this is not a cross-owner participation API. */
export async function readMemoryContextStorageOrdinal(
  tx: MemorySql,
  keyInput: MemoryContextStorageKey,
  input: unknown,
  signal: AbortSignal,
  qualifyOrigin?: MemoryContextOriginQualifier,
  expectedOrigin?: Pick<
    MemoryContextStorageDraft['origin'],
    'nativeOwnerRef' | 'nativeProfileRef' | 'rootNativeSessionRef'
  >,
  onRead?: (pin: MemoryIndexPin) => void,
) {
  const { number } = MemoryOrdinalInputSchema.parse(input);
  const { check } = await prepareMemoryContext(
    tx,
    MemoryContextStorageKeySchema.parse(keyInput),
    qualifyOrigin,
  );
  const { key, row } = await lockContext(tx, keyInput, signal);
  if (!row) return unavailable();
  const { state, pairs, origin, invalid } = await validateStored(
    tx,
    key,
    row,
    signal,
    check,
    qualifyOrigin,
  );
  if (
    expectedOrigin &&
    (origin.nativeOwnerRef !== expectedOrigin.nativeOwnerRef ||
      origin.nativeProfileRef !== expectedOrigin.nativeProfileRef ||
      origin.rootNativeSessionRef !== expectedOrigin.rootNativeSessionRef)
  )
    return unavailable();
  const pair = pairs[number - 1];
  const pin = state.pins[number - 1];
  // An empty issued document never exposed an index to this Run.
  if (invalid.has(number)) throw new MemoryTargetInvalidatedError();
  if (!pair || !pin) throw new MemoryOrdinalOutsideIndexError();
  const text = renderPinnedMemoryDetailV2(pin, pair, row.document);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (
    state.toolReads >= state.limits.maximumToolReads ||
    bytes > state.limits.maximumResponseBytes ||
    state.spentBytes + bytes > state.limits.maximumRunBytes
  )
    throw new MemoryContextError('MEMORY_CONTEXT_BUDGET_EXHAUSTED');
  const next = RunMemoryContextV2StateSchema.parse({
    ...state,
    spentBytes: state.spentBytes + bytes,
    toolReads: state.toolReads + 1,
  });
  signal.throwIfAborted();
  await tx`update allrice_employee_memory_contexts set state=${tx.json(next)}
    where organization_id=${key.organizationId} and workspace_id=${key.workspaceId}
      and owner_id=${key.ownerId} and instance_id=${key.instanceId} and id=${row.id}`;
  signal.throwIfAborted();
  onRead?.(pin);
  return text;
}
