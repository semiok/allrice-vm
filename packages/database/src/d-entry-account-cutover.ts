import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { UuidSchema, type DEntryAccountVm } from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import {
  joinCallerSave,
  withDedicatedCallerTransaction,
} from './business-runtime/caller-transaction.ts';
import { DataAccessError } from './data.ts';

const lockClass = 0x41524943;
const lockObject = 0x04010001;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const accountScope = z.strictObject({
  organizationId: UuidSchema,
  personId: UuidSchema,
});
type Account = Readonly<z.infer<typeof accountScope>>;

const scope = z.strictObject({
  account: accountScope.optional(),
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
    select value from allrice_d_entry_cutover_gate where singleton`;
  return row ? durable.parse(row.value) : null;
}

export async function readDEntryCutoverState(tx: TransactionSql) {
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
    expected.fence === actual.fence &&
    expected.account?.personId === actual.account?.personId &&
    expected.account?.organizationId === actual.account?.organizationId
  );
}

/** Shared lock is held to write/dispatch commit. Refuse immediately while the
 * operator holds the exclusive lock so nested admission cannot deadlock it. */
async function lockedRead(tx: Sql | TransactionSql) {
  const [lease] = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(${lockClass}::int,${lockObject}::int) locked`;
  if (!lease?.locked) return deny();
  return read(tx);
}

async function assertLane(
  tx: Sql | TransactionSql,
  lane: 'legacy' | 'account',
) {
  const current = await lockedRead(tx);
  if (lane === 'legacy' ? current !== null : current?.state !== 'new-open')
    return deny();
  return current;
}

function assertPilot(
  current: z.infer<typeof durable> | null,
  account?: Account,
) {
  if (
    current?.account &&
    (current.account.personId !== account?.personId ||
      current.account.organizationId !== account?.organizationId)
  )
    return deny();
}

export async function assertDEntryCutoverAdmission(
  tx: Sql | TransactionSql,
  lane: 'legacy' | 'account',
  account?: Account,
) {
  const current = await assertLane(tx, lane);
  assertPilot(current, account);
  return current;
}

/** Shared identity read for paths which must resolve before selecting the
 * legacy or account Host. Reads during a freeze fail closed in both lanes. */
export async function assertDEntryCurrentIdentity(
  tx: TransactionSql,
  account: Account,
) {
  const current = await lockedRead(tx);
  if (current?.state === 'frozen') return deny();
  assertPilot(current, account);
}

export async function assertDEntryCutoverOpen(
  lane: 'legacy' | 'account',
  account?: Account,
) {
  await getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, lane, account);
  });
}

/** Inert startup only. Every request and dispatch still needs its account. */
export async function assertDEntryCutoverHostStartup(
  lane: 'legacy' | 'account',
) {
  await getDatabase().begin(async (tx) => {
    await assertLane(tx, lane);
  });
}

/** Keep the release fence held across one native write and its PG projection. */
export function runDEntryCutoverWrite<T>(
  subject: 'legacy' | Account,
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
      if (subject === 'legacy')
        await assertDEntryCutoverAdmission(tx, 'legacy');
      else await assertDEntryCutoverAdmission(tx, 'account', subject);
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

/** Preserve custody of the exact attached account disk while its verified
 * block device is prepared or passed to the native provider. */
export function withDEntryAccountWorkDisk<T>(
  db: Sql,
  binding: DEntryAccountVm,
  provision: boolean,
  signal: AbortSignal,
  operation: (
    active: AbortSignal,
    assertCurrent: () => Promise<void>,
  ) => Promise<T>,
) {
  const transactionEnded = new AbortController();
  const active = AbortSignal.any([signal, transactionEnded.signal]);
  let joined: Promise<T> | undefined;
  async function withLocks(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout='500ms'`;
    await tx`set local statement_timeout='1500ms'`;
    await assertDEntryCutoverAdmission(tx, 'account', {
      personId: binding.personId,
      organizationId: binding.organizationId,
    });
    if (provision) {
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
  return joinCallerSave(transaction, () => joined);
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
        await tx`insert into allrice_d_entry_cutover_gate(value) values(${tx.json(gate)})`;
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
        await tx`update allrice_d_entry_cutover_gate set value=${tx.json(gate)} where singleton`;
        return gate;
      });
    },
  };
}
