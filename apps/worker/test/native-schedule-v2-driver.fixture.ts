import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { createNativeOnceV2SqlStore } from '../../../packages/database/src/native-schedule-once-sql.ts';
import { lockNativeOnceAdmissions } from '../../../packages/database/src/native-schedule-once-product.ts';
import { createNativeRecurringV2SqlStore } from '../../../packages/database/src/native-schedule-recurring-sql.ts';
import { lockNativeRecurringAdmissions } from '../../../packages/database/src/native-schedule-recurring-product.ts';
import {
  lockNativeCalendarAdmissions,
  materializeNativeCalendar,
} from '../../../packages/database/src/native-schedule-calendar-consumers.ts';
import { nativeOnceDigest } from '../../../packages/database/src/native-schedule-once-state.ts';
import type { NativeScheduleV2Deletion } from '../../../packages/database/src/native-schedule-v2-delete-sql.ts';
import {
  createNativeScheduleV2Controller,
  NativeScheduleOnceError,
  type NativeScheduleControlSource,
  type NativeScheduleOnceStore,
  type NativeScheduleWrite,
  type NativeScheduleWriter,
} from '../src/native-schedule-once.ts';
import {
  verifyNativeOnceControlHistory,
  type NativeOnceLoaderTestPorts,
} from '../src/native-schedule-once-loader.ts';
import type { scheduleV2Rehearsal } from './native-schedule-v2-rehearsal.fixture.ts';

export const scheduleFixtureReadiness = {
  enabled: true,
  storageReady: true,
  controlArtifactApproved: true,
  legacyClockExcluded: true,
};
export interface ScheduleV2DriverHooks {
  beforeMount?(): Promise<void>;
  afterMount?(tasks: {
    deleteMany(ids: readonly string[]): Promise<number>;
    deleteInactive(): Promise<{ deleted: number }>;
  }): Promise<void>;
  beforeCommit?(write: NativeScheduleWrite): Promise<void>;
  beforeDelete?(): void;
  beforeDeleteCommit?(
    batch: readonly NativeScheduleV2Deletion[],
  ): Promise<void>;
  afterDeleteCommit?(batch: readonly NativeScheduleV2Deletion[]): void;
  afterExactDelete?(
    batch: readonly NativeScheduleV2Deletion[],
    result: 'committed' | 'absent' | 'unknown',
  ): void;
  selectUpdateVersion?(
    sessionId: string,
    expected: string | null | undefined,
  ): string | null | undefined;
}

export async function openIsolatedScheduleV2({
  rc,
  controlSource,
  controlPorts,
  db,
  hooks = {},
}: {
  rc: Awaited<ReturnType<typeof scheduleV2Rehearsal>>;
  controlSource: NativeScheduleControlSource;
  controlPorts: NativeOnceLoaderTestPorts;
  db: Awaited<ReturnType<typeof createP27CodexWorkerFixture>>['db'];
  hooks?: ScheduleV2DriverHooks;
}) {
  const { codec, domain, schedule, cordis } = rc;
  if (!domain || !schedule || !cordis) throw Error('V2 public Host missing');
  const factoryUrl = new URL(
    '../dsh/native-schedule-host-factory.mjs',
    import.meta.url,
  );
  const { createNativeScheduleV2HostOperations, recurringTiming } =
    await import(factoryUrl.href);
  let hostDrained = false;
  let activeWriter: NativeScheduleWriter | undefined;
  const deliveries: { sessionId: string; messageId: string }[] = [];
  const ctx = new cordis.Context();
  let stop: (() => Promise<void>) | undefined;
  const recurring =
    controlSource.reference.profileId === 'allrice-recurring-control-v1';
  const options = {
    db,
    reference: controlSource.reference,
    ownerId: randomUUID(),
    readiness: () => scheduleFixtureReadiness,
    decodeTask: codec.decodeControlTask,
    async proveClosed(w: NativeScheduleWriter) {
      return hostDrained
        ? {
            kind: 'public_host_backend_drained' as const,
            proofId: randomUUID(),
            partitionId: w.partitionId,
            ownerId: w.ownerId,
            epoch: w.epoch,
            tokenDigest: nativeOnceDigest(w.token),
            evidence: { fixture: 'isolated Schedule Domain and KV closed' },
          }
        : null;
    },
  };
  const recurringSql = recurring
    ? createNativeRecurringV2SqlStore({
        ...options,
        partitionId: 'allrice-recurring-v1',
        lockAdmission: lockNativeRecurringAdmissions,
        calendar: {
          enabled: true,
          lockAdmission: lockNativeCalendarAdmissions,
        },
      })
    : undefined;
  const onceSql = recurring
    ? undefined
    : createNativeOnceV2SqlStore({
        ...options,
        partitionId: 'allrice-once-v1',
        lockAdmission: lockNativeOnceAdmissions,
      });
  const sql = recurringSql ?? onceSql!;
  const calendar = recurringSql?.calendar;
  const store: NativeScheduleOnceStore = {
    ...sql,
    calendar: calendar && {
      ...calendar,
      materialize: (writer) =>
        materializeNativeCalendar(calendar, writer, controlSource.reference),
    },
    async acquireWriter() {
      const grant = await sql.acquireWriter();
      activeWriter = grant?.writer;
      return grant;
    },
    async commitMutation(writer, write) {
      await hooks.beforeCommit?.(write);
      if (recurringSql) {
        if (write.mutation.kind === 'reject_command') return 'rejected';
        if (write.mutation.kind === 'calendar')
          return recurringSql.commitMutation(writer, {
            ...write,
            mutation: write.mutation,
          });
        return recurringSql.commitMutation(writer, {
          ...write,
          mutation: write.mutation,
        });
      }
      if (write.mutation.kind === 'calendar') throw Error('wrong partition');
      return onceSql!.commitMutation(writer, {
        ...write,
        mutation: write.mutation,
      });
    },
    async readExactCommit(writer, write) {
      if (recurringSql) {
        if (write.mutation.kind === 'reject_command') return 'unknown';
        if (write.mutation.kind === 'calendar')
          return recurringSql.readExactCommit(writer, {
            ...write,
            mutation: write.mutation,
          });
        return recurringSql.readExactCommit(writer, {
          ...write,
          mutation: write.mutation,
        });
      }
      if (write.mutation.kind === 'calendar') return 'unknown';
      return onceSql!.readExactCommit(writer, {
        ...write,
        mutation: write.mutation,
      });
    },
  };
  const controller = createNativeScheduleV2Controller(
    {
      enabled: true,
      source: controlSource,
      store,
      async hostFactory({ backend }) {
        const ops = createNativeScheduleV2HostOperations(
          () => ctx.schedule,
          NativeScheduleOnceError,
        );
        const restored = new Set<string>();
        ctx.provide('storage', { backend: { get: () => backend } });
        const facility = new domain.DomainFacility(ctx, {
          backend: 'isolated-pg',
        });
        let taskTable:
          { deleteMany(ids: readonly string[]): Promise<number> } | undefined;
        if (hooks.afterMount) {
          const open = facility.open.bind(facility);
          vi.spyOn(facility, 'open').mockImplementation(async (spec) => {
            const opened = await open(spec);
            taskTable = opened.table('tasks');
            return opened;
          });
        }
        ctx.provide('storageDomain', facility);
        ctx.provide('agents', {
          get() {},
          withoutInitiator(work: () => unknown) {
            return work();
          },
        });
        ctx.provide('sessions', {
          async flush() {
            return true;
          },
        });
        ctx.provide('sessionPersistence', {
          async stat(id: string) {
            return restored.has(id) ? { header: { id } } : undefined;
          },
        });
        ctx.on('schedule/resolve-agent', async (id) => {
          if (!restored.has(id)) throw Error('unknown control Session');
          return {
            id,
            session: { id },
            status: 'idle',
            inbox: { nextStep: [], nextTurn: [] },
            async whenIdle() {},
            followup(message: { id: string }) {
              deliveries.push({ sessionId: id, messageId: message.id });
            },
          } as unknown as NonNullable<ReturnType<typeof ctx.agents.get>>;
        });
        return {
          async boot() {},
          async initializeSession() {
            throw Error('unexpected Session allocation');
          },
          async resumeSession(id) {
            restored.add(id);
          },
          decodeTask: codec.decodeControlTask,
          createOnce: (id, at) => ops.create(id, { kind: 'at', at }),
          createRecurring: (id, rule) =>
            ops.create(id, recurringTiming(rule, NativeScheduleOnceError)),
          updateRecurring: (sessionId, id, expected, rule, version) =>
            ops.update(
              sessionId,
              id,
              expected,
              recurringTiming(rule, NativeScheduleOnceError),
              hooks.selectUpdateVersion
                ? hooks.selectUpdateVersion(sessionId, version)
                : version,
            ),
          catalog: ops.catalog,
          async deleteOnce(id, task) {
            hooks.beforeDelete?.();
            await ops.delete(id, task);
          },
          async mountSchedule() {
            await verifyNativeOnceControlHistory(
              controlSource.reference,
              [...restored].map((id) => ({
                controlSessionId: id,
                sessionState: 'ready',
              })),
              controlPorts,
            );
            await hooks.beforeMount?.();
            const fiber = ctx.plugin(schedule.default, {});
            stop = () => fiber.dispose();
            await fiber.await();
            await ctx.schedule.catalog();
            if (hooks.afterMount) {
              if (!taskTable)
                throw Error('Schedule Domain did not open its tasks table');
              await hooks.afterMount({
                deleteMany: (ids) => taskTable!.deleteMany(ids),
                deleteInactive: () => ctx.schedule.deleteInactive(),
              });
            }
          },
          async close() {
            await stop?.();
            await ctx.fiber.dispose();
            hostDrained = true;
          },
        };
      },
    },
    {
      codec,
      deletion: {
        ...sql,
        async commitDeleteBatch(writer, batch) {
          await hooks.beforeDeleteCommit?.(batch);
          const result = await sql.commitDeleteBatch(writer, batch);
          if (result === 'committed') hooks.afterDeleteCommit?.(batch);
          return result;
        },
        async readExactDeleteBatch(writer, batch) {
          const result = await sql.readExactDeleteBatch(writer, batch);
          hooks.afterExactDelete?.(batch, result);
          return result;
        },
      },
      loadTaskSnapshot: sql.loadTaskSnapshot,
    },
  );
  return {
    controller,
    sql,
    tasks: async () =>
      Object.fromEntries(
        (await ctx.schedule.catalog()).map(
          (entry: { id: string; scheduledAt: string }) => [
            entry.id,
            {
              ...entry,
              record: { id: entry.id, scheduledAt: entry.scheduledAt },
            },
          ],
        ),
      ),
    deliveries,
    writer: () => activeWriter,
  };
}
