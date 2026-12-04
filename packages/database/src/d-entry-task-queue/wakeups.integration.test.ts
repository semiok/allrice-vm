import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDEntryTaskQueue } from '../d-entry-task-queue.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import {
  openDEntryTaskWakeFeed,
  stageDEntryTaskWake,
  subscribeDEntryTaskWakeups,
  type DEntryTaskWake,
} from './wakeups.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('A4 PostgreSQL commit hints', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let url: string;
  const hint = (personId: string = randomUUID()): DEntryTaskWake => ({
    personId,
    kind: 'settled',
    taskId: randomUUID(),
  });

  beforeAll(async () => {
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    url = process.env.ALLRICE_TEST_DATABASE_URL!;
  }, 120_000);

  afterAll(async () => {
    await isolated?.close();
  }, 30_000);

  it('publishes successful commits and delivers no hint for an open or rolled-back transaction', async () => {
    const { db } = isolated;
    const { user } = await createRunAuthorityFixture(db, { configure: false });
    const rolledBack = hint(user);
    const whileOpen = hint(user);
    const committed = hint(user);
    const afterCommit = hint(user);
    const seen: DEntryTaskWake[] = [];
    const listening = openDEntryTaskWakeFeed(
      url,
      (wake) => {
        if (wake.personId === user) seen.push(wake);
      },
      () => {},
    );
    try {
      await listening.ready;
      await expect(
        db.begin(async (tx) => {
          await tx`insert into allrice_d_entry_task_quotas(person_id) values (${user})`;
          await stageDEntryTaskWake(tx, rolledBack);
          // A different committed writer supplies an ordered witness on the same channel.
          await db.begin((writer) => stageDEntryTaskWake(writer, whileOpen));
          await vi.waitFor(() => expect(seen).toEqual([whileOpen]));
          throw Error('intentional outer rollback');
        }),
      ).rejects.toThrow('intentional outer rollback');
      await db.begin(async (tx) => {
        await tx`insert into allrice_d_entry_task_quotas(person_id) values (${user})`;
        await stageDEntryTaskWake(tx, committed);
        await stageDEntryTaskWake(tx, committed);
      });
      await db.begin((tx) => stageDEntryTaskWake(tx, afterCommit));
      await vi.waitFor(() =>
        expect(seen).toEqual([whileOpen, committed, afterCommit]),
      );
      expect(
        await db`select person_id from allrice_d_entry_task_quotas where person_id=${user}`,
      ).toEqual([{ person_id: user }]);
    } finally {
      await listening.close();
    }
  });

  it('resubscribes after PostgreSQL drops LISTEN and reads durable quota before awaiting new hints', async () => {
    const { db } = isolated;
    const { user } = await createRunAuthorityFixture(db, { configure: false });
    const queue = createDEntryTaskQueue(db);
    const app = 'a4-wake-' + randomUUID();
    let generation = 0;
    const observations: Promise<number | undefined>[] = [];
    const receive = vi.fn<(wake: DEntryTaskWake) => void>();
    const listener = openDEntryTaskWakeFeed(
      url,
      (wake) => {
        if (wake.personId === user) receive(wake);
      },
      () => {
        generation += 1;
        observations.push(
          db<{ active_limit: number }[]>`
            select active_limit from allrice_d_entry_task_quotas where person_id=${user}`.then(
            ([row]) => row?.active_limit,
          ),
        );
      },
      app,
    );
    try {
      await listener.ready;
      expect(await observations[0]).toBeUndefined();
      const [backend] = await db<{ pid: number }[]>`
        select pid from pg_stat_activity where application_name=${app} and usename=current_user`;
      expect(backend).toBeDefined();
      expect(
        await db`select pg_terminate_backend(${backend!.pid}, 5000) as terminated`,
      ).toEqual([{ terminated: true }]);
      // The authoritative write lands during the disconnected listener's backoff.
      await queue.configureAccount(user, 2);
      await vi.waitFor(() => expect(generation).toBe(2), { timeout: 5_000 });
      expect(await observations[1]).toBe(2);
      await queue.configureAccount(user, 3);
      await vi.waitFor(() =>
        expect(receive).toHaveBeenLastCalledWith({
          personId: user,
          kind: 'ready',
        }),
      );
      expect(
        await db`select pid from pg_stat_activity where application_name=${app} and usename=current_user`,
      ).not.toEqual([backend]);
    } finally {
      await listener.close();
      await Promise.allSettled(observations);
    }
  });

  it('shares one listener across accounts and detaches the exact subscriber', async () => {
    const one = hint();
    const two = hint();
    vi.stubEnv('DATABASE_URL', url);
    const first = { receive: vi.fn(), rescan: vi.fn() };
    const second = { receive: vi.fn(), rescan: vi.fn() };
    const closeFirst = subscribeDEntryTaskWakeups(one.personId, first);
    const closeSecond = subscribeDEntryTaskWakeups(two.personId, second);
    const { db } = isolated;
    try {
      await vi.waitFor(() => {
        expect(first.rescan).toHaveBeenCalledOnce();
        expect(second.rescan).toHaveBeenCalledOnce();
      });
      await db.begin(async (tx) => {
        await stageDEntryTaskWake(tx, one);
        await stageDEntryTaskWake(tx, two);
      });
      await vi.waitFor(() => {
        expect(first.receive).toHaveBeenCalledExactlyOnceWith(one);
        expect(second.receive).toHaveBeenCalledExactlyOnceWith(two);
      });
      await closeFirst();
      await db.begin(async (tx) => {
        await stageDEntryTaskWake(tx, one);
        await stageDEntryTaskWake(tx, two);
      });
      await vi.waitFor(() => expect(second.receive).toHaveBeenCalledTimes(2));
      expect(first.receive).toHaveBeenCalledOnce();
    } finally {
      await Promise.all([closeFirst(), closeSecond()]);
      vi.unstubAllEnvs();
    }
  });
});
