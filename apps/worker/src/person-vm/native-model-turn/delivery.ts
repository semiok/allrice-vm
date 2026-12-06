import {
  AccountAuthorityLeaseBusy,
  accountAuthorityTemporarilyUnavailable,
  openAccountStreamAuthority,
} from '../../d-entry/account-stream-authority.js';
import type { ModelGatewayAuthority } from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  sameVmBinding,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { assertOwnerSchedule } from '../production-scheduled-model.js';
import { waitForPromptFact } from '../../native-web/prompt-observation.js';
import type { ProductionNativeModelExecution } from '../production-sources.js';
import type { NativeTurnCall, RunInTurn } from './types.js';
import { reject } from './reference-request.js';

type TurnHost = Parameters<ProductionNativeModelExecution['attach']>[0];
type TurnDelivery = Required<
  Pick<
    ModelGatewayAuthority,
    'deliverySignal' | 'openDelivery' | 'assertDeliveryObserved'
  >
>;

export function createTurnDelivery(dependencies: {
  calls: ReadonlyMap<string, NativeTurnCall>;
  host: Pick<TurnHost, 'startup'>;
  run: RunInTurn;
  assertCall: ModelGatewayAuthority['assertCall'];
}): TurnDelivery {
  const { calls, host, run, assertCall } = dependencies;
  return {
    deliverySignal(call) {
      const entry = calls.get(call.native.callId);
      if (
        !entry?.delivery ||
        JSON.stringify(call) !== JSON.stringify(entry.call)
      )
        return reject();
      return entry.delivery;
    },
    openDelivery(call, lifetime) {
      const entry = calls.get(call.native.callId);
      if (!entry?.account) return;
      const account = entry.account;
      if (
        !entry.delivery ||
        !entry.observationStop ||
        JSON.stringify(call) !== JSON.stringify(entry.call)
      )
        return reject();
      const stop = entry.observationStop;
      const cancel = () => stop.abort(lifetime.reason);
      lifetime.addEventListener('abort', cancel, { once: true });
      if (lifetime.aborted) cancel();
      const deliver = (
        active: AbortSignal,
        guard: (paired?: true) => void,
        write: (guard: () => void, authority?: AbortSignal) => Promise<void>,
      ) =>
        account.withTeamReturnDelivery
          ? account.withTeamReturnDelivery(active, (authority) =>
              // The freshly locked disclosures pair with the current
              // Host proof. Fixed-time renewal alone may advance it.
              write(() => guard(true), authority),
            )
          : write(guard);
      return {
        signal: entry.delivery,
        canDispatch() {
          return entry.canDispatchDelivery?.() ?? false;
        },
        retryBeforeDispatch(error) {
          return error instanceof AccountAuthorityLeaseBusy && error.retryBudget
            ? error.retryBudget
            : accountAuthorityTemporarilyUnavailable(error);
        },
        async deliver(active, write) {
          if (!entry.deliveryAuthority) return reject();
          const proof = await waitForPromptFact(
            entry.deliveryAuthority,
            active,
          );
          if (!proof) return reject();
          await proof.deliver((guard) => deliver(active, guard, write), active);
        },
        async deliverTerminal(active, write) {
          const proof = await openAccountStreamAuthority(
            entry.scope.identity,
            account.loginSessionId,
            active,
            (signal) => assertCall(call, signal),
            undefined,
            { modelDelivery: true },
          );
          try {
            await proof.deliver((guard) =>
              deliver(proof.signal, guard, (guard, authority) =>
                authority
                  ? withLinkedAbortSignal(
                      [proof.signal, authority],
                      (current) => write(guard, current),
                    )
                  : write(guard, proof.signal),
              ),
            );
          } finally {
            await proof.close();
          }
        },
        async close() {
          lifetime.removeEventListener('abort', cancel);
          stop.abort();
          const authority = await entry.deliveryAuthority?.catch(
            () => undefined,
          );
          await authority?.close();
        },
      };
    },
    async assertDeliveryObserved(call, signal) {
      const entry = calls.get(call.native.callId);
      if (
        !entry?.delivery ||
        JSON.stringify(call) !== JSON.stringify(entry.call)
      )
        return reject();
      entry.delivery.throwIfAborted();
      if (entry.account) {
        if (!entry.persisted || !entry.business) return reject();
        const account = entry.account;
        const stop = entry.deliveryStop!;
        const open = (delivery: AbortSignal, observation: AbortSignal) => {
          const lifetime = createLinkedAbortSignal([delivery, observation]);
          return run(lifetime.signal, async (active) => {
            const authority = await openAccountStreamAuthority(
              entry.scope.identity,
              account.loginSessionId,
              lifetime.signal,
              // The persisted business check already revalidates the
              // exact account task, Host and login as part of this proof.
              (current) => assertCall(call, current),
              (reason) => stop.abort(reason),
              { modelDelivery: true },
            );
            if (active.aborted) {
              await authority.close();
              active.throwIfAborted();
            }
            entry.canDispatchDelivery = authority.canDispatch;
            return {
              ...authority,
              async close() {
                try {
                  await authority.close();
                } finally {
                  lifetime.dispose();
                }
              },
            };
          }).catch((error: unknown) => {
            if (!lifetime.signal.aborted) stop.abort(error);
            lifetime.dispose();
            throw error;
          });
        };
        entry.deliveryAuthority ??= open(
          entry.delivery,
          entry.observationStop!.signal,
        );
        const authority = await waitForPromptFact(
          entry.deliveryAuthority,
          signal,
        );
        let pending;
        while ((pending = authority.pending(signal))) await pending;
        signal.throwIfAborted();
        authority.assertCurrent();
        return;
      }
      await entry.scope.assertObserved(signal);
      // A human watcher does not observe removal of a coalesced reminder.
      if (entry.scheduled && !entry.scope.scheduled) {
        const profile = host.startup.catalog(call.vm, call.employeeInstanceId);
        if (
          !sameVmBinding(profile.receipt.binding, call.vm) ||
          profile.owner.nativeInstanceId !== call.native.instanceId ||
          profile.owner.modelAdapterId !== call.native.profile
        )
          return reject();
        using linked = createLinkedAbortSignal([
          signal,
          entry.delivery,
          profile.revoked,
        ]);
        await assertOwnerSchedule(
          profile.owner,
          async (current) => {
            current.throwIfAborted();
            entry.scope.assertObservedNow();
          },
          call.native.sessionId,
          entry.scheduled,
          linked.signal,
        );
      }
      entry.delivery.throwIfAborted();
    },
  };
}
