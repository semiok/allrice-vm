import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Sql, TransactionSql } from 'postgres';
import {
  dEntryEmployeeAgentPresetId,
  readDEntryAdmittedTeamIntent,
  type DEntryAdmittedTeamIntent,
  D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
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
import {
  teamTaskPluginSettingKey,
  withTeamTaskRootPreference,
} from '../team-task-plugin.ts';
import { lockTransitionRow } from './sql.ts';
import { dEntryTaskWakeChannel } from './wakeups.ts';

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

function raceEnter(
  entered: Promise<void>,
  owner: Promise<unknown>,
  label = 'pause point',
) {
  let done = false;
  return new Promise<void>((resolve, reject) => {
    void entered.then(
      () => {
        if (!done) {
          done = true;
          resolve();
        }
      },
      (error) => {
        if (!done) {
          done = true;
          reject(error);
        }
      },
    );
    void owner.then(
      (value) => {
        if (!done) {
          done = true;
          reject(
            new Error(
              `Operation finished before reaching ${label}: ${JSON.stringify(value)}`,
            ),
          );
        }
      },
      (error) => {
        if (!done) {
          done = true;
          reject(error);
        }
      },
    );
  });
}

async function waitUntilBlockedBy(
  observerDb: Sql,
  blockedPid: number,
  blockerPid: number,
  expectedQuerySubstr?: string,
  watched: readonly Promise<unknown>[] = [],
) {
  let observedQuery = '';
  let earlyFailure: unknown;
  let hasEarlyFailure = false;
  let triggerFailure!: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => {
    triggerFailure = reject;
  });
  void failed.catch(() => {});
  for (const promise of watched) {
    void promise.catch((error) => {
      if (!hasEarlyFailure) {
        hasEarlyFailure = true;
        earlyFailure = error;
        triggerFailure(error);
      }
    });
  }
  const wait = vi.waitFor(
    async () => {
      if (hasEarlyFailure) throw earlyFailure;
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
    { timeout: 5_000, interval: 5 },
  );
  void wait.catch(() => {});
  await Promise.race([wait, failed]);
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
      admittedTeamIntent?: DEntryAdmittedTeamIntent,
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
        undefined,
        { admittedTeamIntent },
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

  it('upgrades the old default and admits delegations while 13 primary Runs overlap', async () => {
    const a = await setupAccount();
    const other = await setupAccount();
    await a.queue.configureAccount(a.host.personId, 4);
    await other.queue.configureAccount(other.host.personId, 7);
    const migration = await readFile(
      new URL(
        '../../migrations/0287_d_entry_task_quota_default.sql',
        import.meta.url,
      ),
      'utf8',
    );
    await a.db.unsafe(migration).simple();
    expect((await a.readQuota()).activeLimit).toBe(
      D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
    );
    expect((await other.readQuota()).activeLimit).toBe(7);
    await a.queue.configureAccount(a.host.personId, 13);

    const first = await a.createThread();
    const epoch = randomUUID();
    await a.db`insert into allrice_settings(scope_type,scope_id,key,value)
      values('user',${a.host.personId},${teamTaskPluginSettingKey(a.host)},${a.db.json(
        {
          schemaVersion: 1,
          revision: 1,
          installed: true,
          grants: [
            {
              employeeInstanceId: first.employeeInstanceId,
              workspaceId: first.workspaceId,
              epoch,
            },
          ],
        },
      )})`;
    // All roots use the same employee and login. Each earlier native receipt
    // stays in running while the later requests are accepted.
    const leads = [];
    const names = Array.from({ length: 13 }, (_, index) =>
      index < 9 ? `D${index + 1}` : `R2-${index - 8}`,
    );
    let enabled = true;
    for (const [index, name] of names.entries()) {
      const root = index === 0 ? first : await a.createThread();
      const intent: DEntryAdmittedTeamIntent =
        name === 'D9'
          ? {
              rootSessionId: root.nativeSessionId,
              enabled,
              grantEpoch: epoch,
              preferenceRevision: 1,
            }
          : {
              rootSessionId: root.nativeSessionId,
              enabled: false,
              preferenceRevision: 0,
            };
      const issuer = await a.startRunningIssuer(root, name, intent);
      leads.push({ root, issuer });
      if (name !== 'D9') continue;
      // The OFF request runs after the original inbox receipt. Its new
      // revision must not be substituted on request replay or Host restart.
      const signal = AbortSignal.timeout(5_000);
      await withTeamTaskRootPreference(root, 'mutation', signal, async () => {
        enabled = false;
      });
      const restarted = createDEntryTaskQueue(
        a.db,
        createDEntryAccountHostStore(a.db),
      );
      const retried = await restarted.enqueuePrompt(
        a.context,
        root,
        {
          requestId: issuer.reqId,
          input: a.promptInput(root.nativeSessionId, issuer.reqId, name),
        },
        signal,
        undefined,
        {
          admittedTeamIntent: {
            ...intent,
            enabled: false,
            preferenceRevision: 2,
          },
        },
      );
      expect(retried).toMatchObject({ id: issuer.id, state: 'running' });
      const [stored] = await a.db<{ input: Record<string, unknown> }[]>`
        select input from allrice_d_entry_task_queue where id=${issuer.id}`;
      expect(
        readDEntryAdmittedTeamIntent(stored!.input, root.nativeSessionId),
      ).toEqual(intent);
    }
    async function enqueue(root: Awaited<ReturnType<typeof a.createThread>>) {
      const requestId = randomUUID();
      const submitted = {
        requestId,
        input: a.promptInput(root.nativeSessionId, requestId, '下一条主任务'),
      };
      const enqueue = () =>
        a.queue.enqueuePrompt(
          a.context,
          root,
          submitted,
          AbortSignal.timeout(5_000),
        );
      const ticket = await enqueue();
      expect((await enqueue()).id).toBe(ticket.id);
      return ticket;
    }
    const blockedOnSession = await enqueue(leads[0]!.root);
    const blockedOnQuota = await enqueue(await a.createThread());
    expect(await a.queue.reserve(a.host)).toBeNull();

    const delegates = [];
    for (const [index, { root, issuer }] of leads.slice(0, 3).entries()) {
      const recipient = await a.createThread('colleague');
      const instructions = `核对第 ${index + 1} 项结果`;
      const { requestId } = dEntryDelegationDeliveryIds(
        issuer.id,
        recipient.employeeInstanceId,
        instructions,
      );
      delegates.push(
        await a.queue.enqueueDelegation(
          a.host,
          recipient,
          {
            requestId,
            input: {
              ...a.promptInput(
                recipient.nativeSessionId,
                requestId,
                instructions,
              ),
              delegation: {
                runId: issuer.id,
                nativeSessionId: root.nativeSessionId,
                callId: randomUUID(),
              },
            },
          },
          AbortSignal.timeout(5_000),
        ),
      );
    }
    for (const delegate of delegates) {
      const reserved = await a.queue.reserve(a.host);
      expect(reserved?.id).toBe(delegate.id);
      const armed = (await a.queue.arm(a.host, reserved!, 'dispatch'))!;
      const messageId = randomUUID();
      expect(
        await a.queue.accepted(a.host, armed, {
          receiptId: messageId,
          messageId,
          cursor: 1,
        }),
      ).toBe(true);
    }
    const running = await a.db<{ source: string; count: number }[]>`
      select source,count(*)::int as count from allrice_d_entry_task_queue
      where person_id=${a.host.personId} and state='running' group by source order by source`;
    expect(running).toEqual([
      { source: 'delegation', count: 3 },
      { source: 'prompt', count: 13 },
    ]);
    expect(
      await a.db`select id from allrice_d_entry_task_queue where id in ${a.db([blockedOnSession.id, blockedOnQuota.id])} and state='queued'`,
    ).toHaveLength(2);
    expect(await other.queue.reserve(other.host)).toBeNull();
  }, 30_000);

  it('serializes a preference write against prompt admission only for the same native root', async () => {
    const a = await setupAccount();
    const root = await a.createThread();
    const sibling = await a.createThread();
    const deadline = AbortSignal.timeout(8_000);
    const gate = deferred();
    const entered = deferred();
    let preference = { enabled: false as const, preferenceRevision: 0 };
    const mutation = withTeamTaskRootPreference(
      root,
      'mutation',
      deadline,
      async () => {
        entered.resolve();
        await gate.promise;
        preference = { enabled: false, preferenceRevision: 1 };
      },
    );
    await entered.promise;
    const enqueue = (binding: typeof root) =>
      withTeamTaskRootPreference(binding, 'readback', deadline, () => {
        const requestId = randomUUID();
        return a.queue.enqueuePrompt(
          a.context,
          binding,
          {
            requestId,
            input: a.promptInput(
              binding.nativeSessionId,
              requestId,
              'new prompt',
            ),
          },
          deadline,
          undefined,
          {
            admittedTeamIntent: {
              ...(binding === root
                ? preference
                : { enabled: false, preferenceRevision: 0 }),
              rootSessionId: binding.nativeSessionId,
            },
          },
        );
      });
    const blocked = enqueue(root);
    try {
      const other = await enqueue(sibling);
      const [only] = await a.db<{ id: string }[]>`
        select id from allrice_d_entry_task_queue where person_id=${a.host.personId}`;
      expect(only?.id).toBe(other.id);
      gate.resolve();
      const own = await blocked;
      const [stored] = await a.db<{ input: Record<string, unknown> }[]>`
        select input from allrice_d_entry_task_queue where id=${own.id}`;
      expect(
        readDEntryAdmittedTeamIntent(stored!.input, root.nativeSessionId),
      ).toEqual({
        enabled: false,
        rootSessionId: root.nativeSessionId,
        preferenceRevision: 1,
      });
    } finally {
      gate.resolve();
      await Promise.allSettled([blocked, mutation]);
    }
  });

  it('lets cancellation take Quota while delegation waits on an issuer employee mutation', async () => {
    const a = await setupAccount();
    const lead = await a.createThread('lead');
    const recipient = await a.createThread('colleague');
    const issuer = await a.startRunningIssuer(lead);
    const queuedRequest = randomUUID();
    const cancellable = await a.queue.enqueuePrompt(
      a.context,
      recipient,
      {
        requestId: queuedRequest,
        input: a.promptInput(
          recipient.nativeSessionId,
          queuedRequest,
          '待取消',
        ),
      },
      AbortSignal.timeout(5_000),
    );
    const quotaBefore = await a.readQuota();
    const mutationDb = createDedicatedDatabase(a.db);
    const delegationDb = createDedicatedDatabase(a.db);
    const cancelDb = createDedicatedDatabase(a.db);
    const mutationLocked = deferred();
    const commitMutation = deferred();
    const issuerLocated = wrapDbWithQueryPause(delegationDb, (sql) =>
      sql.includes('select login_session_id from allrice_d_entry_task_queue'),
    );
    const mutation = mutationDb.begin(async (tx) => {
      await tx`update allrice_employee_instances set archived_at=clock_timestamp()
        where id=${lead.employeeInstanceId}`;
      mutationLocked.resolve();
      await commitMutation.promise;
    });
    const requestId = randomUUID();
    const submission = {
      requestId,
      input: {
        ...a.promptInput(recipient.nativeSessionId, requestId, '待授权委派'),
        delegation: {
          runId: issuer.id,
          nativeSessionId: lead.nativeSessionId,
          callId: randomUUID(),
        },
      },
    };
    const queueFor = (db: Sql) =>
      createDEntryTaskQueue(db, createDEntryAccountHostStore(db));
    let delegation: Promise<unknown> | undefined;
    try {
      await raceEnter(mutationLocked.promise, mutation, 'employee write');
      delegation = queueFor(issuerLocated.db).enqueueDelegation(
        a.host,
        recipient,
        submission,
        AbortSignal.timeout(5_000),
      );
      await raceEnter(issuerLocated.entered, delegation, 'issuer lookup');
      await expect(
        queueFor(cancelDb).cancel(a.context, cancellable.id),
      ).resolves.toBe('cancelled');
      issuerLocated.release();
      await expect(delegation).rejects.toMatchObject({ code: '55P03' });
      commitMutation.resolve();
      await mutation;
      await expect(
        a.queue.enqueueDelegation(
          a.host,
          recipient,
          submission,
          AbortSignal.timeout(5_000),
        ),
      ).rejects.toThrow();
      expect(await a.readQuota()).toEqual(quotaBefore);
      expect(
        await a.db`select id from allrice_d_entry_task_queue where request_id=${requestId}`,
      ).toEqual([]);
    } finally {
      issuerLocated.release();
      commitMutation.resolve();
      await Promise.allSettled([mutation, delegation]);
      await Promise.all(
        [mutationDb, delegationDb, cancelDb].map((db) =>
          db.end({ timeout: 5 }),
        ),
      );
    }
  }, 30_000);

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
        await raceEnter(
          enteredAuthorize.promise,
          delegationPromise,
          'authorizeIssuer',
        );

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
          [delegationPromise, editPromise],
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
        await raceEnter(editPause.entered, editPromise, 'editQueued lockQuota');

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
          [delegationPromise, editPromise],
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
        await raceEnter(
          enteredAuthorize.promise,
          delegationPromise,
          'authorizeIssuer',
        );

        const cancelPromise = cancelQueue.cancel(a.context, issuer.id);
        pendingCancel = cancelPromise;

        await waitUntilBlockedBy(
          a.db,
          cancelPid,
          delegationPid,
          'allrice_d_entry_task_quotas',
          [delegationPromise, cancelPromise],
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

    // Order B: cancel holds lockQuota on the exact same conflicting issuer.id row first,
    // then enqueueDelegation arrives targeting the same issuer.id.
    {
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

        const cancelPromise = cancelQueue.cancel(a.context, issuer.id);
        pendingCancel = cancelPromise;
        await raceEnter(cancelPause.entered, cancelPromise, 'cancel lockQuota');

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
          [delegationPromise, cancelPromise],
        );

        cancelPause.release();
        const [cancelOutcome, delegated] = await Promise.all([
          cancelPromise,
          delegationPromise,
        ]);
        expect(cancelOutcome).toBe('already_started');
        expect(delegated.state).toBe('queued');
        const quotaAfter = await a.readQuota();
        expect(quotaAfter.nextPosition).toBe(quotaBefore.nextPosition + 1);
        const [issuerRow] = await a.db<{ state: string }[]>`
          select state from allrice_d_entry_task_queue where id=${issuer.id}`;
        expect(issuerRow?.state).toBe('running');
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
        await raceEnter(
          workerPause.entered,
          retryPromise,
          'retryUnsent lockTransitionRow',
        );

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
          [retryPromise, editPromise],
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
        await raceEnter(editPause.entered, editPromise, 'editQueued lockQuota');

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
          [retryPromise, editPromise],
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
        await raceEnter(
          workerPause.entered,
          retryPromise,
          'retryUnsent lockTransitionRow',
        );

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
          [retryPromise, skipPromise],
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
        await raceEnter(
          skipPause.entered,
          skipPromise,
          'skipUncertain lockQuota',
        );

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
          [retryPromise, skipPromise],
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

    // 4) retryUnsent(postpone: true) x configureAccount on the exact same reserved row
    // (one armed task + one reserved task; shrinking limit to 1 makes configureAccount target
    // the exact same reserved row as retryUnsent with keep = max(0, 1 - 1) = 0).
    {
      const c = await setupAccount();
      const armedBinding = await c.createThread('lead');
      const reservedBinding = await c.createThread('lead');
      const reqArmed = randomUUID();
      const reqReserved = randomUUID();
      await c.queue.enqueuePrompt(
        c.context,
        armedBinding,
        {
          requestId: reqArmed,
          input: c.promptInput(
            armedBinding.nativeSessionId,
            reqArmed,
            '已发占用任务',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      await c.queue.enqueuePrompt(
        c.context,
        reservedBinding,
        {
          requestId: reqReserved,
          input: c.promptInput(
            reservedBinding.nativeSessionId,
            reqReserved,
            '预占冲突行任务',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const firstReserved = (await c.queue.reserve(c.host))!;
      const armedTask = (await c.queue.arm(c.host, firstReserved, 'dispatch'))!;
      expect(armedTask.state).toBe('dispatching');
      const reservedTarget = (await c.queue.reserve(c.host))!;
      expect(reservedTarget.state).toBe('reserved');

      const workerDb = createDedicatedDatabase(c.db);
      const configDb = createDedicatedDatabase(c.db);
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
        const quotaBefore = await c.readQuota();

        const retryPromise = workerQueue.unsent(
          c.host,
          reservedTarget,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;
        await raceEnter(
          workerPause.entered,
          retryPromise,
          'retryUnsent lockTransitionRow',
        );

        const configPromise = configQueue.configureAccount(c.host.personId, 1);
        pendingConfig = configPromise;

        await waitUntilBlockedBy(
          c.db,
          configPid,
          workerPid,
          'allrice_d_entry_task_quotas',
          [retryPromise, configPromise],
        );

        workerPause.release();
        const [retried] = await Promise.all([retryPromise, configPromise]);
        expect(retried).toBe(true);

        const quotaAfter = await c.readQuota();
        expect(quotaAfter).toEqual({
          activeLimit: 1,
          nextPosition: quotaBefore.nextPosition + 1,
        });
        const [row] = await c.db<
          {
            state: string;
            claim_id: string | null;
            dispatch_position: string;
          }[]
        >`select state, claim_id, dispatch_position
          from allrice_d_entry_task_queue where id=${reservedTarget.id}`;
        expect(row).toEqual({
          state: 'queued',
          claim_id: null,
          dispatch_position: String(quotaAfter.nextPosition),
        });
      } finally {
        workerPause.release();
        await Promise.allSettled([pendingRetry, pendingConfig].filter(Boolean));
        await Promise.all([
          workerDb.end({ timeout: 5 }),
          configDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 4b) retryUnsent(postpone: true) x configureAccount on the exact same reserved row
    // (reverse: configureAccount holds lockQuota first and releases reservedTarget -> queued).
    {
      const b = await setupAccount();
      const armedBinding = await b.createThread('lead');
      const reservedBinding = await b.createThread('lead');
      const reqArmed = randomUUID();
      const reqReserved = randomUUID();
      await b.queue.enqueuePrompt(
        b.context,
        armedBinding,
        {
          requestId: reqArmed,
          input: b.promptInput(
            armedBinding.nativeSessionId,
            reqArmed,
            '反向已发占用任务',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      await b.queue.enqueuePrompt(
        b.context,
        reservedBinding,
        {
          requestId: reqReserved,
          input: b.promptInput(
            reservedBinding.nativeSessionId,
            reqReserved,
            '反向预占冲突行任务',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const firstReserved = (await b.queue.reserve(b.host))!;
      await b.queue.arm(b.host, firstReserved, 'dispatch');
      const reservedTarget = (await b.queue.reserve(b.host))!;
      expect(reservedTarget.state).toBe('reserved');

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

        const configPromise = configQueue.configureAccount(b.host.personId, 1);
        pendingConfig = configPromise;
        await raceEnter(
          configPause.entered,
          configPromise,
          'configureAccount lockQuota',
        );

        const retryPromise = workerQueue.unsent(
          b.host,
          reservedTarget,
          true,
          'no-intake',
        );
        pendingRetry = retryPromise;

        await waitUntilBlockedBy(
          b.db,
          workerPid,
          configPid,
          'allrice_d_entry_task_quotas',
          [retryPromise, configPromise],
        );

        configPause.release();
        const [, retried] = await Promise.all([configPromise, retryPromise]);
        // configureAccount released reservedTarget -> queued before retryUnsent ran,
        // so retryUnsent observes state='queued' and returns false without bumping next_position.
        expect(retried).toBe(false);
        const quotaAfter = await b.readQuota();
        expect(quotaAfter).toEqual({
          activeLimit: 1,
          nextPosition: quotaBefore.nextPosition,
        });
        const [row] = await b.db<
          { state: string; claim_id: string | null }[]
        >`select state, claim_id from allrice_d_entry_task_queue where id=${reservedTarget.id}`;
        expect(row).toEqual({ state: 'queued', claim_id: null });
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

  it('authorizes queued member cancellation only from the exact issuing lead and login', async () => {
    const f = await setupAccount();
    const lead = await f.createThread('lead');
    const unrelated = await f.createThread('lead');
    const member = await f.createThread('colleague');
    const issuer = await f.startRunningIssuer(lead);
    const grantKey = teamTaskPluginSettingKey(f.host);
    const install = () =>
      f.db`insert into allrice_settings(scope_type,scope_id,key,value)
        values('user',${f.host.personId},${grantKey},${f.db.json({
          schemaVersion: 1,
          revision: 1,
          installed: true,
          grants: [
            {
              employeeInstanceId: lead.employeeInstanceId,
              workspaceId: lead.workspaceId,
              epoch: randomUUID(),
            },
          ],
        })})`;
    const enqueue = (instructions: string) => {
      const { requestId } = dEntryDelegationDeliveryIds(
        issuer.id,
        member.employeeInstanceId,
        instructions,
      );
      return f.queue.enqueueDelegation(
        f.host,
        member,
        {
          requestId,
          input: {
            delegation: {
              runId: issuer.id,
              nativeSessionId: lead.nativeSessionId,
              callId: randomUUID(),
            },
            request: {
              requestId,
              sessionId: member.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: instructions }],
            },
          },
        },
        AbortSignal.timeout(5_000),
      );
    };
    const task = await enqueue('核对任务取消的权限');
    await expect(
      f.queue.cancel(f.context, task.id, lead.threadId),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await install();
    for (const thread of [undefined, unrelated.threadId, member.threadId])
      await expect(
        f.queue.cancel(f.context, task.id, thread),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    const login = randomUUID();
    await f.db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${login},${f.host.personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    await expect(
      f.queue.cancel(
        { ...f.context, sessionId: login },
        task.id,
        lead.threadId,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await expect(
      f.queue.cancel(f.context, task.id, lead.threadId),
    ).resolves.toBe('cancelled');
    await expect(
      f.queue.cancel(f.context, task.id, lead.threadId),
    ).resolves.toBe('cancelled');
    const began = await enqueue('核对领取与取消竞争');
    expect((await f.queue.reserve(f.host))?.id).toBe(began.id);
    await expect(
      f.queue.cancel(f.context, began.id, lead.threadId),
    ).resolves.toBe('already_started');
    expect(
      await f.db`select state from allrice_d_entry_task_queue where id=${began.id}`,
    ).toEqual([{ state: 'reserved' }]);

    const expiring = await enqueue('登录过期后不取消排队任务');
    const [loginExpiry] = await f.db<{ expires_at: Date }[]>`
      update allrice_sessions set expires_at=clock_timestamp()+interval '2 seconds'
      where id=${f.context.sessionId!} returning expires_at`;
    const pause = wrapDbWithQueryPause(f.db, (sql) =>
      sql.includes('from allrice_settings'),
    );
    const queue = createDEntryTaskQueue(pause.db);
    const wakes: unknown[] = [];
    const listener = await f.db.listen(dEntryTaskWakeChannel, (value) => {
      wakes.push(JSON.parse(value));
    });
    const cancelled = queue.cancel(f.context, expiring.id, lead.threadId);
    try {
      // Pause with the team setting and login rows locked. PostgreSQL's wall
      // clock can still cross the authenticated login's expiration.
      await raceEnter(pause.entered, cancelled, 'team settings share lock');
      const [timing] = await f.db<{ live: boolean }[]>`
        select ${loginExpiry!.expires_at}::timestamptz > clock_timestamp() as live`;
      expect(timing?.live).toBe(true);
      await f.db`select pg_sleep(greatest(0,extract(epoch from
        (${loginExpiry!.expires_at}::timestamptz-clock_timestamp())))+0.01)`;
      pause.release();
      await expect(cancelled).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(
        await f.db`select state from allrice_d_entry_task_queue where id=${expiring.id}`,
      ).toEqual([{ state: 'queued' }]);
      expect(wakes).not.toContainEqual(
        expect.objectContaining({ taskId: expiring.id, kind: 'settled' }),
      );
    } finally {
      pause.release();
      await cancelled.catch(() => {});
      await listener.unlisten();
    }
  });

  it('enforces FOR UPDATE on cancel, guards lockTransitionRow without quota lock, and preserves O(1) SQL counts', async () => {
    const a = await setupAccount();
    const lead = await a.createThread('lead');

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

    // 2a) Deterministically prove cancel acquires FOR UPDATE OF q on allrice_d_entry_task_queue
    // (fails immediately if `for update of q` is removed from cancel).
    {
      const reqId = randomUUID();
      const queued = await a.queue.enqueuePrompt(
        a.context,
        lead,
        {
          requestId: reqId,
          input: a.promptInput(lead.nativeSessionId, reqId, '验证cancel行锁'),
        },
        AbortSignal.timeout(5_000),
      );
      const cancelDb = createDedicatedDatabase(a.db);
      const updaterDb = createDedicatedDatabase(a.db);
      const cancelPause = wrapDbWithQueryPause(
        cancelDb,
        (sql) =>
          sql.includes('from allrice_d_entry_task_queue q') &&
          sql.includes('for update of q'),
      );
      let cancelPromise: Promise<unknown> | undefined;
      let updatePromise: Promise<unknown> | undefined;
      try {
        const cancelPid = await backendPid(cancelDb);
        const updaterPid = await backendPid(updaterDb);
        const cancelQueue = createDEntryTaskQueue(
          cancelPause.db,
          createDEntryAccountHostStore(cancelPause.db),
        );

        const c = cancelQueue.cancel(a.context, queued.id);
        cancelPromise = c;
        await raceEnter(
          cancelPause.entered,
          c,
          'cancel select ... for update of q',
        );

        // Non-quota direct UPDATE on the exact same row must block behind cancel's FOR UPDATE OF q.
        const u = updaterDb`update allrice_d_entry_task_queue
          set updated_at=clock_timestamp() where id=${queued.id}`;
        updatePromise = u;

        await waitUntilBlockedBy(
          a.db,
          updaterPid,
          cancelPid,
          'allrice_d_entry_task_queue',
          [c, u],
        );

        cancelPause.release();
        const [cancelOutcome] = await Promise.all([c, u]);
        expect(cancelOutcome).toBe('cancelled');
        const [row] = await a.db<{ state: string }[]>`
          select state from allrice_d_entry_task_queue where id=${queued.id}`;
        expect(row?.state).toBe('cancelled');
      } finally {
        cancelPause.release();
        await Promise.allSettled(
          [cancelPromise, updatePromise].filter(Boolean),
        );
        await Promise.all([
          cancelDb.end({ timeout: 5 }),
          updaterDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 2b) Deterministically verify cancel x reserve in both winning orders
    // (no non-deterministic if/else fallback; explicitly covers both 'cancelled' and 'already_started').
    {
      // cancel wins first -> 'cancelled' and reserve returns null.
      const reqWinCancel = randomUUID();
      const queuedA = await a.queue.enqueuePrompt(
        a.context,
        lead,
        {
          requestId: reqWinCancel,
          input: a.promptInput(
            lead.nativeSessionId,
            reqWinCancel,
            '取消先赢认领',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const cancelDb = createDedicatedDatabase(a.db);
      const reserveDb = createDedicatedDatabase(a.db);
      const cancelPause = wrapDbWithQueryPause(
        cancelDb,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let cancelPromise: Promise<unknown> | undefined;
      let reservePromise: Promise<unknown> | undefined;
      try {
        const cancelPid = await backendPid(cancelDb);
        const reservePid = await backendPid(reserveDb);
        const cancelQueue = createDEntryTaskQueue(
          cancelPause.db,
          createDEntryAccountHostStore(cancelPause.db),
        );
        const reserveQueue = createDEntryTaskQueue(
          reserveDb,
          createDEntryAccountHostStore(reserveDb),
        );

        const c = cancelQueue.cancel(a.context, queuedA.id);
        cancelPromise = c;
        await raceEnter(cancelPause.entered, c, 'cancel lockQuota');

        const r = reserveQueue.reserve(a.host);
        reservePromise = r;

        await waitUntilBlockedBy(
          a.db,
          reservePid,
          cancelPid,
          'allrice_d_entry_task_quotas',
          [c, r],
        );

        cancelPause.release();
        const [cancelOutcome, reserved] = await Promise.all([c, r]);
        expect(cancelOutcome).toBe('cancelled');
        expect(reserved).toBeNull();
      } finally {
        cancelPause.release();
        await Promise.allSettled(
          [cancelPromise, reservePromise].filter(Boolean),
        );
        await Promise.all([
          cancelDb.end({ timeout: 5 }),
          reserveDb.end({ timeout: 5 }),
        ]);
      }

      // reserve wins first -> reserve claims queuedB and cancel returns 'already_started' (not 404).
      const reqWinReserve = randomUUID();
      const queuedB = await a.queue.enqueuePrompt(
        a.context,
        lead,
        {
          requestId: reqWinReserve,
          input: a.promptInput(
            lead.nativeSessionId,
            reqWinReserve,
            '认领先赢取消',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const cancelDb2 = createDedicatedDatabase(a.db);
      const reserveDb2 = createDedicatedDatabase(a.db);
      const reservePause = wrapDbWithQueryPause(
        reserveDb2,
        (sql) =>
          sql.includes('allrice_d_entry_task_quotas') &&
          sql.includes('for update'),
      );
      let cancelPromise2: Promise<unknown> | undefined;
      let reservePromise2: Promise<unknown> | undefined;
      try {
        const cancelPid = await backendPid(cancelDb2);
        const reservePid = await backendPid(reserveDb2);
        const cancelQueue = createDEntryTaskQueue(
          cancelDb2,
          createDEntryAccountHostStore(cancelDb2),
        );
        const reserveQueue = createDEntryTaskQueue(
          reservePause.db,
          createDEntryAccountHostStore(reservePause.db),
        );

        const r = reserveQueue.reserve(a.host);
        reservePromise2 = r;
        await raceEnter(reservePause.entered, r, 'reserve lockQuota');

        const c = cancelQueue.cancel(a.context, queuedB.id);
        cancelPromise2 = c;

        await waitUntilBlockedBy(
          a.db,
          cancelPid,
          reservePid,
          'allrice_d_entry_task_quotas',
          [c, r],
        );

        reservePause.release();
        const [reserved, cancelOutcome] = await Promise.all([r, c]);
        expect(reserved?.id).toBe(queuedB.id);
        expect(cancelOutcome).toBe('already_started');
      } finally {
        reservePause.release();
        await Promise.allSettled(
          [cancelPromise2, reservePromise2].filter(Boolean),
        );
        await Promise.all([
          cancelDb2.end({ timeout: 5 }),
          reserveDb2.end({ timeout: 5 }),
        ]);
      }
    }

    // 2c) Non-quota concurrent state transition while cancel waits on FOR UPDATE OF q:
    // cancel must block on the row lock, re-evaluate the committed state, and return
    // 'already_started' instead of throwing 404 not_found.
    {
      const c = await setupAccount();
      const threadC = await c.createThread('lead');
      const reqC = randomUUID();
      const queuedC = await c.queue.enqueuePrompt(
        c.context,
        threadC,
        {
          requestId: reqC,
          input: c.promptInput(
            threadC.nativeSessionId,
            reqC,
            '非配额写并发取消',
          ),
        },
        AbortSignal.timeout(5_000),
      );
      const writerDb = createDedicatedDatabase(c.db);
      const cancelDb = createDedicatedDatabase(c.db);
      const writerLocked = deferred<void>();
      const releaseWriter = deferred<void>();
      let writerPromise: Promise<unknown> | undefined;
      let cancelPromise: Promise<unknown> | undefined;
      try {
        const writerPid = await backendPid(writerDb);
        const cancelPid = await backendPid(cancelDb);
        const cancelQueue = createDEntryTaskQueue(
          cancelDb,
          createDEntryAccountHostStore(cancelDb),
        );

        const w = writerDb.begin(async (tx) => {
          await tx`update allrice_d_entry_task_queue
            set state='failed', updated_at=clock_timestamp()
            where id=${queuedC.id}`;
          writerLocked.resolve();
          await releaseWriter.promise;
        });
        writerPromise = w;
        await raceEnter(writerLocked.promise, w, 'non-quota row update');

        const cancelOp = cancelQueue.cancel(c.context, queuedC.id);
        cancelPromise = cancelOp;

        await waitUntilBlockedBy(
          c.db,
          cancelPid,
          writerPid,
          'allrice_d_entry_task_queue',
          [w, cancelOp],
        );

        releaseWriter.resolve();
        const [, cancelOutcome] = await Promise.all([w, cancelOp]);
        expect(cancelOutcome).toBe('already_started');
      } finally {
        releaseWriter.resolve();
        await Promise.allSettled(
          [writerPromise, cancelPromise].filter(Boolean),
        );
        await Promise.all([
          writerDb.end({ timeout: 5 }),
          cancelDb.end({ timeout: 5 }),
        ]);
      }
    }

    // 3) O(1) SQL count and latency for enqueueDelegation & cancel across 0, 1, 8, and 50 backlog tasks.
    const budgetAccount = await setupAccount();
    const budgetLead = await budgetAccount.createThread('lead');
    const budgetFillerThread = await budgetAccount.createThread('lead');
    const budgetColleague = await budgetAccount.createThread('colleague');
    const issuer = await budgetAccount.startRunningIssuer(budgetLead);
    await budgetAccount.db`insert into allrice_settings(scope_type,scope_id,key,value)
      values('user',${budgetAccount.host.personId},${teamTaskPluginSettingKey(budgetAccount.host)},${budgetAccount.db.json(
        {
          schemaVersion: 1,
          revision: 1,
          installed: true,
          grants: [
            {
              employeeInstanceId: budgetLead.employeeInstanceId,
              workspaceId: budgetLead.workspaceId,
              epoch: randomUUID(),
            },
          ],
        },
      )})`;
    const counter = countQueries(budgetAccount.db);
    const countedQueue = createDEntryTaskQueue(
      counter.db,
      createDEntryAccountHostStore(counter.db),
    );
    const observations: {
      backlog: number;
      delegationSql: number;
      delegationMs: number;
      cancelSql: number;
      cancelMs: number;
    }[] = [];
    let fillerCount = 0;
    for (const targetBacklog of [0, 1, 8, 50]) {
      while (fillerCount < targetBacklog) {
        const fillerReq = randomUUID();
        await budgetAccount.queue.enqueuePrompt(
          budgetAccount.context,
          budgetFillerThread,
          {
            requestId: fillerReq,
            input: budgetAccount.promptInput(
              budgetFillerThread.nativeSessionId,
              fillerReq,
              `背景任务 ${fillerCount}`,
            ),
          },
          AbortSignal.timeout(5_000),
        );
        fillerCount += 1;
      }
      const instructions = `委派统计任务-${targetBacklog}`;
      const callId = randomUUID();
      const { requestId } = dEntryDelegationDeliveryIds(
        issuer.id,
        budgetColleague.employeeInstanceId,
        instructions,
      );
      counter.reset();
      const delegationStarted = performance.now();
      const delegated = await countedQueue.enqueueDelegation(
        budgetAccount.host,
        budgetColleague,
        {
          requestId,
          input: {
            delegation: {
              runId: issuer.id,
              nativeSessionId: budgetLead.nativeSessionId,
              callId,
            },
            request: {
              requestId,
              sessionId: budgetColleague.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: instructions }],
            },
          },
        },
        AbortSignal.timeout(5_000),
      );
      const delegationMs = Number(
        (performance.now() - delegationStarted).toFixed(2),
      );
      const delegationSql = counter.value();
      expect(delegated.state).toBe('queued');

      counter.reset();
      const cancelStarted = performance.now();
      await expect(
        countedQueue.cancel(
          budgetAccount.context,
          delegated.id,
          budgetLead.threadId,
        ),
      ).resolves.toBe('cancelled');
      const cancelMs = Number((performance.now() - cancelStarted).toFixed(2));
      const cancelSql = counter.value();

      observations.push({
        backlog: targetBacklog,
        delegationSql,
        delegationMs,
        cancelSql,
        cancelMs,
      });
    }
    console.log('[lock-order O(1) SQL proof]', JSON.stringify(observations));
    expect(new Set(observations.map((o) => o.delegationSql)).size).toBe(1);
    expect(observations[0]!.delegationSql).toBeLessThanOrEqual(34);
    expect(new Set(observations.map((o) => o.cancelSql)).size).toBe(1);
    // Same-workspace team cancellation adds the exact issuing Run and
    // the live employee plugin grant to the original cancellation budget.
    expect(observations[0]!.cancelSql).toBeLessThanOrEqual(15);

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
