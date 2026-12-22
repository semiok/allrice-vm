import {
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  DataAccessError,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmError,
  PostgresPersonVmStore,
  type PersonVmBinding,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import { z } from 'zod';
import { nativeSessionActiveFailure } from '../../d-entry/session-change.js';
import { AccountAuthorityLeaseBusy } from '../../d-entry/account-stream-authority.js';
import type { NativeInboxLookup } from '../account-guest-control.js';
import { AccountGuestReadError } from '../account-capabilities/guest-control.js';
import {
  accountWorkbenchCarrierRead,
  hasPreparedAccountRoute,
} from '../account-authority-cache.js';
import { createAccountGoalRuntime } from '../account-goal-runtime.js';
import type { NativeWebOwner } from '../owner.js';
import { waitForPromptFact } from '../prompt-observation.js';
import {
  unavailable,
  address,
  type AccountHostInput,
  type Entry,
} from './state.js';
import { inboxFacts } from './wire.js';
import { readAccountToolLease } from './team-lease.js';

/** An already-authorized operation can bracket its single Guest RPC with
 * the same in-memory job. It cannot use this in place of a new write grant. */
export async function assertAccountHostJobAttached(
  entries: ReadonlyMap<string, Entry>,
  entry: Entry,
  owner: NativeWebOwner,
  job: PersonVmManagedJob,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  entry.stop.signal.throwIfAborted();
  owner.revoked.throwIfAborted();
  owner.jobExited.throwIfAborted();
  if (
    entries.get(entry.host.personId) !== entry ||
    entry.owner !== owner ||
    entry.job !== job
  )
    throw unavailable();
}

export function createAccountHostNative(
  input: AccountHostInput,
  entries: ReadonlyMap<string, Entry>,
) {
  function readCurrent<T>(
    signal: AbortSignal,
    read: () => Promise<T>,
    lease?: { entry: Entry; id: string },
  ) {
    signal.throwIfAborted();
    return lease
      ? readAccountToolLease(lease.entry, lease.id, signal, read)
      : waitForPromptFact(read(), signal);
  }

  function withShortProof<T>(
    entry: Entry,
    caller: AbortSignal,
    read: (active: AbortSignal) => Promise<T>,
  ) {
    return withLinkedAbortSignal([caller, entry.stop.signal], (active) =>
      PostgresPersonVmStore.withProofReadSignal(
        entry.host.personId,
        active,
        () => read(active),
      ),
    );
  }

  async function assertPhysical(
    binding: PersonVmBinding,
    signal: AbortSignal,
    guestRead: boolean,
    readSignal?: AbortSignal,
    lease?: { entry: Entry; id: string },
    transaction?: BusinessTransaction,
  ) {
    signal.throwIfAborted();
    const vm = await readCurrent(
      signal,
      () =>
        transaction
          ? input.vmStore.read(binding.personId, signal, transaction)
          : input.vmStore.read(binding.personId, readSignal),
      lease,
    );
    const sameVm =
      vm?.instanceId &&
      sameDEntryAccountVm(binding, { ...vm, instanceId: vm.instanceId });
    if (guestRead && vm?.instanceId && !sameVm)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    if (
      !vm?.instanceId ||
      !sameVm ||
      vm.phase !== 'running' ||
      !vm.diskRetained ||
      !vm.nativeCreated
    )
      throw new PersonVmError('LEASE_LOST');
    if (vm.leaseOwner) {
      if (
        vm.egressReceipt &&
        vm.leaseExpiresAt &&
        Date.parse(vm.leaseExpiresAt) > Date.now()
      )
        throw new AccountAuthorityLeaseBusy();
      throw new PersonVmError('LEASE_LOST');
    }
    signal.throwIfAborted();
  }

  async function readExact(
    entry: Entry,
    caller: AbortSignal,
    allowStarting = false,
    guestReadJobId?: string,
    options?: {
      shortRead?: true;
      toolLeaseId?: string;
      transaction?: BusinessTransaction;
    },
  ) {
    entry.stop.signal.throwIfAborted();
    using signalLink = options?.shortRead
      ? createLinkedAbortSignal([caller, entry.stop.signal])
      : undefined;
    const signal = signalLink?.signal ?? caller;
    const lease = options?.toolLeaseId
      ? { entry, id: options.toolLeaseId }
      : undefined;
    const dedicated = PostgresPersonVmStore.usesDedicatedReads();
    const readSignal =
      options?.shortRead || dedicated
        ? signal
        : PostgresPersonVmStore.proofReadSignalFor(entry.host.personId);
    const check = async (
      transaction?: BusinessTransaction,
      active = signal,
      wholeLease = false,
    ) => {
      const readLease = wholeLease ? undefined : lease;
      let busy: AccountAuthorityLeaseBusy | undefined;
      try {
        await assertPhysical(
          entry.host,
          active,
          guestReadJobId !== undefined,
          readSignal,
          readLease,
          transaction,
        );
      } catch (error) {
        if (!(error instanceof AccountAuthorityLeaseBusy)) throw error;
        busy = error;
      }
      const personId = entry.host.personId;
      const readHost = () => input.store.read(personId);
      const row = await readCurrent(
        active,
        () => {
          if (transaction) return input.store.read(personId, transaction);
          return options?.shortRead
            ? withShortProof(entry, signal, readHost)
            : readHost();
        },
        readLease,
      );
      const stopping =
        row?.phase === 'stopping' && (busy || row.stopReason === 'idle');
      if (
        entries.get(personId) !== entry ||
        !entry.job ||
        !row ||
        !sameDEntryAccountHost(entry.host, row.key) ||
        row.jobId !== entry.job.jobId ||
        (guestReadJobId !== undefined && row.jobId !== guestReadJobId) ||
        (row.phase !== 'running' &&
          !(allowStarting && row.phase === 'starting') &&
          !stopping)
      ) {
        if (guestReadJobId !== undefined)
          throw new PersonVmError('AUTHORIZATION_DENIED');
        throw unavailable();
      }
      active.throwIfAborted();
      if (busy || stopping) throw busy ?? new AccountAuthorityLeaseBusy();
      return row;
    };
    if (options?.transaction) return check(options.transaction);
    if (options?.shortRead && dedicated && input.store.withDedicatedRead)
      return await input.store.withDedicatedRead(signal, check);
    const snapshot = input.store.withReadSnapshot;
    if (!dedicated && snapshot) {
      if (lease)
        return readAccountToolLease(entry, lease.id, signal, () =>
          snapshot(readSignal ?? signal, (tx, active) =>
            check(tx, active, true),
          ),
        );
      return await snapshot(readSignal ?? signal, check);
    }
    return await check();
  }

  async function assertExact(
    ...[entry, caller, allowStarting, guestReadJobId, options]: Parameters<
      typeof readExact
    >
  ) {
    const job = entry.job;
    if (
      allowStarting &&
      options?.shortRead &&
      !options.transaction &&
      !options.toolLeaseId &&
      guestReadJobId === undefined &&
      !PostgresPersonVmStore.usesDedicatedReads() &&
      job &&
      hasPreparedAccountRoute(entry.host, job.jobId)
    ) {
      caller.throwIfAborted();
      entry.stop.signal.throwIfAborted();
      if (entries.get(entry.host.personId) !== entry) throw unavailable();
      return;
    }
    await readExact(entry, caller, allowStarting, guestReadJobId, options);
  }

  function assertOpening(entry: Entry, signal: AbortSignal) {
    return PostgresPersonVmStore.withDedicatedReads(() =>
      assertExact(entry, signal, true, undefined, { shortRead: true }),
    );
  }

  function withAccountSessionAuthority<T>(
    entry: Entry,
    context: RequestContext,
    sessionId: string,
    signal: AbortSignal,
    apply: Parameters<typeof withDEntryBusinessAuthority<T>>[2],
  ) {
    return withDEntryBusinessAuthority(
      {
        address: address(entry, sessionId),
        host: entry.host,
        source: { kind: 'human', context },
      },
      signal,
      apply,
      (run) => input.store.withWriter(entry.host, ({ tx }) => run(tx)),
    );
  }

  async function call(
    entry: Entry,
    command: string,
    args: object,
    signal: AbortSignal,
    owner: NativeWebOwner,
    assertCurrent?: (active: AbortSignal) => Promise<void>,
    beforeSend?: () => void,
    authorizeSend?: Parameters<NativeWebOwner['readAccountControl']>[5],
  ): Promise<unknown> {
    const recovering =
      command === 'recover-delegation-inbox' ||
      command === 'read-resume' ||
      command === 'resume' ||
      command === 'discard-team-return' ||
      command === 'discard-unoffered-prompt' ||
      command === 'discard-unoffered-continuation' ||
      command === 'goal-close';
    const dedicated = recovering || PostgresPersonVmStore.usesDedicatedReads();
    const check =
      assertCurrent ??
      (dedicated
        ? (active: AbortSignal) =>
            assertExact(entry, active, true, undefined, { shortRead: true })
        : (checking: AbortSignal) =>
            withShortProof(entry, checking, (active) =>
              assertExact(entry, active, true),
            ));
    using transfer = createLinkedAbortSignal([signal, owner.revoked]);
    const send = () =>
      owner.readAccountControl(
        entry.secret,
        JSON.stringify({ generation: entry.host.generation, command, args }),
        check,
        transfer.signal,
        beforeSend,
        authorizeSend,
      );
    const raw = await (recovering
      ? PostgresPersonVmStore.withDedicatedReads(send)
      : send());
    const active = nativeSessionActiveFailure.safeParse(raw);
    if (active.success) throw active.data;
    if (
      command === 'read-delegation-result' ||
      command === 'read-delegation-results'
    ) {
      const read = z
        .strictObject({
          guestRead: z.enum([
            'DENIED',
            'UNAVAILABLE',
            'CANCELLED',
            'INVALID_RESPONSE',
          ]),
        })
        .safeParse(raw);
      if (read.success) {
        if (read.data.guestRead === 'DENIED')
          throw new DataAccessError('authorization_denied');
        throw new AccountGuestReadError(read.data.guestRead);
      }
    }
    // A retained Guest can still serve the original exact commands.
    if (
      raw === null &&
      (command === 'read-ant-collab-return-ready' ||
        command === 'read-delegation-results')
    )
      return undefined;
    if (
      z.object({ code: z.literal('session/not-found') }).safeParse(raw).success
    )
      throw new ApiSessionNotFound();
    return z.strictObject({ value: z.unknown() }).parse(raw).value;
  }

  function readStoredTeamPreference(entry: Entry, owner: NativeWebOwner) {
    const assertPinned = async (active: AbortSignal) => {
      // The caller pins the Host separately. Never borrow a second PG
      // connection while its authority transaction is open.
      active.throwIfAborted();
      entry.stop.signal.throwIfAborted();
      owner.revoked.throwIfAborted();
      if (entries.get(entry.host.personId) !== entry || entry.owner !== owner)
        throw unavailable();
    };
    const read = (id: string, grantEpoch: string, signal: AbortSignal) =>
      call(
        entry,
        'read-ant-collab-preference',
        { id, grantEpoch, storedOnly: true },
        signal,
        owner,
        assertPinned,
      );
    let supportsReady = true;
    return Object.assign(read, {
      async checkReady(id: string, grantEpoch: string, signal: AbortSignal) {
        if (supportsReady) {
          const current = await call(
            entry,
            'read-ant-collab-return-ready',
            { id, grantEpoch },
            signal,
            owner,
            assertPinned,
          );
          if (current !== undefined) return current;
          supportsReady = false;
        }
        return read(id, grantEpoch, signal);
      },
    });
  }

  async function antActivity(
    entry: Entry,
    owner: NativeWebOwner,
    signal: AbortSignal,
    lead?: string,
    assertCurrent?: (active: AbortSignal) => Promise<void>,
  ) {
    return z
      .strictObject({
        busy: z.boolean(),
        revision: z.int().nonnegative(),
        metadataPending: z.boolean().optional(),
      })
      .parse(
        await call(entry, 'ant-busy', { lead }, signal, owner, assertCurrent),
      );
  }

  function readInbox(
    entry: Entry,
    id: string,
    wanted: NativeInboxLookup,
    signal: AbortSignal,
    owner: NativeWebOwner,
  ) {
    return call(entry, 'read-inbox', { id, ...wanted }, signal, owner).then(
      (raw) => inboxFacts.nullable().parse(raw),
    );
  }

  async function assertCarrier(
    entry: Entry,
    owner: NativeWebOwner,
    signal: AbortSignal,
    options: { shortRead: true; transaction?: BusinessTransaction } = {
      shortRead: true,
    },
  ) {
    owner.revoked.throwIfAborted();
    using current = createLinkedAbortSignal([signal, owner.revoked]);
    const read =
      !options.transaction &&
      entry.job &&
      accountWorkbenchCarrierRead(entry.host, entry.job.jobId);
    if (read)
      await read(current.signal, (transaction, active) =>
        assertExact(entry, active, false, undefined, {
          shortRead: true,
          transaction,
        }),
      );
    else await assertExact(entry, current.signal, false, undefined, options);
    if (entry.owner !== owner) throw unavailable();
    owner.revoked.throwIfAborted();
  }

  function goalRuntime(entry: Entry, owner: NativeWebOwner) {
    return (entry.goals ??= createAccountGoalRuntime({
      host: entry.host,
      queue: createDEntryTaskQueue(undefined, input.store, {
        requireCutover: true,
      }),
      lifetime: owner.revoked,
      invoke: (command, args, signal) =>
        call(entry, command, args, signal, owner),
    }));
  }

  return {
    assertExact,
    assertOpening,
    withDedicatedRead: input.store?.withDedicatedRead?.bind(input.store),
    readExact,
    assertCarrier,
    call,
    readStoredTeamPreference,
    antActivity,
    readInbox,
    goalRuntime,
    withAccountSessionAuthority,
  };
}

export type AccountHostNative = ReturnType<typeof createAccountHostNative>;
