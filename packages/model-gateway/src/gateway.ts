import {
  createLinkedAbortSignal,
  PersonVmAdmissionHost,
} from '@allrice/person-vm';
import { randomUUID } from 'node:crypto';
import { ModelGatewayError } from './contract.ts';
import type { ModelGatewayPort } from './contract.ts';
import type { PersonVmAdmissionPermit } from '@allrice/person-vm';
import { installScopedFetch } from './transport.ts';
import { runGatewayReferenceAdmission } from './admission.ts';
import { assertBinding, vmKey } from './turn/binding.ts';
import { createModelTurnHandler } from './turn/execute.ts';
import type {
  ActiveModelTurn,
  ModelGatewayOptions,
  UnconfirmedModelJoin,
} from './turn/types.ts';

export { decodeGatewayInput } from './turn/wire.ts';
export type { PreparedModelReferences } from './turn/types.ts';

/** Inert until a trusted host explicitly creates and mounts it. */
export function createModelGateway(
  options: ModelGatewayOptions,
): ModelGatewayPort {
  if (
    !options.ownerId.trim() ||
    options.admission.participant.participant !== 'gateway'
  )
    throw new ModelGatewayError('BINDING_INVALID');
  const uninstall = installScopedFetch();
  const active = new Set<ActiveModelTurn>();
  let closed = false;
  const revoked = new Set<string>();
  // The request callback may finish without proving the underlying join.
  // Keep the failure after it leaves the active set, scoped to its VM epoch.
  const unfinishedPermits = new Set<PersonVmAdmissionPermit>();
  async function releaseStoppedPermits(signal: AbortSignal) {
    const recover = options.admission.recoverStoppedPermit;
    if (!recover) return;
    for (const permit of unfinishedPermits) {
      await recover(permit, signal);
      unfinishedPermits.delete(permit);
    }
  }
  async function releaseJoinedPermits(signal: AbortSignal) {
    const boundary = options.admission.boundary;
    if (boundary instanceof PersonVmAdmissionHost)
      await boundary.recoverAllJoinedPermits(signal);
  }
  const unconfirmedJoins = new Map<string, UnconfirmedModelJoin>();
  function incompleteJoin(record: UnconfirmedModelJoin) {
    return Object.assign(
      new ModelGatewayError('LEDGER_UNAVAILABLE', {
        cause: new AggregateError(
          record.failures,
          'Model transport join unconfirmed',
        ),
      }),
      { binding: record.binding },
    );
  }
  return {
    admission: options.admission.participant,
    async issueReference(binding, hostSignal, issue) {
      assertBinding(binding);
      const key = vmKey(binding.vm);
      const controller = new AbortController();
      using issueLink = createLinkedAbortSignal([
        hostSignal,
        controller.signal,
      ]);
      const signal = issueLink.signal;
      if (closed || revoked.has(key))
        throw new ModelGatewayError('ADMISSION_CLOSED');
      const task = runGatewayReferenceAdmission(
        options.admission,
        binding,
        `${options.ownerId}:reference:${randomUUID()}`,
        signal,
        async (active) => {
          try {
            active.throwIfAborted();
            await options.authority.assertCall(binding, active);
            return { ok: true, value: await issue(active) };
          } catch (error) {
            return { ok: false, error };
          }
        },
        options.admission.recoverStoppedPermit
          ? (permit) => {
              unfinishedPermits.add(permit);
            }
          : undefined,
      );
      const entry = {
        key,
        controller,
        done: task.then(
          () => {},
          () => {},
        ),
      };
      active.add(entry);
      try {
        const reference = await task;
        // The active permit joins before returning the reference. A Host or
        // VM withdrawn while finish was committing cannot publish it.
        signal.throwIfAborted();
        return reference;
      } finally {
        active.delete(entry);
      }
    },
    handle: createModelTurnHandler(options, {
      active,
      isClosed: () => closed,
      revoked,
      unfinishedPermits,
      unconfirmedJoins,
    }),
    async revoke(binding) {
      const key = vmKey(binding);
      revoked.add(key);
      const entries = [...active].filter((entry) => entry.key === key);
      for (const entry of entries)
        entry.controller.abort(new Error('model_gateway_binding_revoked'));
      await Promise.all(entries.map((entry) => entry.done));
      const incomplete = unconfirmedJoins.get(key);
      if (incomplete) throw incompleteJoin(incomplete);
    },
    async reconcileClosedOwner(signal) {
      signal.throwIfAborted();
      if (!closed || active.size || !options.confirmTransportStopped)
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      const evidence = await options.confirmTransportStopped(
        options.ownerId,
        signal,
      );
      signal.throwIfAborted();
      if (!evidence.trim()) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await releaseStoppedPermits(signal);
      await releaseJoinedPermits(signal);
      const released = await options.store.reconcileOwner(
        options.ownerId,
        evidence,
      );
      unconfirmedJoins.clear();
      uninstall();
      return released;
    },
    async reconcileOwner(context, ownerId, signal) {
      signal.throwIfAborted();
      const recoveringClosedOwner =
        ownerId === options.ownerId && closed && active.size === 0;
      const evidence = await options.authority.confirmOwnerStopped(
        context,
        ownerId,
        signal,
      );
      signal.throwIfAborted();
      if (!evidence.evidenceRef.trim())
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      if (recoveringClosedOwner) {
        await releaseStoppedPermits(signal);
        await releaseJoinedPermits(signal);
      }
      const released = await options.store.reconcileOwner(
        ownerId,
        evidence.evidenceRef,
      );
      if (recoveringClosedOwner && active.size === 0) {
        // The stop proof was accepted before beginning the durable write.
        // Once it commits, carry the count and finish the local fence even
        // if the maintenance caller canceled while the ledger was settling.
        unconfirmedJoins.clear();
        uninstall();
        return released;
      }
      signal.throwIfAborted();
      return released;
    },
    async close() {
      closed = true;
      for (const entry of active)
        entry.controller.abort(new Error('model_gateway_closed'));
      await Promise.all([...active].map((entry) => entry.done));
      if (unconfirmedJoins.size)
        // A detached provider can still inherit a stopped metered scope. Keep
        // its fence installed until this exact closed owner is recovered.
        throw new AggregateError(
          [...unconfirmedJoins.values()].map(incompleteJoin),
          'Model gateway join unconfirmed',
        );
      if (unfinishedPermits.size)
        throw new ModelGatewayError('LEDGER_UNAVAILABLE');
      await releaseJoinedPermits(AbortSignal.timeout(3000));
      uninstall();
    },
    ledger: {
      async summarize(context, signal) {
        const identity = await options.authority.authorizeUsage(
          context,
          signal,
        );
        signal.throwIfAborted();
        if (
          context.actor.type !== 'user' ||
          identity.personId !== context.actor.id ||
          identity.organizationId !== context.organizationId
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        return options.store.usage(identity.personId, identity.organizationId);
      },
    },
  };
}
