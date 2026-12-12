import type { TransactionSql } from 'postgres';
import { UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import { getDatabase, registerDatabaseCloseHook } from '../core/client.ts';
import { openPostgresNotifications } from '../core/notification-client.ts';

export const dEntryTaskWakeChannel = 'allrice_d_entry_task_ready';
const channel = dEntryTaskWakeChannel;
const runChannel = 'allrice_run_events';
const maxTerminalLookups = 512;
const runEventSchema = z.object({ runId: UuidSchema });
const wakeSchema = z.strictObject({
  personId: UuidSchema,
  kind: z.enum(['ready', 'observe', 'receipt', 'settled', 'goal', 'retry']),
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
  runCommitted?: (runId: string) => void,
) {
  return openPostgresNotifications(
    { connectionString: databaseUrl, application_name: applicationName },
    runCommitted ? [channel, runChannel] : [channel],
    (name, payload) => {
      let value: unknown;
      try {
        value = JSON.parse(payload);
      } catch {
        return;
      }
      if (name === runChannel) {
        const run = runEventSchema.safeParse(value);
        if (run.success) runCommitted?.(run.data.runId);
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

/** The existing Run-event trigger fires at commit, including A5's append-only
 * native terminal event. Resolve it to the precise 4.0 root and account; a
 * child Run can unblock its root's A4 task after the root Run has ended. */
function readTerminalRunWakes(
  ids: readonly string[],
  accounts: readonly string[],
) {
  return getDatabase().begin('read only', async (tx) => {
    await tx`set local statement_timeout = '1500ms'`;
    return tx<DEntryTaskWake[]>`
      select distinct q.person_id as "personId", q.id as "taskId",
        case when q.source='goal' then 'goal'
          when q.state='failed' then 'settled' else 'observe' end as kind
      from allrice_runs r
      join allrice_d_entry_business_run_origins o on o.run_id=r.id
      join allrice_d_entry_task_queue q on q.person_id=r.owner_id
        and q.organization_id=r.organization_id and q.workspace_id=r.workspace_id
        and q.vm_id::text=o.origin#>>'{employee,session,vmId}'
        and q.thread_id::text=o.origin#>>'{employee,session,threadId}'
        and q.native_session_id=o.origin#>>'{employee,rootNativeSessionId}'
      where r.id in ${tx(ids)} and r.owner_id in ${tx(accounts)}
        and r.state in ('succeeded','failed','canceled')
        and (q.state in ('dispatching','running','recovering','uncertain')
          or (q.id=r.id and q.state='failed' and q.source='prompt'))`;
  });
}

function createFeed(url: string) {
  const accounts = new Map<string, Set<Subscription>>();
  const runs = new Set<string>();
  let scan: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  function deliver(wake: DEntryTaskWake) {
    for (const listener of accounts.get(wake.personId) ?? [])
      listener.receive(wake);
  }

  function scheduleRunScan() {
    if (!runs.size || timer || scan || closing) return;
    timer = setTimeout(() => {
      timer = undefined;
      const ids = [...runs];
      runs.clear();
      const owners = [...accounts.keys()];
      if (!owners.length) return;
      scan = readTerminalRunWakes(ids, owners)
        .then((wakes) => {
          if (!closing) for (const wake of wakes) deliver(wake);
        })
        // A gap in this hint is covered by the existing durable sweep.
        .catch(() => {})
        .finally(() => {
          scan = undefined;
          scheduleRunScan();
        });
    }, 15).unref();
  }

  const feed = openDEntryTaskWakeFeed(
    url,
    deliver,
    () => {
      // LISTEN is active before this scan, including after a connection gap.
      for (const listeners of accounts.values())
        for (const listener of listeners) listener.rescan();
    },
    undefined,
    (runId) => {
      if (runs.size < maxTerminalLookups) runs.add(runId);
      scheduleRunScan();
    },
  );
  const unregister = registerDatabaseCloseHook(close);

  function close() {
    if (closing) return closing;
    feeds.delete(url);
    accounts.clear();
    runs.clear();
    clearTimeout(timer);
    unregister();
    return (closing = Promise.all([feed.close(), scan]).then(() => {}));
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
