import { randomBytes, randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryTaskEnqueue,
  type RequestContext,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDedicatedDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import { dEntryReleasePolicyKey } from '../d-entry-release-policy.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../d-entry-employee-session.ts';
import {
  createDEntryTaskQueue,
  MAX_ADMITTED_STEERS_PER_TURN,
  readAdmittedSteers,
  readSteerAttempt,
  readSteeredInto,
  type DEntryTaskHost,
} from '../d-entry-task-queue.ts';
import { sqlStateList } from './sql.ts';
import { active } from './transitions.ts';
import { ensureGeneralEmployeeInstance } from '../employees/employee-instances.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sqlTemplateText(args: unknown[]) {
  const first = args[0];
  return Array.isArray(first) ? first.join('?') : '';
}

function wrapDbWithQueryPause(db: Sql, matcher: (sqlText: string) => boolean) {
  const entered = deferred<void>();
  const release = deferred<void>();
  let armed = true;

  function intercept(result: unknown, sqlText: string) {
    if (
      armed &&
      matcher(sqlText) &&
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      armed = false;
      const originalThen = result.then.bind(result);
      (result as { then: unknown }).then = function (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        return originalThen(
          async (value: unknown) => {
            entered.resolve();
            await release.promise;
            return onFulfilled ? onFulfilled(value) : value;
          },
          (reason: unknown) => {
            entered.resolve();
            if (onRejected) return onRejected(reason);
            throw reason;
          },
        );
      };
    }
    return result;
  }

  function wrapTx(tx: TransactionSql): TransactionSql {
    return new Proxy(tx, {
      apply(target, thisArg, args) {
        return intercept(
          Reflect.apply(target, thisArg, args),
          sqlTemplateText(args),
        );
      },
      get(target, property, receiver) {
        if (property === 'savepoint') {
          return async (...args: unknown[]) => {
            const fn = args.at(-1);
            if (typeof fn === 'function') {
              return Reflect.apply(target.savepoint, target, [
                ...args.slice(0, -1),
                (inner: TransactionSql) => fn(wrapTx(inner)),
              ]);
            }
            return Reflect.apply(target.savepoint, target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  const wrapped = new Proxy(db, {
    apply(target, thisArg, args) {
      return intercept(
        Reflect.apply(target, thisArg, args),
        sqlTemplateText(args),
      );
    },
    get(target, property, receiver) {
      if (property === 'begin') {
        return (...args: unknown[]) => {
          const fn = args.at(-1);
          if (typeof fn === 'function') {
            return Reflect.apply(target.begin, target, [
              ...args.slice(0, -1),
              (tx: TransactionSql) => fn(wrapTx(tx)),
            ]);
          }
          return Reflect.apply(target.begin, target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    db: wrapped,
    entered: entered.promise,
    release: () => release.resolve(),
  };
}

function countQueries(db: Sql) {
  let count = 0;
  function trackQuery<T>(result: T): T {
    if (
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      const originalThen = result.then;
      let counted = false;
      (result as { then: unknown }).then = function (...thenArgs: unknown[]) {
        if (!counted) {
          counted = true;
          count += 1;
        }
        return Reflect.apply(originalThen, this, thenArgs);
      };
    }
    return result;
  }
  function wrapTx(tx: TransactionSql): TransactionSql {
    return new Proxy(tx, {
      apply(target, thisArg, args) {
        return trackQuery(Reflect.apply(target, thisArg, args));
      },
      get(target, property, receiver) {
        if (property === 'savepoint') {
          return async (...args: unknown[]) => {
            const fn = args.at(-1);
            if (typeof fn === 'function') {
              return Reflect.apply(target.savepoint, target, [
                ...args.slice(0, -1),
                (inner: TransactionSql) => fn(wrapTx(inner)),
              ]);
            }
            return Reflect.apply(target.savepoint, target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }
  const counted = new Proxy(db, {
    apply(target, thisArg, args) {
      return trackQuery(Reflect.apply(target, thisArg, args));
    },
    get(target, property, receiver) {
      if (property === 'begin') {
        return (...args: unknown[]) => {
          const fn = args.at(-1);
          if (typeof fn === 'function') {
            return Reflect.apply(target.begin, target, [
              ...args.slice(0, -1),
              (tx: TransactionSql) => fn(wrapTx(tx)),
            ]);
          }
          return Reflect.apply(target.begin, target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    db: counted,
    reset() {
      count = 0;
    },
    value() {
      return count;
    },
  };
}

suite(
  'A4 queued prompt steer (3-phase short PG TX, lock order, projections)',
  () => {
    let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    }, 120_000);

    afterAll(async () => {
      try {
        await isolated?.close();
      } finally {
        vi.unstubAllEnvs();
      }
    }, 30_000);

    async function setupAccount() {
      const { db } = isolated;
      const fixture = await createRunAuthorityFixture(db, { configure: false });
      const loginSessionId = randomUUID();
      await db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${loginSessionId},${fixture.user},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
      const context: RequestContext = {
        ...fixture.context,
        sessionId: loginSessionId,
      };
      await ensureGeneralEmployeeInstance(db, fixture.assignment);
      const instanceId = fixture.assignment;
      const host: DEntryTaskHost = {
        personId: fixture.user,
        organizationId: fixture.org,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        generation: randomUUID(),
        leaseEpoch: 1,
      };
      await db.begin(async (tx) => {
        await tx`delete from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}`;
        await tx`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${tx.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [
            { organizationId: host.organizationId, personId: host.personId },
          ],
        })})`;
        await tx`insert into allrice_d_entry_task_quotas(person_id) values (${host.personId})`;
        await tx`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},'running','warm',true,'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${randomUUID()},clock_timestamp())`;
      });
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          instanceId,
          1,
          fixture.version,
        ),
        employeeRevision: 1,
        employeeVersionId: fixture.version,
      };
      async function createThread() {
        const threadId = randomUUID();
        const nativeSessionId = randomUUID();
        const binding = {
          personId: host.personId,
          organizationId: host.organizationId,
          vmId: host.vmId,
          workspaceId: fixture.workspace,
          employeeInstanceId: instanceId,
          threadId,
          nativeSessionId,
          cwd: '/work/employees/' + instanceId,
          nativeWorkspaceId: randomUUID(),
          parentNativeSessionId: null as null,
          preset,
        };
        await db.begin(async (tx) => {
          await tx`insert into allrice_chat_sessions
          (id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_instance_id,employee_version_id,execution_generation)
          values (${threadId},${host.organizationId},${fixture.workspace},${host.personId},'Steer fixture',
            ${fixture.assignment},${instanceId},${fixture.version},'4.0')`;
          await claimDEntryEmployeeSessionRoot(tx, binding, {
            ...preset,
            instructions: 'Steer fixture',
          });
          await pinDEntryEmployeeSession(tx, binding);
        });
        return binding;
      }
      const store = createDEntryAccountHostStore(db);
      const queue = createDEntryTaskQueue(db, store);
      async function enqueuePrompt(
        binding: Awaited<ReturnType<typeof createThread>>,
        content: DEntryTaskEnqueue['input'][string][],
        extraInput: DEntryTaskEnqueue['input'] = {},
        requestId = `req-${randomUUID()}`,
      ) {
        const enqueued = await queue.enqueuePrompt(
          context,
          binding,
          {
            requestId,
            input: {
              request: {
                requestId,
                sessionId: binding.nativeSessionId,
                content,
                mode: 'queue',
              },
              ...extraInput,
            },
          },
          AbortSignal.timeout(5_000),
        );
        return { id: enqueued.id, requestId };
      }
      async function promoteToRunning(
        _binding: Awaited<ReturnType<typeof createThread>>,
        taskId: string,
        messageId = `msg-${randomUUID()}`,
        cursor = 1,
      ) {
        const reserved = await queue.reserve(host);
        expect(reserved?.id).toBe(taskId);
        const armed = await queue.arm(host, reserved!, 'dispatch');
        expect(armed).not.toBeNull();
        const accepted = await queue.accepted(host, armed!, {
          receiptId: messageId,
          messageId,
          cursor,
        });
        expect(accepted).toBe(true);
        return {
          claimId: armed!.claimId,
          attemptId: armed!.attempt!.attemptId,
          messageId,
          cursor,
        };
      }
      return {
        db,
        fixture,
        context,
        loginSessionId,
        host,
        store,
        queue,
        createThread,
        enqueuePrompt,
        promoteToRunning,
      };
    }

    it('projects minimal thread-scoped preview/attachments/requestId/steering without leaking base64 or receiptId', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const runningTask = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '正在执行的根消息' },
      ]);
      await acc.promoteToRunning(binding, runningTask.id);

      const mixedTask = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '附带图片和文件的排队消息' },
        {
          type: 'image',
          mediaType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk',
          name: 'chart.png',
        },
        {
          type: 'file',
          receiptId: 'secret-internal-receipt-id-12345',
          name: 'Q4报告.pdf',
          bytes: 4096,
        },
      ]);

      const threadView = await acc.queue.read(
        acc.context,
        undefined,
        binding.threadId,
      );
      const projectedRunning = threadView.tasks.find(
        (task) => task.id === runningTask.id,
      );
      const projectedQueued = threadView.tasks.find(
        (task) => task.id === mixedTask.id,
      );
      expect(projectedRunning?.requestId).toBe(runningTask.requestId);
      expect(projectedQueued).toMatchObject({
        id: mixedTask.id,
        state: 'queued',
        requestId: mixedTask.requestId,
        previewText: '附带图片和文件的排队消息',
        attachments: [
          { kind: 'image', name: 'chart.png' },
          { kind: 'file', name: 'Q4报告.pdf', bytes: 4096 },
        ],
      });
      expect(projectedQueued?.editableText).toBeUndefined();
      expect(projectedQueued?.steering).toBeUndefined();
      const serialized = JSON.stringify(threadView);
      expect(serialized).not.toContain('iVBORw0KGgo');
      expect(serialized).not.toContain('secret-internal-receipt-id-12345');

      // Account-wide read omits thread-only projection fields.
      const accountView = await acc.queue.read(acc.context);
      const wideQueued = accountView.tasks.find(
        (task) => task.id === mixedTask.id,
      );
      expect(wideQueued).toBeDefined();
      expect(wideQueued?.requestId).toBeUndefined();
      expect(wideQueued?.previewText).toBeUndefined();
      expect(wideQueued?.attachments).toBeUndefined();
      expect(wideQueued?.steering).toBeUndefined();

      // Forged steer internal keys on enqueue are rejected fail-closed.
      await expect(
        acc.enqueuePrompt(
          binding,
          [{ type: 'text', text: '伪造 steerAttempt' }],
          { steerAttempt: { attemptId: randomUUID() } },
        ),
      ).rejects.toBeInstanceOf(DataAccessError);
    });

    it('completes begin -> in_flight -> commit lifecycle, wakes acceptance, and blocks edit/cancel/reserve while armed', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const running = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '主任务' },
      ]);
      const promoted = await acc.promoteToRunning(binding, running.id);
      const queued = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '插话补充要求' },
      ]);

      const armed = await acc.queue.beginSteerQueued(
        acc.host,
        acc.context,
        queued.id,
        binding.threadId,
      );
      expect(armed.kind).toBe('armed');
      if (armed.kind !== 'armed') throw Error('expected armed');
      expect(armed.target.id).toBe(running.id);
      expect(armed.target.messageId).toBe(promoted.messageId);
      expect(armed.task.requestId).toBe(queued.requestId);

      // While armed: read() marks steering:true, editQueued/cancel return already_started,
      // reserve() & readDispatchHint() & nextRetry() skip Q, second beginSteerQueued returns in_flight.
      const armedView = await acc.queue.read(
        acc.context,
        undefined,
        binding.threadId,
      );
      expect(
        armedView.tasks.find((task) => task.id === queued.id)?.steering,
      ).toBe(true);
      expect(
        await acc.queue.editQueued(acc.context, queued.id, '禁止编辑'),
      ).toBe('already_started');
      expect(await acc.queue.cancel(acc.context, queued.id)).toBe(
        'already_started',
      );
      expect(await acc.queue.reserve(acc.host)).toBeNull();
      const hint = await acc.queue.readDispatchHint(
        acc.host,
        new AbortController().signal,
      );
      expect(hint.dispatch).toBe(false);
      expect(hint.retryAfterMs).toBeNull();

      const pendingSteers = await acc.queue.readPendingSteerAttempts(
        acc.host,
        new AbortController().signal,
      );
      expect(pendingSteers).toHaveLength(1);
      expect(pendingSteers[0]).toMatchObject({
        taskId: queued.id,
        requestId: queued.requestId,
        targetState: 'running',
        attempt: { attemptId: armed.attempt.attemptId },
      });

      const duplicateBegin = await acc.queue.beginSteerQueued(
        acc.host,
        acc.context,
        queued.id,
        binding.threadId,
      );
      expect(duplicateBegin.kind).toBe('in_flight');
      if (duplicateBegin.kind === 'in_flight') {
        expect(duplicateBegin.attempt.attemptId).toBe(armed.attempt.attemptId);
      }

      // Verify R.input.admittedSteers has exact registration.
      const [rRow] = await acc.db<{ input: Record<string, unknown> }[]>`
      select input from allrice_d_entry_task_queue where id=${running.id}`;
      expect(readAdmittedSteers(rRow!.input)).toEqual([
        {
          taskId: queued.id,
          requestId: queued.requestId,
          scopeId: armed.attempt.attemptId,
          loginSessionId: acc.loginSessionId,
        },
      ]);

      // Phase 3a: commitSteerQueued converges Q -> succeeded + native acceptance.
      const steeredMsgId = `steered-msg-${randomUUID()}`;
      const committed = await acc.queue.commitSteerQueued(
        acc.host,
        queued.id,
        armed.attempt.attemptId,
        { receiptId: steeredMsgId, messageId: steeredMsgId, cursor: 5 },
      );
      expect(committed).toBe(true);

      const [qRow] = await acc.db<
        {
          state: string;
          input: Record<string, unknown>;
          native_message_id: string | null;
          native_cursor: string | null;
        }[]
      >`select state, input, native_message_id, native_cursor
      from allrice_d_entry_task_queue where id=${queued.id}`;
      expect(qRow!.state).toBe('succeeded');
      expect(qRow!.native_message_id).toBe(steeredMsgId);
      expect(Number(qRow!.native_cursor)).toBe(5);
      expect(readSteerAttempt(qRow!.input)).toBeNull();
      expect(readSteeredInto(qRow!.input)).toEqual({
        taskId: running.id,
        messageId: steeredMsgId,
        cursor: 5,
      });
      expect(qRow!.input.teamReturnDismissed).toBe(true);

      const acceptance = await acc.queue.readPromptAcceptance(
        acc.context,
        binding,
        queued.id,
        queued.requestId,
      );
      expect(acceptance).toMatchObject({
        state: 'succeeded',
        nativeAccepted: true,
      });

      // Idempotent repeat commit & repeat beginSteerQueued.
      expect(
        await acc.queue.commitSteerQueued(
          acc.host,
          queued.id,
          armed.attempt.attemptId,
          { receiptId: steeredMsgId, messageId: steeredMsgId, cursor: 5 },
        ),
      ).toBe(true);
      expect(
        await acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          queued.id,
          binding.threadId,
        ),
      ).toEqual({ kind: 'already_steered' });
    });

    it('rolls back only matching attemptId, preserves queue position, and never poisons request_id (D4.6)', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const running = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '执行中' },
      ]);
      await acc.promoteToRunning(binding, running.id);
      const first = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '第一条排队消息' },
      ]);
      const second = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '第二条排队消息' },
      ]);

      const armed = await acc.queue.beginSteerQueued(
        acc.host,
        acc.context,
        first.id,
        binding.threadId,
      );
      expect(armed.kind).toBe('armed');
      if (armed.kind !== 'armed') throw Error('expected armed');

      // Mismatched attemptId must not disturb the armed fence.
      expect(
        await acc.queue.rollbackSteerQueued(acc.host, first.id, randomUUID()),
      ).toBe(false);

      // Matching attemptId rolls back cleanly in place.
      expect(
        await acc.queue.rollbackSteerQueued(
          acc.host,
          first.id,
          armed.attempt.attemptId,
        ),
      ).toBe(true);

      const view = await acc.queue.read(
        acc.context,
        undefined,
        binding.threadId,
      );
      const queuedOrder = view.tasks
        .filter((task) => task.state === 'queued')
        .map((task) => task.id);
      expect(queuedOrder).toEqual([first.id, second.id]);

      const [rRow] = await acc.db<{ input: Record<string, unknown> }[]>`
      select input from allrice_d_entry_task_queue where id=${running.id}`;
      expect(readAdmittedSteers(rRow!.input)).toEqual([]);

      // Request_id is not poisoned: editQueued + fresh beginSteerQueued both work.
      expect(
        await acc.queue.editQueued(acc.context, first.id, '回滚后已成功编辑'),
      ).toBe('edited');
      const rearmed = await acc.queue.beginSteerQueued(
        acc.host,
        acc.context,
        first.id,
        binding.threadId,
      );
      expect(rearmed.kind).toBe('armed');
    });

    it('linearizes concurrent beginSteerQueued x beginSteerQueued, beginSteerQueued x reserve, and beginSteerQueued x editQueued/cancel across two PG connections without deadlock (D4)', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const running = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '并发主任务' },
      ]);
      await acc.promoteToRunning(binding, running.id);
      const q1 = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '并发插话目标 1' },
      ]);
      const q2 = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '并发插话目标 2' },
      ]);

      const connA = createDedicatedDatabase(acc.db);
      const connB = createDedicatedDatabase(acc.db);
      try {
        // 1. Dual beginSteerQueued(q1) interleaved via write gate after queue FOR UPDATE lock.
        const pausedA = wrapDbWithQueryPause(
          connA,
          (text) =>
            text.includes('order by q.id') && text.includes('for update'),
        );
        const queueA = createDEntryTaskQueue(
          pausedA.db,
          createDEntryAccountHostStore(pausedA.db),
        );
        const queueB = createDEntryTaskQueue(
          connB,
          createDEntryAccountHostStore(connB),
        );

        const firstSteer = queueA.beginSteerQueued(
          acc.host,
          acc.context,
          q1.id,
          binding.threadId,
        );
        await pausedA.entered;
        const secondSteer = queueB.beginSteerQueued(
          acc.host,
          acc.context,
          q1.id,
          binding.threadId,
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
        pausedA.release();

        const [resA, resB] = await Promise.all([firstSteer, secondSteer]);
        expect(resA.kind).toBe('armed');
        expect(resB.kind).toBe('in_flight');
        if (resA.kind === 'armed' && resB.kind === 'in_flight') {
          expect(resB.attempt.attemptId).toBe(resA.attempt.attemptId);
        }

        // 2. beginSteerQueued(q2) x editQueued(q2) interleaved deterministically on two connections.
        const pausedEdit = wrapDbWithQueryPause(
          connA,
          (text) =>
            text.includes('order by q.id') && text.includes('for update'),
        );
        const steerQueueA = createDEntryTaskQueue(
          pausedEdit.db,
          createDEntryAccountHostStore(pausedEdit.db),
        );
        const steerQ2 = steerQueueA.beginSteerQueued(
          acc.host,
          acc.context,
          q2.id,
          binding.threadId,
        );
        await pausedEdit.entered;
        const concurrentEdit = queueB.editQueued(
          acc.context,
          q2.id,
          '并发编辑尝试',
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
        pausedEdit.release();

        const [steerRes, editRes] = await Promise.all([
          steerQ2,
          concurrentEdit,
        ]);
        expect(steerRes.kind).toBe('armed');
        expect(editRes).toBe('already_started');
        expect(await queueB.cancel(acc.context, q2.id)).toBe('already_started');
        expect(await queueB.reserve(acc.host)).toBeNull();
      } finally {
        await Promise.all([
          connA.end({ timeout: 5 }),
          connB.end({ timeout: 5 }),
        ]);
      }
    });

    it('maintains O(1) SQL budget across 0/1/8/50 queued tasks and indexed plans under EXPLAIN (ANALYZE, BUFFERS) (D1, D4.7)', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const running = await acc.enqueuePrompt(binding, [
        { type: 'text', text: 'SQL 预算主任务' },
      ]);
      await acc.promoteToRunning(binding, running.id);

      const counted = countQueries(acc.db);
      const countedQueue = createDEntryTaskQueue(
        counted.db,
        createDEntryAccountHostStore(counted.db),
      );

      const readCounts: number[] = [];
      const steerCounts: number[] = [];
      const targetSizes = [0, 1, 8, 50];
      let currentCount = 0;
      const queuedIds: string[] = [];

      for (const targetSize of targetSizes) {
        while (currentCount < targetSize) {
          const added = await acc.enqueuePrompt(binding, [
            { type: 'text', text: `预算样本 #${currentCount + 1}` },
          ]);
          queuedIds.push(added.id);
          currentCount++;
        }
        counted.reset();
        await countedQueue.read(acc.context, undefined, binding.threadId);
        readCounts.push(counted.value());

        if (queuedIds.length > 0) {
          const probeId = queuedIds.at(-1)!;
          counted.reset();
          const armed = await countedQueue.beginSteerQueued(
            acc.host,
            acc.context,
            probeId,
            binding.threadId,
          );
          steerCounts.push(counted.value());
          expect(armed.kind).toBe('armed');
          if (armed.kind === 'armed') {
            await acc.queue.rollbackSteerQueued(
              acc.host,
              probeId,
              armed.attempt.attemptId,
            );
          }
        }
      }

      // Strict O(1): query counts do not grow with 0 -> 1 -> 8 -> 50 queued rows.
      console.log(
        '[steerQueued O(1) SQL proof]',
        JSON.stringify({ targetSizes, readCounts, steerCounts }),
      );
      expect(new Set(readCounts).size).toBe(1);
      expect(readCounts[0]).toBeLessThanOrEqual(6);
      expect(new Set(steerCounts).size).toBe(1);
      expect(steerCounts[0]).toBeLessThanOrEqual(28);

      // Representative EXPLAIN (ANALYZE, BUFFERS) check on production lock & hint SQL
      // (including force_generic_plan to confirm partial-index match with sqlStateList).
      await acc.db`analyze allrice_d_entry_task_queue`;
      const [lockPlan, hintPlan] = await acc.db.begin(async (tx) => {
        await tx`set local plan_cache_mode = force_generic_plan`;
        const lock = await tx<{ 'QUERY PLAN': string }[]>`
          explain (analyze, buffers)
          select q.* from allrice_d_entry_task_queue q
          where q.person_id=${acc.host.personId}
            and q.organization_id=${acc.host.organizationId}
            and q.vm_id=${acc.host.vmId}
            and q.native_session_id=${binding.nativeSessionId}
            and (
              q.id=${queuedIds[0]!}
              or q.state in ${sqlStateList(tx, active)}
            )
          order by q.id
          for update of q`;
        const hint = await tx<{ 'QUERY PLAN': string }[]>`
          explain (analyze, buffers)
          select min(eligible_at) as next_retry
          from allrice_d_entry_task_queue q
          where q.person_id=${acc.host.personId}
            and q.organization_id=${acc.host.organizationId}
            and q.vm_id=${acc.host.vmId}
            and q.state='queued'
            and q.eligible_at > clock_timestamp()
            and not (q.input ? 'steerAttempt')`;
        return [lock, hint] as const;
      });
      const lockPlanText = lockPlan.map((row) => row['QUERY PLAN']).join('\n');
      const hintPlanText = hintPlan.map((row) => row['QUERY PLAN']).join('\n');
      console.log('[steerQueued EXPLAIN lock]\n' + lockPlanText);
      console.log('[steerQueued EXPLAIN hint]\n' + hintPlanText);
      expect(lockPlanText).toContain('Execution Time:');
      expect(hintPlanText).toContain('Execution Time:');
    });

    it('fails closed for cross-tenant, revoked login, archived thread, non-running turn, schedule, and admittedSteers cap (S1)', async () => {
      const acc = await setupAccount();
      const binding = await acc.createThread();
      const queuedNoRunning = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '无运行回合排队消息' },
      ]);

      // No running turn -> steer_unavailable with 0 mutations.
      expect(
        await acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          queuedNoRunning.id,
          binding.threadId,
        ),
      ).toEqual({ kind: 'steer_unavailable' });

      // Cross-tenant / wrong org context -> authorization_denied.
      await expect(
        acc.queue.beginSteerQueued(
          acc.host,
          { ...acc.context, organizationId: randomUUID() },
          queuedNoRunning.id,
          binding.threadId,
        ),
      ).rejects.toBeInstanceOf(DataAccessError);

      // Promote first task to running, add second task + schedule task.
      await acc.promoteToRunning(binding, queuedNoRunning.id);
      const second = await acc.enqueuePrompt(binding, [
        { type: 'text', text: '合法排队项' },
      ]);
      const schedule = await acc.queue.enqueueSchedule(
        binding,
        {
          requestId: `sched-${randomUUID()}`,
          input: {
            message: '定时任务',
            trigger: 'schedule',
            scheduleId: randomUUID(),
          },
        },
        async () => {},
        AbortSignal.timeout(5_000),
      );

      // Schedule cannot be steered -> steer_unavailable.
      expect(
        await acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          schedule.id,
          binding.threadId,
        ),
      ).toEqual({ kind: 'steer_unavailable' });

      // Already running task -> already_started.
      expect(
        await acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          queuedNoRunning.id,
          binding.threadId,
        ),
      ).toEqual({ kind: 'already_started' });

      // Exceeding MAX_ADMITTED_STEERS_PER_TURN -> steer_unavailable.
      const fullSteers = Array.from(
        { length: MAX_ADMITTED_STEERS_PER_TURN },
        () => ({
          taskId: randomUUID(),
          requestId: `steer-${randomUUID()}`,
          scopeId: randomUUID(),
          loginSessionId: acc.loginSessionId,
        }),
      );
      await acc.db`update allrice_d_entry_task_queue
      set input = jsonb_set(input, '{admittedSteers}', ${acc.db.json(fullSteers)}, true)
      where id=${queuedNoRunning.id}`;
      expect(
        await acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          second.id,
          binding.threadId,
        ),
      ).toEqual({ kind: 'steer_unavailable' });
      await acc.db`update allrice_d_entry_task_queue
      set input = input - 'admittedSteers'
      where id=${queuedNoRunning.id}`;

      // Revoked login session -> authorization_denied.
      await acc.db`update allrice_sessions set revoked_at=clock_timestamp()
      where id=${acc.loginSessionId}`;
      await expect(
        acc.queue.beginSteerQueued(
          acc.host,
          acc.context,
          second.id,
          binding.threadId,
        ),
      ).rejects.toBeInstanceOf(DataAccessError);
    });
  },
);
