import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createP27CodexWorkerFixture } from '../../../scripts/acceptance/runtime/p27-codex-worker-fixture.ts';
import { createChatSession } from '../../../packages/database/src/workspace/service.ts';
import {
  createOnceTask,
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
  type NativeScheduleOnceStore,
  type NativeScheduleWriter,
} from '../src/native-schedule-once.ts';
import {
  createNativeOnceV2SqlStore,
  type NativeOnceSqlOptions,
} from '../../../packages/database/src/native-schedule-once-sql.ts';
import { lockNativeOnceAdmissions } from '../../../packages/database/src/native-schedule-once-product.ts';
import { nativeOnceDigest } from '../../../packages/database/src/native-schedule-once-state.ts';
import {
  claimNextJob,
  failJob,
  heartbeatJob,
  startClaimedJob,
} from '../../../packages/database/src/execution/queue.ts';
import {
  scheduleV2Descriptor,
  scheduleV2Rehearsal,
} from './native-schedule-v2-rehearsal.fixture.ts';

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
    }, 120_000);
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
    const runtime = () => {
      const value = createNativeOnceWorkerRuntime({
        enabled: true,
        workerId: randomUUID(),
        reference: source.reference,
        loadModules: () => source.loadModules(),
        loadHostFactory: () => source.loadHostFactory(),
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
    async function isolatedV2Reader() {
      const { codec, domain, schedule } = await scheduleV2Rehearsal();
      let hostDrained = false;
      let tasks: Record<string, unknown> = {};
      let activeWriter: NativeScheduleWriter | undefined;
      let closeDomain: (() => Promise<void>) | undefined;
      const options: NativeOnceSqlOptions = {
        db: fixture.db,
        partitionId: 'allrice-once-v1',
        reference: source.reference,
        ownerId: randomUUID(),
        readiness: () => activation,
        lockAdmission: lockNativeOnceAdmissions,
        decodeTask: codec.decodeControlTask,
        async proveClosed(w) {
          return hostDrained
            ? {
                kind: 'public_host_backend_drained',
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
      const sql = createNativeOnceV2SqlStore(options);
      const store: NativeScheduleOnceStore = {
        ...sql,
        async acquireWriter() {
          const grant = await sql.acquireWriter();
          activeWriter = grant?.writer;
          return grant;
        },
        async commitMutation() {
          throw Error('read-only V2 rehearsal unexpectedly wrote');
        },
        async readExactCommit() {
          return 'unknown';
        },
      };
      const controller = createNativeScheduleV2Controller(
        {
          enabled: true,
          source,
          store,
          async hostFactory({ backend }) {
            return {
              async boot() {},
              async initializeSession() {
                throw Error('unexpected Session allocation');
              },
              async resumeSession() {},
              decodeTask: codec.decodeControlTask,
              async createOnce() {
                throw Error('unexpected creation');
              },
              async deleteOnce() {
                throw Error('unexpected deletion');
              },
              async catalog() {
                throw Error('read-only rehearsal encountered a command');
              },
              async mountSchedule() {
                if (domain) {
                  const unit = await new domain.DomainFacility(
                    { storage: { backend: { get: () => backend } } },
                    { backend: 'isolated-pg' },
                  ).open(schedule.scheduleDomain);
                  closeDomain = () => unit.close();
                  tasks = Object.fromEntries(unit.table('tasks').entries());
                } else {
                  const unit = await backend.kv!.open(scheduleV2Descriptor);
                  closeDomain = () => unit.close();
                  tasks = (await unit.loadAll()).tables.tasks!;
                }
              },
              async close() {
                await closeDomain?.();
                hostDrained = true;
              },
            };
          },
        },
        { codec, deletion: sql },
      );
      return {
        controller,
        sql,
        tasks: () => tasks,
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
        expect(v2.tasks()[before!.native_task_id]).toMatchObject({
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
          decodeTask: (await scheduleV2Rehearsal()).codec.decodeControlTask,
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
        expect(v2.tasks()[before!.native_task_id]).toMatchObject({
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
  },
);
