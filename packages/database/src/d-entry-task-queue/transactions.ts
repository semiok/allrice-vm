import type { ISql, PendingQuery, Row, Sql, TransactionSql } from 'postgres';
import {
  withDatabaseShortRead,
  withDatabaseShortReadProjection,
} from '../core/client.ts';
import { lockQuota } from './sql.ts';
import type {
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  DEntryTaskHostWriter,
} from './types.ts';

export function createQueueTransactions(
  db: Sql,
  authority?: DEntryTaskHostAuthority,
) {
  async function transaction<T>(fn: (tx: TransactionSql) => Promise<T>) {
    const { value } = await db.begin(async (tx) => ({
      value: await fn(tx),
    }));
    return value;
  }

  async function hostTransaction<T>(
    host: DEntryTaskHost,
    fn: (writer: DEntryTaskHostWriter, limit: number) => Promise<T>,
    options?: {
      assertCommit?: () => void;
      reportLeaseBusy?: true;
      shouldTouch?: (result: NonNullable<T>) => boolean;
    },
  ) {
    if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
    try {
      return await authority.withWriter(
        host,
        async (writer) => {
          const limit = await lockQuota(writer.tx, host.personId);
          if (limit === null) return null;
          const result = await fn(writer, limit);
          if (result && (options?.shouldTouch?.(result) ?? true))
            writer.touch();
          return result;
        },
        options?.assertCommit,
      );
    } catch (error) {
      if (options?.reportLeaseBusy) {
        const { DEntryAccountHostLeaseBusy } =
          await import('../d-entry-account-host.ts');
        if (error instanceof DEntryAccountHostLeaseBusy) throw error;
      }
      if (
        error instanceof Error &&
        error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
      )
        return null;
      throw error;
    }
  }

  function readHint<Rows extends Row[]>(
    signal: AbortSignal,
    query: (sql: ISql) => PendingQuery<Rows>,
  ) {
    return withDatabaseShortReadProjection(signal, query, db);
  }

  function readSnapshot<T>(
    signal: AbortSignal,
    read: (tx: TransactionSql) => Promise<T>,
  ) {
    return withDatabaseShortRead(signal, read, db, { repeatableRead: true });
  }

  return { transaction, hostTransaction, readHint, readSnapshot };
}

export type QueueTransactions = ReturnType<typeof createQueueTransactions>;
