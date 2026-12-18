import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { createChatSession } from '../../../packages/database/src/workspace/service.ts';
import {
  createOnceTask,
  cancelOnceTask,
  dispatchNextNativeOnceOccurrence,
  initializeNativeOncePartition,
  listOnceTasks,
} from '../../../packages/database/src/native-schedule-once-product.ts';
import { measureDshNativeArtifact } from '../src/harness/dsh-native-artifact.ts';
import {
  createNativeOnceControlSource,
  verifyNativeOnceControlHistory,
  type NativeOnceLoaderTestPorts,
} from '../src/native-schedule-once-loader.ts';
import { checkNativeReleaseCandidate } from '../src/harness/dsh-native-release-check.ts';
import { createNativeOnceWorkerRuntime } from '../src/native-schedule-once-runtime.ts';
import {
  createNativeScheduleV2Controller,
  NativeScheduleOnceError,
  type NativeScheduleControlSource,
  type NativeScheduleOnceStore,
  type NativeScheduleWrite,
  type NativeScheduleWriter,
} from '../src/native-schedule-once.ts';
import { createNativeOnceV2SqlStore } from '../../../packages/database/src/native-schedule-once-sql.ts';
import { createNativeRecurringV2SqlStore } from '../../../packages/database/src/native-schedule-recurring-sql.ts';
import {
  changeRecurringTask,
  createRecurringTask,
  initializeNativeRecurringPartition,
  lockNativeRecurringAdmissions,
} from '../../../packages/database/src/native-schedule-recurring-product.ts';
import {
  lockNativeCalendarAdmissions,
  materializeNativeCalendar,
} from '../../../packages/database/src/native-schedule-calendar-consumers.ts';
import { lockNativeOnceAdmissions } from '../../../packages/database/src/native-schedule-once-product.ts';
import { nativeOnceDigest } from '../../../packages/database/src/native-schedule-once-state.ts';
import type { NativeOnceTask } from '../../../packages/database/src/native-schedule-once-state.ts';
import {
  claimNextJob,
  failJob,
  heartbeatJob,
  startClaimedJob,
} from '../../../packages/database/src/execution/queue.ts';
import { scheduleV2Rehearsal } from './native-schedule-v2-rehearsal.fixture.ts';

import { readContentPrincipal } from '../../../packages/database/src/content-maintenance.ts';
import { DataAccessError } from '@allrice/database';
import { rehearseScheduleDisclosure } from './native-schedule-v2-disclosure.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

/** Real local public Schedule + production SQL/consumer, no model or tool
 * execution. The explicit registry seam is fixture approval, not Dev approval. */
suite(
  'native once real Host and isolated PostgreSQL',
  { timeout: 120_000 },
  () => {
    let fixture: Awaited<ReturnType<typeof createP27CodexWorkerFixture>>;
    let stateRoot: string;
    let controlPorts: NativeOnceLoaderTestPorts;
    let primary: { artifactId: string; generation: string };
    let source: ReturnType<typeof createNativeOnceControlSource>;
    let rc: Awaited<ReturnType<typeof scheduleV2Rehearsal>>;
    const runtimes: ReturnType<typeof createNativeOnceWorkerRuntime>[] = [];
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '0');
      vi.stubEnv('ALLRICE_NATIVE_ONCE_ENABLED', '1');
      fixture = await createP27CodexWorkerFixture({
        allowCiDatabase: true,
        personalProfile: 'writable',
      });
      stateRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'allrice-once-host-sql-')),
      );
      const root = await realpath(
        fileURLToPath(new URL('../../../', import.meta.url)),
      );
      const measured = await measureDshNativeArtifact(root);
      // MET-221: the partition was born under an earlier release of the same
      // generation; the primary below runs it and the reference stays exact.
      const reference = {
        artifactId: 'sha256:' + 'e'.repeat(64),
        profileId: 'allrice-once-control-v1',
        storageId: 'isolated-real-host-sql',
        stateRoot,
      };
      vi.stubEnv('ALLRICE_NATIVE_ONCE_REFERENCE', JSON.stringify(reference));
      controlPorts = {
        currentArtifact: () => ({
          artifactId: measured.artifactId,
          generation: measured.content.generation,
          root,
          content: measured.content,
        }),
      };
      primary = {
        artifactId: measured.artifactId,
        generation: measured.content.generation,
      };
      source = createNativeOnceControlSource(reference, controlPorts);
      await initializeNativeOncePartition(reference);
      rc = await scheduleV2Rehearsal(true);
    }, 210_000);
    afterAll(async () => {
      try {
        for (const runtime of runtimes) await runtime.stop();
      } finally {
        try {
          await fixture?.close();
        } finally {
          if (stateRoot) await rm(stateRoot, { recursive: true, force: true });
          vi.unstubAllEnvs();
        }
      }
    }, 30_000);
    const runtime = (controlSource = source) => {
      const value = createNativeOnceWorkerRuntime({
        enabled: true,
        workerId: randomUUID(),
        reference: controlSource.reference,
        loadModules: () => controlSource.loadModules(),
        loadHostFactory: () => controlSource.loadHostFactory(),
      });
      runtimes.push(value);
      return value;
    };
    const activation = {
      enabled: true,
      storageReady: true,
      controlArtifactApproved: true,
      legacyClockExcluded: true,
    };
    async function isolatedV2Reader(
      hooks: {
        beforeMount?(): Promise<void>;
        beforeCommit?(write: NativeScheduleWrite): Promise<void>;
        beforeDelete?(): void;
        beforeDeleteCommit?(): Promise<void>;
      } = {},
      controlSource: NativeScheduleControlSource = source,
    ) {
      const { codec, domain, schedule, cordis } = rc;
      if (!domain || !schedule || !cordis)
        throw Error('V2 public Host missing');
      const factoryUrl = new URL(
        '../dsh/native-schedule-host-factory.mjs',
        import.meta.url,
      );
      const { createNativeScheduleV2HostOperations } = await import(
        factoryUrl.href
      );
      let hostDrained = false;
      let activeWriter: NativeScheduleWriter | undefined;
      const deliveries: { sessionId: string; messageId: string }[] = [];
      const ctx = new cordis.Context();
      let stop: (() => Promise<void>) | undefined;
      const recurring =
        controlSource.reference.profileId === 'allrice-recurring-control-v1';
      const options = {
        db: fixture.db,
        reference: controlSource.reference,
        ownerId: randomUUID(),
        readiness: () => activation,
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
            materializeNativeCalendar(
              calendar,
              writer,
              controlSource.reference,
            ),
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
          if (write.mutation.kind === 'calendar')
            throw Error('wrong partition');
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
            ctx.provide(
              'storageDomain',
              new domain.DomainFacility(ctx, { backend: 'isolated-pg' }),
            );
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
            ctx.on('schedule/resolve-agent', (id: string) => {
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
              };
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
              await hooks.beforeDeleteCommit?.();
              return sql.commitDeleteBatch(writer, batch);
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
    it('MET-309 04/05/06 retains a real V1 delivery, queued and running credentials across V2 cold open', async ({
      onTestFinished,
    }) => {
      const chat = await createChatSession(fixture.context, {
        workspaceId: fixture.workspaceId,
        employeeAssignmentId: fixture.assignmentId,
        title: 'Real native timer, no model',
      });
      const input = {
        clientRequestId: randomUUID(),
        name: '真实计时器',
        prompt: '回复唯一校验词 NATIVE-ONCE-SQL。',
        runAt: new Date(Date.now() + 25_000).toISOString(),
        timezone: 'Asia/Shanghai',
      };
      const created = await createOnceTask(fixture.context, chat.id, input);
      const first = runtime();
      await first.tick();
      const [before] =
        await fixture.db`select control_session_id,native_task_id,snapshot from allrice_native_once_controls where automation_id=${created.id}`;
      expect(before?.native_task_id, JSON.stringify(first.status())).toEqual(
        expect.any(String),
      );
      expect(before?.snapshot.control.sessionState).toBe('ready');
      expect(
        await fixture.db`select run_id from allrice_automation_runs where automation_id=${created.id}`,
      ).toHaveLength(0);
      await first.stop();
      const [closed] =
        await fixture.db`select epoch,closed,close_proof from allrice_native_once_partitions`;
      expect(closed?.closed).toBe(true);
      expect(closed?.close_proof).not.toBeNull();
      const second = runtime();
      onTestFinished(() => second.stop());
      await second.tick();
      const [resumed] =
        await fixture.db`select control_session_id,native_task_id from allrice_native_once_controls where automation_id=${created.id}`;
      expect(resumed).toMatchObject({
        control_session_id: before!.control_session_id,
        native_task_id: before!.native_task_id,
      });
      const deadline = Date.parse(input.runAt) + 12_000;
      let result = (
        await listOnceTasks(fixture.context, chat.id, {
          clientRequestId: input.clientRequestId,
        })
      ).tasks[0]!;
      while (!result.runId && Date.now() < deadline) {
        await second.tick();
        await new Promise((resolve) => setTimeout(resolve, 200));
        result = (
          await listOnceTasks(fixture.context, chat.id, {
            clientRequestId: input.clientRequestId,
          })
        ).tasks[0]!;
      }
      expect(
        result.status,
        JSON.stringify({ result, runtime: second.status() }),
      ).toBe('queued');
      expect(result.runId).toEqual(expect.any(String));
      const rows =
        await fixture.db`select o.outbox_state,o.business_binding,er.user_message_id,j.id job_id,j.status,m.content->>'text' text
      from allrice_native_once_occurrences o join allrice_automation_runs ar on ar.native_once_occurrence_id=o.occurrence_id
      join allrice_employee_runs er on er.run_id=ar.run_id join allrice_jobs j on j.run_id=er.run_id
      join allrice_messages m on m.id=er.user_message_id where o.automation_id=${created.id}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outbox_state: 'enqueued',
        status: 'queued',
        text: expect.stringContaining(input.prompt),
      });
      expect(rows[0]!.text).toContain('这项一次性任务已经到期');
      expect(rows[0]!.business_binding.runId).toBe(result.runId);
      await second.tick();
      await second.tick();
      expect(
        (await createOnceTask(fixture.context, chat.id, input)).runId,
      ).toBe(result.runId);
      expect(
        await fixture.db`select id from allrice_jobs where run_id=${result.runId}`,
      ).toHaveLength(1);
      expect(second.status().controller?.stats.adapterCalls).toBe(0);
      const executionWorker = randomUUID();
      const queued = await claimNextJob(executionWorker, 30_000);
      expect(queued?.id).toBe(rows[0]!.job_id);
      const running = await startClaimedJob(
        executionWorker,
        queued!.id,
        queued!.lease!.token,
      );
      expect(running).toBeTruthy();
      await second.stop();
      const [final] =
        await fixture.db`select epoch,closed,close_proof from allrice_native_once_partitions`;
      expect(Number(final!.epoch)).toBe(Number(closed!.epoch) + 1);
      expect(final!.closed).toBe(true);
      expect(final!.close_proof).not.toEqual(closed!.close_proof);
      const v2 = await isolatedV2Reader();
      try {
        await v2.controller.tick();
        expect(v2.writer()?.epoch).toBe(Number(final!.epoch) + 1);
        expect((await v2.tasks())[before!.native_task_id]).toMatchObject({
          status: 'ended',
          target: { kind: 'session', sessionId: before!.control_session_id },
          lastDelivery: {
            scheduledAt: input.runAt,
            targetSessionId: before!.control_session_id,
          },
        });
        expect(
          await heartbeatJob(
            executionWorker,
            queued!.id,
            queued!.lease!.token,
            30_000,
          ),
        ).toMatchObject({ active: true });
        const unchanged = await fixture.db`select ar.run_id,j.id
          from allrice_automation_runs ar join allrice_jobs j on j.run_id=ar.run_id
          where ar.automation_id=${created.id}`;
        expect(unchanged).toEqual([{ run_id: result.runId, id: queued!.id }]);
        await v2.controller.tick();
        expect(await claimNextJob(randomUUID(), 30_000)).toBeNull();
      } finally {
        await v2.controller.stop();
        await failJob({
          workerId: executionWorker,
          jobId: queued!.id,
          leaseToken: queued!.lease!.token,
          code: 'FIXTURE_DONE',
          message: 'Isolated V2 rehearsal',
          retryable: false,
        });
      }
    });
    it('records a real rejected creation and complete catalog absence, then cold restores without creating a replacement', async () => {
      const chat = await createChatSession(fixture.context, {
        workspaceId: fixture.workspaceId,
        employeeAssignmentId: fixture.assignmentId,
        title: 'Expired native creation proof',
      });
      const created = await createOnceTask(fixture.context, chat.id, {
        clientRequestId: randomUUID(),
        name: 'No task duplicate',
        prompt: 'No model must run.',
        runAt: new Date(Date.now() + 6000).toISOString(),
        timezone: 'UTC',
      });
      await new Promise((resolve) => setTimeout(resolve, 6500));
      const first = runtime();
      await first.tick();
      const [control] =
        await fixture.db`select control_id,control_session_id,native_task_id,snapshot from allrice_native_once_controls where automation_id=${created.id}`;
      expect(control!.native_task_id).toBeNull();
      expect(
        control!.snapshot.control.command.status,
        JSON.stringify(first.status()),
      ).toBe('blocked');
      const journal =
        await fixture.db`select mutation from allrice_native_once_journal where control_id=${control!.control_id} and mutation->>'kind'='reject_command'`;
      expect(journal).toHaveLength(1);
      expect(journal[0]!.mutation).toMatchObject({
        reason: 'target_not_future',
        absence: {
          controlSessionId: control!.control_session_id,
          taskCount: 0,
          catalogDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          observedAt: expect.any(String),
        },
      });
      await first.stop();
      const second = runtime();
      await second.tick();
      await second.tick();
      expect(
        await fixture.db`select id from allrice_automation_runs where automation_id=${created.id}`,
      ).toHaveLength(0);
      expect(
        await fixture.db`select control_id from allrice_native_once_controls where automation_id=${created.id}`,
      ).toHaveLength(1);
      expect(second.status().controller?.stats.adapterCalls).toBe(0);
      await second.stop();
    });
    it('MET-309 01/09 cold opens an unrun V1 task after a Writer process is killed', async ({
      signal,
    }) => {
      const session = await createChatSession(fixture.context, {
        workspaceId: fixture.workspaceId,
        employeeAssignmentId: fixture.assignmentId,
        title: 'Isolated crash recovery',
      });
      const runAt = new Date(Date.now() + 1_800_000).toISOString();
      const created = await createOnceTask(fixture.context, session.id, {
        clientRequestId: randomUUID(),
        name: 'Crash fixture',
        prompt: 'Synthetic business plan.',
        runAt,
        timezone: 'UTC',
      });
      const v1 = runtime();
      await v1.tick();
      const [before] =
        await fixture.db`select native_task_id, control_session_id, snapshot, snapshot_version
        from allrice_native_once_controls where automation_id=${created.id}`;
      expect(before?.native_task_id).toBeTruthy();
      await v1.stop();

      // The child takes the real PG lease and has no close handler. Its kernel
      // exit is observed before a separate recovery port supplies close proof.
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { createNativeOnceSqlStore, getDatabase } from '@allrice/database';
        const store = createNativeOnceSqlStore({
          db: getDatabase(), partitionId: 'allrice-once-v1', ownerId: process.env.MET309_OWNER,
          reference: JSON.parse(process.env.MET309_REFERENCE),
          readiness: () => JSON.parse(process.env.MET309_ACTIVATION),
          decodeTask: structuredClone, lockAdmission: async () => new Map(),
          proveClosed: async () => null,
        });
        const grant = await store.acquireWriter();
        if (!grant) process.exit(2);
        process.send(grant.writer);
        setInterval(() => {}, 1000);
      `,
        ],
        {
          cwd: fileURLToPath(new URL('../', import.meta.url)),
          env: {
            ...process.env,
            MET309_OWNER: randomUUID(),
            MET309_REFERENCE: JSON.stringify(source.reference),
            MET309_ACTIVATION: JSON.stringify(activation),
          },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      const exited = once(child, 'close');
      let writer: NativeScheduleWriter;
      try {
        const [message] = await Promise.race([
          once(child, 'message', { signal }),
          exited.then(() => {
            throw Error('fixture Writer exited before acquiring');
          }),
        ]);
        writer = message as NativeScheduleWriter;
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        expect(await exited).toEqual([null, 'SIGKILL']);
      }
      const v2 = await isolatedV2Reader();
      try {
        await fixture.db`update allrice_native_once_partitions set expires_at=clock_timestamp()-interval '1 second'
          where partition_id=${writer.partitionId} and owner_id=${writer.ownerId} and epoch=${writer.epoch}`;
        expect(await v2.sql.acquireWriter()).toBeNull();
        expect(v2.sql.takeoverRefusal()?.code).toBe(
          'held_expired_without_close_proof',
        );
        const rescue = createNativeOnceV2SqlStore({
          db: fixture.db,
          partitionId: writer.partitionId,
          ownerId: randomUUID(),
          reference: source.reference,
          readiness: () => activation,
          decodeTask: rc.codec.decodeControlTask,
          lockAdmission: lockNativeOnceAdmissions,
          async proveClosed(w) {
            return {
              kind: 'verified_process_exit',
              proofId: randomUUID(),
              partitionId: w.partitionId,
              ownerId: w.ownerId,
              epoch: w.epoch,
              tokenDigest: nativeOnceDigest(w.token),
              evidence: { fixture: 'isolated child reaped', signal: 'SIGKILL' },
            };
          },
        });
        await rescue.releaseClosedWriter(writer);
        await v2.controller.tick();
        expect(v2.writer()?.epoch).toBe(writer.epoch + 1);
        expect(await v2.sql.assertWriter(writer)).toBe(false);
        const [after] =
          await fixture.db`select native_task_id, control_session_id, snapshot, snapshot_version
          from allrice_native_once_controls where automation_id=${created.id}`;
        expect(after).toEqual(before);
        expect((await v2.tasks())[before!.native_task_id]).toMatchObject({
          record: { id: before!.native_task_id, scheduledAt: runAt },
          target: { kind: 'session', sessionId: before!.control_session_id },
          status: 'active',
        });
        await expect(fixture.db`update allrice_native_once_partitions set epoch=${writer.epoch}
          where partition_id=${writer.partitionId}`).rejects.toMatchObject({
          code: '23514',
        });
      } finally {
        await v2.controller.stop();
      }
    });
    it('MET-309 10 denies the actual serialized schedule response when target access vanishes at publication', async () => {
      const sourceWorkspace = randomUUID();
      const sourceMembership = randomUUID();
      const membership = fixture.context.memberships[0]!;
      const marker = 'TARGET-SCHEDULE-' + randomUUID();
      await fixture.db.begin(async (tx) => {
        await tx`insert into allrice_workspaces (id,organization_id,slug,name)
          values(${sourceWorkspace},${fixture.organizationId},'schedule-source','Schedule source')`;
        await tx`insert into allrice_memberships (id,organization_id,workspace_id,user_id,role)
          values(${sourceMembership},${fixture.organizationId},${sourceWorkspace},${fixture.ownerId},'admin')`;
      });
      try {
        await rehearseScheduleDisclosure({
          source: { ...fixture.context, workspaceId: sourceWorkspace },
          targetWorkspace: fixture.workspaceId,
          targetEmployee: fixture.assignmentId,
          marker,
          async assertWorkspace(workspaceId) {
            if (
              !(await readContentPrincipal(
                { ...fixture.context, workspaceId },
                fixture.db,
              ))
            )
              throw new DataAccessError('authorization_denied');
          },
          async revokeTarget() {
            await fixture.db`update allrice_memberships set active=false where id=${membership.id}`;
          },
        });
      } finally {
        await fixture.db`update allrice_memberships set active=true where id=${membership.id}`;
      }
    });
    it('the pre-stop release check reads every control history through the current primary and refuses a missing one', async () => {
      const check = () =>
        checkNativeReleaseCandidate(primary, {
          sql: fixture.db,
          verifyControlHistory: (ref, controls) =>
            verifyNativeOnceControlHistory(ref, controls, controlPorts),
        });
      const [ready] =
        await fixture.db`select count(*)::int n from allrice_native_once_controls where snapshot->'control'->>'sessionState'='ready'`;
      expect(ready!.n).toBeGreaterThanOrEqual(1);
      expect((await check()).contexts.controlSessionsVerified).toBe(ready!.n);
      const sessions = join(stateRoot, 'sessions');
      await rename(sessions, sessions + '.moved');
      try {
        await expect(check()).rejects.toThrow(
          'DSH_NATIVE_CONTROL_HISTORY_UNREADABLE allrice-once-v1',
        );
      } finally {
        await rename(sessions + '.moved', sessions);
      }
    });
    it('MET-309 RC driver preserves a cold pause, a late receipt and a queued job across Writer exit', async () => {
      const trigger = Date.now() + 12_000;
      const seed = async (label: string, delay: number) => {
        const session = await createChatSession(fixture.context, {
          workspaceId: fixture.workspaceId,
          employeeAssignmentId: fixture.assignmentId,
          title: label,
        });
        const task = await createOnceTask(fixture.context, session.id, {
          clientRequestId: randomUUID(),
          name: label,
          prompt: 'Synthetic fixture',
          runAt: new Date(trigger + delay).toISOString(),
          timezone: 'UTC',
        });
        return { sessionId: session.id, id: task.id };
      };
      const cold = await seed('Cold pause', 0);
      const queued = await seed('Queued replay', 0);
      const late = await seed('Receipt in flight', 1000);
      const v1 = runtime();
      try {
        await v1.tick();
      } finally {
        await v1.stop();
      }
      const controls = await fixture.db<
        {
          automation_id: string;
          native_task_id: string;
          control_session_id: string;
        }[]
      >`
        select automation_id,native_task_id,control_session_id from allrice_native_once_controls
        where automation_id in ${fixture.db([cold.id, queued.id, late.id])}`;
      const map = (id: string) => controls.find((c) => c.automation_id === id)!;
      expect(controls.every((c) => c.native_task_id)).toBe(true);
      let inflight = false;
      let release!: () => void;
      const flush = new Promise<void>((resolve) => {
        release = resolve;
      });
      const host = await isolatedV2Reader({
        async beforeMount() {
          // This commits after the Writer's initial control read and before
          // native Schedule opens, without relying on scheduler timing.
          await cancelOnceTask(fixture.context, cold.sessionId, cold.id);
        },
        async beforeCommit({ mutation }) {
          if (
            mutation.kind !== 'put_task' ||
            mutation.task.record.id !== map(late.id).native_task_id
          )
            return;
          await cancelOnceTask(fixture.context, late.sessionId, late.id);
          inflight = true;
          await flush;
        },
        beforeDelete: release,
      });
      const occurrences = async () => fixture.db<
        {
          automation_id: string;
          outbox_state: string;
          business_binding: unknown;
          payload: { receipt: { messageId: string } };
        }[]
      >`
        select automation_id,outbox_state,business_binding,payload from allrice_native_once_occurrences
        where automation_id in ${fixture.db([cold.id, queued.id, late.id])} order by automation_id`;
      try {
        await host.controller.tick();
        expect((await host.tasks())[map(cold.id).native_task_id]).toMatchObject(
          { status: 'paused' },
        );
        await vi.waitFor(() => expect(inflight).toBe(true), {
          timeout: 22_000,
          interval: 50,
        });
        // The write has captured the old binding and is waiting to commit.
        // Entering the real V2 delete proves refresh has loaded the new command.
        await host.controller.tick();
        expect(host.controller.status()).toMatchObject({ state: 'active' });
        const deleted = await fixture.db`
          select snapshot->'control' as control from allrice_native_once_controls
          where automation_id in ${fixture.db([cold.id, late.id])}`;
        expect(deleted).toHaveLength(2);
        for (const { control } of deleted)
          expect(control).toMatchObject({
            taskDeleted: true,
            command: { kind: 'delete', status: 'confirmed' },
          });
        expect(host.deliveries.map((e) => e.sessionId).sort()).toEqual(
          [
            map(queued.id).control_session_id,
            map(late.id).control_session_id,
          ].sort(),
        );
        const nativeRows = await occurrences();
        expect(nativeRows).toHaveLength(2);
        expect(
          nativeRows.find((r) => r.automation_id === late.id),
        ).toMatchObject({
          outbox_state: 'blocked',
          business_binding: null,
          payload: {
            receipt: {
              messageId: host.deliveries.find(
                (e) => e.sessionId === map(late.id).control_session_id,
              )?.messageId,
            },
          },
        });
        expect(await dispatchNextNativeOnceOccurrence(randomUUID())).toBe(true);
        expect(await dispatchNextNativeOnceOccurrence(randomUUID())).toBe(
          false,
        );
      } finally {
        release();
        await host.controller.stop();
      }
      const before = await occurrences();
      const [job] =
        await fixture.db`select j.id,j.status from allrice_automation_runs ar
        join allrice_jobs j on j.run_id=ar.run_id where ar.automation_id=${queued.id}`;
      expect(job?.status).toBe('queued');
      const reopened = await isolatedV2Reader();
      try {
        await reopened.controller.tick();
        expect(reopened.writer()?.epoch).toBe(host.writer()!.epoch + 1);
        expect(
          (await reopened.tasks())[map(queued.id).native_task_id],
        ).toMatchObject({ status: 'ended' });
        expect(await dispatchNextNativeOnceOccurrence(randomUUID())).toBe(
          false,
        );
        expect(reopened.deliveries).toEqual([]);
        expect(await occurrences()).toEqual(before);
        expect(
          await fixture.db`select j.id,j.status from allrice_automation_runs ar
          join allrice_jobs j on j.run_id=ar.run_id where ar.automation_id=${queued.id}`,
        ).toEqual([job]);
      } finally {
        await reopened.controller.stop();
      }
    }, 60_000);

    it('MET-309 03 audits the first RC receipt after calendar closure and rotates a live successor in one tick', async () => {
      vi.stubEnv('ALLRICE_NATIVE_RECURRING_ENABLED', '1');
      vi.stubEnv('ALLRICE_NATIVE_CALENDAR_ENABLED', '1');
      const calendarRoot = join(stateRoot, 'calendar');
      await mkdir(calendarRoot);
      const reference = {
        ...source.reference,
        profileId: 'allrice-recurring-control-v1' as const,
        storageId: 'isolated-real-calendar-host-sql',
        stateRoot: calendarRoot,
      };
      vi.stubEnv(
        'ALLRICE_NATIVE_RECURRING_REFERENCE',
        JSON.stringify(reference),
      );
      const calendarSource = createNativeOnceControlSource(
        reference,
        controlPorts,
      );
      await initializeNativeRecurringPartition(reference);
      const session = await createChatSession(fixture.context, {
        workspaceId: fixture.workspaceId,
        employeeAssignmentId: fixture.assignmentId,
        title: 'Calendar closure during first delivery',
      });
      const at = new Date(Math.floor((Date.now() + 20_000) / 1000) * 1000);
      const calendar = await createRecurringTask(fixture.context, session.id, {
        clientRequestId: randomUUID(),
        name: 'First receipt calendar fixture',
        prompt: 'Synthetic fixture',
        rule: {
          kind: 'monthly',
          monthDay: at.getUTCDate(),
          time: at.toISOString().slice(11, 19),
          timezone: 'UTC',
        },
      });
      const v1 = runtime(calendarSource);
      try {
        await v1.tick();
      } finally {
        await v1.stop();
      }
      const [binding] = await fixture.db<
        {
          period_id: string;
          arm_id: string;
          native_task_id: string;
          business_scheduled_for: Date;
          business_decision_id: string | null;
          task_snapshot: NativeOnceTask;
        }[]
      >`select p.period_id,p.business_scheduled_for,p.business_decision_id,
        a.arm_id,a.native_task_id,a.task_snapshot
        from allrice_native_calendar_periods p join allrice_native_calendar_arms a on a.arm_id=p.current_arm_id
        where p.automation_id=${calendar.id}`;
      expect(binding).toMatchObject({
        business_scheduled_for: at,
        business_decision_id: null,
        task_snapshot: {
          status: 'active',
          record: { scheduledAt: at.toISOString() },
        },
      });
      expect(binding!.task_snapshot.lastDelivery).toBeUndefined();
      const original = binding!.task_snapshot;
      const occurrences = () => fixture.db`
        select occurrence_id from allrice_native_recurring_occurrences where calendar_period_id=${binding!.period_id}`;
      let release!: () => void;
      const receiptGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let receiptWrite: NativeScheduleWrite | undefined;
      let finalTask: NativeOnceTask | undefined;
      const host = await isolatedV2Reader(
        {
          async beforeCommit(write) {
            const { mutation } = write;
            if (mutation.kind !== 'calendar' || mutation.action !== 'put_task')
              return;
            const { lastDelivery } = rc.codec.decodeControlTask(mutation.task);
            if (!lastDelivery) return;
            expect(mutation.armId).toBe(binding!.arm_id);
            expect(host.deliveries).toEqual([
              {
                sessionId: original.sessionId,
                messageId: lastDelivery.messageId,
              },
            ]);
            expect(await occurrences()).toHaveLength(0);
            await changeRecurringTask(
              fixture.context,
              session.id,
              calendar.id,
              {
                operationId: randomUUID(),
                expectedRevision: 1,
                action: 'pause',
              },
            );
            const [closed] =
              await fixture.db`select business_decision_id from allrice_native_calendar_periods where period_id=${binding!.period_id}`;
            expect(closed?.business_decision_id).toBeTruthy();
            receiptWrite = write;
            await receiptGate;
          },
          beforeDelete: release,
          async beforeDeleteCommit() {
            const cold = await host.sql.loadTaskSnapshot(host.writer()!);
            expect(cold.pausedIds).toContain(binding!.native_task_id);
            const coldTask = rc.codec.decodeControlTask(
              cold.records[binding!.native_task_id],
            );
            finalTask = coldTask;
            expect(rc.codec.project(coldTask, true, true)).toMatchObject({
              record: original.record,
              target: { kind: 'session', sessionId: original.sessionId },
              status: 'ended',
              lastDelivery: { messageId: host.deliveries[0]!.messageId },
            });
          },
        },
        calendarSource,
      );
      try {
        await host.controller.tick();
        expect((await host.tasks())[binding!.native_task_id]).toMatchObject({
          status: 'active',
        });
        await vi.waitFor(() => expect(receiptWrite).toBeDefined(), {
          timeout: 30_000,
          interval: 100,
        });
        // The calendar reader refreshes the closed arm while the original
        // putRecord is held. The native edit then waits behind that receipt.
        await host.controller.tick();
        expect(host.controller.status()).toMatchObject({ state: 'active' });
        expect(finalTask).toBeDefined();
        const [audit] =
          await fixture.db`select journal->'unprojectedReceipt' as unprojected,
          journal->'receiptLinks' as occurrences from allrice_native_recurring_journal
          where write_id=${receiptWrite!.writeId}`;
        expect(audit).toMatchObject({
          unprojected: {
            reason: 'paused_or_deleted',
            receipt: {
              scheduledAt: at.toISOString(),
              messageId: host.deliveries[0]!.messageId,
            },
          },
          occurrences: [],
        });
        expect(await occurrences()).toHaveLength(0);
      } finally {
        release();
        await host.controller.stop();
      }
      const next = await isolatedV2Reader({}, calendarSource);
      try {
        await next.controller.tick();
        expect(next.controller.status()).toMatchObject({ state: 'active' });
        expect(next.writer()?.epoch).toBe(host.writer()!.epoch + 1);
        expect((await next.tasks())[binding!.native_task_id]).toBeUndefined();
        expect(next.deliveries).toEqual([]);
        expect(await occurrences()).toHaveLength(0);
        expect(
          await fixture.db`select r.arm_id,r.native_task_id,r.task_snapshot
          from allrice_native_calendar_retirements r join allrice_native_calendar_retirement_intents i using (retirement_id)
          where i.arm_id=${binding!.arm_id}`,
        ).toEqual([
          {
            arm_id: binding!.arm_id,
            native_task_id: binding!.native_task_id,
            task_snapshot: finalTask,
          },
        ]);

        await changeRecurringTask(fixture.context, session.id, calendar.id, {
          operationId: randomUUID(),
          expectedRevision: 2,
          action: 'resume',
        });
        await next.controller.tick();
        // Let the operation settle from the proven native creation before
        // editing the active monthly task again.
        await next.controller.tick();
        const openArm = async () => {
          const rows = await fixture.db<
            {
              arm_id: string;
              native_task_id: string;
              task_snapshot: NativeOnceTask;
            }[]
          >`select a.arm_id,a.native_task_id,a.task_snapshot
            from allrice_native_calendar_periods p join allrice_native_calendar_arms a on a.arm_id=p.current_arm_id
            where p.automation_id=${calendar.id} and p.business_decision_id is null`;
          expect(rows).toHaveLength(1);
          return rows[0]!;
        };
        const prior = await openArm();
        expect(prior.task_snapshot).toMatchObject({
          sessionId: original.sessionId,
          status: 'active',
        });
        const updatedAt = new Date(
          Math.floor((Date.now() + 3_600_000) / 1000) * 1000,
        );
        await changeRecurringTask(fixture.context, session.id, calendar.id, {
          operationId: randomUUID(),
          expectedRevision: 3,
          action: 'update',
          name: 'Updated monthly binding',
          prompt: 'Synthetic fixture',
          rule: {
            kind: 'monthly',
            monthDay: updatedAt.getUTCDate(),
            time: updatedAt.toISOString().slice(11, 19),
            timezone: 'UTC',
          },
        });
        // This tick sees both the closed incumbent with its retirement intent
        // and the successor it materializes. Both share the existing Session.
        await next.controller.tick();
        expect(next.controller.status()).toMatchObject({ state: 'active' });
        const successor = await openArm();
        expect(successor.arm_id).not.toBe(prior.arm_id);
        expect(successor.native_task_id).not.toBe(prior.native_task_id);
        expect(successor.task_snapshot).toMatchObject({
          sessionId: original.sessionId,
          status: 'active',
          record: { scheduledAt: updatedAt.toISOString() },
        });
        expect(Object.keys(await next.tasks())).toEqual([
          successor.native_task_id,
        ]);
        expect(
          await fixture.db`select native_task_id from allrice_native_calendar_retirements where arm_id=${prior.arm_id}`,
        ).toEqual([{ native_task_id: prior.native_task_id }]);
        expect(
          await fixture.db`select write_id from allrice_native_recurring_journal where mutation->>'armId'=${successor.arm_id} and mutation->>'action'='put_task'`,
        ).toHaveLength(1);
        expect(next.deliveries).toEqual([]);
      } finally {
        await next.controller.stop();
      }
    }, 90_000);
  },
);
