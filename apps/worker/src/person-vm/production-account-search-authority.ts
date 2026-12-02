import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import { EgressError } from '@allrice/egress-gateway';
import type { PersonVmBinding } from '@allrice/person-vm';
import type { NativeWebOwner } from '../native-web/owner.js';
import type { GuestSearchRequest } from './production-web-search.js';

type SearchWatch = Awaited<
  ReturnType<NativeWebOwner['observeNativeSearchCallFor']>
>;
type AccountSearchGuest = Pick<NativeWebOwner, 'modelAdapterId' | 'revoked'> & {
  observeNativeSearchCallFor?(
    ...args: Parameters<NativeWebOwner['observeNativeSearchCallFor']>
  ): Promise<
    SearchWatch & { proof: SearchWatch['proof'] & { cursor?: number } }
  >;
};

type AccountSearchOwner = {
  currentModel(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<{
    key: DEntryAccountHostKey;
    guest: AccountSearchGuest;
    sessions: DEntryEmployeeSessionNativePort;
  }>;
};

const deny = () => new EgressError('DENIED');

/** Reuse the A3 writer, A1 session and A4 human execution fence. The Guest's
 * one-shot tool proof identifies the native call, never a browser principal. */
export function createProductionAccountSearchAuthority(
  owner: AccountSearchOwner,
) {
  const store = createDEntryAccountHostStore(undefined, undefined, {
    requireCutover: true,
  });
  const queue = createDEntryTaskQueue(undefined, store, {
    requireCutover: true,
  });

  return async (
    binding: PersonVmBinding,
    wanted: GuestSearchRequest,
    caller: AbortSignal,
  ) => {
    const { key, guest, sessions } = await owner.currentModel(binding, caller);
    if (
      !sameDEntryAccountVm(key, binding) ||
      guest.modelAdapterId !== wanted.adapterId ||
      !guest.observeNativeSearchCallFor
    )
      throw deny();
    const scope = AbortSignal.any([caller, guest.revoked]);
    scope.throwIfAborted();
    const address = {
      organizationId: key.organizationId,
      personId: key.personId,
      vmId: key.vmId,
      nativeSessionId: wanted.sessionId,
    };
    const entry = await readDEntryEmployeeSessionOrigin(address);
    scope.throwIfAborted();
    if (!entry) throw deny();
    const session = entry.binding;
    // The initial A3 lookup is internal. Only an accepted human task may
    // supply the authenticated login used for egress or employee access.
    const requestId = randomUUID();
    const selector: RequestContext = {
      requestId,
      sessionId: requestId,
      actor: { type: 'user', id: key.personId },
      organizationId: key.organizationId,
      workspaceId: session.workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    };
    const watch = await guest.observeNativeSearchCallFor(
      selector,
      wanted,
      scope,
    );
    try {
      const { proof } = watch;
      const [claim] = proof.claims;
      const { cursor } = proof;
      if (
        proof.sessionId !== wanted.sessionId ||
        proof.claims.length !== 1 ||
        !claim ||
        claim.parentSessionId !== undefined ||
        claim.sessionId !== proof.rootSessionId ||
        typeof cursor !== 'number' ||
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        (proof.sessionId === proof.rootSessionId && proof.turn !== claim.turn)
      )
        throw deny();
      const rootCursor = cursor;
      const root = await readDEntryEmployeeSessionOrigin({
        ...address,
        nativeSessionId: proof.rootSessionId,
      });
      if (
        !root ||
        root.binding.parentNativeSessionId !== null ||
        root.binding.threadId !== session.threadId ||
        root.binding.workspaceId !== session.workspaceId ||
        root.binding.employeeInstanceId !== session.employeeInstanceId
      )
        throw deny();
      const rootBinding = root.binding;
      const { requestId: nativeRequestId, messageId } = claim;
      const signal = AbortSignal.any([scope, watch.signal]);
      signal.throwIfAborted();
      const task = await queue.readModelAdmission(
        key,
        rootBinding,
        'prompt',
        messageId,
        rootCursor,
      );
      if (!task?.loginSessionId || task.requestId !== nativeRequestId)
        throw deny();
      const { id: taskId, claimId } = task;
      const context = await readCurrentWorkspaceWriteContext(
        { ...selector, sessionId: task.loginSessionId },
        rootBinding.workspaceId,
      );
      const gate = createDEntryEmployeeSessionGate(sessions);
      async function assertCurrent(current: AbortSignal) {
        const active = AbortSignal.any([current, signal]);
        active.throwIfAborted();
        const now = await owner.currentModel(binding, active);
        if (!sameDEntryAccountHost(now.key, key) || now.guest !== guest)
          throw deny();
        await gate.assertPreset(session, active);
        await withDEntryBusinessAuthority(
          {
            address: rootBinding,
            host: binding,
            source: { kind: 'human', context },
          },
          active,
          async (_business, tx, verifying) => {
            await assertDEntryAccountHostWriter(tx, key, true);
            const leaf = await readDEntryEmployeeSessionOrigin(address, tx);
            const renewed = await queue.readModelAdmission(
              key,
              rootBinding,
              'prompt',
              messageId,
              rootCursor,
              tx,
            );
            if (
              !isDeepStrictEqual(leaf?.binding, session) ||
              renewed?.id !== taskId ||
              renewed.claimId !== claimId ||
              renewed.loginSessionId !== context.sessionId ||
              renewed.requestId !== nativeRequestId
            )
              throw deny();
            verifying.throwIfAborted();
          },
        );
        active.throwIfAborted();
      }
      return {
        context,
        binding,
        signal,
        assertCurrent,
        closeProof: watch.close,
      };
    } catch (error) {
      await watch.close();
      throw error;
    }
  };
}
