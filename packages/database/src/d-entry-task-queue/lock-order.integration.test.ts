import { randomBytes, randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  dEntryEmployeeAgentPresetId,
  type RequestContext,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDedicatedDatabase } from '../core/client.ts';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import { dEntryDelegationDeliveryIds } from '../d-entry-delegation.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../d-entry-employee-session.ts';
import {
  createDEntryTaskQueue,
  type DEntryTaskHost,
} from '../d-entry-task-queue.ts';
import { ensureGeneralEmployeeInstance } from '../employees/employee-instances.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import { lockTransitionRow } from './sql.ts';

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

async function backendPid(db: Sql) {
  const [row] = await db<{ pid: number }[]>`select pg_backend_pid() as pid`;
  expect(row?.pid).toBeGreaterThan(0);
  return row!.pid;
}

async function waitUntilBlockedBy(
  observerDb: Sql,
  blockedPid: number,
  blockerPid: number,
  expectedQuerySubstr?: string,
) {
  let observedQuery = '';
  await vi.waitFor(
    async () => {
      const [row] = await observerDb<
        { blockers: number[] | null; query: string | null }[]
      >`select pg_blocking_pids(${blockedPid}) as blockers,
          (select query from pg_stat_activity where pid=${blockedPid}) as query`;
      observedQuery = row?.query ?? '';
      expect(row?.blockers ?? []).toContain(blockerPid);
      if (expectedQuerySubstr) {
        expect(observedQuery).toContain(expectedQuerySubstr);
      }
    },
    { timeout: 5_000, interval: 20 },
  );
  return observedQuery;
}

suite('A4 canonical quotas -> queue lock order (PG-C01)', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
  }, 120_000);

  afterAll(async () => {
    await isolated?.close();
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
    const leadInstanceId = fixture.assignment;

    // Create a second active employee + assignment + instance for delegation recipient.
    const colleagueEmployeeId = randomUUID();
    const colleagueVersionId = randomUUID();
    const colleagueAssignmentId = randomUUID();
    const [leadVersion] = await db<
      {
        model: string;
        system_prompt: string;
        capabilities: unknown;
        config_checksum: string;
        manifest: unknown;
        provider_snapshot: unknown;
      }[]
    >`select model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
      from allrice_employee_versions where id=${fixture.version}`;
    await db.begin(async (tx) => {
      await tx`insert into allrice_employees (id,organization_id,workspace_id,employee_key,name)
        values (${colleagueEmployeeId},${fixture.org},${fixture.workspace},${'colleague-' + colleagueEmployeeId.slice(0, 8)},'Colleague')`;
      await tx`insert into allrice_employee_versions
        (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
        values (${colleagueVersionId},${fixture.org},${fixture.workspace},${colleagueEmployeeId},1,'Colleague',
          ${leadVersion!.model},${leadVersion!.system_prompt},${tx.json(leadVersion!.capabilities as never)},
          ${leadVersion!.config_checksum},${tx.json(leadVersion!.manifest as never)},${tx.json(leadVersion!.provider_snapshot as never)})`;
      await tx`insert into allrice_employee_assignments
        (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
        values (${colleagueAssignmentId},${fixture.org},${fixture.workspace},${colleagueEmployeeId},${colleagueVersionId},${fixture.user},false)`;
    });
    await ensureGeneralEmployeeInstance(db, colleagueAssignmentId);
    const colleagueInstanceId = colleagueAssignmentId;

    const host: DEntryTaskHost = {
      personId: fixture.user,
      organizationId: fixture.org,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
    };
    await db.begin(async (tx) => {
      await tx`insert into allrice_d_entry_task_quotas(person_id) values (${host.personId})`;
      await tx`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},'running','warm',true,'{}')`;
      await tx`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${randomUUID()},clock_timestamp())`;
    });

    async function createThread(employee: 'lead' | 'colleague' = 'lead') {
      const assignmentId =
        employee === 'lead' ? fixture.assignment : colleagueAssignmentId;
      const instanceId =
        employee === 'lead' ? leadInstanceId : colleagueInstanceId;
      const versionId =
        employee === 'lead' ? fixture.version : colleagueVersionId;
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(instanceId, 1, versionId),
        employeeRevision: 1,
        employeeVersionId: versionId,
      };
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
          values (${threadId},${host.organizationId},${fixture.workspace},${host.personId},'Lock order fixture',
            ${assignmentId},${instanceId},${versionId},'4.0')`;
        await claimDEntryEmployeeSessionRoot(tx, binding, {
          ...preset,
          instructions: 'Lock order fixture',
        });
        await pinDEntryEmployeeSession(tx, binding);
      });
      return binding;
    }

    const store = createDEntryAccountHostStore(db);
    const queue = createDEntryTaskQueue(db, store);
    const promptInput = (
      nativeSessionId: string,
      requestId: string,
      text: string,
    ) => ({
      request: {
        requestId,
        sessionId: nativeSessionId,
        mode: 'queue' as const,
        content: [{ type: 'text', text }],
      },
    });

    async function readQuota() {
      const [row] = await db<
        { active_limit: number; next_position: string }[]
      >`select active_limit, next_position from allrice_d_entry_task_quotas where person_id=${host.personId}`;
      return {
        activeLimit: row!.active_limit,
        nextPosition: Number(row!.next_position),
      };
    }

    async function startRunningIssuer(
      leadBinding: Awaited<ReturnType<typeof createThread>>,
      text = '请安排同事协助核对报表',
    ) {
      const reqId = randomUUID();
      const enqueued = await queue.enqueuePrompt(
        context,
        leadBinding,
        {
          requestId: reqId,
          input: promptInput(leadBinding.nativeSessionId, reqId, text),
        },
        AbortSignal.timeout(5_000),
      );
      const reserved = (await queue.reserve(host))!;
      expect(reserved.id).toBe(enqueued.id);
      const armed = (await queue.arm(host, reserved, 'dispatch'))!;
      const messageId = randomUUID();
      expect(
        await queue.accepted(host, armed, {
          receiptId: messageId,
          messageId,
          cursor: 1,
        }),
      ).toBe(true);
      await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${enqueued.id},${host.organizationId},${leadBinding.workspaceId},${host.personId},'running','{}')`;
      await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
        values (${enqueued.id},${db.json({
          employee: {
            session: leadBinding,
            rootNativeSessionId: leadBinding.nativeSessionId,
          },
          source: { kind: 'human', loginSessionId },
        })})`;
      return { id: enqueued.id, reqId, text, armed };
    }

    return {
      db,
      fixture,
      context,
      loginSessionId,
      host,
      queue,
      createThread,
      promptInput,
      readQuota,
      startRunningIssuer,
    };
  }

  it('linearizes enqueueDelegation x editQueued without 40P01 in both lock arrival orders', async () => {
    const a = await setupAccount();
    const lead = await a.createThread('lead');
    const colleague = await a.createThread('colleague');
    const issuer = await a.startRunningIssuer(lead);

    // Order A: enqueueDelegation enters authorizeIssuer (after issuer row lock)
    // before editQueued arrives on the exact same running issuer row.
    {
      const delegationDb = createDedicatedDatabase(a.db);
      const editDb = createDedicatedDatabase(a.db);
      const enteredAuthorize = deferred<void>();
      const releaseAuthorize = deferred<void>();
      let pendingDelegation: Promise<unknown> | undefined;
      let pendingEdit: Promise<unknown> | undefined;
      try {
        const delegationPid = await backendPid(delegationDb);
        const editPid = await backendPid(editDb);
        const delegationQueue = createDEntryTaskQueue(
          delegationDb,
          createDEntryAccountHostStore(delegationDb),
        );
        const editQueue = createDEntryTaskQueue(
          editDb,
          createDEntryAccountHostStore(editDb),
        );
        const quotaBefore = await a.readQuota();
        const instructions = '整理第三季度收入明细';
        const callId = randomUUID();
        const { requestId } = dEntryDelegationDeliveryIds(
          issuer.id,
          colleague.employeeInstanceId,
          instructions,
        );

        const delegationPromise = delegationQueue.enqueueDelegation(
          a.host,
          colleague,
          {
            requestId,
            input: {
              delegation: {
                runId: issuer.id,
                nativeSessionId: lead.nativeSessionId,
                callId,
              },
              request: {
                requestId,
                sessionId: colleague.nativeSessionId,
                mode: 'queue',
                content: [{ type: 'text', text: instructions }],
              },
            },
          },
          AbortSignal.timeout(10_000),
          async () => {
            enteredAuthorize.resolve();
            await releaseAuthorize.promise;
          },
        );
        pendingDelegation = delegationPromise;
        await enteredAuthorize.promise;

        const editPromise = editQueue.editQueued(
          a.context,
          issuer.id,
          '并发修改运行中任务',
        );
        pendingEdit = editPromise;

        // With canonical quotas -> queue order, editQueued must block on
        // allrice_d_entry_task_quotas (already held by enqueueDelegation),
        // rather than holding task_quotas while blocking on task_queue.
        await waitUntilBlockedBy(
          a.db,
          editPid,
          delegationPid,
          'allrice_d_entry_task_quotas',
        );

        releaseAuthorize.resolve();
        const [delegated, editOutcome] = await Promise.all([
          delegationPromise,
          editPromise,
        ]);
        expect(delegated.state).toBe('queued');
        expect(editOutcome).toBe('already_started');

        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [delegationRow] = await a.db<
          { state: string; source: string; position: string }[]
        >`select state, source, position from allrice_d_entry_task_queue where id=${delegated.id}`;
        expect(delegationRow).toEqual({
          state: 'queued',
          source: 'delegation',
          position: String(quotaAfter.nextPosition),
        });
        const [issuerRow] = await a.db<
          { state: string; text: string }[]
        >`select state, input->'request'->'content'->0->>'text' as text
          from allrice_d_entry_task_queue where id=${issuer.id}`;
        expect(issuerRow).toEqual({ state: 'running', text: issuer.text });
      } finally {
        releaseAuthorize.resolve();
        await Promise.allSettled(
          [pendingDelegation, pendingEdit].filter(Boolean),
        );
        await Promise.all([
          delegationDb.end({ timeout: 5 }),
          editDb.end({ timeout: 5 }),
        ]);
      }
    }

    // Order B: editQueued holds lockQuota first, then enqueueDelegation arrives.
    {
      const delegationDb = createDedicatedDatabase(a.db);
      const editDb = createDedicatedDatabase(a.db);
      const editPause = wrapDbWithQueryPause(
        editDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let pendingDelegation: Promise<unknown> | undefined;
      let pendingEdit: Promise<unknown> | undefined;
      try {
        const delegationPid = await backendPid(delegationDb);
        const editPid = await backendPid(editDb);
        const delegationQueue = createDEntryTaskQueue(
          delegationDb,
          createDEntryAccountHostStore(delegationDb),
        );
        const editQueue = createDEntryTaskQueue(
          editPause.db,
          createDEntryAccountHostStore(editPause.db),
        );
        const quotaBefore = await a.readQuota();
        const instructions = '整理第四季度毛利明细';
        const callId = randomUUID();
        const { requestId } = dEntryDelegationDeliveryIds(
          issuer.id,
          colleague.employeeInstanceId,
          instructions,
        );

        const editPromise = editQueue.editQueued(
          a.context,
          issuer.id,
          '先锁配额再查任务',
        );
        pendingEdit = editPromise;
        await editPause.entered;

        const delegationPromise = delegationQueue.enqueueDelegation(
          a.host,
          colleague,
          {
            requestId,
            input: {
              delegation: {
                runId: issuer.id,
                nativeSessionId: lead.nativeSessionId,
                callId,
              },
              request: {
                requestId,
                sessionId: colleague.nativeSessionId,
                mode: 'queue',
                content: [{ type: 'text', text: instructions }],
              },
            },
          },
          AbortSignal.timeout(10_000),
        );
        pendingDelegation = delegationPromise;

        await waitUntilBlockedBy(
          a.db,
          delegationPid,
          editPid,
          'allrice_d_entry_task_quotas',
        );

        editPause.release();
        const [editOutcome, delegated] = await Promise.all([
          editPromise,
          delegationPromise,
        ]);
        expect(editOutcome).toBe('already_started');
        expect(delegated.state).toBe('queued');
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
      } finally {
        editPause.release();
        await Promise.allSettled(
          [pendingDelegation, pendingEdit].filter(Boolean),
        );
        await Promise.all([
          delegationDb.end({ timeout: 5 }),
          editDb.end({ timeout: 5 }),
        ]);
      }
    }
  }, 30_000);

  it('linearizes enqueueDelegation x cancel without 40P01 in both lock arrival orders', async () => {
    const a = await setupAccount();
    const lead = await a.createThread('lead');
    const colleague = await a.createThread('colleague');
    const issuer = await a.startRunningIssuer(lead);

    // Order A: enqueueDelegation paused in authorizeIssuer while cancel targets running issuer.
    {
      const delegationDb = createDedicatedDatabase(a.db);
      const cancelDb = createDedicatedDatabase(a.db);
      const enteredAuthorize = deferred<void>();
      const releaseAuthorize = deferred<void>();
      let pendingDelegation: Promise<unknown> | undefined;
      let pendingCancel: Promise<unknown> | undefined;
      try {
        const delegationPid = await backendPid(delegationDb);
        const cancelPid = await backendPid(cancelDb);
        const delegationQueue = createDEntryTaskQueue(
          delegationDb,
          createDEntryAccountHostStore(delegationDb),
        );
        const cancelQueue = createDEntryTaskQueue(
          cancelDb,
          createDEntryAccountHostStore(cancelDb),
        );
        const quotaBefore = await a.readQuota();
        const instructions = '检查异常发票列表';
        const callId = randomUUID();
        const { requestId } = dEntryDelegationDeliveryIds(
          issuer.id,
          colleague.employeeInstanceId,
          instructions,
        );

        const delegationPromise = delegationQueue.enqueueDelegation(
          a.host,
          colleague,
          {
            requestId,
            input: {
              delegation: {
                runId: issuer.id,
                nativeSessionId: lead.nativeSessionId,
                callId,
              },
              request: {
                requestId,
                sessionId: colleague.nativeSessionId,
                mode: 'queue',
                content: [{ type: 'text', text: instructions }],
              },
            },
          },
          AbortSignal.timeout(10_000),
          async () => {
            enteredAuthorize.resolve();
            await releaseAuthorize.promise;
          },
        );
        pendingDelegation = delegationPromise;
        await enteredAuthorize.promise;

        const cancelPromise = cancelQueue.cancel(a.context, issuer.id);
        pendingCancel = cancelPromise;

        await waitUntilBlockedBy(
          a.db,
          cancelPid,
          delegationPid,
          'allrice_d_entry_task_quotas',
        );

        releaseAuthorize.resolve();
        const [delegated, cancelOutcome] = await Promise.all([
          delegationPromise,
          cancelPromise,
        ]);
        expect(delegated.state).toBe('queued');
        expect(cancelOutcome).toBe('already_started');
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
      } finally {
        releaseAuthorize.resolve();
        await Promise.allSettled(
          [pendingDelegation, pendingCancel].filter(Boolean),
        );
        await Promise.all([
          delegationDb.end({ timeout: 5 }),
          cancelDb.end({ timeout: 5 }),
        ]);
      }
    }

    // Order B: cancel holds lockQuota on a queued task first, then enqueueDelegation arrives.
    {
      const queuedReq = randomUUID();
      const queuedTask = await a.queue.enqueuePrompt(
        a.context,
        lead,
        {
          requestId: queuedReq,
          input: a.promptInput(
            lead.nativeSessionId,
            queuedReq,
            '待取消的排队任务',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const delegationDb = createDedicatedDatabase(a.db);
      const cancelDb = createDedicatedDatabase(a.db);
      const cancelPause = wrapDbWithQueryPause(
        cancelDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let pendingDelegation: Promise<unknown> | undefined;
      let pendingCancel: Promise<unknown> | undefined;
      try {
        const delegationPid = await backendPid(delegationDb);
        const cancelPid = await backendPid(cancelDb);
        const delegationQueue = createDEntryTaskQueue(
          delegationDb,
          createDEntryAccountHostStore(delegationDb),
        );
        const cancelQueue = createDEntryTaskQueue(
          cancelPause.db,
          createDEntryAccountHostStore(cancelPause.db),
        );
        const quotaBefore = await a.readQuota();
        const instructions = '复核月度库存盘点';
        const callId = randomUUID();
        const { requestId } = dEntryDelegationDeliveryIds(
          issuer.id,
          colleague.employeeInstanceId,
          instructions,
        );

        const cancelPromise = cancelQueue.cancel(a.context, queuedTask.id);
        pendingCancel = cancelPromise;
        await cancelPause.entered;

        const delegationPromise = delegationQueue.enqueueDelegation(
          a.host,
          colleague,
          {
            requestId,
            input: {
              delegation: {
                runId: issuer.id,
                nativeSessionId: lead.nativeSessionId,
                callId,
              },
              request: {
                requestId,
                sessionId: colleague.nativeSessionId,
                mode: 'queue',
                content: [{ type: 'text', text: instructions }],
              },
            },
          },
          AbortSignal.timeout(10_000),
        );
        pendingDelegation = delegationPromise;

        await waitUntilBlockedBy(
          a.db,
          delegationPid,
          cancelPid,
          'allrice_d_entry_task_quotas',
        );

        cancelPause.release();
        const [cancelOutcome, delegated] = await Promise.all([
          cancelPromise,
          delegationPromise,
        ]);
        expect(cancelOutcome).toBe('cancelled');
        expect(delegated.state).toBe('queued');
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [cancelledRow] = await a.db<{ state: string }[]>`
          select state from allrice_d_entry_task_queue where id=${queuedTask.id}`;
        expect(cancelledRow?.state).toBe('cancelled');
      } finally {
        cancelPause.release();
        await Promise.allSettled(
          [pendingDelegation, pendingCancel].filter(Boolean),
        );
        await Promise.all([
          delegationDb.end({ timeout: 5 }),
          cancelDb.end({ timeout: 5 }),
        ]);
      }
    }
  }, 30_000);

  it('linearizes retryUnsent(postpone:true) x editQueued, skipUncertain, and configureAccount without 40P01', async () => {
    const a = await setupAccount();

    async function createRetryableTask(
      targetState: 'dispatching' | 'uncertain',
      text: string,
    ) {
      const binding = await a.createThread('lead');
      const reqId = randomUUID();
      const enqueued = await a.queue.enqueuePrompt(
        a.context,
        binding,
        {
          requestId: reqId,
          input: a.promptInput(binding.nativeSessionId, reqId, text),
        },
        AbortSignal.timeout(5_000),
      );
      const reserved = (await a.queue.reserve(a.host))!;
      expect(reserved.id).toBe(enqueued.id);
      const armed = (await a.queue.arm(a.host, reserved, 'dispatch'))!;
      expect(
        await a.queue.noteNoAcceptance(a.host, armed, {
          retryable: true,
          receiptId: 'no-intake',
        }),
      ).toBe(true);
      if (targetState === 'uncertain') {
        expect(await a.queue.uncertain(a.host, armed)).toBe(true);
      }
      return { binding, task: armed };
    }

    // 1) retryUnsent(postpone: true) x editQueued (worker pauses right after lockTransitionRow)
    {
      const { task } = await createRetryableTask('dispatching', '原始重试消息');
      const workerDb = createDedicatedDatabase(a.db);
      const editDb = createDedicatedDatabase(a.db);
      const workerPause = wrapDbWithQueryPause(
        workerDb,
        (sql) =>
          sql.includes('from allrice_d_entry_task_queue') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingEdit: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const editPid = await backendPid(editDb);
        const workerQueue = createDEntryTaskQueue(
          workerPause.db,
          createDEntryAccountHostStore(workerPause.db),
        );
        const editQueue = createDEntryTaskQueue(
          editDb,
          createDEntryAccountHostStore(editDb),
        );
        const quotaBefore = await a.readQuota();

        const retryPromise = workerQueue.unsent(
          a.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;
        await workerPause.entered;

        const editPromise = editQueue.editQueued(
          a.context,
          task.id,
          '重试排队后修改的新消息',
        );
        pendingEdit = editPromise;

        await waitUntilBlockedBy(
          a.db,
          editPid,
          workerPid,
          'allrice_d_entry_task_quotas',
        );

        workerPause.release();
        const [retried, editOutcome] = await Promise.all([
          retryPromise,
          editPromise,
        ]);
        expect(retried).toBe(true);
        expect(editOutcome).toBe('edited');

        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [row] = await a.db<
          {
            state: string;
            claim_id: string | null;
            dispatch_position: string;
            text: string;
          }[]
        >`select state, claim_id, dispatch_position,
            input->'request'->'content'->0->>'text' as text
          from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row).toEqual({
          state: 'queued',
          claim_id: null,
          dispatch_position: String(quotaAfter.nextPosition),
          text: '重试排队后修改的新消息',
        });
        await a.queue.cancel(a.context, task.id);
      } finally {
        workerPause.release();
        await Promise.allSettled([pendingRetry, pendingEdit].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          editDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 2) retryUnsent(postpone: true) x editQueued (reverse: editQueued holds lockQuota first)
    {
      const { task } = await createRetryableTask('dispatching', '反向先编辑');
      const workerDb = createDedicatedDatabase(a.db);
      const editDb = createDedicatedDatabase(a.db);
      const editPause = wrapDbWithQueryPause(
        editDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingEdit: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const editPid = await backendPid(editDb);
        const workerQueue = createDEntryTaskQueue(
          workerDb,
          createDEntryAccountHostStore(workerDb),
        );
        const editQueue = createDEntryTaskQueue(
          editPause.db,
          createDEntryAccountHostStore(editPause.db),
        );
        const quotaBefore = await a.readQuota();

        const editPromise = editQueue.editQueued(
          a.context,
          task.id,
          '并发修改未生效',
        );
        pendingEdit = editPromise;
        await editPause.entered;

        const retryPromise = workerQueue.unsent(
          a.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;

        await waitUntilBlockedBy(
          a.db,
          workerPid,
          editPid,
          'allrice_d_entry_task_quotas',
        );

        editPause.release();
        const [editOutcome, retried] = await Promise.all([
          editPromise,
          retryPromise,
        ]);
        expect(editOutcome).toBe('already_started');
        expect(retried).toBe(true);
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [row] = await a.db<
          { state: string; dispatch_position: string; text: string }[]
        >`select state, dispatch_position,
            input->'request'->'content'->0->>'text' as text
          from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row).toEqual({
          state: 'queued',
          dispatch_position: String(quotaAfter.nextPosition),
          text: '反向先编辑',
        });
        await a.queue.cancel(a.context, task.id);
      } finally {
        editPause.release();
        await Promise.allSettled([pendingRetry, pendingEdit].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          editDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 3) retryUnsent(postpone: true) x skipUncertain (worker pauses right after lockTransitionRow)
    {
      const { binding, task } = await createRetryableTask(
        'uncertain',
        '不确定态重试任务',
      );
      const workerDb = createDedicatedDatabase(a.db);
      const skipDb = createDedicatedDatabase(a.db);
      const workerPause = wrapDbWithQueryPause(
        workerDb,
        (sql) =>
          sql.includes('from allrice_d_entry_task_queue') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingSkip: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const skipPid = await backendPid(skipDb);
        const workerQueue = createDEntryTaskQueue(
          workerPause.db,
          createDEntryAccountHostStore(workerPause.db),
        );
        const skipQueue = createDEntryTaskQueue(
          skipDb,
          createDEntryAccountHostStore(skipDb),
        );
        const quotaBefore = await a.readQuota();

        const retryPromise = workerQueue.unsent(
          a.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;
        await workerPause.entered;

        const skipPromise = skipQueue.skipUncertain(
          a.context,
          task.id,
          binding.threadId,
        );
        pendingSkip = skipPromise;

        await waitUntilBlockedBy(
          a.db,
          skipPid,
          workerPid,
          'allrice_d_entry_task_quotas',
        );

        workerPause.release();
        const [retried, skipOutcome] = await Promise.all([
          retryPromise,
          skipPromise,
        ]);
        expect(retried).toBe(true);
        expect(skipOutcome).toBe('not_ready');
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [row] = await a.db<
          { state: string; dispatch_position: string }[]
        >`select state, dispatch_position from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row).toEqual({
          state: 'queued',
          dispatch_position: String(quotaAfter.nextPosition),
        });
        await a.queue.cancel(a.context, task.id);
      } finally {
        workerPause.release();
        await Promise.allSettled([pendingRetry, pendingSkip].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          skipDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 3b) retryUnsent(postpone: true) x skipUncertain (reverse: skipUncertain holds lockQuota first)
    {
      const { binding, task } = await createRetryableTask(
        'uncertain',
        '反向不确定态跳过任务',
      );
      const workerDb = createDedicatedDatabase(a.db);
      const skipDb = createDedicatedDatabase(a.db);
      const skipPause = wrapDbWithQueryPause(
        skipDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingSkip: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const skipPid = await backendPid(skipDb);
        const workerQueue = createDEntryTaskQueue(
          workerDb,
          createDEntryAccountHostStore(workerDb),
        );
        const skipQueue = createDEntryTaskQueue(
          skipPause.db,
          createDEntryAccountHostStore(skipPause.db),
        );
        const quotaBefore = await a.readQuota();

        const skipPromise = skipQueue.skipUncertain(
          a.context,
          task.id,
          binding.threadId,
        );
        pendingSkip = skipPromise;
        await skipPause.entered;

        const retryPromise = workerQueue.unsent(
          a.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;

        await waitUntilBlockedBy(
          a.db,
          workerPid,
          skipPid,
          'allrice_d_entry_task_quotas',
        );

        skipPause.release();
        const [skipOutcome, retried] = await Promise.all([
          skipPromise,
          retryPromise,
        ]);
        expect(skipOutcome).toBe('not_ready');
        expect(retried).toBe(true);
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [row] = await a.db<
          { state: string; dispatch_position: string }[]
        >`select state, dispatch_position from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row).toEqual({
          state: 'queued',
          dispatch_position: String(quotaAfter.nextPosition),
        });
        await a.queue.cancel(a.context, task.id);
      } finally {
        skipPause.release();
        await Promise.allSettled([pendingRetry, pendingSkip].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          skipDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 4) retryUnsent(postpone: true) x configureAccount (both directions, verifying active_limit & next_position)
    {
      const { task } = await createRetryableTask('dispatching', '调额并发任务');
      const extraBindingA = await a.createThread('lead');
      const extraBindingB = await a.createThread('lead');
      const reqA = randomUUID();
      const reqB = randomUUID();
      await a.queue.enqueuePrompt(
        a.context,
        extraBindingA,
        {
          requestId: reqA,
          input: a.promptInput(extraBindingA.nativeSessionId, reqA, '预占一'),
        },
        AbortSignal.timeout(5_000),
      );
      await a.queue.enqueuePrompt(
        a.context,
        extraBindingB,
        {
          requestId: reqB,
          input: a.promptInput(extraBindingB.nativeSessionId, reqB, '预占二'),
        },
        AbortSignal.timeout(5_000),
      );
      const reservedA = (await a.queue.reserve(a.host))!;
      const reservedB = (await a.queue.reserve(a.host))!;

      const workerDb = createDedicatedDatabase(a.db);
      const configDb = createDedicatedDatabase(a.db);
      const workerPause = wrapDbWithQueryPause(
        workerDb,
        (sql) =>
          sql.includes('from allrice_d_entry_task_queue') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingConfig: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const configPid = await backendPid(configDb);
        const workerQueue = createDEntryTaskQueue(
          workerPause.db,
          createDEntryAccountHostStore(workerPause.db),
        );
        const configQueue = createDEntryTaskQueue(
          configDb,
          createDEntryAccountHostStore(configDb),
        );
        const quotaBefore = await a.readQuota();

        const retryPromise = workerQueue.unsent(
          a.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;
        await workerPause.entered;

        const configPromise = configQueue.configureAccount(a.host.personId, 1);
        pendingConfig = configPromise;

        await waitUntilBlockedBy(
          a.db,
          configPid,
          workerPid,
          'allrice_d_entry_task_quotas',
        );

        workerPause.release();
        const [retried] = await Promise.all([retryPromise, configPromise]);
        expect(retried).toBe(true);

        const quotaAfter = await a.readQuota();
        expect(quotaAfter).toEqual({
          activeLimit: 1,
          nextPosition: quotaBefore.nextPosition + 1,
        });
        const states = await a.db<{ id: string; state: string }[]>`
          select id, state from allrice_d_entry_task_queue
          where id in ${a.db([task.id, reservedA.id, reservedB.id])}`;
        const byId = new Map(states.map((row) => [row.id, row.state]));
        expect(byId.get(task.id)).toBe('queued');
        expect(byId.get(reservedA.id)).toBe('reserved');
        expect(byId.get(reservedB.id)).toBe('queued');
      } finally {
        workerPause.release();
        await Promise.allSettled([pendingRetry, pendingConfig].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          configDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 4b) retryUnsent(postpone: true) x configureAccount (reverse: configureAccount holds lockQuota first)
    {
      const b = await setupAccount();
      const bindingB = await b.createThread('lead');
      const reqB = randomUUID();
      await b.queue.enqueuePrompt(
        b.context,
        bindingB,
        {
          requestId: reqB,
          input: b.promptInput(bindingB.nativeSessionId, reqB, '反向调额任务'),
        },
        AbortSignal.timeout(5_000),
      );
      const reservedB = (await b.queue.reserve(b.host))!;
      const task = (await b.queue.arm(b.host, reservedB, 'dispatch'))!;
      expect(
        await b.queue.noteNoAcceptance(b.host, task, {
          retryable: true,
          receiptId: 'no-intake',
        }),
      ).toBe(true);
      const workerDb = createDedicatedDatabase(b.db);
      const configDb = createDedicatedDatabase(b.db);
      const configPause = wrapDbWithQueryPause(
        configDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let pendingRetry: Promise<unknown> | undefined;
      let pendingConfig: Promise<unknown> | undefined;
      try {
        const workerPid = await backendPid(workerDb);
        const configPid = await backendPid(configDb);
        const workerQueue = createDEntryTaskQueue(
          workerDb,
          createDEntryAccountHostStore(workerDb),
        );
        const configQueue = createDEntryTaskQueue(
          configPause.db,
          createDEntryAccountHostStore(configPause.db),
        );
        const quotaBefore = await b.readQuota();

        const configPromise = configQueue.configureAccount(b.host.personId, 2);
        pendingConfig = configPromise;
        await configPause.entered;

        const retryPromise = workerQueue.unsent(
          b.host,
          task,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;

        await waitUntilBlockedBy(
          b.db,
          workerPid,
          configPid,
          'allrice_d_entry_task_quotas',
        );

        configPause.release();
        const [, retried] = await Promise.all([configPromise, retryPromise]);
        expect(retried).toBe(true);
        const quotaAfter = await b.readQuota();
        expect(quotaAfter).toEqual({
          activeLimit: 2,
          nextPosition: quotaBefore.nextPosition + 1,
        });
        const [row] = await b.db<
          { state: string; dispatch_position: string }[]
        >`select state, dispatch_position from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row).toEqual({
          state: 'queued',
          dispatch_position: String(quotaAfter.nextPosition),
        });
      } finally {
        configPause.release();
        await Promise.allSettled([pendingRetry, pendingConfig].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          configDb.end({ timeout: 5 }),
        ]);
      }
    }
  }, 30_000);

  it('enforces FOR UPDATE on cancel, guards lockTransitionRow without quota lock, and preserves O(1) SQL counts', async () => {
    const a = await setupAccount();
    const lead = await a.createThread('lead');
    const colleague = await a.createThread('colleague');

    // 1) lockTransitionRow rejects invalid/unlocked quotaLimit before issuing any SQL.
    const guardCounter = countQueries(a.db);
    await expect(
      guardCounter.db.begin(async (tx) =>
        lockTransitionRow(
          tx,
          a.host,
          {
            id: randomUUID(),
            claimId: randomUUID(),
            organizationId: a.host.organizationId,
            personId: a.host.personId,
            vmId: a.host.vmId,
            source: 'prompt',
            workspaceId: lead.workspaceId,
            employeeInstanceId: lead.employeeInstanceId,
            threadId: lead.threadId,
            nativeSessionId: lead.nativeSessionId,
            requestId: randomUUID(),
            loginSessionId: a.loginSessionId,
            input: {},
            state: 'dispatching',
            generation: a.host.generation,
            attempt: null,
            checkpoint: null,
            noAcceptance: null,
          },
          ['dispatching'],
          {},
          0,
        ),
      ),
    ).rejects.toThrow('D_ENTRY_TASK_QUOTA_LOCK_REQUIRED');
    expect(guardCounter.value()).toBe(0);

    // 2) Concurrent cancel x reserve on a queued prompt linearizes cleanly without 404 or 40P01.
    const reqId = randomUUID();
    const queued = await a.queue.enqueuePrompt(
      a.context,
      lead,
      {
        requestId: reqId,
        input: a.promptInput(lead.nativeSessionId, reqId, '取消与认领竞争'),
      },
      AbortSignal.timeout(5_000),
    );
    const cancelDb = createDedicatedDatabase(a.db);
    const reserveDb = createDedicatedDatabase(a.db);
    const releaseGate = deferred<void>();
    const gateHeld = deferred<void>();
    let gatePromise: Promise<void> | undefined;
    let cancelPromise: Promise<unknown> | undefined;
    let reservePromise: Promise<unknown> | undefined;
    try {
      const cancelPid = await backendPid(cancelDb);
      const reservePid = await backendPid(reserveDb);
      const cancelQueue = createDEntryTaskQueue(
        cancelDb,
        createDEntryAccountHostStore(cancelDb),
      );
      const reserveQueue = createDEntryTaskQueue(
        reserveDb,
        createDEntryAccountHostStore(reserveDb),
      );

      gatePromise = a.db.begin(async (tx) => {
        await tx`select 1 from allrice_d_entry_task_quotas where person_id=${a.host.personId} for update`;
        gateHeld.resolve();
        await releaseGate.promise;
      });
      await gateHeld.promise;

      const c = cancelQueue.cancel(a.context, queued.id);
      const r = reserveQueue.reserve(a.host);
      cancelPromise = c;
      reservePromise = r;

      await vi.waitFor(
        async () => {
          const [row] = await a.db<{ waiting: number }[]>`
            select count(*)::int as waiting
            from pg_stat_activity
            where datname = current_database()
              and pid in ${a.db([cancelPid, reservePid])}
              and wait_event_type = 'Lock'
              and query like '%allrice_d_entry_task_quotas%'`;
          expect(row?.waiting).toBe(2);
        },
        { timeout: 5_000, interval: 20 },
      );

      releaseGate.resolve();
      await gatePromise;
      const [cancelOutcome, reserved] = await Promise.all([c, r]);
      if (cancelOutcome === 'cancelled') {
        expect(reserved).toBeNull();
      } else {
        expect(cancelOutcome).toBe('already_started');
        expect(reserved?.id).toBe(queued.id);
      }
    } finally {
      releaseGate.resolve();
      await Promise.allSettled(
        [gatePromise, cancelPromise, reservePromise].filter(Boolean),
      );
      await Promise.all([
        cancelDb.end({ timeout: 5 }),
        reserveDb.end({ timeout: 5 }),
      ]);
    }

    // 3) O(1) SQL count for enqueueDelegation across 1 vs 20 queued tasks.
    const issuerThread = await a.createThread('lead');
    const issuer = await a.startRunningIssuer(issuerThread);
    const counter = countQueries(a.db);
    const countedQueue = createDEntryTaskQueue(
      counter.db,
      createDEntryAccountHostStore(counter.db),
    );
    const counts: number[] = [];
    for (const targetBacklog of [1, 20]) {
      const [{ existing } = { existing: 0 }] = await a.db<
        { existing: number }[]
      >`select count(*)::int as existing from allrice_d_entry_task_queue where person_id=${a.host.personId}`;
      for (let i = existing; i < targetBacklog; i += 1) {
        const fillerReq = randomUUID();
        await a.queue.enqueuePrompt(
          a.context,
          lead,
          {
            requestId: fillerReq,
            input: a.promptInput(
              lead.nativeSessionId,
              fillerReq,
              `背景任务 ${i}`,
            ),
          },
          AbortSignal.timeout(5_000),
        );
      }
      const instructions = `委派统计任务-${targetBacklog}`;
      const callId = randomUUID();
      const { requestId } = dEntryDelegationDeliveryIds(
        issuer.id,
        colleague.employeeInstanceId,
        instructions,
      );
      counter.reset();
      const delegated = await countedQueue.enqueueDelegation(
        a.host,
        colleague,
        {
          requestId,
          input: {
            delegation: {
              runId: issuer.id,
              nativeSessionId: issuerThread.nativeSessionId,
              callId,
            },
            request: {
              requestId,
              sessionId: colleague.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: instructions }],
            },
          },
        },
        AbortSignal.timeout(5_000),
      );
      expect(delegated.state).toBe('queued');
      counts.push(counter.value());
    }
    expect(counts[0]).toBe(counts[1]);
    expect(counts[0]).toBeLessThanOrEqual(34);

    // 4) enqueueDelegation denies cleanly when no quota row exists without inserting a stray quota row.
    const noQuota = await setupAccount();
    await noQuota.db`delete from allrice_d_entry_task_quotas where person_id=${noQuota.host.personId}`;
    const noQuotaColleague = await noQuota.createThread('colleague');
    const missingReqId = randomUUID();
    await expect(
      noQuota.queue.enqueueDelegation(
        noQuota.host,
        noQuotaColleague,
        {
          requestId: missingReqId,
          input: {
            delegation: {
              runId: randomUUID(),
              nativeSessionId: randomUUID(),
              callId: randomUUID(),
            },
            request: {
              requestId: missingReqId,
              sessionId: noQuotaColleague.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: '无配额行委派' }],
            },
          },
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const [strayQuota] = await noQuota.db`
      select person_id from allrice_d_entry_task_quotas where person_id=${noQuota.host.personId}`;
    expect(strayQuota).toBeUndefined();
  }, 30_000);
});
