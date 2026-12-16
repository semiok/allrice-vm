import { isDeepStrictEqual } from 'node:util';
import {
  memoryIndexPolicy,
  renderMemoryDetailV2,
  renderMemoryIndexV2,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryBusinessRunOrigin,
  capDEntryAccountWriteTransaction,
  dEntryBusinessRootDigest,
  readDEntryBusinessDelivery,
  readDEntryBusinessFileMention,
  lockNativeMemoryCodexDispatch,
  readDEntryBusinessMemory,
  readDEntryBusinessReference,
  readDEntryEmployeeSessionOrigin,
  recordDEntryBusinessRunOrigin,
  getDatabase,
  withDatabaseShortRead,
  withDEntryBusinessAuthority,
  withRetryableTransaction,
  type DEntryBusinessAccessRequest,
  type DEntryBusinessRequest,
  type DEntryBusinessScope,
  type DEntryBusinessReference,
  type EmployeeFileMentionTarget,
  type DEntryBusinessSource,
  type DEntryBusinessTransaction,
  type DEntryLiveModelAttempt,
  type withDEntryAccountFirstModelDispatch,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import type {
  ModelCallBinding,
  ModelDispatchAuthority,
} from '@allrice/model-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import { createLinkedAbortSignal, sameVmBinding } from '@allrice/person-vm';

export type BusinessTransaction = Parameters<
  Parameters<typeof withDEntryBusinessAuthority>[2]
>[1];

export async function boundBusinessFirstWrite(tx: BusinessTransaction) {
  await tx`select set_config('lock_timeout', '500ms', true),
    set_config('statement_timeout', '1500ms', true)`;
}

type AccountDispatchTransaction = Parameters<
  typeof withDEntryAccountFirstModelDispatch
>[4];

/** A bare scheduled call needs the same real transaction for route and
 * business authorization. An existing memory/reference writer already owns it. */
export async function withAccountModelDispatchTransaction(
  scheduled: boolean,
  signal: AbortSignal,
  transaction: AccountDispatchTransaction,
  dispatch: (
    transaction: AccountDispatchTransaction,
    active: AbortSignal,
  ) => Promise<void>,
) {
  signal.throwIfAborted();
  if (transaction || !scheduled) return dispatch(transaction, signal);
  const disconnected = new AbortController();
  using activeLink = createLinkedAbortSignal([signal, disconnected.signal]);
  const active = activeLink.signal;
  let writer: Promise<void> | undefined;
  try {
    await getDatabase().begin(async (tx) => {
      active.throwIfAborted();
      await capDEntryAccountWriteTransaction(tx);
      active.throwIfAborted();
      return (writer = dispatch(tx, active));
    });
  } catch (error) {
    // postgres can report loss of the pinned connection while its callback
    // is still joining the provider socket.
    disconnected.abort(error);
    await Promise.allSettled([writer]);
    throw error;
  }
}

export type NativeModelBusinessAdmission = Readonly<{
  call: ModelCallBinding;
  recovering: boolean;
  childParentRunId?: string;
  assertInherited(requestIds: readonly string[]): void;
  root: {
    vmId: string;
    rootNativeSessionId: string;
    rootOriginDigest: string;
    forkedFromNativeSessionId?: never;
  };
  persist<T>(
    signal: AbortSignal,
    write: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  assertCanIssue(signal: AbortSignal): Promise<void>;
  assertCurrent(
    signal: AbortSignal,
    transaction?: BusinessTransaction,
    options?: { allowSucceededTerminal?: true },
  ): Promise<void>;
  withDispatch<T>(
    signal: AbortSignal,
    run: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
    transaction?: BusinessTransaction,
    options?: { allowSucceededTerminal?: true },
  ): Promise<T>;
  withReferences<T>(
    targets: readonly EmployeeFileMentionTarget[],
    signal: AbortSignal,
    use: (
      files: readonly (DEntryBusinessReference | null)[],
      tx: BusinessTransaction,
      active: AbortSignal,
    ) => Promise<T>,
    dispatch?: {
      transaction?: BusinessTransaction;
      codex?: ModelDispatchAuthority['codex'];
    },
  ): Promise<T>;
  withConfirmedMemory<T>(
    signal: AbortSignal,
    use: (
      index: string,
      tx: BusinessTransaction,
      active: AbortSignal,
      proof: string,
    ) => Promise<T>,
    codex?: ModelDispatchAuthority['codex'],
  ): Promise<T>;
}>;

function deny(): never {
  throw Error('D_ENTRY_BUSINESS_ATTRIBUTION_DENIED');
}

export type AccountBusinessProof = Readonly<{
  /** Authenticated Native Host proof, never parameters supplied by the page
   * or tool payload. For schedule this is the accepted original receipt; for
   * recovery it is the exact A3 replay checkpoint, and for child the real
   * native parent's accepted occurrence. Goal uses the current activation's
   * exact native input and attempt receipt. */
  assertSource(
    source: DEntryBusinessSource,
    session: DEntryEmployeeSessionBinding,
    signal: AbortSignal,
    transaction?: BusinessTransaction,
    allowSucceededTerminal?: boolean,
  ): Promise<void>;
  assertBuiltinModule(
    module: 'enterprise-materials' | 'deliverables' | 'memory',
    scope: DEntryBusinessScope,
    tx: BusinessTransaction,
    signal: AbortSignal,
  ): Promise<void>;
  /** The native occurrence is eligible to enter the durable inbox. The
   * adopted message and its persistent receipt are checked later at execution. */
  assertScheduleAdmission(
    occurrenceId: string,
    session: DEntryEmployeeSessionBinding,
    signal: AbortSignal,
  ): Promise<void>;
}>;

/** A8 creates one per authenticated account Host. The port owns no global
 * current employee, transport, scheduler or model budget. */
export function createProductionDEntryBusiness(input: {
  host: PersonVmBinding;
  lifetime: AbortSignal;
  session: DEntryEmployeeSessionNativePort;
  sessionForDispatch?: (
    tx: BusinessTransaction,
  ) => DEntryEmployeeSessionNativePort;
  proof: AccountBusinessProof;
  assertHostCurrent(
    signal: AbortSignal,
    tx?: BusinessTransaction,
    allowSucceededTerminal?: boolean,
  ): Promise<void>;
  /** A8 supplies its existing account-generation writer for the atomic Run
   * receipt. The same connection carries the business locks and the ledger. */
  withHostWriter?<T>(
    write: (tx: BusinessTransaction) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
}) {
  const host = Object.freeze({ ...input.host });
  const gate = createDEntryEmployeeSessionGate(input.session);
  const verifiedPresets = new WeakMap<
    BusinessTransaction,
    { binding: DEntryEmployeeSessionBinding; signal: AbortSignal }
  >();
  function readOrigin(
    address: Parameters<typeof readDEntryEmployeeSessionOrigin>[0],
    signal: AbortSignal,
  ) {
    return withDatabaseShortRead(
      signal,
      (tx) => readDEntryEmployeeSessionOrigin(address, tx),
      getDatabase(),
    );
  }
  async function withCurrent<T>(
    request: DEntryBusinessAccessRequest,
    signal: AbortSignal,
    work: (
      scope: DEntryBusinessScope,
      tx: BusinessTransaction,
      signal: AbortSignal,
    ) => Promise<T>,
    options: {
      withTransaction?: (active: AbortSignal) => DEntryBusinessTransaction;
      transaction?: BusinessTransaction;
      liveAttempt?: DEntryLiveModelAttempt;
      allowSucceededTerminal?: boolean;
    } = {},
  ) {
    if (
      !sameVmBinding(host, request.host) ||
      request.address.vmId !== host.vmId ||
      request.address.organizationId !== host.organizationId ||
      request.address.personId !== host.personId
    )
      return deny();
    const {
      transaction,
      withTransaction,
      liveAttempt,
      allowSucceededTerminal = false,
    } = options;
    using activeLink = createLinkedAbortSignal([input.lifetime, signal]);
    const active = activeLink.signal;
    // First-write context already holds a connection. Carry it through the
    // preliminary Host, session and A4 checks as well as the locked proof.
    active.throwIfAborted();
    if (transaction) await boundBusinessFirstWrite(transaction);
    await input.assertHostCurrent(active, transaction, allowSucceededTerminal);
    active.throwIfAborted();
    const before = transaction
      ? await readDEntryEmployeeSessionOrigin(request.address, transaction)
      : await readOrigin(request.address, active);
    if (!before) return deny();
    if (transaction) {
      const outerPreset = verifiedPresets.get(transaction);
      if (
        outerPreset &&
        isDeepStrictEqual(outerPreset.binding, before.binding)
      ) {
        outerPreset.signal.throwIfAborted();
        active.throwIfAborted();
      } else if (input.sessionForDispatch) {
        const preset = createDEntryEmployeeSessionGate(
          input.sessionForDispatch(transaction),
        );
        await preset.assertPreset(before.binding, active);
      } else if (request.source.kind === 'schedule-admission') {
        // Queued schedule enqueue (authorizeQueuedSchedule) runs inside an open
        // PG transaction to persist a queued row; live Guest preset verification
        // runs strictly outside PG in scheduleAuthority.withCurrent before dispatch.
      } else {
        // Never issue a remote Guest sessions.inspect RPC inside an already
        // open PG transaction without an out-of-PG preset proof.
        return deny();
      }
    } else {
      await gate.assertPreset(before.binding, active);
    }
    if (request.source.kind === 'schedule-admission')
      await input.proof.assertScheduleAdmission(
        request.source.occurrenceId,
        before.binding,
        active,
      );
    else
      await input.proof.assertSource(
        request.source,
        before.binding,
        active,
        transaction,
        allowSucceededTerminal,
      );
    return await withDEntryBusinessAuthority(
      request,
      active,
      async (scope, tx, locked) => {
        if (!isDeepStrictEqual(scope.origin.session, before.binding))
          return deny();
        await input.assertHostCurrent(locked, tx, allowSucceededTerminal);
        locked.throwIfAborted();
        if (!transaction)
          verifiedPresets.set(tx, {
            binding: scope.origin.session,
            signal: locked,
          });
        try {
          return await work(scope, tx, locked);
        } finally {
          if (!transaction) verifiedPresets.delete(tx);
        }
      },
      transaction ? (use) => use(transaction) : withTransaction?.(active),
      liveAttempt,
      allowSucceededTerminal,
    );
  }

  /** Assert even the populated gateway fields against the business authority.
   * The gateway continues to reserve, debit and settle the original call. */
  function assertModelScope(
    request: DEntryBusinessRequest,
    scope: DEntryBusinessScope,
    call: ModelCallBinding,
  ) {
    const {
      origin: { session, rootNativeSessionId },
      currentEmployeeRelease,
    } = scope;
    const goal = request.source.kind === 'goal' ? request.source.receipt : null;
    if (
      !sameVmBinding(call.vm, host) ||
      call.context.actor.type !== 'user' ||
      call.context.actor.id !== session.personId ||
      call.context.organizationId !== session.organizationId ||
      call.context.workspaceId !== session.workspaceId ||
      call.employeeInstanceId !== session.employeeInstanceId ||
      call.employeeRelease !== currentEmployeeRelease ||
      call.allriceThreadRef !== session.threadId ||
      call.executionGeneration !== '4.0' ||
      call.native.sessionId !== session.nativeSessionId ||
      call.native.rootSessionId !== rootNativeSessionId ||
      call.native.parentSessionId !== session.parentNativeSessionId ||
      (request.source.kind === 'human' &&
        call.context.sessionId !== request.source.context.sessionId) ||
      (request.source.kind === 'delegation' &&
        (call.context.sessionId !== request.source.loginSessionId ||
          call.execution.runId !== request.source.executionId)) ||
      (goal
        ? call.context.sessionId !== goal.scope.loginSessionId ||
          call.execution.runId !== goal.runId ||
          call.native.instanceId !== goal.nativeInstanceId ||
          call.native.attemptId !== goal.nativeAttemptId ||
          call.native.attemptTurn !== goal.nativeTurn ||
          call.native.attemptCursor !== goal.nativeAttemptCursor ||
          (call.native.attemptKind !== 'assistant' &&
            call.native.attemptKind !== 'compaction') ||
          call.native.goal?.messageId !== goal.messageId ||
          call.native.goal?.receiptId !== goal.receiptId ||
          call.native.scheduledMessageIds !== undefined ||
          call.native.scheduledOnly !== undefined
        : call.native.goal !== undefined) ||
      (request.source.kind === 'schedule' &&
        !call.native.scheduledMessageIds?.includes(request.source.messageId))
    )
      return deny();
  }

  function withModelIssue<T>(
    request: DEntryBusinessRequest,
    call: ModelCallBinding,
    signal: AbortSignal,
    persist: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
  ) {
    return withCurrent(
      request,
      signal,
      async (scope, tx, active) => {
        assertModelScope(request, scope, call);
        const value = await persist(tx, active);
        await recordDEntryBusinessRunOrigin(
          tx,
          scope,
          call.execution.runId,
          request.source,
        );
        return value;
      },
      {
        withTransaction: (active) => (write) =>
          input.withHostWriter
            ? input.withHostWriter(write, active)
            : withRetryableTransaction(
                getDatabase(),
                async (tx) => {
                  await capDEntryAccountWriteTransaction(tx);
                  return write(tx);
                },
                {
                  site: 'd_entry_model_issue',
                  signal: active,
                },
              ),
      },
    );
  }

  function withModelDispatch<T>(
    request: DEntryBusinessRequest,
    call: ModelCallBinding,
    signal: AbortSignal,
    run: (
      scope: DEntryBusinessScope,
      tx: BusinessTransaction,
      signal: AbortSignal,
    ) => Promise<T>,
    transaction?: BusinessTransaction,
    options?: { allowSucceededTerminal?: true },
  ) {
    const allowSucceeded =
      options?.allowSucceededTerminal === true &&
      call.native.attemptKind === 'session-title';
    const liveAttempt = {
      callId: call.native.callId,
      executionId: call.execution.executionId,
      nativeInstanceId: call.native.instanceId,
    };
    return withCurrent(
      request,
      signal,
      async (scope, tx, active) => {
        assertModelScope(request, scope, call);
        await assertDEntryBusinessRunOrigin(
          tx,
          scope,
          call.execution.runId,
          request.source,
          allowSucceeded ? 'succeeded' : false,
          {
            ...liveAttempt,
            instanceId: request.host.instanceId,
            leaseEpoch: request.host.leaseEpoch,
          },
        );
        return run(scope, tx, active);
      },
      {
        transaction,
        allowSucceededTerminal: allowSucceeded,
        liveAttempt,
      },
    );
  }

  function assertModelCall(
    request: DEntryBusinessRequest,
    call: ModelCallBinding,
    signal: AbortSignal,
    transaction?: BusinessTransaction,
    options?: { allowSucceededTerminal?: true },
  ) {
    return withModelDispatch(
      request,
      call,
      signal,
      async () => {},
      transaction,
      options,
    );
  }

  function scheduled<T>(
    host: PersonVmBinding,
    binding: DEntryEmployeeSessionBinding,
    occurrenceId: string,
    signal: AbortSignal,
    run: (active: AbortSignal) => Promise<T>,
    transaction?: BusinessTransaction,
  ) {
    return withCurrent(
      {
        address: binding,
        host,
        source: { kind: 'schedule-admission', occurrenceId },
      },
      signal,
      (scope, _tx, active) => {
        if (!isDeepStrictEqual(scope.origin.session, binding)) return deny();
        return run(active);
      },
      { transaction },
    );
  }

  return {
    async scheduledEmployee(
      binding: PersonVmBinding,
      nativeSessionId: string,
      signal: AbortSignal,
    ) {
      if (!sameVmBinding(binding, host)) return deny();
      using activeLink = createLinkedAbortSignal([signal, input.lifetime]);
      const active = activeLink.signal;
      active.throwIfAborted();
      // Lookup during startup is a locator. The subsequent scheduled binding
      // establishes current readiness and authority before any model call.
      const origin = await readOrigin(
        {
          organizationId: host.organizationId,
          personId: host.personId,
          vmId: host.vmId,
          nativeSessionId,
        },
        active,
      );
      active.throwIfAborted();
      return origin?.binding.parentNativeSessionId === null
        ? origin.binding.employeeInstanceId
        : null;
    },
    scheduleAuthority: {
      authorizeQueuedSchedule(
        tx: BusinessTransaction,
        binding: DEntryEmployeeSessionBinding,
        occurrenceId: string,
        signal = input.lifetime,
      ) {
        return scheduled(
          host,
          binding,
          occurrenceId,
          signal,
          async (active) => active.throwIfAborted(),
          tx,
        );
      },
      withCurrent<T>(
        host: PersonVmBinding,
        binding: DEntryEmployeeSessionBinding,
        occurrenceId: string,
        signal: AbortSignal,
        run: (active: AbortSignal) => Promise<T>,
      ) {
        return scheduled(host, binding, occurrenceId, signal, run);
      },
    },
    withModelIssue,
    assertModelCall,
    async bindModel(
      request: DEntryBusinessRequest,
      proposed: ModelCallBinding,
      signal: AbortSignal,
    ): Promise<NativeModelBusinessAdmission> {
      const recovering = request.source.kind === 'resume';
      const call =
        request.source.kind === 'resume'
          ? {
              ...proposed,
              execution: { ...proposed.execution, runId: request.source.runId },
            }
          : proposed;
      const root = await withCurrent(request, signal, async (scope, tx) => {
        assertModelScope(request, scope, call);
        const { rootNativeSessionId } = scope.origin;
        const root = await readDEntryEmployeeSessionOrigin(
          {
            ...request.address,
            nativeSessionId: rootNativeSessionId,
          },
          tx,
        );
        if (!root) return deny();
        return {
          vmId: host.vmId,
          rootNativeSessionId,
          rootOriginDigest: dEntryBusinessRootDigest(root.binding),
        };
      });
      return {
        call,
        root,
        recovering,
        childParentRunId:
          request.source.kind === 'child'
            ? request.source.parentRunId
            : undefined,
        assertInherited(requestIds) {
          if (
            request.source.kind === 'child' &&
            !isDeepStrictEqual(
              [...request.source.inheritedRequestIds].sort(),
              [...requestIds].sort(),
            )
          )
            return deny();
        },
        persist: (active, write) =>
          withModelIssue(request, call, active, write),
        assertCanIssue: (active) =>
          withCurrent(request, active, async (scope) => {
            assertModelScope(request, scope, call);
          }),
        assertCurrent: (active, transaction, options) =>
          assertModelCall(request, call, active, transaction, options),
        withDispatch: (active, run, transaction, options) =>
          withModelDispatch(
            request,
            call,
            active,
            (_scope, tx, signal) => run(tx, signal),
            transaction,
            options,
          ),
        withReferences: (targets, active, use, dispatch) =>
          withModelDispatch(
            request,
            call,
            active,
            async (scope, tx, signal) => {
              const modules = new Set(
                targets.map(({ kind }) =>
                  kind === 'deliverable'
                    ? 'deliverables'
                    : 'enterprise-materials',
                ),
              );
              for (const module of modules)
                await input.proof.assertBuiltinModule(
                  module,
                  scope,
                  tx,
                  signal,
                );
              const files = [];
              for (const target of targets) {
                signal.throwIfAborted();
                files.push(
                  await readDEntryBusinessFileMention(tx, scope, target),
                );
              }
              if (dispatch?.codex && !dispatch.transaction)
                await lockNativeMemoryCodexDispatch(tx, dispatch.codex);
              return use(files, tx, signal);
            },
            dispatch?.transaction,
          ),
        withConfirmedMemory: (active, use, codex) =>
          withModelDispatch(
            request,
            call,
            active,
            async (scope, tx, signal) => {
              await input.proof.assertBuiltinModule(
                'memory',
                scope,
                tx,
                signal,
              );
              // A delegation may read the recipient's confirmed knowledge.
              // It cannot get a tool receipt that attests to user-authored facts.
              const delegated = request.source.kind === 'delegation';
              const { rows, proof } = await readDEntryBusinessMemory(
                tx,
                scope,
                undefined,
                delegated ? true : undefined,
              );
              let index = renderMemoryIndexV2(
                rows.map(({ summary }) => ({ summary, hasDetails: false })),
              );
              if (delegated) {
                for (const [offset, row] of rows.entries()) {
                  if (!row.details) continue;
                  const detail =
                    '\n' +
                    renderMemoryDetailV2(offset + 1, {
                      summary: row.summary,
                      details: row.details,
                    });
                  if (
                    Buffer.byteLength(index + detail) <=
                    memoryIndexPolicy.maximumInitialBytes
                  )
                    index += detail;
                }
              }
              if (codex) await lockNativeMemoryCodexDispatch(tx, codex);
              return use(index, tx, signal, proof);
            },
          ),
      };
    },
    /** Gate the native inbox ACK or a Session-bound schedule mutation without
     * holding PostgreSQL locks across the remote Guest RPC. */
    async dispatch<T>(
      request: DEntryBusinessRequest,
      signal: AbortSignal,
      run: (sessionId: string, signal: AbortSignal) => Promise<T>,
    ) {
      using activeLink = createLinkedAbortSignal([input.lifetime, signal]);
      const active = activeLink.signal;
      const nativeSessionId = await withCurrent(
        request,
        active,
        async (scope, _tx, locked) => {
          locked.throwIfAborted();
          return scope.origin.session.nativeSessionId;
        },
      );
      active.throwIfAborted();
      const result = await run(nativeSessionId, active);
      active.throwIfAborted();
      await withCurrent(request, active, async (scope, _tx, locked) => {
        locked.throwIfAborted();
        if (scope.origin.session.nativeSessionId !== nativeSessionId)
          return deny();
      });
      return result;
    },
    memoryIndex(request: DEntryBusinessRequest, signal: AbortSignal) {
      return withCurrent(
        request,
        signal,
        async (scope, tx) => (await readDEntryBusinessMemory(tx, scope)).rows,
      );
    },
    memoryDetail(
      request: DEntryBusinessRequest,
      id: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, async (scope, tx) => {
        const {
          rows: [row],
        } = await readDEntryBusinessMemory(tx, scope, id);
        return row ?? deny();
      });
    },
    enterpriseReference(
      request: DEntryBusinessRequest,
      revisionId: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, async (scope, tx, active) => {
        await input.proof.assertBuiltinModule(
          'enterprise-materials',
          scope,
          tx,
          active,
        );
        return readDEntryBusinessReference(tx, scope, revisionId);
      });
    },
    deliveryVersion(
      request: DEntryBusinessRequest,
      versionId: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, async (scope, tx, active) => {
        await input.proof.assertBuiltinModule(
          'deliverables',
          scope,
          tx,
          active,
        );
        return readDEntryBusinessDelivery(tx, scope, versionId);
      });
    },
  };
}
