import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import {
  createDedicatedDatabase,
  createDEntryAccountHostStore,
  type DEntryAccountHostStore,
  type getDatabase,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../production-dentry-business.js';

type Sql = ReturnType<typeof getDatabase>;
const activityRead = new AsyncLocalStorage<{
  signal: AbortSignal;
  pending: Promise<unknown>[];
}>();

export function sampleAccountUpgrade<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
) {
  return PostgresPersonVmStore.withDedicatedReads(async () => {
    const pending: Promise<unknown>[] = [];
    try {
      return await activityRead.run({ signal, pending }, run);
    } finally {
      await Promise.allSettled(pending);
    }
  });
}

export async function withAccountUpgradeDatabase<T>(
  database: Pick<Sql, 'options'>,
  signal: AbortSignal,
  read: (sql: Sql) => Promise<T>,
  max = 1,
) {
  using budget = createLinkedAbortSignal([signal], { timeoutMs: 2500 });
  const active = budget.signal;
  active.throwIfAborted();
  const sql = createDedicatedDatabase(database, {
    max,
    lockTimeoutMs: 500,
    statementTimeoutMs: 1500,
  });
  let closing: Promise<void> | undefined;
  // Let PG deliver its bounded statement/lock result before we release the
  // caller. The extra second is for a lost transport or unfinished connect.
  const close = () => (closing ??= sql.end({ timeout: 2.5 }));
  const abort = addAbortListener(active, () => void close().catch(() => {}));
  try {
    const result = await read(sql);
    active.throwIfAborted();
    return result;
  } finally {
    abort[Symbol.dispose]();
    await close();
  }
}

/** Frozen-state samples own dedicated connections until the sample joins.
 * Ordinary VM reads can opt into the short-read pool with their signal. */
export function createAccountUpgradeReaders(
  database: Sql,
  vm: Pick<PersonVmStore, 'read'>,
  account: DEntryAccountHostStore,
  readDedicated?: <T>(
    signal: AbortSignal,
    check: (tx: BusinessTransaction, active: AbortSignal) => Promise<T>,
  ) => Promise<T>,
) {
  function read<T>(
    ordinary: () => Promise<T>,
    sample: (sql: Sql) => Promise<T>,
  ) {
    const scope = activityRead.getStore();
    if (!scope) return ordinary();
    const pending = withAccountUpgradeDatabase(database, scope.signal, sample);
    scope.pending.push(pending);
    return pending;
  }
  return {
    vm: {
      read(
        personId: string,
        signal?: AbortSignal,
        transaction?: BusinessTransaction,
      ) {
        if (transaction) return vm.read(personId, signal, transaction);
        return read(
          () => vm.read(personId, signal),
          (sql) => new PostgresPersonVmStore(() => sql).read(personId),
        );
      },
    },
    account: {
      ...account,
      read(personId: string, transaction?: BusinessTransaction) {
        if (transaction) return account.read(personId, transaction);
        return read(
          () => account.read(personId),
          (sql) => createDEntryAccountHostStore(sql).read(personId),
        );
      },
      async withDedicatedRead<T>(
        signal: AbortSignal,
        check: (tx: BusinessTransaction) => Promise<T>,
      ) {
        const find = (sql: Sql) =>
          sql.begin('read only', async (tx) => ({ value: await check(tx) }));
        return read(
          () =>
            readDedicated
              ? readDedicated(signal, check)
              : PostgresPersonVmStore.readDedicatedSql(
                  database.options,
                  signal,
                  check,
                ),
          async (sql) => (await find(sql)).value,
        );
      },
    },
  };
}

/** A declined probe also joins its siblings before releasing the VM lease. */
export async function joinAccountUpgradeReads<T extends readonly unknown[]>(
  reads: T,
) {
  try {
    return await Promise.all(reads);
  } finally {
    await Promise.allSettled(reads);
  }
}
