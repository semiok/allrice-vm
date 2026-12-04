import type { Sql, TransactionSql } from 'postgres';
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

  return { transaction, hostTransaction };
}

export type QueueTransactions = ReturnType<typeof createQueueTransactions>;
