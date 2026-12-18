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
  assertCall(
    call: NativeTurnCall['call'],
    signal: AbortSignal,
    recordPoolWait?: (durationMs: number) => void,
  ): Promise<void>;
}): TurnDelivery {
  const { calls, host, run, assertCall } = dependencies;

  function readAccountObservation(
    call: NativeTurnCall['call'],
    entry: NativeTurnCall,
    signal: AbortSignal,
  ) {
    const { account, delivery, deliveryStop, observationStop } = entry;
    if (
      !account ||
      !delivery ||
      !deliveryStop ||
      !observationStop ||
      !entry.persisted ||
      !entry.business ||
      calls.get(call.native.callId) !== entry
    )
      return reject();
    signal.throwIfAborted();
    delivery.throwIfAborted();
    observationStop.signal.throwIfAborted();
    if (!entry.deliveryAuthority) {
      const lifetime = createLinkedAbortSignal([
        delivery,
        observationStop.signal,
      ]);
      entry.deliveryAuthority = run(lifetime.signal, async (active) => {
        let poolWaitMs: number | undefined;
        const authority = await openAccountStreamAuthority(
          entry.scope.identity,
          account.loginSessionId,
          lifetime.signal,
          // The persisted business check revalidates the exact task, Host and login.
          (current) => {
            poolWaitMs = undefined;
            return assertCall(call, current, (duration) => {
              poolWaitMs = (poolWaitMs ?? 0) + duration;
            });
          },
          (reason) => deliveryStop.abort(reason),
          { modelDelivery: true },
        );
        if (active.aborted) {
          await authority.close();
          active.throwIfAborted();
        }
        entry.canDispatchDelivery = authority.canDispatch;
        return {
          ...authority,
          firstWriteProof() {
            const proof = authority.firstWriteProof();
            return () => ({ ...proof(), poolWaitMs });
          },
          async close() {
            try {
              await authority.close();
            } finally {
              lifetime.dispose();
            }
          },
        };
      }).catch((error: unknown) => {
        if (!lifetime.signal.aborted) deliveryStop.abort(error);
        lifetime.dispose();
        throw error;
      });
    }
    return waitForPromptFact(entry.deliveryAuthority, signal);
  }

  async function joinAccountObservation(
    call: NativeTurnCall['call'],
    entry: NativeTurnCall,
    signal: AbortSignal,
  ) {
    const authority = await readAccountObservation(call, entry, signal);
    let pending;
    while ((pending = authority.pending(signal))) await pending;
    signal.throwIfAborted();
    entry.delivery?.throwIfAborted();
    if (calls.get(call.native.callId) !== entry) return reject();
    return authority;
  }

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
        allowSucceededTerminal = false,
      ) => {
        const teamDelivery =
          account.withTeamReturnDelivery ??
          account.withDelegationDelivery ??
          account.withTeamHistoryDelivery;
        const currentMaterial = entry.currentMaterialHistory;
        if (currentMaterial?.length && account.withCurrentMaterialDelivery)
          return account.withCurrentMaterialDelivery(
            active,
            (authority) =>
              write(
                teamDelivery ? () => guard(true) : () => guard(),
                authority,
              ),
            allowSucceededTerminal,
            currentMaterial,
          );
        if (teamDelivery) {
          return teamDelivery(
            active,
            // Team's freshly locked disclosures pair with its Host proof.
            (authority) => write(() => guard(true), authority),
            allowSucceededTerminal,
          );
        }
        return account.withSourceDelivery
          ? account.withSourceDelivery(
              active,
              (authority) => write(() => guard(), authority),
              allowSucceededTerminal,
            )
          : write(guard);
      };
      const allowSessionTitleTerminal = () =>
        call.native.attemptKind === 'session-title' &&
        Boolean(entry.dispatched);
      return {
        signal: entry.delivery,
        get coalescePayload() {
          if (
            account.withSourceDelivery ||
            account.withDelegationDelivery ||
            account.withTeamHistoryDelivery ||
            entry.currentMaterialHistory?.length
          )
            return true;
        },
        canDispatch() {
          if (calls.get(call.native.callId) !== entry) return reject();
          return entry.canDispatchDelivery?.() ?? false;
        },
        async firstWriteProof(active) {
          const authority = await joinAccountObservation(call, entry, active);
          const proof = authority.firstWriteProof();
          return () => {
            if (calls.get(call.native.callId) !== entry) return reject();
            return proof();
          };
        },
        retryBeforeDispatch(error) {
          return error instanceof AccountAuthorityLeaseBusy && error.retryBudget
            ? error.retryBudget
            : accountAuthorityTemporarilyUnavailable(error);
        },
        async deliver(active, write) {
          const proof = await readAccountObservation(call, entry, active);
          await proof.deliver(
            (guard) =>
              deliver(active, guard, write, allowSessionTitleTerminal()),
            active,
          );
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
              deliver(
                proof.signal,
                guard,
                (guard, authority) =>
                  authority
                    ? withLinkedAbortSignal(
                        [proof.signal, authority],
                        (current) => write(guard, current),
                      )
                    : write(guard, proof.signal),
                allowSessionTitleTerminal(),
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
        signal.throwIfAborted();
        if (entry.canDispatchDelivery?.() === true) return;
        const authority = await joinAccountObservation(call, entry, signal);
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
