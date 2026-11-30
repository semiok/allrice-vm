import { isDeepStrictEqual } from 'node:util';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  assertDEntryBusinessRunOrigin,
  readDEntryBusinessDelivery,
  readDEntryBusinessMemory,
  readDEntryBusinessReference,
  readDEntryEmployeeSessionOrigin,
  recordDEntryBusinessRunOrigin,
  withDEntryBusinessAuthority,
  type DEntryBusinessAccessRequest,
  type DEntryBusinessRequest,
  type DEntryBusinessScope,
  type DEntryBusinessSource,
  type DEntryBusinessTransaction,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import type { ModelCallBinding } from '@allrice/model-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import { sameVmBinding } from '@allrice/person-vm';

export type BusinessTransaction = Parameters<
  Parameters<typeof withDEntryBusinessAuthority>[2]
>[1];

export type NativeModelBusinessAdmission = Readonly<{
  persist<T>(
    write: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  assertCurrent(signal: AbortSignal): Promise<void>;
}>;

function deny(): never {
  throw Error('D_ENTRY_BUSINESS_ATTRIBUTION_DENIED');
}

export type AccountBusinessProof = Readonly<{
  /** Authenticated Native Host proof, never parameters supplied by the page
   * or tool payload. For schedule this is the accepted original receipt; for
   * recovery it is the exact A3 replay checkpoint, and for child the real
   * native parent's accepted occurrence. */
  assertSource(
    source: DEntryBusinessSource,
    session: DEntryEmployeeSessionBinding,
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
  proof: AccountBusinessProof;
  assertHostCurrent(
    signal: AbortSignal,
    tx?: BusinessTransaction,
  ): Promise<void>;
  /** A8 supplies its existing account-generation writer for the atomic Run
   * receipt. The same connection carries the business locks and the ledger. */
  withHostWriter?: DEntryBusinessTransaction;
}) {
  const host = Object.freeze({ ...input.host });
  const gate = createDEntryEmployeeSessionGate(input.session);
  async function withCurrent<T>(
    request: DEntryBusinessAccessRequest,
    signal: AbortSignal,
    work: (
      scope: DEntryBusinessScope,
      tx: BusinessTransaction,
      signal: AbortSignal,
    ) => Promise<T>,
    transaction?: DEntryBusinessTransaction,
  ) {
    if (
      !sameVmBinding(host, request.host) ||
      request.address.vmId !== host.vmId ||
      request.address.organizationId !== host.organizationId ||
      request.address.personId !== host.personId
    )
      return deny();
    const active = AbortSignal.any([input.lifetime, signal]);
    await input.assertHostCurrent(active);
    active.throwIfAborted();
    const before = await readDEntryEmployeeSessionOrigin(request.address);
    if (!before) return deny();
    await gate.assertPreset(before.binding, active);
    if (request.source.kind === 'schedule-admission')
      await input.proof.assertScheduleAdmission(
        request.source.occurrenceId,
        before.binding,
        active,
      );
    else await input.proof.assertSource(request.source, before.binding, active);
    return withDEntryBusinessAuthority(
      request,
      active,
      async (scope, tx, locked) => {
        if (!isDeepStrictEqual(scope.origin.session, before.binding))
          return deny();
        await input.assertHostCurrent(locked, tx);
        locked.throwIfAborted();
        return work(scope, tx, locked);
      },
      transaction,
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
      input.withHostWriter,
    );
  }

  function assertModelCall(
    request: DEntryBusinessRequest,
    call: ModelCallBinding,
    signal: AbortSignal,
  ) {
    return withCurrent(request, signal, async (scope, tx) => {
      assertModelScope(request, scope, call);
      await assertDEntryBusinessRunOrigin(
        tx,
        scope,
        call.execution.runId,
        request.source,
      );
    });
  }

  return {
    scheduleAuthority: {
      withCurrent<T>(
        host: PersonVmBinding,
        binding: DEntryEmployeeSessionBinding,
        occurrenceId: string,
        signal: AbortSignal,
        run: (active: AbortSignal) => Promise<T>,
      ) {
        return withCurrent(
          {
            address: binding,
            host,
            source: { kind: 'schedule-admission', occurrenceId },
          },
          signal,
          (scope, _tx, active) => {
            if (!isDeepStrictEqual(scope.origin.session, binding))
              return deny();
            return run(active);
          },
        );
      },
    },
    withModelIssue,
    assertModelCall,
    bindModel(
      request: DEntryBusinessRequest,
      call: ModelCallBinding,
      signal: AbortSignal,
    ): NativeModelBusinessAdmission {
      return {
        persist: (write) => withModelIssue(request, call, signal, write),
        assertCurrent: (active) => assertModelCall(request, call, active),
      };
    },
    /** Gate the native inbox ACK or a Session-bound schedule mutation. The
     * adapter must join native persistence even when its signal is aborted. */
    dispatch<T>(
      request: DEntryBusinessRequest,
      signal: AbortSignal,
      run: (sessionId: string, signal: AbortSignal) => Promise<T>,
    ) {
      return withCurrent(request, signal, (scope, _tx, active) =>
        run(scope.origin.session.nativeSessionId, active),
      );
    },
    memoryIndex(request: DEntryBusinessRequest, signal: AbortSignal) {
      return withCurrent(request, signal, (scope, tx) =>
        readDEntryBusinessMemory(tx, scope),
      );
    },
    memoryDetail(
      request: DEntryBusinessRequest,
      id: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, async (scope, tx) => {
        const [row] = await readDEntryBusinessMemory(tx, scope, id);
        return row ?? deny();
      });
    },
    enterpriseReference(
      request: DEntryBusinessRequest,
      revisionId: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, (scope, tx) =>
        readDEntryBusinessReference(tx, scope, revisionId),
      );
    },
    deliveryVersion(
      request: DEntryBusinessRequest,
      versionId: string,
      signal: AbortSignal,
    ) {
      return withCurrent(request, signal, (scope, tx) =>
        readDEntryBusinessDelivery(tx, scope, versionId),
      );
    },
  };
}
