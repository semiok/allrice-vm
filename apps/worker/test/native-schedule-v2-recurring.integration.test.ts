import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDedicatedPostgresClient } from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import {
  changeRecurringTask,
  createRecurringTask,
  initializeNativeRecurringPartition,
} from '../../../packages/database/src/native-schedule-recurring-product.ts';
import type { NativeRecurringSnapshot } from '../../../packages/database/src/native-schedule-recurring-state.ts';
import type { NativeOnceTask } from '../../../packages/database/src/native-schedule-once-state.ts';
import type { NativeScheduleV2Deletion } from '../../../packages/database/src/native-schedule-v2-delete-sql.ts';
import { createChatSession } from '../../../packages/database/src/workspace/service.ts';
import { measureDshNativeArtifact } from '../src/harness/dsh-native-artifact.ts';
import {
  createNativeOnceControlSource,
  type NativeOnceLoaderTestPorts,
} from '../src/native-schedule-once-loader.ts';
import { createNativeOnceWorkerRuntime } from '../src/native-schedule-once-runtime.ts';
import type { NativeScheduleRecurringRule } from '../src/native-schedule-once.ts';
import {
  openIsolatedScheduleV2,
  type ScheduleV2DriverHooks,
} from './native-schedule-v2-driver.fixture.ts';
import { scheduleV2Rehearsal } from './native-schedule-v2-rehearsal.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite(
  'MET-309 fixed recurring and calendar batches through the installed Host and SQL',
  () => {
    let f: Awaited<ReturnType<typeof createP27CodexWorkerFixture>>;
    let stateRoot: string;
    let sessionId: string;
    let controlPorts: NativeOnceLoaderTestPorts;
    let source: ReturnType<typeof createNativeOnceControlSource>;
    let rc: Awaited<ReturnType<typeof scheduleV2Rehearsal>>;
    const fixed: {
      id: string;
      before: NativeRecurringSnapshot;
      updated: NativeScheduleRecurringRule;
    }[] = [];
    let outsider: NativeRecurringSnapshot;
    let ended: {
      automation_id: string;
      native_task_id: string;
      arm_id: string;
      task_snapshot: NativeOnceTask;
    }[];
    const calendarIds: string[] = [];

    async function fixedState(id: string) {
      const [row] = await f.db<{ snapshot: NativeRecurringSnapshot }[]>`
      select snapshot from allrice_native_recurring_controls where automation_id=${id}`;
      return row!.snapshot;
    }
    const calendarArms = () => f.db<typeof ended>`
    select p.automation_id,a.native_task_id,a.arm_id,a.task_snapshot
    from allrice_native_calendar_periods p join allrice_native_calendar_arms a on a.arm_id=p.current_arm_id
    where p.automation_id in ${f.db(calendarIds)} order by a.arm_id`;
    const readV2 = (hooks: ScheduleV2DriverHooks = {}, db = f.db) =>
      openIsolatedScheduleV2({
        rc,
        controlSource: source,
        controlPorts,
        db,
        hooks,
      });
    const timeInZone = (hours: number, timeZone: string) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(Date.now() + hours * 3_600_000);

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
      vi.stubEnv('ALLRICE_NATIVE_RECURRING_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_CALENDAR_ENABLED', '1');
      f = await createP27CodexWorkerFixture({
        allowCiDatabase: true,
        personalProfile: 'writable',
      });
      rc = scheduleV2Rehearsal();
      stateRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'allrice-recurring-v2-')),
      );
      const root = await realpath(
        fileURLToPath(new URL('../../../', import.meta.url)),
      );
      const measured = await measureDshNativeArtifact(root);
      controlPorts = {
        currentArtifact: () => ({
          artifactId: measured.artifactId,
          generation: measured.content.generation,
          root,
          content: measured.content,
        }),
      };
      const reference = {
        artifactId: `sha256:${'e'.repeat(64)}`,
        profileId: 'allrice-recurring-control-v1' as const,
        storageId: 'isolated-v1-fixed-and-calendar-batches',
        stateRoot,
      };
      vi.stubEnv(
        'ALLRICE_NATIVE_RECURRING_REFERENCE',
        JSON.stringify(reference),
      );
      source = createNativeOnceControlSource(reference, controlPorts);
      await initializeNativeRecurringPartition(reference);
      sessionId = (
        await createChatSession(f.context, {
          workspaceId: f.workspaceId,
          employeeAssignmentId: f.assignmentId,
          title: 'MET-309 isolated recurrence',
        })
      ).id;
      const fixedRules: [
        NativeScheduleRecurringRule,
        NativeScheduleRecurringRule,
      ][] = [
        [
          { kind: 'every', seconds: 3600 },
          { kind: 'every', seconds: 5400 },
        ],
        [
          {
            kind: 'daily',
            time: timeInZone(3, 'America/New_York'),
            timezone: 'America/New_York',
          },
          {
            kind: 'daily',
            time: timeInZone(4, 'America/New_York'),
            timezone: 'America/New_York',
          },
        ],
        [
          {
            kind: 'weekly',
            time: timeInZone(5, 'Asia/Shanghai'),
            timezone: 'Asia/Shanghai',
            weekdays: [1, 3, 5],
          },
          {
            kind: 'weekly',
            time: timeInZone(6, 'Asia/Shanghai'),
            timezone: 'Asia/Shanghai',
            weekdays: [2, 4, 6],
          },
        ],
      ];
      const creation = () => ({
        clientRequestId: randomUUID(),
        name: 'Isolated timing fixture',
        prompt: 'Synthetic fixture',
      });
      const seeds = [];
      for (const [rule, updated] of fixedRules) {
        const task = await createRecurringTask(f.context, sessionId, {
          ...creation(),
          rule,
        });
        seeds.push({ id: task.id, updated });
      }
      const protectedTask = await createRecurringTask(f.context, sessionId, {
        ...creation(),
        rule: { kind: 'every', seconds: 7200 },
      });
      const target = new Date(Math.floor((Date.now() + 22_000) / 1000) * 1000);
      for (let i = 0; i < 5; i++) {
        const calendar = await createRecurringTask(f.context, sessionId, {
          ...creation(),
          rule: {
            kind: 'monthly',
            monthDay: target.getUTCDate(),
            time: target.toISOString().slice(11, 19),
            timezone: 'UTC',
          },
        });
        calendarIds.push(calendar.id);
      }
      const v1 = createNativeOnceWorkerRuntime({
        enabled: true,
        workerId: randomUUID(),
        reference,
        loadModules: () => source.loadModules(),
        loadHostFactory: () => source.loadHostFactory(),
      });
      try {
        // The real materializer accepts at most two calendar plans per tick.
        for (let tick = 0; tick < 4; tick++) {
          await v1.tick();
          if (
            (await calendarArms()).filter((arm) => arm.native_task_id)
              .length === calendarIds.length
          )
            break;
        }
        expect(
          (await calendarArms()).filter((arm) => arm.native_task_id),
        ).toHaveLength(calendarIds.length);
        for (const seed of seeds)
          fixed.push({ ...seed, before: await fixedState(seed.id) });
        outsider = await fixedState(protectedTask.id);
        await vi.waitFor(
          async () => {
            const rows = await calendarArms();
            expect(rows).toHaveLength(calendarIds.length);
            expect(
              rows.every(
                (r) =>
                  r.task_snapshot?.status === 'inactive' &&
                  !!r.task_snapshot.lastDelivery,
              ),
            ).toBe(true);
            ended = rows;
          },
          { timeout: 60_000, interval: 150 },
        );
      } finally {
        await v1.stop();
      }
    }, 210_000);

    afterAll(async () => {
      try {
        await f?.close();
      } finally {
        if (stateRoot) await rm(stateRoot, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    }, 30_000);

    it('02/04 cold opens every, daily and weekly, honors the native edit CAS, and cold opens their pause', async () => {
      const versions = new Map<string, (string | null | undefined)[]>();
      let stale = false;
      const host = await readV2({
        selectUpdateVersion(session, expected) {
          const reads = versions.get(session) ?? [];
          reads.push(expected);
          versions.set(session, reads);
          return stale ? null : expected;
        },
      });
      async function update(
        id: string,
        expectedRevision: number,
        rule: NativeScheduleRecurringRule,
      ) {
        await changeRecurringTask(f.context, sessionId, id, {
          operationId: randomUUID(),
          expectedRevision,
          action: 'update',
          name: 'Edited timing fixture',
          prompt: 'Synthetic fixture',
          rule,
        });
      }
      const nextRules = new Map<string, number>();
      try {
        await host.controller.tick();
        for (const { id, before, updated } of fixed) {
          const task = rc.codec.decodeControlTask(before.task);
          expect((await host.tasks())[task.record.id]).toMatchObject({
            ...task.record,
            target: {
              kind: 'session',
              sessionId: before.control.controlSessionId,
            },
            status: 'active',
          });
          expect((await fixedState(id)).task).toEqual(task);
          await update(id, 1, updated);
        }
        await host.controller.tick();
        for (const { id, before, updated } of fixed) {
          const changed = await fixedState(id);
          const prior = rc.codec.decodeControlTask(before.task);
          expect(versions.get(before.control.controlSessionId)).toEqual([
            prior.updatedAt ?? null,
          ]);
          expect(changed.control).toMatchObject({
            nativeTaskId: before.control.nativeTaskId,
            controlSessionId: before.control.controlSessionId,
            appliedRevision: 2,
            appliedRule: updated,
            command: { kind: 'update', status: 'confirmed' },
          });
          expect(changed.task).toMatchObject({
            updatedAt: expect.any(String),
            record: {
              id: before.control.nativeTaskId,
              kind: updated.kind,
              ...(updated.kind === 'every'
                ? { everySeconds: updated.seconds }
                : { time: updated.time + '.000', timeZone: updated.timezone }),
              ...(updated.kind === 'weekly'
                ? { weekdays: updated.weekdays }
                : {}),
            },
          });
          const currentTask = rc.codec.decodeControlTask(changed.task);
          expect(currentTask.record.scheduledAt).not.toBe(
            rc.codec.decodeControlTask(before.task).record.scheduledAt,
          );
          expect(
            (await host.tasks())[before.control.nativeTaskId!],
          ).toMatchObject(currentTask.record);
          nextRules.set(id, 2);
        }
        const every = fixed[0]!;
        const changed = await fixedState(every.id);
        const expected = rc.codec.decodeControlTask(changed.task).updatedAt!;
        stale = true;
        await update(every.id, 2, { kind: 'every', seconds: 6000 });
        await host.controller.tick();
        const conflict = await fixedState(every.id);
        expect(conflict.task).toEqual(changed.task);
        expect(conflict.control).toMatchObject({
          appliedRevision: 2,
          command: { kind: 'update', status: 'pending' },
        });
        expect(host.controller.status()).toMatchObject({ state: 'active' });
        stale = false;
        await host.controller.tick();
        expect(versions.get(every.before.control.controlSessionId)).toEqual([
          rc.codec.decodeControlTask(every.before.task).updatedAt ?? null,
          expected,
          expected,
        ]);
        expect(await fixedState(every.id)).toMatchObject({
          control: { appliedRevision: 3, command: { status: 'confirmed' } },
          task: {
            record: {
              id: every.before.control.nativeTaskId,
              everySeconds: 6000,
            },
          },
        });
        nextRules.set(every.id, 3);
        for (const { id } of fixed)
          await changeRecurringTask(f.context, sessionId, id, {
            operationId: randomUUID(),
            expectedRevision: nextRules.get(id)!,
            action: 'pause',
          });
        expect(host.deliveries).toEqual([]);
      } finally {
        await host.controller.stop();
      }
      const cold = await readV2({
        async afterMount() {
          const tasks = await cold.tasks();
          for (const { before } of fixed)
            expect(tasks[before.control.nativeTaskId!]).toMatchObject({
              status: 'paused',
            });
        },
      });
      try {
        await cold.controller.tick();
        for (const { id, before } of fixed) {
          expect(
            (await cold.tasks())[before.control.nativeTaskId!],
          ).toBeUndefined();
          expect(await fixedState(id)).toMatchObject({
            task: null,
            control: {
              taskDeleted: true,
              command: { kind: 'delete', status: 'confirmed' },
            },
          });
        }
        expect(cold.deliveries).toEqual([]);
      } finally {
        await cold.controller.stop();
      }
    }, 90_000);

    it('08 rolls back a rejected RC.4 batch, then retires one and many arms with constant SQL and exact lost-ACK recovery', async () => {
      for (const row of ended)
        await changeRecurringTask(f.context, sessionId, row.automation_id, {
          operationId: randomUUID(),
          expectedRevision: 1,
          action: 'pause',
        });
      const retired = () => f.db`
      select arm_id,native_task_id,task_snapshot from allrice_native_calendar_retirements
      where arm_id in ${f.db(ended.map((r) => r.arm_id))} order by arm_id`;
      const ids = ended.map((r) => r.native_task_id);
      // This deferred PG error fires after all retirement inserts, at COMMIT.
      await f.db
        .unsafe(`create function reject_rc4_calendar_batch() returns trigger language plpgsql as $$
      begin
        if new.mutation->>'armId'='${ended[1]!.arm_id}' then
          raise exception using errcode='P1920', message='isolated fixture rejected Writer';
        end if;
        return new;
      end $$;
      create constraint trigger reject_rc4_calendar_batch after insert on allrice_native_recurring_journal
        deferrable initially deferred for each row execute function reject_rc4_calendar_batch()`);
      const rejected = await readV2({
        async afterMount(tasks) {
          await expect(tasks.deleteMany(ids.slice(0, 2))).rejects.toMatchObject(
            { code: 'write_rejected' },
          );
          expect(rejected.controller.status()).toMatchObject({
            fault: 'write_rejected',
          });
        },
      });
      try {
        await expect(rejected.controller.tick()).rejects.toMatchObject({
          code: 'write_rejected',
        });
        expect(await retired()).toEqual([]);
        expect(await calendarArms()).toEqual(ended);
      } finally {
        await rejected.controller.stop();
        await f.db.unsafe(
          'drop trigger reject_rc4_calendar_batch on allrice_native_recurring_journal; drop function reject_rc4_calendar_batch()',
        );
      }

      const submissions: (readonly NativeScheduleV2Deletion[])[] = [];
      const readbacks: (readonly NativeScheduleV2Deletion[])[] = [];
      let sql: string[] | undefined;
      const counted = createDedicatedPostgresClient({
        ...f.db.options,
        debug(_connection, query) {
          sql?.push(query);
        },
      });
      const measured: string[][] = [];
      const host = await readV2(
        {
          async beforeDeleteCommit(batch) {
            submissions.push(batch);
          },
          afterDeleteCommit() {
            throw Error('isolated real COMMIT lost its ACK');
          },
          afterExactDelete(batch, result) {
            expect(result).toBe('committed');
            readbacks.push(batch);
          },
          async afterMount(tasks) {
            const protectedId = outsider.control.nativeTaskId!;
            const before = await host.tasks();
            await expect(
              tasks.deleteMany([ids[0]!, protectedId]),
            ).rejects.toMatchObject({ code: 'task_invalid' });
            expect(await host.tasks()).toEqual(before);
            expect(await retired()).toEqual([]);
            expect(submissions).toEqual([]);
            const measure = async <T>(write: () => Promise<T>) => {
              const statements: string[] = [];
              sql = statements;
              try {
                return await write();
              } finally {
                sql = undefined;
                measured.push(statements);
              }
            };
            expect(await measure(() => tasks.deleteMany(ids.slice(0, 1)))).toBe(
              1,
            );
            expect(await measure(() => tasks.deleteInactive())).toEqual({
              deleted: ids.length - 1,
            });
            expect(await tasks.deleteInactive()).toEqual({ deleted: 0 });
            expect((await host.tasks())[protectedId]).toEqual(
              before[protectedId],
            );
          },
        },
        counted,
      );
      try {
        await host.controller.tick();
        expect(host.controller.status()).toMatchObject({ state: 'active' });
        expect(host.deliveries).toEqual([]);
        expect(submissions.map((batch) => batch.length)).toEqual([
          1,
          ids.length - 1,
        ]);
        expect(readbacks).toEqual(submissions);
        expect(measured).toHaveLength(2);
        expect(measured[1]).toHaveLength(measured[0]!.length);
        expect(measured[0]!.length).toBeLessThanOrEqual(30);
        for (const statements of measured)
          expect(
            statements.filter((query) =>
              query.includes(
                'from allrice_native_calendar_retirement_intents i',
              ),
            ),
          ).toHaveLength(2);
        expect(await retired()).toEqual(
          ended.map(({ arm_id, native_task_id, task_snapshot }) => ({
            arm_id,
            native_task_id,
            task_snapshot,
          })),
        );
        const [journal] =
          await f.db`select count(*)::int n from allrice_native_recurring_journal
        where mutation->>'action'='retire_task' and mutation->>'nativeTaskId' in ${f.db(ids)}`;
        expect(journal?.n).toBe(ids.length);
      } finally {
        try {
          await host.controller.stop();
        } finally {
          await counted.end({ timeout: 5 });
        }
      }
    }, 90_000);
  },
);
