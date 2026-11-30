import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { UuidSchema } from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { withDedicatedCallerTransaction } from './business-runtime/caller-transaction.ts';
import { DataAccessError } from './data.ts';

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
    expected.fence === actual.fence
  );
}

/** Shared lock is held to write/dispatch commit. Refuse immediately while the
 * operator holds the exclusive lock so nested admission cannot deadlock it. */
export async function assertDEntryCutoverAdmission(
  tx: Sql | TransactionSql,
  lane: 'legacy' | 'account',
) {
  const [lease] = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(${lockClass}::int,${lockObject}::int) locked`;
  if (!lease?.locked) return deny();
  const current = await read(tx);
  if (lane === 'legacy' ? current !== null : current?.state !== 'new-open')
    return deny();
  return current;
}

export async function assertDEntryCutoverOpen(lane: 'legacy' | 'account') {
  await getDatabase().begin(async (tx) => {
    await assertDEntryCutoverAdmission(tx, lane);
  });
}

/** Keep the release fence held across one native write and its PG projection. */
export function runDEntryCutoverWrite<T>(
  lane: 'legacy' | 'account',
  signal: AbortSignal,
  operation: () => Promise<T>,
) {
  // This transaction calls business operations which still need the main pool.
  // Give its advisory lock a separate connection to avoid pool starvation.
  return withDedicatedCallerTransaction(
    getDatabase(),
    async (tx) => {
      await assertDEntryCutoverAdmission(tx, lane);
      signal.throwIfAborted();
      return operation();
    },
    signal,
  );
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
