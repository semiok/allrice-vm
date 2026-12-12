import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { UuidSchema, type DEntryAccountVm } from '@allrice/contracts';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { getDatabase } from './core/client.ts';
import {
  joinCallerSave,
  withDedicatedCallerTransaction,
} from './business-runtime/caller-transaction.ts';
import { DataAccessError } from './data.ts';
import { observeAccountRead } from './d-entry-account-observation.ts';

const key = 'd_entry_account_cutover';
const lockClass = 0x41524943;
const lockObject = 0x04010001;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.strictObject({
  cutoverId: UuidSchema,
  fence: z.string().min(1).max(256),
  plan: sha,
  generation: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((id) => BigInt(id) < 2n ** 63n),
});
const durable = z.discriminatedUnion('state', [
  scope.extend({ state: z.literal('frozen') }),
  scope.extend({ state: z.literal('new-open'), activation: sha }),
]);

export type DEntryAccountCutoverScope = Readonly<z.infer<typeof scope>>;
type Frozen = z.infer<typeof durable> & { state: 'frozen' };

function deny(): never {
  throw new DataAccessError('authorization_denied');
}

async function read(tx: Sql | TransactionSql) {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings where scope_type='system' and key=${key}`;
  return row ? durable.parse(row.value) : null;
}

export async function readDEntryCutoverState(tx: Sql | TransactionSql) {
  return (await read(tx))?.state ?? 'legacy';
}

function matches(
  expected: DEntryAccountCutoverScope,
  actual: DEntryAccountCutoverScope,
) {
  return (
    expected.cutoverId === actual.cutoverId &&
    expected.generation === actual.generation &&
    expected.plan === actual.plan &&
    expected.fence === actual.fence
  );
}

/** Shared lock is held to write/dispatch commit. Refuse immediately while the
 * operator holds the exclusive lock so nested admission cannot deadlock it. */
export async function assertDEntryCutoverAdmission(
  tx: Sql | TransactionSql,
  lane: 'legacy' | 'account',
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const [lease] = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(${lockClass}::int,${lockObject}::int) locked`;
  signal?.throwIfAborted();
  if (!lease?.locked) return deny();
  const current = await read(tx);
  if (lane === 'legacy' ? current !== null : current?.state !== 'new-open')
    return deny();
  return current;
}

export async function assertDEntryCutoverOpen(
  lane: 'legacy' | 'account',
  signal?: AbortSignal,
) {
  const read = (join?: () => void) =>
    getDatabase().begin(async (tx) => {
      if (signal) {
        join?.();
        signal.throwIfAborted();
        // An in-flight SQL read can outlive its AbortSignal. Bound it at PG
        // before taking the advisory lock, then wait for transaction cleanup.
        await tx`set local lock_timeout = '400ms'`;
        await tx`set local statement_timeout = '1200ms'`;
        await tx`set local transaction_timeout = '3000ms'`;
        signal.throwIfAborted();
      }
      await assertDEntryCutoverAdmission(tx, lane);
      signal?.throwIfAborted();
    });
  await (signal ? observeAccountRead(signal, read) : read());
}

/** Keep the release fence held across one native write and its PG projection. */
export function runDEntryCutoverWrite<T>(
  lane: 'legacy' | 'account',
  signal: AbortSignal,
  operation: (
    assertCurrent: (probe: AbortSignal) => Promise<void>,
  ) => Promise<T>,
) {
  // This transaction calls business operations which still need the main pool.
  // Give its advisory lock a separate connection to avoid pool starvation.
  return withDedicatedCallerTransaction(
    getDatabase(),
    async (tx) => {
      await assertDEntryCutoverAdmission(tx, lane);
      signal.throwIfAborted();
      return operation(async (probe) => {
        signal.throwIfAborted();
        probe.throwIfAborted();
        // The original connection must still own the shared cutover lock.
        await tx`select 1`;
        signal.throwIfAborted();
        probe.throwIfAborted();
      });
    },
    signal,
  );
}

const activeWorkDiskProvisions = new Set<string>();

async function verifyWorkDiskInTransaction(
  tx: TransactionSql,
  binding: DEntryAccountVm,
  provision: boolean,
  active: AbortSignal,
  expectedRowVersion?: string,
) {
  active.throwIfAborted();
  await assertDEntryCutoverAdmission(tx, 'account', active);
  const [row] = await tx<{ vm_id: string; row_version: string }[]>`
    select vm_id, xmin::text as row_version from person_virtual_machines
    where person_id=${binding.personId}
      and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
      and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
      and disk_retained and ((lease_owner is not null and
        lease_expires_at>clock_timestamp() and phase in ('starting','running','stopped','cold','failed'))
        or (phase='running' and lease_owner is null and native_created))
      and (${!provision} or (
        phase='starting' and lease_owner is not null and not native_created))`;
  if (
    !row ||
    (expectedRowVersion !== undefined && row.row_version !== expectedRowVersion)
  )
    return deny();
  active.throwIfAborted();
  return row.row_version;
}

/** Preserve custody of the exact attached account disk while its verified
 * block device is prepared or passed to the native provider. */
export async function withDEntryAccountWorkDisk<T>(
  db: Sql,
  binding: DEntryAccountVm,
  provision: boolean,
  signal: AbortSignal,
  operation: (
    active: AbortSignal,
    assertCurrent: () => Promise<void>,
  ) => Promise<T>,
) {
  const activeLease = PostgresPersonVmStore.activeLeaseFor(binding.personId);
  if (activeLease?.withTransaction) {
    // Inside an owned physical VM lease the session already holds the exclusive
    // per-person advisory lock. Verify cutover and VM row version in short
    // transactions on that lease session so disk I/O never borrows a pool
    // connection or holds row locks (AGENTS.md D3).
    using link = createLinkedAbortSignal([signal, activeLease.signal]);
    const active = link.signal;
    const leaseTx = activeLease.withTransaction;
    if (provision) {
      if (activeWorkDiskProvisions.has(binding.vmId)) return deny();
      activeWorkDiskProvisions.add(binding.vmId);
    }
    try {
      const rowVersion = await leaseTx((tx) =>
        verifyWorkDiskInTransaction(tx, binding, provision, active),
      );
      const assertCurrent = async () => {
        await leaseTx((tx) =>
          verifyWorkDiskInTransaction(
            tx,
            binding,
            provision,
            active,
            rowVersion,
          ),
        );
      };
      const result = await operation(active, assertCurrent);
      await assertCurrent();
      return result;
    } finally {
      if (provision) activeWorkDiskProvisions.delete(binding.vmId);
    }
  }
  const transactionEnded = new AbortController();
  using link = createLinkedAbortSignal([signal, transactionEnded.signal]);
  const active = link.signal;
  let joined: Promise<T> | undefined;
  async function withLocks(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout='500ms'`;
    await tx`set local statement_timeout='1500ms'`;
    await assertDEntryCutoverAdmission(tx, 'account');
    if (provision) {
      // Serialize with the physical VM lease owner on the same cross-process
      // per-person advisory lock (person-vm:<personId>) before taking the
      // per-VM work-disk lock so leased and standalone provisioning cannot run
      // concurrently on the same starting VM (AGENTS.md D4.1).
      const [personLock] = await tx<{ locked: boolean }[]>`
        select pg_try_advisory_xact_lock(hashtextextended(
          ${'person-vm:' + binding.personId},0)) as locked`;
      if (!personLock?.locked) return deny();
      const [lock] = await tx<{ locked: boolean }[]>`
        select pg_try_advisory_xact_lock(hashtextextended(
          ${'d-entry-account-work-disk:' + binding.vmId},0)) as locked`;
      if (!lock?.locked) return deny();
    }
    const [row] = await tx`select vm_id from person_virtual_machines
      where person_id=${binding.personId}
        and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
        and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
        and disk_retained and ((lease_owner is not null and
          lease_expires_at>clock_timestamp() and phase in ('starting','running','stopped','cold','failed'))
          or (phase='running' and lease_owner is null and native_created))
        and (${!provision} or (
          phase='starting' and lease_owner is not null and not native_created))
      for share`;
    if (!row) return deny();
    async function assertCurrent() {
      active.throwIfAborted();
      await tx`select 1`;
      active.throwIfAborted();
    }
    await assertCurrent();
    const result = await operation(active, assertCurrent);
    await assertCurrent();
    return result;
  }
  active.throwIfAborted();
  const transaction = db
    .begin(async (tx) => ({ value: await (joined = withLocks(tx)) }))
    .then(({ value }) => value)
    .catch((error: unknown) => {
      transactionEnded.abort(error);
      throw error;
    });
  return await joinCallerSave(transaction, () => joined);
}

/** Private release-control port used by the A8 cutover coordinator. It has
 * no HTTP writer. Each call must come from the authorized release operator. */
export function createDEntryCutoverGateStore(db = getDatabase()) {
  async function exclusive<T>(operation: (tx: TransactionSql) => Promise<T>) {
    const { value } = await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${lockClass}::int,${lockObject}::int)`;
      return { value: await operation(tx) };
    });
    return value;
  }

  return {
    read: () => db.begin(async (tx) => ({ gate: await read(tx) })),
    freeze(input: DEntryAccountCutoverScope) {
      const sealed = scope.parse(input);
      return exclusive(async (tx) => {
        const prior = await read(tx);
        if (prior) {
          if (prior.state === 'frozen' && matches(sealed, prior)) return prior;
          return deny();
        }
        const gate = { ...sealed, state: 'frozen' as const };
        await tx`insert into allrice_settings (scope_type,key,value)
          values ('system',${key},${tx.json(gate)})`;
        return gate;
      });
    },
    openOnce(
      input: DEntryAccountCutoverScope,
      activation: string,
      /** The trusted operator requalifies the prepared root and actual old
       * writer/scheduler retirement before returning the activation digest. */
      verifyPrepared: (tx: TransactionSql, gate: Frozen) => Promise<string>,
    ) {
      const sealed = scope.parse(input);
      const receipt = sha.parse(activation);
      return exclusive(async (tx) => {
        const prior = await read(tx);
        if (!prior || !matches(sealed, prior)) return deny();
        if (prior.state === 'new-open') {
          if (prior.activation === receipt) return prior;
          return deny();
        }
        if ((await verifyPrepared(tx, prior)) !== receipt) return deny();
        const gate = {
          ...sealed,
          state: 'new-open' as const,
          activation: receipt,
        };
        await tx`update allrice_settings set value=${tx.json(gate)}
          where scope_type='system' and key=${key}`;
        return gate;
      });
    },
  };
}
