import type { TransactionSql } from 'postgres';
import { UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import { registerDatabaseCloseHook } from '../core/client.ts';
import { openPostgresNotifications } from '../core/notification-client.ts';

const channel = 'allrice_d_entry_task_ready';
const wakeSchema = z.strictObject({
  personId: UuidSchema,
  kind: z.enum(['ready', 'observe', 'receipt', 'settled', 'goal']),
  taskId: UuidSchema.optional(),
});
export type DEntryTaskWake = z.infer<typeof wakeSchema>;

/** PostgreSQL delivers this hint only after the outer transaction commits.
 * The account, ticket and change category convey no authority or outcome. */
export async function stageDEntryTaskWake(
  tx: TransactionSql,
  wake: DEntryTaskWake,
) {
  await tx`select pg_notify(${channel}, ${JSON.stringify(wake)})`;
}

export function openDEntryTaskWakeFeed(
  databaseUrl: string,
  receive: (wake: DEntryTaskWake) => void,
  onListen: () => void,
  applicationName = 'allrice-d-entry-task-ready',
) {
  return openPostgresNotifications(
    { connectionString: databaseUrl, application_name: applicationName },
    [channel],
    (_channel, payload) => {
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        return;
      }
      const wake = wakeSchema.safeParse(value);
      if (wake.success) receive(wake.data);
    },
    onListen,
  );
}

type Subscription = {
  receive(wake: DEntryTaskWake): void;
  rescan(): void;
};

function createFeed(url: string) {
  const accounts = new Map<string, Set<Subscription>>();
  const feed = openDEntryTaskWakeFeed(
    url,
    (wake) => {
      for (const listener of accounts.get(wake.personId) ?? [])
        listener.receive(wake);
    },
    () => {
      // LISTEN is active before this scan, including after a connection gap.
      for (const listeners of accounts.values())
        for (const listener of listeners) listener.rescan();
    },
  );
  let closing: Promise<void> | undefined;
  const unregister = registerDatabaseCloseHook(close);

  function close() {
    if (closing) return closing;
    feeds.delete(url);
    accounts.clear();
    unregister();
    return (closing = feed.close());
  }

  return { accounts, close };
}

const feeds = new Map<string, ReturnType<typeof createFeed>>();

/** Share one listener across account generations in this Worker process. */
export function subscribeDEntryTaskWakeups(
  personId: string,
  subscription: Subscription,
) {
  const url = process.env.DATABASE_URL;
  if (!url) return () => Promise.resolve();
  const feed = feeds.get(url) ?? createFeed(url);
  feeds.set(url, feed);
  const listeners = feed.accounts.get(personId) ?? new Set<Subscription>();
  feed.accounts.set(personId, listeners);
  listeners.add(subscription);
  let closing: Promise<void> | undefined;
  return () =>
    (closing ??= (async () => {
      listeners.delete(subscription);
      if (listeners.size === 0) feed.accounts.delete(personId);
      if (feed.accounts.size === 0) await feed.close();
    })());
}
