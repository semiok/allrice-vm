import {
  createLinkedAbortSignal,
  type LinkedAbortSignal,
} from '@allrice/person-vm';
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
  assertDEntryBusinessRunOrigin,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  readAccountBrandMediaGrant,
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
import type { NativeWebOwner } from '../../native-web/owner.js';
import type { GuestSearchRequest } from '../production-web-search.js';

type AccountSearchGuest = Pick<NativeWebOwner, 'modelAdapterId' | 'revoked'> &
  Partial<Pick<NativeWebOwner, 'observeNativeSearchCallFor'>>;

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
    const lifetime = createLinkedAbortSignal([caller, guest.revoked]);
    const scope = lifetime.signal;
    let watch:
      | Awaited<
          ReturnType<NonNullable<typeof guest.observeNativeSearchCallFor>>
        >
      | undefined;
    let observation: LinkedAbortSignal | undefined;
    const closeProof = async () => {
      try {
        await watch?.close();
      } finally {
        observation?.dispose();
        lifetime.dispose();
      }
    };
    try {
      scope.throwIfAborted();
      const address = {
        organizationId: key.organizationId,
        personId: key.personId,
        vmId: key.vmId,
        nativeSessionId: wanted.sessionId,
      };
      const entry = await readDEntryEmployeeSessionOrigin(address);
      scope.throwIfAborted();
      if (!entry || entry.binding.parentNativeSessionId !== null) throw deny();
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
      watch = await guest.observeNativeSearchCallFor(selector, wanted, scope);
      const { proof } = watch;
      const [claim] = proof.claims;
      const { cursor } = proof;
      if (
        proof.sessionId !== wanted.sessionId ||
        proof.rootSessionId !== wanted.sessionId ||
        proof.claims.length !== 1 ||
        !claim ||
        claim.parentSessionId !== undefined ||
        claim.sessionId !== proof.rootSessionId ||
        typeof cursor !== 'number' ||
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        proof.turn !== claim.turn
      )
        throw deny();
      const rootCursor = cursor;
      const { requestId: nativeRequestId, messageId } = claim;
      observation = createLinkedAbortSignal([scope, watch.signal]);
      const signal = observation.signal;
      signal.throwIfAborted();
      const task = await queue.readModelAdmission(
        key,
        session,
        'prompt',
        messageId,
        rootCursor,
      );
      if (!task?.loginSessionId || task.requestId !== nativeRequestId)
        throw deny();
      const { id: taskId, claimId } = task;
      const context = await readCurrentWorkspaceWriteContext(
        { ...selector, sessionId: task.loginSessionId },
        session.workspaceId,
      );
      const gate = createDEntryEmployeeSessionGate(sessions);
      const source = { kind: 'human' as const, context };
      async function assertCurrent(
        current: AbortSignal,
        write?: (signal: AbortSignal) => Promise<void>,
      ) {
        using checking = createLinkedAbortSignal([current, signal]);
        const active = checking.signal;
        active.throwIfAborted();
        const now = await owner.currentModel(binding, active);
        if (!sameDEntryAccountHost(now.key, key) || now.guest !== guest)
          throw deny();
        await gate.assertPreset(session, active);
        await withDEntryBusinessAuthority(
          {
            address: session,
            host: binding,
            source,
          },
          active,
          async (business, tx, verifying) => {
            await assertDEntryAccountHostWriter(tx, key, true);
            const leaf = await readDEntryEmployeeSessionOrigin(address, tx);
            const renewed = await queue.readModelAdmission(
              key,
              session,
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
            await assertDEntryBusinessRunOrigin(tx, business, taskId, source);
            if (
              proof.brandMediaGrant &&
              (await readAccountBrandMediaGrant(
                tx,
                session,
                Boolean(write),
              )) !== proof.brandMediaGrant
            )
              throw deny();
            verifying.throwIfAborted();
            if (write) await write(verifying);
          },
        );
        active.throwIfAborted();
      }
      return {
        context,
        binding,
        signal,
        assertCurrent,
        closeProof,
        renewWhileRunning: true,
        ...(proof.brandMediaGrant && { withRequestWrite: assertCurrent }),
      };
    } catch (error) {
      await closeProof();
      throw error;
    }
  };
}
