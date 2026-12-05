import { randomUUID } from 'node:crypto';
import { setImmediate as nextTick } from 'node:timers/promises';
import postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { createDEntryAuthorityFeed } from './d-entry-authority.ts';
import { assertRuntimeFixtureDatabase } from './runtime-fixture-database.ts';

async function withMarkerBarrier(
  run: (fixture: {
    db: postgres.Sql;
    feed: ReturnType<typeof createDEntryAuthorityFeed>;
    waitingPid(): Promise<number>;
    release(): Promise<unknown>;
    markers(): Promise<string[]>;
  }) => Promise<void>,
) {
  const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
  assertRuntimeFixtureDatabase(url);
  const schema = 'commit_fence_' + randomUUID().replaceAll('-', '');
  const db = postgres(url.toString(), { max: 4, onnotice: () => {} });
  let feed: ReturnType<typeof createDEntryAuthorityFeed> | undefined;
  let unlock: (() => void) | undefined;
  let writer: Promise<unknown> | undefined;
  try {
    await db`create schema ${db(schema)}`;
    await db`create table ${db(schema)}.markers (id text primary key)`;
    // Use a fixture-only wrapper to pause the actual pg query on the server
    // before it publishes. PostgreSQL still delivers every real NOTIFY.
    await db`create function ${db(schema)}.pg_notify(channel text, payload text)
      returns void language plpgsql as $$
      begin
        perform pg_catalog.pg_advisory_xact_lock(hashtextextended(current_schema(), 0));
        insert into markers values (payload);
        perform pg_catalog.pg_notify(channel, payload);
      end
      $$`;
    let notifyHeld!: (pid: number) => void;
    let failHold!: (error: unknown) => void;
    const held = new Promise<number>((resolve, reject) => {
      notifyHeld = resolve;
      failHold = reject;
    });
    const locked = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    writer = db
      .begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${schema}, 0))`;
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyHeld(row!.pid);
        await locked;
      })
      .catch((error: unknown) => {
        failHold(error);
        throw error;
      });
    void writer.catch(() => {});
    const locker = await held;
    url.searchParams.set('options', `-csearch_path=${schema},pg_catalog`);
    feed = createDEntryAuthorityFeed(url.toString());
    await run({
      db,
      feed,
      async waitingPid() {
        return vi.waitFor(
          async () => {
            const rows = await db<{ pid: number }[]>`
            select pid from pg_stat_activity
            where application_name='allrice-d-entry-authority'
              and ${locker}=any(pg_blocking_pids(pid))`;
            expect(rows).toHaveLength(1);
            return rows[0]!.pid;
          },
          { timeout: 2_000, interval: 10 },
        );
      },
      async release() {
        unlock!();
        await writer;
      },
      async markers() {
        return (
          await db<{ id: string }[]>`select id from ${db(schema)}.markers`
        ).map(({ id }) => id);
      },
    });
  } finally {
    unlock?.();
    await Promise.allSettled([writer, feed?.close()]);
    try {
      await db`drop schema if exists ${db(schema)} cascade`;
    } finally {
      await db.end({ timeout: 2 });
    }
  }
}

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'real PostgreSQL commit observations',
  () => {
    it('waits for LISTEN and serializes distinct markers while a queued caller cancels', async () => {
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => warnings.push(warning);
      process.on('warning', onWarning);
      try {
        await withMarkerBarrier(
          async ({ feed, waitingPid, release, markers }) => {
            const signal = new AbortController().signal;
            // Enqueue before LISTEN has finished.
            const active = new AbortController();
            const first = feed.observeThroughCommit(active.signal);
            const firstResult = expect(first).rejects.toBe('sent caller left');
            await waitingPid();
            const cancelled = new AbortController();
            const queued = feed.observeThroughCommit(cancelled.signal);
            const cancelledResult =
              expect(queued).rejects.toBe('queued caller left');
            const followers = Array.from({ length: 12 }, () =>
              feed.observeThroughCommit(signal),
            );
            const followersResult = Promise.allSettled(followers);
            cancelled.abort('queued caller left');
            active.abort('sent caller left');
            await cancelledResult;
            expect(await markers()).toEqual([]);
            await release();
            await firstResult;
            expect((await followersResult).map(({ status }) => status)).toEqual(
              Array.from({ length: 12 }, () => 'fulfilled'),
            );
            expect(new Set(await markers()).size).toBe(13);
            await nextTick();
            expect(
              warnings.filter(({ message }) =>
                message.includes('already executing a query'),
              ),
            ).toEqual([]);
          },
        );
      } finally {
        process.off('warning', onWarning);
      }
    }, 15_000);

    it('invalidates the in-flight marker, queued observations and subscriptions on disconnect', async () => {
      await withMarkerBarrier(async ({ db, feed, waitingPid, markers }) => {
        const signal = new AbortController().signal;
        const lost = vi.fn();
        const detach = await feed.subscribe({ changed: vi.fn(), lost }, signal);
        try {
          const observed = Promise.allSettled(
            Array.from({ length: 5 }, () => feed.observeThroughCommit(signal)),
          );
          const pid = await waitingPid();
          const [killed] = await db<{ stopped: boolean }[]>`
            select pg_terminate_backend(${pid}) as stopped`;
          expect(killed?.stopped).toBe(true);
          expect((await observed).map(({ status }) => status)).toEqual(
            Array.from({ length: 5 }, () => 'rejected'),
          );
          expect(lost).toHaveBeenCalledOnce();
          expect(feed.available).toBe(false);
          expect(await markers()).toEqual([]);
          await expect(feed.observeThroughCommit(signal)).rejects.toBe(
            lost.mock.calls[0]![0],
          );
        } finally {
          detach();
        }
      });
    }, 15_000);

    it('invalidates the feed when a sent marker cannot be observed by its deadline', async () => {
      await withMarkerBarrier(async ({ feed, waitingPid, markers }) => {
        const signal = new AbortController().signal;
        const lost = vi.fn();
        const detach = await feed.subscribe({ changed: vi.fn(), lost }, signal);
        try {
          const result = expect(
            feed.observeThroughCommit(signal),
          ).rejects.toThrow('D_ENTRY_AUTHORITY_FENCE_TIMEOUT');
          await waitingPid();
          const queued = expect(
            feed.observeThroughCommit(signal),
          ).rejects.toThrow('D_ENTRY_AUTHORITY_FENCE_TIMEOUT');
          await Promise.all([result, queued]);
          expect(lost).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              message: 'D_ENTRY_AUTHORITY_FENCE_TIMEOUT',
            }),
          );
          expect(feed.available).toBe(false);
          expect(await markers()).toEqual([]);
        } finally {
          detach();
        }
      });
    }, 10_000);
  },
);
