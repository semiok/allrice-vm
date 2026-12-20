import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type TestContext,
} from 'vitest';
import { createP27CodexWorkerFixture } from '../../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { createChatSession } from '../../../../packages/database/src/workspace/service.ts';
import {
  createOnceTask,
  initializeNativeOncePartition,
} from '../../../../packages/database/src/native-schedule-once-product.ts';
import {
  createRecurringTask,
  initializeNativeRecurringPartition,
} from '../../../../packages/database/src/native-schedule-recurring-product.ts';
import {
  claimNextJob,
  startClaimedJob,
} from '../../../../packages/database/src/execution/queue.ts';
import {
  listenForReadyJobs,
  probeReadyJobs,
} from '../../../../packages/database/src/execution/queue-ready.ts';
import { measureDshNativeArtifact } from '../../src/harness/dsh-native-artifact.ts';
import {
  createNativeOnceControlSource,
  createNativeOnceWorkerService,
} from '../../src/native-schedule-once-loader.ts';
import {
  createNativeOnceWorkerRuntime,
  type NativeOnceWorkerDatabasePorts,
} from '../../src/native-schedule-once-runtime.ts';
import {
  createCoalescedTick,
  startQueueWakeups,
} from '../../src/queue-wakeup.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function within(promise: Promise<void>, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${label}`)),
          25_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Real DSH timer -> loader/service/runtime -> SQL outbox -> NOTIFY -> claim/start.
// This deliberately does NOT claim to launch index.ts, exercise a real model,
// measure two revisions, or test /health/ready. Those need a QA instance.
suite(
  'MET-223 real timer delivery and dispatch components',
  { timeout: 60_000 },
  () => {
    const modes = [
      'poll-only',
      'delivery',
      'busy-tick',
      'throwing-callback',
      'cold-resume',
      'recurring',
    ] as const;
    type Mode = (typeof modes)[number];
    let caseFixture:
      Awaited<ReturnType<typeof createP27CodexWorkerFixture>> | undefined;
    let stateRoot: string | undefined;
    let recurringRoot: string | undefined;
    let source: ReturnType<typeof createNativeOnceControlSource>;
    let recurringSource: ReturnType<typeof createNativeOnceControlSource>;
    let root: string;
    let measured: Awaited<ReturnType<typeof measureDshNativeArtifact>>;
    let owner:
      | {
          task: TestContext['task'];
          setup?: Promise<void>;
          done?: Promise<void>;
        }
      | undefined;
    function trackCase(run: (mode: Mode) => Promise<void>) {
      return (mode: Mode, test: TestContext) => {
        if (!owner || owner.task !== test.task)
          throw Error('Reminder fixture has no matching owner');
        const done = run(mode);
        owner.done = done;
        return done;
      };
    }
    beforeAll(async () => {
      root = await realpath(
        fileURLToPath(new URL('../../../../', import.meta.url)),
      );
      measured = await measureDshNativeArtifact(root);
    }, 120_000);
    // A prior case's durable outbox and Host receipts can outlive its timer.
    // Each case owns its partition, database and storage, including on failure.
    async function prepareCase(signal: AbortSignal) {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
      vi.stubEnv('ALLRICE_NATIVE_ONCE_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_RECURRING_ENABLED', '1');
      caseFixture = await createP27CodexWorkerFixture({
        allowCiDatabase: true,
        personalProfile: 'writable',
      });
      signal.throwIfAborted();
      stateRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'met223-real-timer-')),
      );
      const reference = {
        artifactId: measured.artifactId,
        profileId: 'allrice-once-control-v1',
        storageId: 'isolated-met223-real-timer',
        stateRoot,
      };
      vi.stubEnv('ALLRICE_NATIVE_ONCE_REFERENCE', JSON.stringify(reference));
      const ports = {
        currentArtifact: () => ({
          artifactId: measured.artifactId,
          generation: measured.content.generation,
          root,
          content: measured.content,
        }),
      };
      source = createNativeOnceControlSource(reference, ports);
      await initializeNativeOncePartition(reference);
      signal.throwIfAborted();
      recurringRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'met223-recurring-timer-')),
      );
      const recurringReference = {
        ...reference,
        profileId: 'allrice-recurring-control-v1',
        storageId: 'isolated-met223-recurring',
        stateRoot: recurringRoot,
      };
      vi.stubEnv(
        'ALLRICE_NATIVE_RECURRING_REFERENCE',
        JSON.stringify(recurringReference),
      );
      recurringSource = createNativeOnceControlSource(
        recurringReference,
        ports,
      );
      await initializeNativeRecurringPartition(recurringReference);
    }
    beforeEach((test) => {
      if (owner) throw Error('Previous reminder fixture has not closed');
      owner = { task: test.task };
      owner.setup = prepareCase(test.signal);
      return owner.setup;
    }, 120_000);
    afterEach(async (test) => {
      const current = owner;
      if (!current || current.task !== test.task) return;
      const failures: unknown[] = [];
      try {
        // A runner timeout can precede the body's finally. The timers, wakeup
        // listener and ticks must settle before their schema or Host state goes.
        for (const stage of [current.setup, current.done])
          await stage?.catch((error: unknown) => {
            if (test.signal.aborted) failures.push(error);
          });
        const cleanup = await caseFixture?.close();
        if (cleanup) expect(cleanup.fixture?.schemaRemoved).toBe(true);
      } catch (error) {
        failures.push(error);
      } finally {
        vi.unstubAllEnvs();
        caseFixture = undefined;
        const directories = [stateRoot, recurringRoot];
        stateRoot = recurringRoot = undefined;
        const removals = await Promise.allSettled(
          directories.map((path) =>
            path ? rm(path, { recursive: true, force: true }) : undefined,
          ),
        );
        for (const result of removals)
          if (result.status === 'rejected') failures.push(result.reason);
        owner = undefined;
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, 'Reminder fixture cleanup failed');
    }, 60_000);

    it.for(modes)(
      '%s starts each real reminder once and counts committed deliveries',
      trackCase(async (mode) => {
        if (!caseFixture) throw Error('Missing isolated reminder fixture');
        const f = caseFixture;
        const workerId = randomUUID();
        const sampleCount = mode === 'poll-only' || mode === 'delivery' ? 3 : 1;
        const release = deferred(),
          passedConsumer = deferred(),
          delivered = deferred();
        let stopping = false,
          holdAfterConsumer = false,
          tickCount = 0;
        const deliveredControls: (string | undefined)[] = [];
        const writeScope = new AsyncLocalStorage<string>();
        const committedStarts = new Map<string, boolean>();
        let startDeadline: string | undefined;
        const errors: unknown[] = [];
        const failures: unknown[] = [];
        const automation = createCoalescedTick(
          async () => {
            tickCount++;
            try {
              await service.tick();
              if (holdAfterConsumer) {
                holdAfterConsumer = false;
                passedConsumer.resolve();
                await release.promise;
              }
            } catch (error) {
              errors.push(error);
            }
          },
          () => !stopping,
        );
        const makeService = () =>
          createNativeOnceWorkerService(
            {
              workerId,
              source: mode === 'recurring' ? recurringSource : source,
              readMaintenance: async () => null,
              ...(mode === 'poll-only'
                ? {}
                : {
                    onDelivery: () => {
                      deliveredControls.push(writeScope.getStore());
                      delivered.resolve();
                      if (mode === 'throwing-callback')
                        throw new Error('injected wake failure');
                      automation.request();
                    },
                  }),
            },
            mode === 'delivery'
              ? {
                  createRuntime: (options) =>
                    createNativeOnceWorkerRuntime(options, {
                      async loadDatabase() {
                        const db = await import('@allrice/database');
                        return {
                          ...db,
                          createNativeOnceSqlStore(input) {
                            const store = db.createNativeOnceV2SqlStore(input);
                            return {
                              ...store,
                              // Bind the observer to the exact write before the
                              // production wrapper awaits its PG result.
                              commitMutation(writer, write) {
                                const { mutation } = write;
                                if (mutation.kind === 'calendar')
                                  return Promise.resolve('rejected');
                                writeScope.enterWith(mutation.controlId);
                                return store.commitMutation(writer, {
                                  ...write,
                                  mutation,
                                });
                              },
                              readExactCommit(writer, write) {
                                const { mutation } = write;
                                if (mutation.kind === 'calendar')
                                  return Promise.resolve('unknown');
                                writeScope.enterWith(mutation.controlId);
                                return store.readExactCommit(writer, {
                                  ...write,
                                  mutation,
                                });
                              },
                            };
                          },
                        } satisfies NativeOnceWorkerDatabasePorts;
                      },
                    }),
                }
              : undefined,
          );
        let service = makeService();
        const queue = createCoalescedTick(
          async () => {
            try {
              for (;;) {
                const job = await claimNextJob(workerId, 300_000);
                if (!job) return;
                const started = await startClaimedJob(
                  workerId,
                  job.id,
                  job.lease!.token,
                );
                if (started) {
                  if (!startDeadline) throw Error('Missing reminder deadline');
                  // The event default timestamps the start of its transaction.
                  // Compare PG time only after the start transaction commits.
                  const [proof] = await f.db<{ on_time: boolean }[]>`
                    select clock_timestamp() <= ${startDeadline}::timestamptz as on_time`;
                  committedStarts.set(
                    started.context.runId,
                    proof?.on_time === true,
                  );
                }
              }
            } catch (error) {
              errors.push(error);
            }
          },
          () => !stopping,
        );
        let poll: ReturnType<typeof setInterval> | undefined;
        const wakeups = startQueueWakeups({
          listen: listenForReadyJobs,
          probe: probeReadyJobs,
          wake: () => queue.request(),
          log: { info: () => {}, warn: () => {} },
        });
        async function waitForStarted(ids: string[], deadline: number) {
          return vi.waitFor(
            async () => {
              const result = await f.db<
                {
                  automation_id: string;
                  run_id: string;
                  delay_ms: number | null;
                  due_to_receipt_ms: number;
                  receipt_to_start_ms: number | null;
                  started_count: number;
                }[]
              >`
            select ar.automation_id, ar.run_id,
              (extract(epoch from (timing.started_at - ar.scheduled_for))*1000)::float8 as delay_ms,
              (extract(epoch from (timing.receipt_at - ar.scheduled_for))*1000)::float8 as due_to_receipt_ms,
              (extract(epoch from (timing.started_at - timing.receipt_at))*1000)::float8 as receipt_to_start_ms,
              (select count(*)::int from allrice_run_events e where e.run_id=ar.run_id and e.event_type='run.started') as started_count
            from allrice_automation_runs ar
            left join allrice_native_once_occurrences once_o on once_o.occurrence_id=ar.native_once_occurrence_id
            left join allrice_native_recurring_occurrences recurring_o on recurring_o.occurrence_id=ar.native_recurring_occurrence_id
            cross join lateral (select
              (coalesce(once_o.payload,recurring_o.payload)#>>'{receipt,deliveredAt}')::timestamptz as receipt_at,
              (select min(e.occurred_at) from allrice_run_events e where e.run_id=ar.run_id and e.event_type='run.started') as started_at) timing
            where ar.automation_id in ${f.db(ids)} order by ar.scheduled_for`;
              expect(result).toHaveLength(ids.length);
              expect(result.every((r) => r.delay_ms !== null)).toBe(true);
              for (const row of result)
                expect(
                  committedStarts.get(row.run_id),
                  `Committed start for ${row.automation_id}`,
                ).toBe(true);
              return result;
            },
            { timeout: Math.max(1, deadline - Date.now()), interval: 50 },
          );
        }
        async function databaseNow() {
          const [clock] = await f.db<
            { now: Date }[]
          >`select clock_timestamp() as now`;
          return clock!.now.getTime();
        }
        try {
          await vi.waitFor(() =>
            expect(wakeups.status().state).toBe('listening'),
          );
          const ids: string[] = [];
          const sessions: { id: string }[] = [];
          for (let i = 0; i < sampleCount; i++) {
            sessions.push(
              await createChatSession(f.context, {
                workspaceId: f.workspaceId,
                employeeAssignmentId: f.assignmentId,
                title: `MET-223 ${mode} ${i}`,
              }),
            );
          }
          // Start the real deadline only when every durable session is ready.
          const due = (await databaseNow()) + 10_000;
          const deadline = due + 25_000;
          startDeadline = new Date(deadline).toISOString();
          // All native timers are armed before the first is due. Leave room
          // for consecutive deliveries to contend for the same test user.
          const spacing = mode === 'delivery' ? 2_000 : 333;
          for (const [i, session] of sessions.entries()) {
            const scheduledAt = due + spacing * i;
            const input = {
              clientRequestId: randomUUID(),
              name: '客户回电提醒',
              prompt: '提醒我给客户回电话，确认合同细节',
            };
            const task =
              mode === 'recurring'
                ? await createRecurringTask(f.context, session.id, {
                    ...input,
                    rule: {
                      kind: 'daily',
                      time: new Date(scheduledAt).toISOString().slice(11, 19),
                      timezone: 'UTC',
                    },
                  })
                : await createOnceTask(f.context, session.id, {
                    ...input,
                    runAt: new Date(scheduledAt).toISOString(),
                    timezone: 'Asia/Shanghai',
                  });
            ids.push(task.id);
          }
          await automation.tick();
          expect(
            service.status(),
            JSON.stringify(service.status()),
          ).toMatchObject({
            state: 'active',
            deliveryWakeRequests: 0,
          });
          const native =
            mode === 'recurring'
              ? await f.db`select native_task_id from allrice_native_recurring_controls where automation_id in ${f.db(ids)}`
              : await f.db`select native_task_id from allrice_native_once_controls where automation_id in ${f.db(ids)}`;
          expect(native).toHaveLength(sampleCount);
          expect(
            native.every((row) => typeof row.native_task_id === 'string'),
          ).toBe(true);
          let deliveryControls: string[] = [];
          if (mode === 'delivery') {
            const armed = await f.db<
              {
                control_id: string;
                native_task_id: string;
                before_due: boolean;
              }[]
            >`
              select control_id, native_task_id,
                clock_timestamp() < ${new Date(due).toISOString()}::timestamptz as before_due
              from allrice_native_once_controls where automation_id in ${f.db(ids)}`;
            expect(armed).toHaveLength(sampleCount);
            expect(armed.every((row) => row.before_due)).toBe(true);
            expect(new Set(armed.map((row) => row.native_task_id)).size).toBe(
              sampleCount,
            );
            deliveryControls = armed.map((row) => row.control_id).sort();
          }
          if (mode === 'cold-resume') {
            await service.stop();
            expect(service.status().state).toBe('closed');
            service = makeService();
            await automation.tick();
            expect(
              await f.db`select native_task_id from allrice_native_once_controls where automation_id in ${f.db(ids)}`,
            ).toEqual(native);
            expect(service.status()).toMatchObject({
              state: 'active',
              deliveryWakeRequests: 0,
            });
          }
          if (mode === 'poll-only' || mode === 'throwing-callback') {
            poll = setInterval(() => {
              void automation.tick();
            }, 1_000);
          }
          if (mode === 'busy-tick') {
            holdAfterConsumer = true;
            void automation.tick();
            // Reject inside the test body so its finally block still drains the
            // Host if a regression prevents the consumer or delivery from firing.
            await within(passedConsumer.promise, 'the initial consumer');
            await within(delivered.promise, 'the real timer delivery');
            // The consumer already ran. Only the coalesced follow-up can see the receipt.
            expect(
              await f.db`select run_id from allrice_automation_runs where automation_id in ${f.db(ids)}`,
            ).toHaveLength(0);
            expect(tickCount).toBe(2);
            release.resolve();
          }
          // All deliveries share one observation window from the first due time.
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, due - Date.now())),
          );
          const rows = await waitForStarted(ids, deadline).catch(
            (cause: unknown) => {
              throw Error(
                'Reminder dispatch did not start every registered task ' +
                  JSON.stringify({
                    callbacks: deliveredControls.length,
                    service: service.status(),
                  }),
                { cause },
              );
            },
          );
          if (poll) clearInterval(poll);
          // NOTIFY can let the claim run before the consumer updates its own
          // counters. Join the in-flight work without requesting another tick.
          await automation.current();
          await queue.current();
          expect(errors).toEqual([]);
          expect(rows.map((row) => row.automation_id).sort()).toEqual(
            [...ids].sort(),
          );
          expect(
            rows.every((r) => r.started_count === 1 && r.delay_ms! >= 0),
          ).toBe(true);
          expect(service.status()).toMatchObject({
            deliveryWakeRequests: sampleCount,
            deliveryWakeFailures:
              mode === 'throwing-callback' ? sampleCount : 0,
            processedCount: sampleCount,
          });
          expect(deliveredControls).toHaveLength(
            mode === 'poll-only' ? 0 : sampleCount,
          );
          if (mode === 'delivery')
            expect(
              [...deliveredControls].sort(),
              'Native delivery identities',
            ).toEqual(deliveryControls);
          if (mode === 'busy-tick') expect(tickCount).toBe(3);
          // A further ordinary tick must not duplicate any of these runs.
          await automation.tick();
          expect(
            await f.db`select run_id from allrice_automation_runs where automation_id in ${f.db(ids)}`,
          ).toHaveLength(sampleCount);
        } catch (error) {
          failures.push(error);
        } finally {
          stopping = true;
          release.resolve();
          if (poll) clearInterval(poll);
          try {
            await wakeups.stop();
          } catch (error) {
            failures.push(error);
          }
          const joins = await Promise.allSettled([
            service.stop(),
            automation.current(),
            queue.current(),
          ]);
          for (const result of joins)
            if (result.status === 'rejected') failures.push(result.reason);
        }
        try {
          expect(service.status().state).toBe('closed');
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(
            failures,
            'Reminder dispatch fixture failed',
          );
      }),
    );
  },
);
