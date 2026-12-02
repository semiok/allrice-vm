import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { ServerResponse, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  BrowserProfileSchema,
  cloudPlatform,
  cloudToolchainImageV1,
} from '@allrice/contracts';
import type {
  DEntryEmployeeSessionBinding,
  DEntryGoalCloseReceipt,
  DEntryGoalMutationReceipt,
  DEntryGoalRoundReceipt,
} from '@allrice/contracts';
import {
  authenticateSession,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryBrowserRun,
  createDEntryCutoverGateStore,
  findExistingDEntryAccountThread,
  openDEntryAccountThread,
  readDEntryAccountDirectory,
  readDEntryAccountModelPool,
  readPlatformModelSettings,
  readDEntrySessionArchivePage,
  requireDEntryAccountSessionChangeRoot,
  createDEntryTaskQueue,
  createDEntryCloudOperation,
  createDEntryReconciliationExport,
  executeDEntryProjectWorkspace,
  createStorageMetadata,
  dEntryOperationResourceObserver,
  recordDEntryBusinessRunOrigin,
  readActiveOfficialSkills,
  markStorageReady,
  manageOfficialVocationalSkill,
  publishDEntryReconciliationExport,
  withDEntryBusinessAuthority,
  runtimePolicyDigest,
  closeDEntryAuthorityFeeds,
  createEmployeeInstance,
  createSession,
  DataAccessError,
  DEntryAccountHostLeaseBusy,
  dEntryGoalRunId,
  dEntryReleasePolicyKey,
  finishDEntryA2Write,
  recordDEntryA2Write,
  revokeSession,
  saveDEntryAccountModelSelection,
  setRuntimePolicyControls,
  updateWorkAutomation,
  withDEntryAccountModelPoolDispatch,
  withDEntryAccountFirstModelDispatch,
  writeDEntryAccountSessionMetadata,
  type DEntryTaskClaim,
  type DEntryGoalActivation,
  type DEntryTaskHostAuthority,
  type DEntryTaskExecutionTransition,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { MessageId } from '@deepseek-ai/dsh-llm/brand';
import {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { CloudRunnerBackend } from '../cloud-runner/backend.js';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import type { runManagedBrowserTask } from '../managed-browser.js';
import {
  recoverCloudCommandOperations,
  runCloudCommandOperation,
} from '../cloud-runner/executor.js';
import { reconciliationWorkbook } from '../reconciliation-workbook.js';
import { exportDEntryWorkspaceData } from '../tool-broker/handlers/delivery.js';
import {
  createProductionAccountModel,
  type AccountNativeModelGuest,
} from '../person-vm/production-account-model.js';
import { createProductionPersonVmAuthority } from '../person-vm/production-authority.js';
import { createProductionNativeModelExecution } from '../person-vm/production-native-model-execution.js';
import { createAccountTaskRuntime } from './account-task-runtime.js';
import { createEmployeeSessionAuthority } from './employee-session-authority.js';
import {
  createEmployeeTaskDispatcher,
  type DEntryTaskNativeInbox,
} from './employee-task-queue.js';
import {
  createAccountRecoveryAuthority,
  readAccountRecoveryDecision,
  readAccountRecoveryPrompt,
} from './production-account-recovery.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const signal = new AbortController().signal;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type TransactionSql = Parameters<
  Parameters<DEntryTaskHostAuthority['withEvidenceWriter']>[1]
>[0];

function witness(task: DEntryTaskClaim) {
  return {
    executionId: task.id,
    attemptId: task.attempt!.attemptId,
    receiptId: randomUUID(),
  };
}

function acceptance(task: DEntryTaskClaim) {
  return {
    ...witness(task),
    kind: 'accepted' as const,
    messageId: task.attempt!.attemptId,
    cursor: 7,
  };
}

suite('A4 account queue and A1 dispatch against PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const selections: { organizationId: string; personId: string }[] = [];

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(isolated.db);
    await isolated.db`create table a4_test_execution_journal (
      execution_id uuid not null, generation uuid not null, evidence jsonb not null
    )`;
  }, 120_000);

  afterAll(async () => {
    try {
      await isolated?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup() {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    selections.push({ organizationId: f.org, personId: f.user });
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections,
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    const initial = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    let host = initial;
    const paths = new Map<string, string>();
    const sessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const sessionNative: DEntryEmployeeSessionNativePort = {
      async ensurePreset() {},
      async create({ workspaceId, agentPreset }) {
        const id = randomUUID();
        sessions.set(id, {
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: paths.get(workspaceId),
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId: id, agentPreset };
      },
      async inspect(id) {
        const found = sessions.get(id);
        if (!found) throw Error('fixture_missing_native_session');
        return found;
      },
      async selectBlankPreset(id, agentPreset) {
        const found = sessions.get(id)!;
        sessions.set(id, {
          ...found,
          agentPreset,
          liveAgentPreset: agentPreset,
        });
      },
    };
    const sessionAuthority = createEmployeeSessionAuthority(sessionNative);
    async function makeEmployee(name: string) {
      const employee = await createEmployeeInstance(context!, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const workspace = randomUUID();
      const cwd = '/work/employees/' + employee.id;
      paths.set(workspace, cwd);
      return async () => {
        const thread = await createChatSession(
          context!,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title: 'queue fixture',
          },
          { executionGeneration: '4.0' },
        );
        return sessionAuthority.open(
          context!,
          host,
          {
            vmId: host.vmId,
            personId: host.personId,
            organizationId: host.organizationId,
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            nativeWorkspaceId: workspace,
            cwd,
            threadId: thread.id,
          },
          signal,
        );
      };
    }
    const employeeA = await makeEmployee('Queue A');
    const employeeB = await makeEmployee('Queue B');
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = await employeeA();
    const b = await employeeB();
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${randomUUID()},clock_timestamp())`;
    const hostStore = createDEntryAccountHostStore(db);
    const journal =
      vi.fn<(transition: DEntryTaskExecutionTransition) => void>();
    const fence: DEntryTaskHostAuthority = {
      withEvidenceWriter: hostStore.withEvidenceWriter,
      withWriter(key, operation) {
        return hostStore.withWriter(key, (writer) =>
          operation({
            ...writer,
            async advance(transition) {
              await writer.tx`insert into a4_test_execution_journal values (
                ${transition.executionId},${key.generation},${writer.tx.json(transition)})`;
              journal(transition);
            },
          }),
        );
      },
    };
    const queue = createDEntryTaskQueue(db, fence);
    const send = vi.fn<DEntryTaskNativeInbox['send']>(async (task) =>
      acceptance(task),
    );
    const observe = vi.fn<DEntryTaskNativeInbox['observe']>(async () => ({
      kind: 'unknown',
    }));
    const resume = vi.fn<DEntryTaskNativeInbox['resume']>(async (task) =>
      acceptance(task),
    );
    const scheduled = new Map<string, string>();
    const worker = (
      lease = host,
      dispatch = sessionAuthority.dispatch,
      onUncertainDispatch?: Parameters<
        typeof createEmployeeTaskDispatcher
      >[0]['onUncertainDispatch'],
    ) =>
      createEmployeeTaskDispatcher({
        host: lease,
        lifetime: signal,
        queue,
        sessionNative,
        sessionAuthority: { dispatch },
        nativeInbox: { send, observe, resume },
        onUncertainDispatch,
        recoveryAuthority: {
          async withCurrent(
            _host,
            binding,
            task,
            checkpoint,
            active,
            operation,
          ) {
            if (
              binding.nativeSessionId !== task.nativeSessionId ||
              checkpoint.source.receiptId === null
            )
              throw new DataAccessError('authorization_denied');
            return operation(active);
          },
        },
        scheduleAuthority: {
          async withCurrent(_host, binding, occurrence, active, operation) {
            if (scheduled.get(occurrence) !== binding.nativeSessionId)
              throw new DataAccessError('authorization_denied');
            return operation(active);
          },
        },
      });
    function prompt(
      binding: DEntryEmployeeSessionBinding,
      requestId = randomUUID(),
      text = 'private prompt',
    ) {
      return queue.enqueuePrompt(
        context!,
        binding,
        { requestId, input: { text } },
        signal,
      );
    }
    const submitScheduled = async (binding: DEntryEmployeeSessionBinding) => {
      const occurrence = randomUUID();
      scheduled.set(occurrence, binding.nativeSessionId);
      const job = await queue.enqueueSchedule(
        binding,
        {
          requestId: occurrence,
          input: { text: 'scheduled prompt' },
        },
        async (_tx, current, requestId) => {
          if (scheduled.get(requestId) !== current.nativeSessionId)
            throw new DataAccessError('authorization_denied');
        },
        signal,
      );
      return { ...job, occurrence };
    };
    return {
      queue,
      hostStore,
      fence,
      journal,
      sessionAuthority,
      sessionNative,
      context,
      initial,
      login,
      a,
      b,
      employeeA,
      prompt,
      submitScheduled,
      send,
      observe,
      resume,
      scheduled,
      worker,
      sessions,
      async state(id: string) {
        const [row] =
          await db`select state from allrice_d_entry_task_queue where id=${id}`;
        return row?.state;
      },
      async takeover(logicalOnly = false, replaceVm = false) {
        host = {
          ...host,
          vmId: replaceVm ? randomUUID() : host.vmId,
          ...(logicalOnly
            ? {}
            : { instanceId: randomUUID(), leaseEpoch: host.leaseEpoch + 1 }),
          generation: randomUUID(),
        };
        await db.begin(async (tx) => {
          if (!logicalOnly)
            await tx`update person_virtual_machines set vm_id=${host.vmId},instance_id=${host.instanceId},lease_epoch=${host.leaseEpoch}
              where person_id=${host.personId}`;
          await tx`update allrice_d_entry_account_hosts set vm_id=${host.vmId},
            instance_id=${host.instanceId},lease_epoch=${host.leaseEpoch},generation=${host.generation}
            where person_id=${host.personId}`;
        });
        return host;
      },
    };
  }

  function goalRequest(requestId: string = randomUUID()) {
    return {
      requestId,
      mutation: {
        operation: 'create' as const,
        objective: '逐条检查验收记录并报告差异',
        maxGoalRounds: 2,
      },
    };
  }

  function goalMutation(
    activation: DEntryGoalActivation,
  ): DEntryGoalMutationReceipt {
    return {
      scope: activation.scope,
      operation: 'create',
      goalId: 'goal-' + randomUUID(),
      revision: 1,
      maxRounds: 2,
      nextRound: 1,
      receiptId: randomUUID(),
      mutationCursor: 5,
    };
  }

  function goalRound(
    mutation: DEntryGoalMutationReceipt,
    round: number,
  ): DEntryGoalRoundReceipt {
    const { scope, goalId, revision } = mutation;
    const ref = { goalId, revision, round };
    return {
      ...ref,
      scope,
      receiptId: randomUUID(),
      messageId: randomUUID(),
      cursor: 10 * round + 2,
      nativeTurn: round,
      nativeTurnStartSequence: 10 * round,
      runId: dEntryGoalRunId(scope, ref),
    };
  }

  it('Goal arms one exact slot, binds native rounds and denies new attempts on an earlier round', async () => {
    const f = await setup();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 1);
    const submitted = goalRequest();
    const reserve = () =>
      queue.reserveGoal(host, f.context, f.a, submitted, signal);
    const reserved = (await Promise.all([reserve(), reserve()])).filter(
      (value) => value !== null,
    );
    expect(reserved).toHaveLength(1);
    const activation = reserved[0]!;
    expect(activation.scope.loginSessionId).toBe(f.context.sessionId);
    expect(activation.scope.host).toEqual(host);
    expect(activation.request).toEqual(submitted.mutation);
    expect(activation.state).toBe('dispatching');
    expect(
      await queue.readGoalActivationCurrent(host, activation, signal),
    ).toBe(true);
    expect(
      await queue.reserveGoal(host, f.context, f.b, goalRequest(), signal),
    ).toBeNull();
    expect((await queue.read(f.context)).tasks).toEqual([]);
    expect(
      await db`select stage from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ stage: 'dispatching' }]);

    const mutation = goalMutation(activation);
    const first = goalRound(mutation, 1);
    const second = goalRound(mutation, 2);
    expect(await queue.recordGoalRound(host, activation, first)).toBe(false);
    expect(
      await queue.recordGoalMutation(host, activation, {
        ...mutation,
        maxRounds: 3,
      }),
    ).toBe(false);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    expect(await queue.recordGoalRound(host, activation, second)).toBe(false);
    expect(await queue.recordGoalRound(host, activation, first)).toBe(true);

    const nativeInstanceId = (await f.hostStore.read(host.personId))!.jobId!;
    const attempt = {
      ...first,
      nativeAttemptId: randomUUID(),
      nativeAttemptCursor: first.cursor,
      nativeInstanceId,
    };
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        { ...attempt, nativeInstanceId: randomUUID() },
        signal,
      ),
    ).toBe(false);
    expect(await queue.recordGoalModelAttempt(host, f.a, attempt, signal)).toBe(
      true,
    );
    expect((await queue.readGoalModelAdmission(host, f.a, attempt))?.id).toBe(
      activation.scope.executionId,
    );
    expect(
      await queue.readGoalModelAdmission(host, f.a, {
        ...attempt,
        nativeAttemptCursor: first.cursor + 1,
      }),
    ).toBeNull();

    expect(await queue.recordGoalRound(host, activation, second)).toBe(true);
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        { ...attempt, nativeAttemptId: randomUUID() },
        signal,
      ),
    ).toBe(false);
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        {
          ...second,
          nativeAttemptId: attempt.nativeAttemptId,
          nativeAttemptCursor: second.cursor,
          nativeInstanceId,
        },
        signal,
      ),
    ).toBe(false);
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        {
          ...second,
          nativeAttemptId: randomUUID(),
          nativeAttemptCursor: second.cursor,
          nativeInstanceId,
        },
        signal,
      ),
    ).toBe(true);
    expect(await queue.readHostActivity(host)).toEqual({
      active: 1,
      queued: 0,
      uncertain: 0,
    });
    expect(
      await db`select message_id,cursor from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ message_id: first.messageId, cursor: String(first.cursor) }]);

    expect(await queue.fenceGoalClose(host, activation)).toBe(true);
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'accepted', receipts: [first, second] },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(
      await queue.settleGoal(host, activation, {
        ...close,
        acceptance: {
          kind: 'accepted',
          receipts: [{ ...first, receiptId: randomUUID() }, second],
        },
      }),
    ).toBe('unverified');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(await reserve()).toBeNull();
  });

  it('distinguishes a temporary physical lease from withdrawal of a Goal activation', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    );
    if (!activation) throw Error('fixture_goal_reservation');

    const mutation = goalMutation(activation);
    const leaseOwner = randomUUID();
    const { db } = isolated;
    await db`update person_virtual_machines set lease_owner=${leaseOwner},
      lease_expires_at=clock_timestamp()+interval '1 minute'
      where person_id=${host.personId}`;
    try {
      await expect(
        queue.readGoalActivationCurrent(host, activation, signal),
      ).rejects.toBeInstanceOf(DEntryAccountHostLeaseBusy);
      await expect(
        queue.recordGoalMutation(host, activation, mutation, signal),
      ).rejects.toBeInstanceOf(DEntryAccountHostLeaseBusy);
    } finally {
      await db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
        where person_id=${host.personId} and lease_owner=${leaseOwner}`;
    }

    await expect(
      queue.readGoalActivationCurrent(host, activation, signal),
    ).resolves.toBe(true);
    await expect(
      queue.recordGoalMutation(host, activation, mutation, signal),
    ).resolves.toBe(true);
    await revokeSession(f.login.token);
    await expect(
      queue.readGoalActivationCurrent(host, activation, signal),
    ).resolves.toBe(false);
  });

  it('Goal preserves an exact mutation receipt after login revocation and settles only explicit no-input join', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    await queue.assertGoalActivationCurrent(host, activation, signal);
    const mutation = goalMutation(activation);
    await revokeSession(f.login.token);
    expect(
      await queue.readGoalActivationCurrent(host, activation, signal),
    ).toBe(false);
    await expect(
      queue.assertGoalActivationCurrent(host, activation, signal),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(await queue.fenceGoalClose(host, activation)).toBe(true);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    expect(
      await queue.recordGoalRound(host, activation, goalRound(mutation, 1)),
    ).toBe(false);
    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'none' },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(
      await queue.settleGoal(host, activation, { ...close, mutation: null }),
    ).toBe('unverified');
    expect(await f.state(activation.scope.executionId)).toBe('uncertain');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(
      await isolated.db`select stage,message_id from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ stage: 'finished', message_id: null }]);

    const login = await createSession(host.personId);
    const current = (await authenticateSession(login.token, {
      organizationId: host.organizationId,
      workspaceId: f.a.workspaceId,
    }))!;
    const resumed = (await queue.reserveGoal(
      host,
      current,
      f.a,
      {
        requestId: randomUUID(),
        mutation: { operation: 'resume', goalId: mutation.goalId, revision: 1 },
      },
      signal,
    ))!;
    expect(
      await queue.recordGoalMutation(host, resumed, {
        ...mutation,
        scope: resumed.scope,
        operation: 'resume',
      }),
    ).toBe(false);
    await queue.fenceGoalClose(host, resumed);
    expect(
      await queue.settleGoal(host, resumed, {
        scope: resumed.scope,
        mutation: null,
        acceptance: { kind: 'none' },
        join: { receiptId: randomUUID(), joined: true },
      }),
    ).toBe('settled');
  });

  it('Goal durably accounts for an input racing close and retains its slot until A2 and A5 are settled', async () => {
    const f = await setup();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    const activation = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    const mutation = goalMutation(activation);
    const first = goalRound(mutation, 1);
    const second = goalRound(mutation, 2);
    await queue.recordGoalMutation(host, activation, mutation);
    await queue.recordGoalRound(host, activation, first);
    const jobId = (await f.hostStore.read(host.personId))!.jobId!;
    const operationId = randomUUID();
    await f.hostStore.withWriter(host, ({ tx }) =>
      recordDEntryA2Write(tx, host, jobId, f.a, operationId),
    );
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${first.runId},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${first.runId},${db.json({ employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId } })})`;
    await queue.fenceGoalClose(host, activation);
    expect(await queue.recordGoalRound(host, activation, second)).toBe(false);
    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'accepted', receipts: [first, second] },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(await queue.settleGoal(host, activation, close)).toBe('pending');
    expect((await queue.listGoalActivations(host))[0]?.rounds).toEqual([
      first,
      second,
    ]);
    expect(await queue.settleRetiredGoals(host, signal)).toBe(0);
    await db`update allrice_runs set state='succeeded' where id=${first.runId}`;
    expect(await queue.settleRetiredGoals(host, signal)).toBe(0);
    await db.begin((tx) =>
      finishDEntryA2Write(tx, host, jobId, f.a.nativeSessionId, operationId),
    );
    expect(await queue.settleRetiredGoals(host, signal)).toBe(1);
    expect(await queue.readHostActivity(host)).toEqual({
      active: 0,
      queued: 0,
      uncertain: 0,
    });
    expect(await f.state(activation.scope.executionId)).toBe('failed');
  });

  it('Goal holds unknown predecessor work and uses exact A3 job join to settle without replay', async () => {
    const unknown = await setup();
    const { db } = isolated;
    const unknownQueue = createDEntryTaskQueue(db, unknown.hostStore);
    await unknownQueue.configureAccount(unknown.initial.personId, 1);
    const uncertain = (await unknownQueue.reserveGoal(
      unknown.initial,
      unknown.context,
      unknown.a,
      goalRequest(),
      signal,
    ))!;
    const later = await unknown.takeover(true);
    expect(await unknownQueue.recoverNext(later)).toBeNull();
    expect(await unknownQueue.settleRetiredGoals(later, signal)).toBe(0);
    expect(
      await unknownQueue.reserveGoal(
        later,
        unknown.context,
        unknown.b,
        goalRequest(),
        signal,
      ),
    ).toBeNull();
    expect(
      (
        await unknownQueue.listGoalActivations(later, {
          previousGenerations: true,
        })
      )[0]?.scope,
    ).toEqual(uncertain.scope);

    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    const original = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    const jobId = (await f.hostStore.read(host.personId))!.jobId!;
    const receiptId = randomUUID();
    const proof = { kind: 'job-joined' as const, host, jobId, receiptId };
    expect(
      await f.hostStore.confirmStopped({ ...proof, jobId: randomUUID() }),
    ).toBe(false);
    expect(await f.hostStore.confirmStopped(proof)).toBe(true);
    const successor = await f.hostStore.reserve(host);
    expect(successor.kind).toBe('launch');
    const key = successor.record.key;
    await f.hostStore.registerJob(key, randomUUID());
    const candidates = await f.hostStore.readRecoveryCandidates(key);
    expect(candidates.map((candidate) => candidate.executionId)).toEqual([
      original.scope.executionId,
    ]);
    await f.hostStore.recordRecovery(key, candidates[0]!, {
      state: 'needs-reconciliation',
    });
    await f.hostStore.publishReady(key);
    expect(await queue.recoverNext(key)).toBeNull();
    expect(await queue.settleRetiredGoals(key, signal)).toBe(1);
    expect(
      await db`select generation,stage,recovery,recovery_generation from allrice_d_entry_account_execution_fences
      where execution_id=${original.scope.executionId}`,
    ).toEqual([
      {
        generation: host.generation,
        stage: 'finished',
        recovery: 'finished',
        recovery_generation: key.generation,
      },
    ]);
    expect(
      await queue.reserveGoal(
        key,
        f.context,
        f.a,
        goalRequest(original.requestId),
        signal,
      ),
    ).toBeNull();
    expect(
      await queue.reserveGoal(key, f.context, f.a, goalRequest(), signal),
    ).not.toBeNull();
  });

  it.each(['exact', 'missing', 'other organization'] as const)(
    'Goal physical-stop recovery after epoch advancement requires an %s terminal audit',
    async (evidence) => {
      const f = await setup();
      const { db } = isolated;
      const host = f.initial;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const goal = (await queue.reserveGoal(
        host,
        f.context,
        f.a,
        goalRequest(),
        signal,
      ))!;
      const jobId = (await f.hostStore.read(host.personId))!.jobId!;
      const write = randomUUID();
      await f.hostStore.withWriter(host, ({ tx }) =>
        recordDEntryA2Write(tx, host, jobId, f.a, write),
      );
      const auditId = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set phase='stopped',
          stopped_at=clock_timestamp(), egress_receipt=null
          where person_id=${host.personId}`;
        if (evidence !== 'missing') {
          await tx`insert into person_vm_audit
            (vm_id,person_id,organization_id,lease_epoch,request_id,action,result)
            values (${host.vmId},${host.personId},
              ${evidence === 'exact' ? host.organizationId : randomUUID()},
              ${host.leaseEpoch},${auditId},'stop.owner-joined','succeeded')`;
        }
      });
      const proof = {
        kind: 'vm-stopped' as const,
        host,
        receiptId: auditId,
      };
      const nextVm = {
        ...host,
        instanceId: randomUUID(),
        leaseEpoch: host.leaseEpoch + 1,
      };
      await db`update person_virtual_machines set phase='running',
        instance_id=${nextVm.instanceId}, lease_epoch=${nextVm.leaseEpoch},
        stopped_at=null, egress_receipt='{}' where person_id=${host.personId}`;

      expect(
        await f.hostStore.confirmStopped({
          ...proof,
          host: { ...host, instanceId: nextVm.instanceId },
        }),
      ).toBe(false);
      expect((await f.hostStore.read(host.personId))?.phase).toBe('running');
      expect(
        await f.hostStore.confirmStopped({ ...proof, receiptId: randomUUID() }),
      ).toBe(false);
      const observed = await f.hostStore.readPhysicalStop(host);
      if (evidence === 'exact') {
        expect(observed).toEqual(proof);
        expect(await f.hostStore.confirmStopped(observed!)).toBe(true);
      } else {
        expect(observed).toBeNull();
        expect(await f.hostStore.confirmStopped(proof)).toBe(false);
        expect((await f.hostStore.read(host.personId))?.phase).toBe('running');
      }
      const [row] =
        await db`select input->'retired' as retired from allrice_d_entry_task_queue
        where id=${goal.scope.executionId}`;
      const [a2] =
        await db`select completion_kind,stop_receipt from allrice_d_entry_a2_write_operations
        where operation_id=${write}`;
      if (evidence === 'exact') {
        expect(row?.retired).toEqual({
          generation: host.generation,
          vmId: host.vmId,
          instanceId: host.instanceId,
          leaseEpoch: host.leaseEpoch,
          kind: 'vm-stopped',
          jobId,
          receiptId: auditId,
        });
        expect(a2).toEqual({
          completion_kind: 'vm-stopped',
          stop_receipt: auditId,
        });
      } else {
        expect(row?.retired).toBeNull();
        expect(a2).toEqual({ completion_kind: null, stop_receipt: null });
        return;
      }
      const successor = await f.hostStore.reserve(nextVm);
      expect(successor.kind).toBe('launch');
      const next = successor.record.key;
      await f.hostStore.registerJob(next, randomUUID());
      const [original] = await f.hostStore.readRecoveryCandidates(next);
      expect(original?.executionId).toBe(goal.scope.executionId);
      await f.hostStore.recordRecovery(next, original!, {
        state: 'needs-reconciliation',
      });
      await f.hostStore.publishReady(next);
      expect(await queue.settleRetiredGoals(next, signal)).toBe(1);
      expect(await f.hostStore.confirmStopped(proof)).toBe(false);
      expect((await f.hostStore.read(host.personId))?.key).toEqual(next);
    },
  );

  it('Goal preserves the exact pause intent when the Worker loses its Guest call', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    const mutation = goalMutation(activation);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    const pause = {
      expected: { id: mutation.goalId, revision: mutation.revision },
      line: '/goal pause',
    };
    expect(
      await queue.fenceGoalClose(host, activation, {
        ...pause,
        expected: { ...pause.expected, revision: pause.expected.revision + 1 },
      }),
    ).toBe(false);
    expect(await queue.fenceGoalClose(host, activation, pause)).toBe(true);

    const reloaded = createDEntryTaskQueue(isolated.db, f.hostStore);
    const [ticket] = await reloaded.listGoalActivations(host);
    expect(ticket).toMatchObject({
      state: 'uncertain',
      pause: { ...pause, scope: activation.scope },
    });
    expect(await reloaded.fenceGoalClose(host, ticket!)).toBe(false);
    expect(
      await reloaded.fenceGoalClose(host, ticket!, {
        ...pause,
        line: '/goal stop',
      }),
    ).toBe(false);
    expect(await reloaded.fenceGoalClose(host, ticket!, pause)).toBe(true);

    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'none' },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(await reloaded.settleGoal(host, ticket!, close, 'revoke')).toBe(
      'unverified',
    );
    expect(await f.state(activation.scope.executionId)).toBe('uncertain');
    expect(await reloaded.settleGoal(host, ticket!, close, 'pause')).toBe(
      'settled',
    );
  });

  it('keeps A4 capacity and the A3 fence until the original and delegated A5 effects settle', async () => {
    const f = await setup();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await f.prompt(f.a);
    await f.prompt(f.b);

    async function activeAttempt() {
      const reserved = (await queue.reserve(host))!;
      const task = (await queue.arm(host, reserved, 'dispatch'))!;
      const receipt = acceptance(task);
      expect(await queue.accepted(host, task, receipt)).toBe(true);
      return {
        task,
        receipt,
        finish: () =>
          queue.terminal(host, task, 'succeeded', receipt.receiptId, receipt),
      };
    }
    const a = await activeAttempt();
    const b = await activeAttempt();
    expect(a.task.nativeSessionId).toBe(f.a.nativeSessionId);
    expect(b.task.nativeSessionId).toBe(f.b.nativeSessionId);

    const childRun = randomUUID(),
      charge = randomUUID(),
      pending = randomUUID(),
      unknown = randomUUID();
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${childRun},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    const child = {
      ...f.a,
      nativeSessionId: randomUUID(),
      parentNativeSessionId: f.a.nativeSessionId,
    };
    await db`insert into allrice_d_entry_business_run_origins (run_id, origin)
      values (${childRun},${db.json({ employee: { session: child, rootNativeSessionId: f.a.nativeSessionId } })})`;
    await db`insert into allrice_model_gateway_calls (id,native_key,person_id,organization_id,binding,request_digest)
      values (${charge},${randomUUID()},${host.personId},${host.organizationId},${db.json({ execution: { runId: childRun } })},'fixture')`;
    await db`insert into allrice_model_gateway_attempts (id,call_id,person_id,owner_id,kind,protocol)
      values (${pending},${charge},${host.personId},'fixture','model','opaque'),
        (${unknown},${charge},${host.personId},'fixture','model','opaque')`;
    expect(await a.finish()).toBe(false);
    expect(await b.finish()).toBe(true);
    await db`update allrice_runs set state='succeeded' where id=${childRun}`;
    expect(await a.finish()).toBe(false);
    await db`update allrice_model_gateway_attempts set closed_at=clock_timestamp(),receipt='{"outcome":"closed"}'
      where id=${pending}`;
    await db`update allrice_model_gateway_attempts set closed_at=clock_timestamp(),receipt='{"outcome":"unknown"}'
      where id=${unknown}`;
    await db`insert into allrice_model_gateway_slots (person_id,slot,attempt_id,owner_id)
      values (${host.personId},1,${unknown},'fixture')`;
    expect(await a.finish()).toBe(false);
    expect(await f.state(a.task.id)).toBe('running');
    const stage =
      () => db`select stage from allrice_d_entry_account_execution_fences
      where person_id=${host.personId} and generation=${host.generation} and execution_id=${a.task.id}`;
    expect(await stage()).toEqual([{ stage: 'accepted' }]);

    await db`update allrice_model_gateway_attempts set recovery_evidence_ref='exact-transport-join'
      where id=${unknown}`;
    expect(await a.finish()).toBe(false);
    await db`delete from allrice_model_gateway_slots where attempt_id=${unknown}`;
    expect(await a.finish()).toBe(true);
    expect(await f.state(a.task.id)).toBe('succeeded');
    expect(await stage()).toEqual([{ stage: 'finished' }]);
  });

  it('shares N across employees and schedules, admits the oldest eligible task and serializes a Session', async () => {
    const f = await setup();
    expect((await f.queue.read(f.context)).activeLimit).toBe(4);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 0,
      active: 0,
      uncertain: 0,
    });
    await f.queue.configureAccount(f.initial.personId, 2);
    const a1 = await f.prompt(f.a);
    const a2 = await f.prompt(f.a);
    const a3 = await f.employeeA();
    const submissions = await Promise.all([
      f.submitScheduled(f.b),
      f.prompt(a3),
    ]);
    const worker = f.worker();
    const dispatched = await Promise.all(
      Array.from({ length: 8 }, () => worker.dispatchOne(signal)),
    );
    expect(dispatched.filter(Boolean)).toHaveLength(2);
    const sent = f.send.mock.calls.map(([task]) => task);
    expect(sent.map((task) => task.id)).toContain(a1.id);
    expect(sent.map((task) => task.id)).not.toContain(a2.id);
    expect(
      submissions.some(({ id }) => sent.some((task) => task.id === id)),
    ).toBe(true);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 2,
      active: 2,
      uncertain: 0,
    });

    await f.queue.configureAccount(f.initial.personId, 1);
    expect((await f.queue.read(f.context)).activeLimit).toBe(1);
    const first = sent.find((task) => task.id === a1.id)!;
    const other = sent.find((task) => task.id !== a1.id)!;
    await expect(
      worker.finish(first, {
        ...witness(first),
        kind: 'succeeded',
        acceptance: acceptance(first),
      }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      worker.finish(other, {
        ...witness(other),
        kind: 'succeeded',
        acceptance: acceptance(other),
      }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send.mock.lastCall![0].id).toBe(a2.id);
  }, 30_000);

  it('accepts only login-bound Goal source records and keeps them out of legacy dispatch', async () => {
    const f = await setup();
    const task = await f.prompt(f.a);
    const update = (source: string, session: string | null) => isolated.db`
      update allrice_d_entry_task_queue
      set source=${source},login_session_id=${session}
      where id=${task.id} returning id`;
    const sessionId = f.context.sessionId!;
    await expect(update('unsupported', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_source_check',
    });
    await expect(update('goal', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_goal_login_check',
    });
    await expect(update('schedule', sessionId)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_goal_login_check',
    });
    await expect(update('prompt', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_goal_login_check',
    });
    await expect(
      isolated.db`update allrice_d_entry_task_queue
        set dispatch_position=position-1 where id=${task.id}`,
    ).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_check',
    });
    await expect(update('goal', sessionId)).resolves.toEqual([{ id: task.id }]);
    expect((await f.queue.read(f.context)).tasks).toEqual([]);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 0,
      active: 0,
      uncertain: 0,
    });
    await isolated.db`update allrice_d_entry_task_queue
      set native_message_id='goal-evidence', native_cursor=9 where id=${task.id}`;
    expect(await f.queue.readHostActivity(f.initial)).toMatchObject({
      queued: 1,
    });
    const scheduled = await f.submitScheduled(f.a);
    expect(await f.queue.reserve(f.initial)).toBeNull();
    await isolated.db`update allrice_d_entry_task_queue
      set native_message_id=null, native_cursor=null where id=${task.id}`;
    await expect(f.queue.cancel(f.context, task.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await f.queue.reserve(f.initial)).toMatchObject({
      id: scheduled.id,
    });
    expect(await f.state(task.id)).toBe('queued');
  });

  it('returns excess unarmed reservations to the queue when the limit is lowered', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 2);
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.b);
    const firstTicket = await f.queue.reserve(f.initial);
    const secondTicket = await f.queue.reserve(f.initial);
    expect(firstTicket?.id).toBe(first.id);
    expect(secondTicket?.id).toBe(second.id);
    await f.queue.configureAccount(f.initial.personId, 1);
    await expect(
      f.queue.arm(f.initial, secondTicket!, 'dispatch'),
    ).resolves.toBeNull();
    expect(await f.state(second.id)).toBe('queued');
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(false);
    expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([first.id]);
  }, 30_000);

  it('commits A4 native receipts together with the real A3 execution fence', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const first = await queue.enqueuePrompt(
      f.context,
      f.a,
      { requestId: randomUUID(), input: {} },
      signal,
    );
    const info = () => queue.readPromptAcceptance(f.context, f.a, first.id);
    const stage = async () => {
      const [row] = await isolated.db`select stage,message_id,cursor
        from allrice_d_entry_account_execution_fences where execution_id=${first.id}`;
      return row;
    };
    expect(await info()).toEqual({ state: 'queued', nativeAccepted: false });
    const reserved = (await queue.reserve(f.initial))!;
    expect(reserved.id).toBe(first.id);
    expect(await stage()).toBeUndefined();
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    expect(await info()).toEqual({
      state: 'dispatching',
      nativeAccepted: false,
    });
    expect(await stage()).toMatchObject({
      stage: 'dispatching',
      message_id: null,
    });
    const receipt = {
      receiptId: 'native-inbox',
      messageId: 'native-message',
      cursor: 13,
    };
    await expect(queue.accepted(f.initial, armed, receipt)).resolves.toBe(true);
    expect(await info()).toEqual({ state: 'running', nativeAccepted: true });
    expect(await stage()).toMatchObject({
      stage: 'accepted',
      message_id: receipt.messageId,
    });
    const [accepted] = await queue.readActiveAttempts(f.initial);
    await expect(
      queue.terminal(f.initial, accepted!, 'succeeded', 'native-terminal'),
    ).resolves.toBe(true);
    expect(await stage()).toMatchObject({
      stage: 'finished',
      message_id: receipt.messageId,
    });
  });

  it('rolls back adoption without an A3 recovery decision and adopts the same native message once proved', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const job = await f.prompt(f.a);
    const reserved = (await queue.reserve(f.initial))!;
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const receipt = acceptance(armed);
    await expect(queue.accepted(f.initial, armed, receipt)).resolves.toBe(true);
    const replacement = await f.takeover(true);
    const fences =
      () => isolated.db`select generation,stage,message_id,cursor,superseded_by
      from allrice_d_entry_account_execution_fences where execution_id=${job.id}`;

    await expect(queue.recoverNext(replacement)).resolves.toBeNull();
    expect(await f.state(job.id)).toBe('running');
    expect(await fences()).toEqual([
      expect.objectContaining({
        generation: f.initial.generation,
        stage: 'accepted',
        message_id: receipt.messageId,
        superseded_by: null,
      }),
    ]);
    const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(prior?.executionId).toBe(job.id);
    await f.hostStore.recordRecovery(replacement, prior!, {
      state: 'resume-native',
      cursor: receipt.cursor,
    });
    await expect(queue.recoverNext(replacement)).resolves.toMatchObject({
      kind: 'reconcile',
      task: {
        id: job.id,
        generation: replacement.generation,
        attempt: { attemptId: receipt.attemptId, messageId: receipt.messageId },
      },
    });
    expect(await f.state(job.id)).toBe('recovering');
    expect(await fences()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          generation: f.initial.generation,
          superseded_by: replacement.generation,
        }),
        expect.objectContaining({
          generation: replacement.generation,
          stage: 'accepted',
          message_id: receipt.messageId,
          superseded_by: null,
        }),
      ]),
    );
    await expect(queue.recoverNext(replacement)).resolves.toBeNull();
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it('authorizes continuation only from the joined original acceptance and its current durable arm', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const requestId = randomUUID();
    const ticket = await f.prompt(f.a, requestId);
    const reserved = (await queue.reserve(f.initial))!;
    const first = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const messageId = randomUUID();
    const acceptance = { receiptId: messageId, messageId, cursor: 9 };
    await queue.accepted(f.initial, first, acceptance);
    const replacement = await f.takeover(true);
    const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(prior?.executionId).toBe(ticket.id);
    await expect(readAccountRecoveryPrompt(f.a, prior!, signal)).resolves.toBe(
      requestId,
    );
    await expect(
      readAccountRecoveryPrompt(f.a, { ...prior!, cursor: 8 }, signal),
    ).resolves.toBeNull();
    const { db } = isolated;
    const delegated = randomUUID();
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${delegated},${replacement.organizationId},${f.a.workspaceId},${replacement.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${delegated},${db.json({
        employee: {
          session: {
            ...f.a,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: f.a.nativeSessionId,
          },
          rootNativeSessionId: f.a.nativeSessionId,
        },
      })})`;
    await expect(
      readAccountRecoveryPrompt(f.a, prior!, signal),
    ).resolves.toBeNull();
    await db`update allrice_runs set state='succeeded' where id=${delegated}`;
    await f.hostStore.recordRecovery(replacement, prior!, {
      state: 'resume-native',
      cursor: acceptance.cursor,
    });
    const reclaimed = await queue.recoverNext(replacement);
    if (reclaimed?.kind !== 'reconcile')
      throw Error('lost native recovery arm');
    expect(await readAccountRecoveryDecision(replacement, reclaimed.task)).toBe(
      true,
    );
    const checkpoint = {
      checkpointId: 'a'.repeat(64),
      source: reclaimed.task.attempt!,
      evidenceId: messageId,
    };
    const current = createAccountRecoveryAuthority(f.hostStore).withCurrent;
    const resumed = vi.fn(async () => messageId);
    await expect(
      current(replacement, f.a, reclaimed.task, checkpoint, signal, resumed),
    ).rejects.toThrow();
    const armed = (await queue.arm(
      replacement,
      reclaimed.task,
      'resume',
      checkpoint,
    ))!;
    await db`update allrice_runs set state='running' where id=${delegated}`;
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).rejects.toThrow();
    expect(resumed).not.toHaveBeenCalled();
    await db`update allrice_runs set state='succeeded' where id=${delegated}`;
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).resolves.toBe(messageId);
    await revokeSession(f.login.token);
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).rejects.toThrow();
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it('linearizes cancellation against a claim and projects neither input nor native identifiers', async () => {
    const f = await setup();
    const first = await f.prompt(f.a);
    const view = await f.queue.read(f.context);
    expect(view.tasks).toEqual([
      expect.objectContaining({
        id: first.id,
        state: 'queued',
        threadId: f.a.threadId,
      }),
    ]);
    expect(JSON.stringify(view)).not.toContain('private prompt');
    expect(JSON.stringify(view)).not.toContain(f.a.nativeSessionId);
    expect(
      await f.queue.read(f.context, undefined, f.b.threadId),
    ).toMatchObject({ tasks: [] });

    const [cancel, reserved] = await Promise.all([
      f.queue.cancel(f.context, first.id),
      f.queue.reserve(f.initial),
    ]);
    if (cancel === 'cancelled') {
      expect(reserved).toBeNull();
      expect(await f.queue.cancel(f.context, first.id)).toBe('cancelled');
    } else {
      expect(reserved?.id).toBe(first.id);
      expect(await f.queue.arm(f.initial, reserved!, 'dispatch')).toMatchObject(
        { id: first.id },
      );
    }
    const second = await f.prompt(f.b);
    await expect(f.queue.cancel(f.context, second.id)).resolves.toBe(
      'cancelled',
    );
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    expect((await reloaded.reserve(f.initial))?.id).not.toBe(second.id);
  }, 30_000);

  it('rechecks the complete account page when an employee is withdrawn after its rows were read', async () => {
    const f = await setup();
    const task = await f.prompt(f.b);
    const db = isolated.db;
    let withdrew = false;
    const exposed = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'begin')
          return Reflect.get(target, property, receiver);
        return (read: (tx: TransactionSql) => Promise<unknown>) =>
          db.begin((tx) =>
            read(
              new Proxy(tx, {
                apply(query, receiver, args) {
                  const result = Reflect.apply(query, receiver, args);
                  const [parts] = args;
                  if (
                    !Array.isArray(parts) ||
                    !parts.some(
                      (part) =>
                        typeof part === 'string' &&
                        part.includes('order by q.position limit 101'),
                    )
                  )
                    return result;
                  return Promise.resolve(result).then(async (rows) => {
                    expect(rows).toContainEqual(
                      expect.objectContaining({ id: task.id }),
                    );
                    await db`update allrice_employee_instances set archived_at=clock_timestamp()
                  where id=${f.b.employeeInstanceId}`;
                    withdrew = true;
                    return rows;
                  });
                },
              }),
            ),
          );
      },
    });
    const context = { ...f.context, workspaceId: null };
    await expect(
      createDEntryTaskQueue(exposed).read(context),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(withdrew).toBe(true);
    await expect(f.queue.read(context)).resolves.toMatchObject({ tasks: [] });
  }, 30_000);

  it('scopes state and mutations to the current account and deduplicates exact submissions', async () => {
    const a = await setup();
    const b = await setup();
    const request = randomUUID();
    const original = await a.prompt(a.a, request);
    expect(await a.prompt(a.a, request)).toEqual(original);
    await expect(a.prompt(a.a, request, 'different')).rejects.toThrow(
      'D_ENTRY_TASK_REQUEST_CONFLICT',
    );
    await expect(b.queue.cancel(b.context, original.id)).rejects.toThrow(
      'not_found',
    );
    await expect(b.queue.read(b.context)).resolves.toMatchObject({ tasks: [] });
    expect(() =>
      b.queue.enqueuePrompt(
        b.context,
        a.a,
        { requestId: request, input: {} },
        signal,
      ),
    ).toThrow('authorization_denied');
    const other = await b.prompt(b.a, request);
    expect(other.id).not.toBe(original.id);
    const positions = await isolated.db<{ position: string }[]>`select position
      from allrice_d_entry_task_queue where id in ${isolated.db([other.id, original.id])}`;
    expect(positions.map(({ position }) => position)).toEqual(['1', '1']);
    await a.queue.configureAccount(a.initial.personId, 1);
    await b.queue.configureAccount(b.initial.personId, 1);
    const rows = await Promise.all([
      a.queue.reserve(a.initial),
      b.queue.reserve(b.initial),
    ]);
    expect(rows.map((row) => row?.id)).toEqual([original.id, other.id]);
  }, 30_000);

  it('reclaims an exact dispatch arm after its PG commit reply is lost before any native call', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const ticket = await f.prompt(f.a);
    const worker = f.worker();
    const arm = f.queue.arm.bind(f.queue);
    vi.spyOn(f.queue, 'arm').mockImplementationOnce(async (...args) => {
      expect(await arm(...args)).not.toBeNull();
      throw Object.assign(Error('lost arm commit reply'), {
        code: 'CONNECTION_CLOSED',
      });
    });

    await expect(worker.dispatchOne(signal)).rejects.toMatchObject({
      code: 'CONNECTION_CLOSED',
    });
    expect(await f.state(ticket.id)).toBe('dispatching');
    expect(f.send).not.toHaveBeenCalled();
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(await f.state(ticket.id)).toBe('queued');
    expect(f.send).not.toHaveBeenCalled();
    await isolated.db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()
      where id=${ticket.id}`;
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(await f.state(ticket.id)).toBe('running');
  }, 30_000);

  it('keeps watching other eligible work after recording an unconfirmed dispatch', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 2);
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.b);
    const failure = Error('lost native prompt reply');
    f.send.mockRejectedValueOnce(failure);
    const report = vi.fn();
    const worker = f.worker(undefined, undefined, report);

    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(await f.state(first.id)).toBe('uncertain');
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: first.id }),
      failure,
    );
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    await worker.observeRunning(signal);
    expect(await f.state(first.id)).toBe('uncertain');
    expect(await f.state(second.id)).toBe('running');
    expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([
      first.id,
      second.id,
    ]);
  }, 30_000);

  it('requeues a fenced prior reservation without replaying an ambiguous inbox write', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const old = await f.queue.reserve(f.initial);
    const newHost = await f.takeover();
    await expect(f.queue.arm(f.initial, old!, 'dispatch')).resolves.toBeNull();
    const current = f.worker(newHost);
    await expect(current.recoverOne(signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    f.send.mockRejectedValueOnce(Error('lost inbox ACK'));
    await expect(current.dispatchOne(signal)).rejects.toThrow('lost inbox ACK');
    const dispatched = f.send.mock.lastCall![0];
    expect(dispatched.id).toBe(job.id);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.prompt(f.b);
    await expect(current.dispatchOne(signal)).resolves.toBe(false);

    const nextHost = await f.takeover(true);
    expect(nextHost.leaseEpoch).toBe(newHost.leaseEpoch);
    const next = f.worker(nextHost);
    f.observe.mockRejectedValueOnce(Error('Guest read interrupted'));
    await expect(next.recoverOne(signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    await expect(next.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      current.finish(dispatched, {
        ...witness(dispatched),
        kind: 'succeeded',
        acceptance: acceptance(dispatched),
      }),
    ).resolves.toBe(false);
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
      retryable: true,
    }));
    await expect(next.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    // Simulate a later scheduler tick when both Session heads are already eligible.
    await isolated.db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()
      where id=${job.id}`;
    const unrelated = await next.dispatchOne(signal);
    expect(unrelated).toBe(true);
    const sent = f.send.mock.lastCall![0];
    expect(sent.id).not.toBe(job.id);
    await next.finish(sent, {
      ...witness(sent),
      kind: 'succeeded',
      acceptance: acceptance(sent),
    });
    await vi.waitFor(
      async () => {
        expect(await next.dispatchOne(signal)).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(f.send.mock.lastCall![0].id).toBe(job.id);
    expect(f.send.mock.lastCall![0].attempt?.attemptId).not.toBe(
      dispatched.attempt?.attemptId,
    );
  }, 30_000);

  it('fences submissions during physical idle-stop and reclaims an unarmed ticket in the same Host', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const abandoned = await f.queue.reserve(f.initial);
    expect(abandoned?.id).toBe(job.id);
    const freezeOwner = randomUUID();
    await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
      lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
    expect(await f.queue.readHostActivity(f.initial, randomUUID())).toBeNull();
    expect(await f.queue.readHostActivity(f.initial, freezeOwner)).toEqual({
      queued: 0,
      active: 1,
      uncertain: 0,
    });
    await expect(f.prompt(f.b)).rejects.toThrow('D_ENTRY_TASK_VM_TRANSITION');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    const reclaimed = await reloaded.reserve(f.initial);
    expect(reclaimed?.id).toBe(job.id);
    expect(reclaimed?.claimId).not.toBe(abandoned?.claimId);
    expect(await f.queue.arm(f.initial, abandoned!, 'dispatch')).toBeNull();
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);

  it.each(['prompt', 'goal'] as const)(
    'keeps dispatch available after replacement with an old unarmed %s reservation',
    async (source) => {
      const f = await setup();
      await f.queue.configureAccount(f.initial.personId, 1);
      const old = await f.prompt(f.a);
      const oldReservation = await f.queue.reserve(f.initial);
      expect(oldReservation?.id).toBe(old.id);
      if (source === 'goal') {
        await isolated.db`update allrice_d_entry_task_queue
        set source='goal' where id=${old.id}`;
        await f.queue.configureAccount(f.initial.personId, 2);
        const current = await f.prompt(f.b);
        expect(await f.queue.reserve(f.initial)).toMatchObject({
          id: current.id,
        });
        await f.queue.configureAccount(f.initial.personId, 1);
        expect(await f.state(old.id)).toBe('reserved');
        expect(await f.state(current.id)).toBe('queued');
      }
      const replacement = await f.takeover(false, true);
      expect(replacement.vmId).not.toBe(f.initial.vmId);
      const next = await f.prompt(await f.employeeA());
      await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
      expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([next.id]);
      expect(await f.state(old.id)).toBe(
        source === 'goal' ? 'reserved' : 'failed',
      );
      await expect(
        f.queue.arm(f.initial, oldReservation!, 'dispatch'),
      ).resolves.toBeNull();
    },
    30_000,
  );

  it('commits the dispatch marker and execution fence together before original intake', async () => {
    const f = await setup();
    const queued = await f.prompt(f.a);
    const worker = f.worker();
    f.journal.mockImplementationOnce(() => {
      throw Error('fixture_execution_fence');
    });
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'fixture_execution_fence',
    );
    expect(await f.state(queued.id)).toBe('reserved');
    expect(f.send).not.toHaveBeenCalled();
    const journal =
      () => isolated.db`select evidence from a4_test_execution_journal
      where execution_id=${queued.id} order by evidence->>'state'`;
    expect(await journal()).toEqual([]);
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(await journal()).toEqual([
      { evidence: expect.objectContaining({ state: 'dispatching' }) },
      {
        evidence: expect.objectContaining({
          state: 'running',
          attempt: expect.objectContaining({
            cursor: 7,
            messageId: expect.any(String),
          }),
        }),
      },
    ]);
  }, 30_000);

  it('retries an expired physical freeze that still holds the A1 fence without passing a later input in the same Session', async () => {
    const f = await setup();
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.a);
    const other = await f.prompt(f.b);
    const owner = randomUUID();
    const withFrozenVm: typeof f.sessionAuthority.dispatch = async (
      ...args
    ) => {
      await isolated.db`update person_virtual_machines set lease_owner=${owner},
        lease_expires_at=clock_timestamp()-interval '1 second' where person_id=${f.initial.personId}`;
      return f.sessionAuthority.dispatch(...args);
    };
    await expect(
      f.worker(f.initial, withFrozenVm).dispatchOne(signal),
    ).rejects.toThrow('authorization_denied');
    expect(await f.state(first.id)).toBe('dispatching');
    expect(f.send).not.toHaveBeenCalled();
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const worker = f.worker();
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(await f.state(first.id)).toBe('queued');
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(f.send.mock.lastCall?.[0].id).toBe(other.id);
    expect(await f.state(second.id)).toBe('queued');
  }, 30_000);

  it('rejects no-intake evidence from a superseded Host even before the next Host adopts the task', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const original = await f.prompt(f.a);
    const ticket = await f.queue.reserve(f.initial);
    const armed = await f.queue.arm(f.initial, ticket!, 'dispatch');
    if (!armed) throw Error('fixture_arm');
    const next = await f.takeover(true);
    expect(next.leaseEpoch).toBe(f.initial.leaseEpoch);
    await expect(
      f.queue.noteNoAcceptance(f.initial, armed, {
        retryable: true,
        receiptId: null,
      }),
    ).resolves.toBe(false);
    const worker = f.worker(next);
    expect(await worker.recoverOne(signal)).toBe(true);
    expect(f.observe).toHaveBeenCalledOnce();
    expect(await f.state(original.id)).toBe('uncertain');
    await f.prompt(f.b);
    expect(await worker.dispatchOne(signal)).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it('recovers a joined lost ACK in the same generation and settles a late matching native terminal', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const ticket = await f.queue.reserve(f.initial);
    const armed = await f.queue.arm(f.initial, ticket!, 'dispatch');
    if (!armed) throw Error('fixture_arm');
    const worker = f.worker();
    expect(await worker.recheckUncertain(job.id, signal)).toBe(false);
    const accepted = await f.send(armed, signal);
    f.observe.mockResolvedValueOnce(accepted);
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    const [recovered] = await reloaded.readActiveAttempts(f.initial);
    expect(recovered).toEqual(armed);
    expect(await worker.recheckJoinedAttempt(recovered!, signal)).toBe(true);
    expect(await f.state(job.id)).toBe('running');
    const [running] = await reloaded.readActiveAttempts(f.initial);
    expect(await worker.recheckJoinedAttempt(running!, signal)).toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    expect(
      await worker.finish(armed, {
        ...witness(armed),
        kind: 'succeeded',
        acceptance: acceptance(armed),
      }),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('succeeded');
    expect(f.journal.mock.lastCall?.[0]).toMatchObject({
      state: 'succeeded',
      previousAttempt: { messageId: armed.attempt?.attemptId, cursor: 7 },
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('uses the durable checkpoint and keeps the slot if a resume was not accepted', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    f.send.mockRejectedValueOnce(Error('lost initial native ACK'));
    await expect(f.worker().dispatchOne(signal)).rejects.toThrow(
      'lost initial native ACK',
    );
    const original = f.send.mock.lastCall![0];
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'checkpoint',
      checkpointId: 'native-checkpoint-1',
      acceptance: { ...acceptance(task), attemptId: randomUUID() },
    }));
    f.resume.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
      retryable: false,
    }));
    await revokeSession(f.login.token);
    const host = await f.takeover(true);
    const worker = f.worker(host);
    await expect(worker.recoverOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    const [resumed, checkpoint] = f.resume.mock.lastCall!;
    expect(resumed.id).toBe(original.id);
    expect(resumed.attempt?.attemptId).not.toBe(original.attempt?.attemptId);
    expect(checkpoint).toBe('native-checkpoint-1');
    const rejected = {
      ...witness(resumed),
      kind: 'not-accepted' as const,
      retryable: true,
    };
    f.observe.mockResolvedValueOnce(rejected);
    f.resume.mockImplementationOnce(async (task) => {
      expect(task.checkpoint?.source.attemptId).toBe(
        original.attempt?.attemptId,
      );
      throw Error('lost resume reply');
    });
    await expect(worker.recheckUncertain(job.id, signal)).rejects.toThrow(
      'lost resume reply',
    );
    expect(
      f.journal.mock.calls.some(
        ([transition]) =>
          transition.state === 'dispatching' &&
          transition.notAcceptedReceiptId === rejected.receiptId &&
          transition.previousAttempt?.attemptId === resumed.attempt?.attemptId,
      ),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.submitScheduled(f.b);
    expect(await worker.dispatchOne(signal)).toBe(false);

    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'succeeded',
      acceptance: acceptance(task),
    }));
    await expect(worker.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('succeeded');
    expect(await worker.dispatchOne(signal)).toBe(true);
  }, 30_000);

  it('durably retains an immediate resume refusal and retries only its original checkpoint', async () => {
    const f = await setup();
    const job = await f.prompt(f.a);
    await f.worker().dispatchOne(signal);
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'checkpoint',
      checkpointId: 'immediate-refusal-checkpoint',
      acceptance: acceptance(task),
    }));
    const refusal = randomUUID();
    const freezeOwner = randomUUID();
    f.resume.mockImplementationOnce(async (task) => {
      await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
        lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
      return {
        ...witness(task),
        kind: 'not-accepted',
        retryable: true,
        receiptId: refusal,
      };
    });
    const current = await f.takeover(true);
    const worker = f.worker(current);
    expect(await worker.recoverOne(signal)).toBe(true);
    expect(await f.state(job.id)).toBe('dispatching');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const interrupted = await f.queue.reconcileUncertain(current, job.id);
    if (!interrupted?.checkpoint) throw Error('fixture_missing_checkpoint');
    await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
      lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
    await expect(
      f.queue.arm(
        current,
        interrupted,
        'resume',
        interrupted.checkpoint,
        refusal,
      ),
    ).resolves.toBeNull();
    expect(await f.state(job.id)).toBe('recovering');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    expect(await worker.recheckUncertain(job.id, signal)).toBe(true);
    expect(
      f.journal.mock.calls.some(
        ([transition]) =>
          transition.state === 'dispatching' &&
          transition.notAcceptedReceiptId === refusal,
      ),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('running');
    expect(f.observe).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.resume.mock.calls.map(([, checkpoint]) => checkpoint)).toEqual([
      'immediate-refusal-checkpoint',
      'immediate-refusal-checkpoint',
    ]);
  }, 30_000);

  it('joins native intake across a cancel race, repairs a blank preset, and rejects revoked authority', async () => {
    const f = await setup();
    const scheduled = await f.submitScheduled(f.a);
    const found = f.sessions.get(f.a.nativeSessionId)!;
    f.sessions.set(f.a.nativeSessionId, {
      ...found,
      agentPreset: 'standard',
      liveAgentPreset: 'standard',
    });
    let enter!: (task: DEntryTaskClaim) => void;
    const entered = new Promise<DEntryTaskClaim>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.send.mockImplementationOnce(async (task) => {
      enter(task);
      await hold;
      return acceptance(task);
    });
    const worker = f.worker();
    const dispatch = worker.dispatchOne(signal);
    try {
      const armed = await Promise.race([
        entered,
        dispatch.then(() => {
          throw Error('missing dispatch');
        }),
      ]);
      expect(armed.id).toBe(scheduled.id);
      expect(await f.queue.cancel(f.context, scheduled.id)).toBe(
        'already_started',
      );
      expect(f.sessions.get(f.a.nativeSessionId)?.agentPreset).toBe(
        f.a.preset.agentPreset,
      );
      expect(() =>
        worker.finish(armed, {
          ...witness(armed),
          attemptId: randomUUID(),
          kind: 'succeeded',
          acceptance: acceptance(armed),
        }),
      ).toThrow('D_ENTRY_TASK_RECEIPT_MISMATCH');
      // Terminal notification can reach PostgreSQL before the submission ACK.
      await expect(
        worker.finish(armed, {
          ...witness(armed),
          kind: 'succeeded',
          acceptance: acceptance(armed),
        }),
      ).resolves.toBe(true);
    } finally {
      release();
      await dispatch;
    }
    expect(await f.state(scheduled.id)).toBe('succeeded');

    const revokedSchedule = await f.submitScheduled(f.b);
    f.scheduled.delete(revokedSchedule.occurrence);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedSchedule.id)).toBe('failed');
    const revokedHuman = await f.prompt(f.a);
    await revokeSession(f.login.token);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    await expect(f.queue.read(f.context)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedHuman.id)).toBe('failed');
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);
  it('opens and binds a DSH-family thread after cutover, independently of the Host generation', async () => {
    const f = await setup();
    const selection = {
      workspaceId: f.a.workspaceId,
      employeeInstanceId: f.a.employeeInstanceId,
    };
    const operationId = randomUUID();
    await expect(
      openDEntryAccountThread(f.context, selection, operationId, signal),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const gate = createDEntryCutoverGateStore(isolated.db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    const receipt = 'b'.repeat(64);
    await gate.freeze(plan);
    await gate.openOnce(plan, receipt, async () => receipt);
    await expect(
      findExistingDEntryAccountThread(f.context, selection),
    ).resolves.toBe(f.a.threadId);
    await isolated.db`update person_virtual_machines set verified_web_slot_capacity=20
      where vm_id=${f.initial.vmId}`;
    const blankEmployee = await createEmployeeInstance(f.context, {
      workspaceId: f.a.workspaceId,
      expectedOwnerId: f.initial.personId,
      requestId: randomUUID(),
      profile: { name: 'First conversation is explicit' },
    });
    const blank = { ...selection, employeeInstanceId: blankEmployee.id };
    await expect(
      findExistingDEntryAccountThread(f.context, blank),
    ).resolves.toBeNull();
    await expect(
      openDEntryAccountThread(f.context, blank, undefined, signal),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await isolated.db`select id from allrice_chat_sessions
      where employee_instance_id=${blankEmployee.id}`,
    ).toEqual([]);
    const explicit = randomUUID();
    await expect(
      openDEntryAccountThread(f.context, blank, explicit, signal),
    ).resolves.toEqual({ ...blank, threadId: explicit });
    await expect(
      findExistingDEntryAccountThread(f.context, blank),
    ).resolves.toBe(explicit);
    const [first, retry] = await Promise.all([
      openDEntryAccountThread(f.context, selection, operationId, signal),
      openDEntryAccountThread(f.context, selection, operationId, signal),
    ]);
    expect(first).toEqual({ ...selection, threadId: operationId });
    expect(retry).toEqual(first);
    const directory = await readDEntryAccountDirectory(
      f.context,
      { ...selection, threadId: f.a.threadId },
      f.initial.vmId,
      signal,
    );
    expect(directory.roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeSessionId: f.a.nativeSessionId,
          threadId: f.a.threadId,
        }),
        expect.objectContaining({
          nativeSessionId: f.b.nativeSessionId,
          threadId: f.b.threadId,
        }),
      ]),
    );
    expect(
      directory.roots.every((root) => root.personId === f.initial.personId),
    ).toBe(true);
    expect(JSON.stringify(directory.roots)).not.toContain(f.a.cwd);
    expect(
      directory.roots.some((root) => root.threadId === first.threadId),
    ).toBe(false);
    expect(
      await isolated.db`select execution_generation from allrice_chat_sessions
      where id=${first.threadId}`,
    ).toEqual([{ execution_generation: '4.0' }]);
    const authority = createEmployeeSessionAuthority(
      f.sessionNative,
      f.initial,
      true,
    );
    const target = {
      ...first,
      organizationId: f.initial.organizationId,
      personId: f.initial.personId,
      vmId: f.initial.vmId,
      nativeWorkspaceId: f.a.nativeWorkspaceId,
      cwd: f.a.cwd,
    };
    const binding = await authority.open(f.context, f.initial, target, signal);
    const selected = await readDEntryAccountDirectory(
      f.context,
      first,
      f.initial.vmId,
      signal,
    );
    expect(selected.roots).toContainEqual(
      expect.objectContaining({
        threadId: first.threadId,
        nativeSessionId: binding.nativeSessionId,
      }),
    );
    await expect(
      readDEntryAccountDirectory(f.context, first, randomUUID(), signal),
    ).rejects.toMatchObject({ code: 'not_found' });

    const root = await requireDEntryAccountSessionChangeRoot(
      f.context,
      first,
      f.initial,
    );
    expect(root.rootNativeSessionId).toBe(binding.nativeSessionId);
    await expect(
      requireDEntryAccountSessionChangeRoot(
        f.context,
        {
          ...first,
          employeeInstanceId: f.b.employeeInstanceId,
        },
        f.initial,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const entered = deferred();
    const complete = deferred();
    const rename = vi.fn(async () => {
      entered.resolve();
      await complete.promise;
      return { title: 'Renamed in native' };
    });
    const renaming = writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { title: 'Renamed in native' },
      signal,
      rename,
    );
    try {
      // Wait for native dispatch or propagate an unexpected pre-dispatch failure.
      await Promise.race([entered.promise, renaming]);
      await expect(
        isolated.db`select person_id from allrice_d_entry_account_hosts
          where person_id=${f.initial.personId} for update nowait`,
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      complete.resolve();
      await renaming;
    }
    expect(rename).toHaveBeenCalledExactlyOnceWith(
      binding.nativeSessionId,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    const sessionLocked = deferred();
    const releaseSessionLock = deferred();
    const lockedSession = isolated.db.begin(async (tx) => {
      await tx`select id from allrice_chat_sessions where id=${first.threadId} for no key update`;
      sessionLocked.resolve();
      await releaseSessionLock.promise;
    });
    try {
      await Promise.race([sessionLocked.promise, lockedSession]);
      const unexpectedWrite = vi.fn(async () => ({ title: 'Blocked' }));
      await expect(
        writeDEntryAccountSessionMetadata(
          f.context,
          first,
          f.initial,
          { title: 'Blocked' },
          signal,
          unexpectedWrite,
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      expect(unexpectedWrite).not.toHaveBeenCalled();
    } finally {
      releaseSessionLock.resolve();
      await lockedSession;
    }

    const nativeReadStarted = deferred();
    const allowNativeReturn = deferred();
    let finished = false;
    const unexpectedAfterDisconnect = vi.fn();
    const loseProjection = writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { title: 'Unconfirmed projection' },
      signal,
      async (_id, _signal, beforeNativeWrite) => {
        nativeReadStarted.resolve();
        await allowNativeReturn.promise;
        await beforeNativeWrite();
        unexpectedAfterDisconnect();
        return { title: 'Unconfirmed projection' };
      },
    ).then(
      () => {
        finished = true;
        throw Error('Expected interrupted history projection');
      },
      (error: unknown) => {
        finished = true;
        return error;
      },
    );
    try {
      await Promise.race([nativeReadStarted.promise, loseProjection]);
      const holders = await isolated.db<{ pid: number }[]>`
        select pid from pg_locks where
          locktype='relation' and relation='allrice_d_entry_account_hosts'::regclass
          and mode='RowShareLock' and granted and pid<>pg_backend_pid()`;
      expect(holders).toHaveLength(1);
      expect(
        await isolated.db`select pg_terminate_backend(${holders[0]!.pid}, 1000) as terminated`,
      ).toEqual([{ terminated: true }]);
      expect(finished).toBe(false);
    } finally {
      allowNativeReturn.resolve();
      expect(await loseProjection).toBeInstanceOf(Error);
    }
    expect(unexpectedAfterDisconnect).not.toHaveBeenCalled();
    expect(
      await isolated.db`select title from allrice_chat_sessions where id=${first.threadId}`,
    ).toEqual([{ title: 'Renamed in native' }]);

    await writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { archived: true },
      signal,
      async () => ({ archived: true }),
    );
    const archived = await readDEntrySessionArchivePage(
      f.context,
      first.workspaceId,
      {
        archivedOnly: true,
        employeeInstanceId: first.employeeInstanceId,
      },
    );
    expect(archived.sessions).toEqual([
      expect.objectContaining({
        id: first.threadId,
        title: 'Renamed in native',
        archivedAt: expect.any(String),
      }),
    ]);
    const document = await readDEntryAccountDirectory(
      f.context,
      first,
      f.initial.vmId,
      signal,
      { allowArchivedAnchor: true },
    );
    expect(
      document.roots.some(({ threadId }) => threadId === first.threadId),
    ).toBe(false);
    await writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { archived: false },
      signal,
      async () => ({ archived: false }),
    );
    const restored = await readDEntrySessionArchivePage(
      f.context,
      first.workspaceId,
      {
        archivedOnly: true,
        employeeInstanceId: first.employeeInstanceId,
      },
    );
    expect(restored.sessions).toEqual([]);

    const replacement = await f.takeover(true);
    expect(replacement.generation).not.toBe(f.initial.generation);
    const deliver = vi.fn(async () => 'native ACK');
    await expect(
      authority.dispatch(
        f.context,
        replacement,
        target,
        binding.nativeSessionId,
        signal,
        deliver,
      ),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    expect(deliver).not.toHaveBeenCalled();
    const current = createEmployeeSessionAuthority(
      f.sessionNative,
      replacement,
      true,
    );
    await expect(
      current.dispatch(
        f.context,
        replacement,
        target,
        binding.nativeSessionId,
        signal,
        deliver,
      ),
    ).resolves.toBe('native ACK');
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('uses A5 occurrence authority at schedule enqueue and again before the A4 native inbox write', async () => {
    const f = await setup();
    const gate = createDEntryCutoverGateStore(isolated.db);
    if (!(await gate.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await gate.freeze(plan);
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
    }
    const store = createDEntryAccountHostStore(isolated.db, undefined, {
      requireCutover: true,
    });
    const queue = createDEntryTaskQueue(isolated.db, store, {
      requireCutover: true,
    });
    await queue.configureAccount(f.initial.personId, 1);
    await f.prompt(f.a);
    const reserved = (await queue.reserve(f.initial))!;
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const active = acceptance(armed);
    await queue.accepted(f.initial, armed, active);
    const trustedOccurrence = randomUUID();
    const withdrawnOccurrence = randomUUID();
    f.scheduled.set(trustedOccurrence, f.b.nativeSessionId);
    f.scheduled.set(withdrawnOccurrence, f.b.nativeSessionId);
    const deny = async () => {
      throw new DataAccessError('authorization_denied');
    };
    const freeze = randomUUID();
    const writer = vi.spyOn(store, 'withWriter');
    writer.mockRejectedValueOnce(
      Object.assign(Error('temporary PostgreSQL disconnect'), {
        code: 'CONNECTION_CLOSED',
      }),
    );
    await isolated.db`update person_virtual_machines set lease_owner=${freeze},
      lease_expires_at=clock_timestamp()+interval '30 seconds'
      where person_id=${f.initial.personId}`;
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store,
      authorizePrompt: deny,
      businessProof: {
        assertSource: deny,
        assertBuiltinModule: deny,
        async assertScheduleAdmission(occurrence, binding) {
          if (f.scheduled.get(occurrence) !== binding.nativeSessionId)
            await deny();
        },
      },
      ports: {
        sessionAuthority: f.sessionAuthority,
        sessionNative: f.sessionNative,
        recoveryAuthority: { withCurrent: deny },
        nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
      },
    });
    const enqueue = (nativeSessionId: string, requestId: string) =>
      runtime.enqueueSchedule(
        nativeSessionId,
        { requestId, input: {} },
        signal,
      );
    try {
      await vi.waitFor(async () => {
        const attempts = await Promise.allSettled(
          writer.mock.results.map(({ value }) => value),
        );
        expect(attempts).toContainEqual({
          status: 'rejected',
          reason: expect.objectContaining({ code: 'CONNECTION_CLOSED' }),
        });
        expect(attempts).toContainEqual({
          status: 'rejected',
          reason: expect.objectContaining({
            message: 'D_ENTRY_ACCOUNT_HOST_FENCE',
          }),
        });
      });
      await isolated.db`update person_virtual_machines set lease_owner=null,
        lease_expires_at=null where person_id=${f.initial.personId} and lease_owner=${freeze}`;
      expect(runtime.revoked.aborted).toBe(false);
      await expect(
        enqueue(f.a.nativeSessionId, trustedOccurrence),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const withdrawn = await enqueue(f.b.nativeSessionId, withdrawnOccurrence);
      const accepted = await enqueue(f.b.nativeSessionId, trustedOccurrence);
      await expect(
        enqueue(f.b.nativeSessionId, trustedOccurrence),
      ).resolves.toEqual(accepted);
      expect(await f.state(withdrawn.id)).toBe('queued');
      expect(await f.state(accepted.id)).toBe('queued');
      expect(f.send).not.toHaveBeenCalled();
      f.scheduled.delete(withdrawnOccurrence);
      await expect(
        queue.terminal(
          f.initial,
          armed,
          'succeeded',
          'fixture-terminal',
          active,
        ),
      ).resolves.toBe(true);

      await vi.waitFor(
        async () => {
          expect(await f.state(withdrawn.id)).toBe('failed');
          expect(await f.state(accepted.id)).toBe('running');
        },
        { timeout: 6000 },
      );
      expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([accepted.id]);
      const [task] = f.send.mock.lastCall!;
      const receipt = (await f.send.mock.results[0]!.value) as ReturnType<
        typeof acceptance
      >;
      await expect(
        runtime.finish(task, {
          ...receipt,
          kind: 'succeeded',
          acceptance: receipt,
        }),
      ).resolves.toBe(true);
      expect(await f.state(accepted.id)).toBe('succeeded');
    } finally {
      writer.mockRestore();
      await runtime.close();
    }
  }, 30_000);
  async function openModelGate() {
    const gate = createDEntryCutoverGateStore(isolated.db);
    if (!(await gate.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await gate.freeze(plan);
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
    }
  }

  it('joins a failed account observer before retirement without releasing either native attempt', async () => {
    const f = await setup();
    await openModelGate();
    await f.queue.configureAccount(f.initial.personId, 2);
    const accepted: DEntryTaskClaim[] = [];
    for (const binding of [f.a, f.b]) {
      await f.prompt(binding);
      const reserved = (await f.queue.reserve(f.initial))!;
      const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
      await f.queue.accepted(f.initial, armed, acceptance(armed));
      accepted.push(armed);
    }
    const entered = deferred();
    const joined = deferred();
    const forbidden = async () => {
      throw Error('unexpected native dispatch');
    };
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store: f.hostStore,
      authorizePrompt: forbidden,
      businessProof: {
        assertSource: forbidden,
        assertBuiltinModule: forbidden,
        assertScheduleAdmission: forbidden,
      },
      ports: {
        sessionAuthority: f.sessionAuthority,
        sessionNative: f.sessionNative,
        recoveryAuthority: { withCurrent: forbidden },
        nativeInbox: {
          send: forbidden,
          resume: forbidden,
          async observe(task) {
            if (task.nativeSessionId === f.a.nativeSessionId)
              return {
                ...witness(task),
                attemptId: randomUUID(),
                kind: 'failed',
                acceptance: acceptance(task),
              };
            entered.resolve();
            await joined.promise;
            return { kind: 'unknown' };
          },
        },
      },
    });
    try {
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.revoked.aborted).toBe(false);
      joined.resolve();
      await expect(runtime.done).rejects.toThrow(
        'D_ENTRY_TASK_RECEIPT_MISMATCH',
      );
      expect(runtime.revoked.reason).toMatchObject({
        message: 'D_ENTRY_TASK_RECEIPT_MISMATCH',
      });
      await expect(runtime.close()).resolves.toBeUndefined();
      expect(await Promise.all(accepted.map(({ id }) => f.state(id)))).toEqual([
        'running',
        'running',
      ]);
    } finally {
      joined.resolve();
      await Promise.allSettled([runtime.close()]);
    }
  });

  it('locks the current employee model grant through the first upstream write', async () => {
    const f = await setup();
    await openModelGate();
    const db = isolated.db;
    const {
      configuration: { connectionId },
    } = await readPlatformModelSettings(db);
    await db`update allrice_model_connections set status='ready' where id=${connectionId}`;
    const chosen = {
      provider: 'openai-codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
    };
    const scopes = await readDEntryAccountModelPool(f.a, db);
    expect(scopes.some(({ model }) => model === chosen.model)).toBe(true);
    const entered = deferred();
    const finish = deferred();
    const send = vi.fn(async () => {
      entered.resolve();
      await finish.promise;
    });
    const route = {
      connectionId,
      model: chosen.model,
      reasoningEffort: chosen.reasoningEffort,
    };
    const wire = withDEntryAccountModelPoolDispatch(f.a, route, signal, send);
    const ready = await Promise.race([
      entered.promise.then(() => true),
      wire.then(() => false),
    ]);
    expect(ready).toBe(true);
    try {
      await expect(
        db.begin(async (tx) => {
          await tx`set local lock_timeout = '100ms'`;
          await tx`update allrice_model_catalog_entries set enabled=false where model=${chosen.model}`;
        }),
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      finish.resolve();
      await wire;
    }
    await db`update allrice_model_catalog_entries set enabled=false where model=${chosen.model}`;
    try {
      await expect(
        withDEntryAccountModelPoolDispatch(f.a, route, signal, send),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await db`update allrice_model_catalog_entries set enabled=true where model=${chosen.model}`;
    }
  });

  it('requires exact A3/A4 native acceptance and applies A5 to the production account model', async () => {
    const f = await setup();
    await openModelGate();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const login = f.context;
    const task = await queue.enqueuePrompt(
      login,
      f.a,
      { requestId: 'model-source', input: {} },
      signal,
    );
    const held = await queue.reserve(f.initial);
    if (!held) throw Error('Missing fixture reservation');
    const armed = await queue.arm(f.initial, held, 'dispatch');
    if (!armed?.attempt) throw Error('Missing fixture attempt');
    const accepted = acceptance(armed);
    await queue.accepted(f.initial, armed, accepted);

    const guest = {
      modelAdapterId: 'd'.repeat(64),
      nativeInstanceId: randomUUID(),
      revoked: signal,
      readNativeAttemptFor: vi.fn<
        () => Promise<
          NonNullable<
            Awaited<ReturnType<AccountNativeModelGuest['readNativeAttemptFor']>>
          >
        >
      >(async () => ({
        kind: 'assistant' as const,
        id: randomUUID(),
        turn: 1,
        cursor: SessionSeq(accepted.cursor),
        sourceTurn: 1,
        rootSessionId: f.a.nativeSessionId,
        delegated: false,
        inheritedPromptIndexes: [],
        observation: null,
        recipient: 'e'.repeat(43),
        prompts: [
          {
            sessionId: f.a.nativeSessionId,
            messageId: accepted.messageId,
            requestId: task.id,
            scopeId: randomUUID(),
            turn: 1,
          },
        ],
        promptIds: ['model-source'],
        scheduled: undefined,
      })),
      readScheduleCatalog: vi.fn(async () => []),
      readScheduleDelivery: vi.fn(async () => undefined),
      readManagedModelImageFor: vi.fn(async () => {
        throw Error('No image in the fixture');
      }),
      accountMemoryPrompt: vi.fn(async () => ({
        revoked: signal,
        register: vi.fn(),
      })),
    };
    const currentModel = vi.fn(async () => ({
      key: f.initial,
      guest,
      sessions: f.sessionNative,
      readAcceptedMessage: async () => null,
    }));
    const authorize = createProductionAccountModel({
      runJournalOwners: () => [],
      currentModel,
    });
    const selector = {
      sessionId: f.a.nativeSessionId,
      adapterId: guest.modelAdapterId,
      recipient: 'e'.repeat(43),
    };
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    const native = await guest.readNativeAttemptFor();
    if (!native.recipient || !native.prompts[0])
      throw Error('Missing original fixture prompt');
    const occurrence = { ...native.prompts[0]!, requestId: 'model-source' };
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
    });
    await expect(
      authorize(
        f.initial,
        { ...selector, recipient: 'f'.repeat(43) },
        'assistant',
        signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(guest.accountMemoryPrompt).not.toHaveBeenCalled();
    const wake = {
      ...native,
      sourceTurn: 2,
      delegated: true,
      inheritedPromptIndexes: [0],
      prompts: [occurrence],
    };
    const adoptedObservation = {
      request: null,
      human: {
        occurrence,
        kind: 'ordinary-human-message',
        sequence: 0,
        digest: 'sha256:' + '1'.repeat(64),
      },
      proofState: 'adopted',
    } as const;
    guest.readNativeAttemptFor.mockResolvedValue(wake);
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    guest.readNativeAttemptFor.mockResolvedValue({
      ...wake,
      teamRootRelay: true,
      observation: adoptedObservation,
    });
    const teamWake = await authorize(f.initial, selector, 'assistant', signal);
    expect(teamWake.execution.runId).not.toBe(task.id);
    expect(teamWake.context.sessionId).toBe(login.sessionId);
    expect(teamWake.memoryPrompt).toBeUndefined();
    expect(guest.accountMemoryPrompt).not.toHaveBeenCalled();
    await expect(teamWake.assertAdmission(signal)).resolves.toBeUndefined();
    const writeTeamFrame = vi.fn(async () => {});
    const dispatchTeamFrame = (tx: TransactionSql) =>
      withDEntryAccountFirstModelDispatch(
        teamWake.context,
        f.a,
        signal,
        writeTeamFrame,
        tx,
        () => teamWake.lockAdmission(signal, tx),
      );
    await isolated.db.begin(dispatchTeamFrame);
    const rollbackTeamClaim = Error('restore original Team task claim');
    await expect(
      isolated.db.begin(async (tx) => {
        await tx`update allrice_d_entry_task_queue
          set claim_id=${randomUUID()} where id=${task.id}`;
        await expect(dispatchTeamFrame(tx)).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
        throw rollbackTeamClaim;
      }),
    ).rejects.toBe(rollbackTeamClaim);
    expect(writeTeamFrame).toHaveBeenCalledOnce();
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
    });
    const admitted = await authorize(f.initial, selector, 'assistant', signal);
    expect(admitted.memoryPrompt).toBeUndefined();
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
      observation: adoptedObservation,
    });
    const withMemory = await authorize(
      f.initial,
      selector,
      'assistant',
      signal,
    );
    expect(withMemory.memoryPrompt).toBeDefined();
    expect(withMemory.context).toMatchObject({
      actor: login.actor,
      sessionId: login.sessionId,
      workspaceId: f.a.workspaceId,
      memberships: expect.arrayContaining([
        expect.objectContaining({
          userId: login.actor.id,
          organizationId: f.a.organizationId,
          active: true,
        }),
      ]),
    });
    expect(guest.accountMemoryPrompt).toHaveBeenCalledExactlyOnceWith(
      occurrence,
      expect.any(AbortSignal),
    );
    expect(admitted.execution.runId).toBe(task.id);
    expect(admitted.context.sessionId).toBe(login.sessionId);
    const locked = deferred();
    const release = deferred();
    const blocker = isolated.db.begin(async (tx) => {
      await tx`select id from allrice_d_entry_task_queue where id=${task.id} for update`;
      locked.resolve();
      await release.promise;
    });
    try {
      await locked.promise;
      await expect(admitted.assertAdmission(signal)).rejects.toMatchObject({
        code: '55P03',
      });
      const arriving = expect(
        authorize(f.initial, selector, 'assistant', signal),
      ).resolves.toMatchObject({ execution: { runId: task.id } });
      // Hold past one lock budget while staying within original admission's
      // acceptance window. The eventual read must still be for this claim.
      await new Promise<void>((resolve) => setTimeout(resolve, 650));
      release.resolve();
      await arriving;
    } finally {
      release.resolve();
      await blocker;
    }
    await expect(admitted.assertAdmission(signal)).resolves.toBeUndefined();
    const unlockedReads = currentModel.mock.calls.length;
    await isolated.db.begin((tx) => admitted.assertAdmission(signal, tx));
    expect(currentModel).toHaveBeenCalledTimes(unlockedReads);
    const binding = await admitted.bind(
      {
        context: admitted.context,
        vm: f.initial,
        execution: admitted.execution,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: admitted.identity.employeeVersionId,
        allriceThreadRef: f.a.threadId,
        native: {
          instanceId: guest.nativeInstanceId,
          profile: guest.modelAdapterId,
          sessionId: f.a.nativeSessionId,
          rootSessionId: f.a.nativeSessionId,
          parentSessionId: null,
          callId: randomUUID(),
        },
        executionGeneration: '4.0',
        gatewayRelease: 'fixture',
        provider: 'deepseek',
        model: 'fixture',
      },
      signal,
    );
    await binding.assertCanIssue(signal);
    await revokeSession(f.login.token);
    await expect(binding.assertCanIssue(signal)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(isolated.db.begin(dispatchTeamFrame)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(writeTeamFrame).toHaveBeenCalledOnce();
  });

  it.each([
    ['cloud', 'completed'],
    ['cloud', 'revoked'],
    ['cloud', 'skill_revoked'],
    ['cloud', 'recover'],
    ['browser', 'completed'],
    ['browser', 'revoked'],
    ['reconciliation', 'completed'],
    ['project', 'completed'],
    ['export', 'completed'],
  ] as const)(
    'dispatches a witnessed A5 %s call without a legacy Job (%s)',
    async (kind, outcome) => {
      const vars = {
        DATABASE_URL: process.env.ALLRICE_TEST_DATABASE_URL,
        ALLRICE_BROWSER_CONTROL_ENABLED: '1',
        ALLRICE_CLOUD_RUNNER_ENABLED: '1',
        ALLRICE_RUNTIME_POLICY_ENABLED: '1',
        ALLRICE_PLATFORM_ADMIN_EMAILS: undefined,
      };
      const previous = Object.keys(vars).map(
        (key) => [key, process.env[key]] as const,
      );
      for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
      try {
        const f = await setup();
        await openModelGate();
        const db = isolated.db;
        const nativeQueue = createDEntryTaskQueue(db, f.hostStore);
        const requestId = 'cloud-source-prompt';
        const queued = await nativeQueue.enqueuePrompt(
          f.context,
          f.a,
          {
            requestId,
            input: {
              request: {
                sessionId: f.a.nativeSessionId,
                requestId,
                mode: 'queue',
                content: [{ type: 'text', text: '请在已授权的云端沙箱执行。' }],
              },
            },
          },
          signal,
        );
        const reserved = (await nativeQueue.reserve(f.initial))!;
        const armed = (await nativeQueue.arm(f.initial, reserved, 'dispatch'))!;
        const accepted = acceptance(armed);
        await nativeQueue.accepted(f.initial, armed, accepted);
        const runId = queued.id;
        const {
          organizationId,
          personId,
          workspaceId,
          threadId,
          nativeSessionId,
        } = f.a;
        const source = { kind: 'human' as const, context: f.context };
        const employeeRelease = f.a.preset.employeeVersionId;
        const targetId = randomUUID();
        const grantId = randomUUID();
        const workerId = randomUUID();
        const profile = {
          backend: 'cloud-gvisor-v1',
          imageDigest: cloudToolchainImageV1,
          runtime: 'runsc',
          runtimeVersion: 'release-20260831.0',
          runtimeChecksum: cloudPlatform.runtimeChecksum,
          architecture: cloudPlatform.architecture,
          network: 'none',
          maximumConcurrency: 1,
        };
        const action =
          kind === 'browser' ? 'cloud.browser.act' : 'cloud.process.execute';
        const capability =
          kind === 'browser' ? 'browser.navigate' : 'process.execute';
        await db`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities)
        values(${targetId},${organizationId},${workspaceId},'test.a5-cloud','cloud_sandbox','A5 fixture','online',${db.json([capability])})`;
        if (kind === 'browser') {
          await db`insert into allrice_browser_control_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,
              ${db.json(BrowserProfileSchema.parse({ version: 1, origins: ['https://example.com'] }))},true)`;
        } else {
          await db`insert into allrice_cloud_execution_grants(id,organization_id,workspace_id,owner_id,target_id,version,profile,enabled)
            values(${grantId},${organizationId},${workspaceId},${personId},${targetId},1,${db.json(profile)},true)`;
        }
        const [previousControls] = await db<{ version: number }[]>`
        select version from allrice_runtime_policy_controls
        where organization_id=${organizationId} and workspace_id=${workspaceId}`;
        const [administrator] = await db<{ email: string }[]>`
        select email from allrice_users where id=${personId}`;
        vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', administrator!.email);
        const previousVersion = previousControls?.version ?? null;
        await setRuntimePolicyControls(
          f.context,
          {
            version: (previousVersion ?? 0) + 1,
            enabled: true,
            mode: 'execute',
            rules: [{ action, effect: 'allow' }],
          },
          previousVersion,
          db,
        );
        await updateWorkAutomation(
          f.context,
          workspaceId,
          { expectedRevision: 0, capability: 'cloud', enabled: true },
          db,
        );
        const spec = {
          generation: '4.0',
          source: 'dsh-native-prompt',
          threadId,
          vmId: f.initial.vmId,
          personId,
          employeeInstanceId: f.a.employeeInstanceId,
          employeeRelease,
          rootSessionId: nativeSessionId,
        };
        const executionId = randomUUID();
        const attemptId = randomUUID();
        const callId = randomUUID();
        const witnessId = randomUUID();
        const digest = runtimePolicyDigest('sealed fixture native declaration');
        const storage = runtimeFixtureStorage(db);
        const cloudArgs = {
          script:
            "from pathlib import Path\nPath('answer.txt').write_text('42')",
          outputs: [
            { path: 'answer.txt', fileName: 'answer.txt', format: 'txt' },
          ],
          location: 'cloud',
        };
        const browserArgs = {
          url: 'https://example.com/docs',
          captureScreenshot: false,
          steps: [{ type: 'scroll', direction: 'down', pixels: 500 }],
        };
        if (kind === 'reconciliation' || kind === 'project') {
          const id =
            kind === 'reconciliation'
              ? 'b04a0000-0019-4000-8000-000000000001'
              : 'cd2f1428-dba3-57ea-bb4d-d7296c678d1b';
          const installed = {
            [id]: {
              revision: 2,
              installed: true,
              defaultEnabled: false,
              installationRevision: 1,
              employees: {
                [f.a.employeeInstanceId]: { enabled: true, revision: 2 },
              },
            },
          };
          await db`insert into allrice_settings(scope_type,scope_id,key,value)
            values('user',${personId},${'vocational-skill-v1:' + organizationId},${db.json(installed)})`;
        }
        let reconciliationArgs;
        if (kind === 'reconciliation') {
          const inputs = [];
          for (const [path, text] of [
            ['invoices.csv', 'invoice_id,amount,currency\nINV-01,25.50,CNY\n'],
            [
              'payments.csv',
              'payment_id,invoice_id,amount,currency\nPAY-01,INV-01,20.25,CNY\n',
            ],
          ] as const) {
            const bytes = Buffer.from(text);
            const checksum =
              'sha256:' + createHash('sha256').update(bytes).digest('hex');
            const pending = await createStorageMetadata(f.context, {
              id: randomUUID(),
              workspaceId,
              category: 'uploads',
              mediaType: 'text/csv',
              sizeBytes: bytes.length,
              checksum,
              visibility: 'private',
              immutable: true,
              retentionUntil: null,
            });
            await storage.put(pending.object, new Blob([bytes]).stream());
            await markStorageReady(f.context, pending.object.id);
            await db`insert into allrice_file_references(organization_id,workspace_id,session_id,owner_id,object_id,file_name)
              values(${organizationId},${workspaceId},${threadId},${personId},${pending.object.id},${path})`;
            inputs.push({ path, objectId: pending.object.id, checksum });
          }
          reconciliationArgs = {
            frozenScript: {
              skill: 'business-reconciliation',
              path: 'scripts/reconcile.mjs',
            },
            inputs,
            outputs: [
              {
                path: 'reconciliation.json',
                fileName: 'reconciliation.json',
                format: 'json',
              },
              {
                path: 'reconciliation.csv',
                fileName: 'reconciliation.csv',
                format: 'csv',
              },
            ],
          };
        }
        const projectLock = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";
        const variants = {
          browser: {
            arguments: browserArgs,
            tool: 'browser.run',
            skill: 'browser-research',
            names: ['browser.run', 'browser.workspace'],
          },
          reconciliation: {
            arguments: reconciliationArgs,
            tool: 'cloud.process.execute',
            skill: 'business-reconciliation',
            names: [
              'cloud.process.execute',
              'workspace.reconciliation.export',
              'workspace.document.read',
              'workspace.skill.read',
            ],
          },
          project: {
            arguments: {
              action: 'open',
              files: [
                { path: 'src/main.mjs', text: 'export const ready = true;\n' },
                { path: 'pnpm-lock.yaml', text: projectLock },
              ],
            },
            tool: 'workspace.project',
            skill: 'project-development',
            names: ['workspace.project', 'workspace.skill.read'],
          },
          cloud: {
            arguments: cloudArgs,
            tool: 'python.execute',
            skill: 'scientific-analysis',
            names: [
              'python.execute',
              'workspace.export.create',
              'workspace.document.read',
              'workspace.skill.read',
            ],
          },
          export: {
            arguments: {
              format: 'text',
              fileName: 'summary.txt',
              content: '42',
            },
            tool: 'workspace.export.create',
            skill: 'scientific-analysis',
            names: [
              'python.execute',
              'workspace.export.create',
              'workspace.document.read',
              'workspace.skill.read',
            ],
          },
        };
        const { arguments: args, names, skill, tool } = variants[kind];
        const tools = new Set(names);
        const { skills } = await readActiveOfficialSkills(
          f.context,
          f.a.employeeInstanceId,
          signal,
          undefined,
          tools,
        );
        const pinned = skills.find(({ source }) => source.name === skill);
        if (!pinned) throw Error('Missing scoped official fixture Skill');
        const observed = {
          executionId,
          nativeSessionId,
          attemptId,
          turn: 1,
          cursor: accepted.cursor,
          assistantSequence: accepted.cursor + 2,
          callSequence: accepted.cursor + 3,
          callId,
          tool,
          toolVersion: digest,
          toolSchemaDigest: digest,
          argumentsDigest: runtimePolicyDigest(args),
        };
        await withDEntryBusinessAuthority(
          { address: f.a, host: f.initial, source },
          signal,
          async (scope, tx) => {
            await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
            values(${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(spec)})`;
            await recordDEntryBusinessRunOrigin(tx, scope, runId, source);
            const step = {
              source: 'dsh-native-attempt',
              sessionId: nativeSessionId,
              attemptId,
              kind: 'assistant',
              turn: 1,
              cursor: accepted.cursor,
              vmInstanceId: f.initial.instanceId,
              leaseEpoch: f.initial.leaseEpoch,
              contributingRequestIds: [requestId],
            };
            const declaration = {
              source: 'dsh-native-execution-evidence-v1',
              kind: 'request',
              b: runId,
              executionId,
              nativeAttemptId: attemptId,
              nativeCursor: accepted.cursor,
              turn: 1,
              managedTools: Object.fromEntries(
                [...tools].map((name) => [
                  name,
                  { version: digest, schemaDigest: digest },
                ]),
              ),
            };
            await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values(${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(step)}),
              (${randomUUID()},${organizationId},${workspaceId},${runId},1,'harness.native',${tx.json(declaration)}),
              (${witnessId},${organizationId},${workspaceId},${runId},2,'harness.native',
                ${tx.json({ ...observed, source: 'dsh-native-tool-operation-v1', kind: 'witness' })})`;
          },
        );
        const {
          executionId: eventId,
          attemptId: modelAttemptId,
          turn,
          cursor,
          assistantSequence,
          callSequence,
          toolVersion,
          toolSchemaDigest,
          argumentsDigest,
        } = observed;
        const claim = {
          executionId: eventId,
          attemptId: modelAttemptId,
          turn,
          cursor,
          assistantSequence,
          callSequence,
          tool,
          callId,
          toolVersion,
          toolSchemaDigest,
          argumentsDigest,
          source: 'dsh-native-tool-operation-v1' as const,
          kind: 'claim' as const,
          callKey: runtimePolicyDigest([nativeSessionId, 1, callId]),
          session: f.a,
          instanceId: f.initial.instanceId,
          leaseEpoch: f.initial.leaseEpoch,
          generation: f.initial.generation,
          taskId: runId,
          taskClaimId: armed.claimId,
          loginSessionId: f.context.sessionId!,
          witnessId,
          skillPins: [{ id: pinned.source.id, revision: pinned.revision }],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        if (kind === 'project' || kind === 'export') {
          const authority = {
            runId,
            claim,
            requestId: randomUUID(),
            arguments: args,
            signal,
          };
          if (kind === 'project') {
            const stored = await executeDEntryProjectWorkspace(
              authority,
              storage,
              db,
            );
            expect(stored).toMatchObject({
              saved: true,
              executed: false,
              fileCount: 2,
              version: 1,
            });
            expect(
              await executeDEntryProjectWorkspace(authority, storage, db),
            ).toEqual(stored);
            expect(
              await db`select revision from allrice_project_workspace_heads where root_run_id=${runId}`,
            ).toEqual([{ revision: 0 }]);
            await expect(
              executeDEntryProjectWorkspace(
                {
                  ...authority,
                  claim: { ...claim, session: f.b },
                },
                storage,
                db,
              ),
            ).rejects.toThrow('d_entry_tool_authority_unavailable');
            if (!('saved' in stored) || !stored.saved)
              throw Error('Missing project source');
            const executeArgs = {
              action: 'execute',
              project: stored.project,
              executable: '/usr/local/bin/node',
              args: ['src/main.mjs'],
              path: '.',
              location: 'cloud',
              projectPreparation: {
                version: 1,
                projectId: stored.project.projectId,
                sourceDigest: stored.sourceDigest,
                lockChecksum:
                  'sha256:' +
                  createHash('sha256').update(projectLock).digest('hex'),
                offline: true,
                manager: 'pnpm',
                managerVersion: '10.33.3',
                lockPath: 'pnpm-lock.yaml',
                scripts: 'disabled',
                packages: [],
              },
              limits: {
                timeoutMs: 2000,
                outputBytes: 4096,
                memoryMiB: 256,
                cpuMillis: 500,
                pids: 64,
              },
            };
            const nextCall = randomUUID();
            const nextWitness = randomUUID();
            const nextObserved = {
              ...observed,
              callId: nextCall,
              callSequence: observed.callSequence + 1,
              argumentsDigest: runtimePolicyDigest(executeArgs),
            };
            await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
              select ${nextWitness},${organizationId},${workspaceId},${runId},max(sequence)+1,'harness.native',
                ${db.json({ ...nextObserved, source: 'dsh-native-tool-operation-v1', kind: 'witness' })}
              from allrice_run_events where run_id=${runId}`;
            const executeClaim = {
              ...claim,
              callId: nextCall,
              callSequence: nextObserved.callSequence,
              argumentsDigest: nextObserved.argumentsDigest,
              witnessId: nextWitness,
              callKey: runtimePolicyDigest([nativeSessionId, 1, nextCall]),
            };
            const operation = await db.begin((transaction) =>
              createDEntryCloudOperation(
                {
                  transaction,
                  runId,
                  workerId,
                  claim: executeClaim,
                  requestId: randomUUID(),
                  arguments: executeArgs,
                  storage,
                  signal,
                },
                db,
              ),
            );
            expect(operation.payload).toMatchObject({
              kind: 'project',
              arguments: {
                projectSource: {
                  project: stored.project,
                  origin: {
                    source: 'd-entry-a5',
                    runId,
                    callId: operation.snapshot.binding.policy.snapshotId,
                  },
                },
              },
            });
            class ProjectBackend extends CloudRunnerBackend {
              override async execute(
                ...[payload, files, controls]: Parameters<
                  CloudRunnerBackend['execute']
                >
              ) {
                expect(files).toHaveLength(0);
                expect(await controls.maintainLease()).toBe(true);
                const containerId = createHash('sha256')
                  .update(controls.attemptId)
                  .digest('hex');
                await controls.onCreated?.(containerId);
                return {
                  reason: 'completed' as const,
                  stopped: true,
                  output: 'verified project',
                  exitCode: 0,
                  containerId,
                  imageDigest: payload.imageDigest,
                  elapsedMs: 1,
                  artifacts: [],
                };
              }
              override async cleanup() {}
            }
            expect(
              await runCloudCommandOperation(operation, {
                storage,
                backend: new ProjectBackend(),
                database: db,
                signal,
              }),
            ).toMatchObject({
              status: 'succeeded',
              output: 'verified project',
              cleanupConfirmed: true,
            });
          } else {
            const stored = await exportDEntryWorkspaceData(
              authority,
              isolated.storageRoot,
              db,
            );
            expect(stored.version.fileName).toBe('summary.txt');
            expect(
              await new Response(await storage.get(stored.object)).text(),
            ).toBe('42');
            expect(
              (
                await exportDEntryWorkspaceData(
                  authority,
                  isolated.storageRoot,
                  db,
                )
              ).id,
            ).toBe(stored.id);
            await revokeSession(f.login.token);
            await expect(
              exportDEntryWorkspaceData(authority, isolated.storageRoot, db),
            ).rejects.toThrow('d_entry_tool_authority_unavailable');
          }
          expect(
            await db`select id from allrice_jobs where run_id=${runId}`,
          ).toHaveLength(0);
          return;
        }
        if (kind === 'browser') {
          const create = (argumentsInput: unknown) =>
            db.begin((transaction) =>
              createDEntryBrowserRun(
                {
                  transaction,
                  runId,
                  workerId,
                  claim,
                  requestId: randomUUID(),
                  arguments: argumentsInput,
                  signal,
                },
                db,
              ),
            );
          await expect(
            create({ ...args, url: 'https://other.example.com/docs' }),
          ).rejects.toThrow('browser_authority_unavailable');
          const created = await create(args);
          expect(created.snapshot.status).toBe('ready');
          expect(
            await db`select id from allrice_jobs where run_id=${runId}`,
          ).toHaveLength(0);
          const [registered] = await db`
            select job_id,a5_call_id from allrice_managed_browser_tasks where id=${created.taskId}`;
          expect(registered).toMatchObject({
            job_id: null,
            a5_call_id: created.snapshot.binding.policy.snapshotId,
          });
          const entered = deferred();
          const release = deferred();
          const capture = vi.fn<typeof runManagedBrowserTask>(
            async (input, _, guard) => {
              expect(input).toMatchObject({
                startUrl: browserArgs.url,
                steps: browserArgs.steps,
              });
              expect(() =>
                guard!.assertRequest('https://other.example.com/docs'),
              ).toThrow('BROWSER_ORIGIN_DENIED');
              guard!.assertRequest(browserArgs.url);
              if (outcome === 'revoked') {
                const browserSignal = input.signal!;
                const aborted = browserSignal.aborted
                  ? Promise.resolve()
                  : new Promise<void>((resolve) =>
                      browserSignal.addEventListener('abort', () => resolve(), {
                        once: true,
                      }),
                    );
                entered.resolve();
                await aborted;
                await release.promise;
                guard!.onClosed();
                throw browserSignal.reason;
              }
              guard!.onClosed();
              return {
                finalUrl: browserArgs.url,
                title: 'Fixture page',
                text: 'Isolated evidence',
                capturedAt: new Date().toISOString(),
                actions: [],
                contentSnapshot: {
                  mediaType: 'application/json',
                  bytes: Buffer.from('{}'),
                  checksum: createHash('sha256').update('{}').digest('hex'),
                },
              };
            },
          );
          const dispatched = runDEntryBrowserOperation(
            created,
            signal,
            db,
            capture,
          );
          try {
            if (outcome === 'revoked') {
              await Promise.race([
                entered.promise,
                dispatched.then(() => {
                  throw Error('Browser run finished before Chromium started');
                }),
              ]);
              await revokeSession(f.login.token);
              expect(
                await db`select stopped_at from allrice_browser_workspaces where id=${created.workspaceId}`,
              ).toEqual([{ stopped_at: null }]);
            }
          } finally {
            release.resolve();
            await dispatched;
          }
          expect(await dispatched).toMatchObject({
            status: outcome === 'revoked' ? 'canceled' : 'succeeded',
            physicallyStopped: true,
            ...(outcome === 'completed' && {
              result: { text: 'Isolated evidence' },
            }),
          });
          expect(
            await db`select status from allrice_managed_browser_tasks where id=${created.taskId}`,
          ).toEqual([
            { status: outcome === 'revoked' ? 'canceled' : 'succeeded' },
          ]);
          expect(capture).toHaveBeenCalledOnce();
          return;
        }
        const create = (argumentsInput: unknown) =>
          db.begin((transaction) =>
            createDEntryCloudOperation(
              {
                transaction,
                runId,
                workerId,
                claim,
                requestId: randomUUID(),
                arguments: argumentsInput,
                signal,
              },
              db,
            ),
          );
        await expect(create({ ...args, script: '42' })).rejects.toThrow(
          'cloud_input_changed',
        );
        const created = await create(args);
        expect(created.snapshot.status).toBe('ready');
        const { operationId } = created.snapshot.binding.attempt;
        expect(
          await db`select id from allrice_jobs where run_id=${runId}`,
        ).toHaveLength(0);
        const [registered] =
          await db`select job_id,a5_call_id from allrice_cloud_execution_inputs where operation_id=${operationId}`;
        expect(registered).toMatchObject({
          job_id: null,
          a5_call_id: created.snapshot.binding.policy.snapshotId,
        });
        if (outcome === 'recover') {
          const { binding } = created.snapshot;
          const { scope } = binding.task;
          const { leaseToken } = await created.ledger.dispatch({
            scope,
            operationId,
            leaseOwner: workerId,
            leaseMs: 15_000,
          });
          const began = await created.ledger.startOperation({
            scope,
            operationId,
            leaseToken,
            attempt: binding.attempt,
            receiptId: randomUUID(),
          });
          expect(began.mayExecute).toBe(true);
          const wait = dEntryOperationResourceObserver(
            { binding, leaseToken, workerId, callId },
            db,
          );
          await wait.observe({ stage: 'queued', reason: 'sandbox_capacity' });
          await wait.observe({ stage: 'executing' });
          const backend = new CloudRunnerBackend();
          const inspect = vi.spyOn(backend, 'inspect').mockResolvedValue(null);
          const cleanup = vi.spyOn(backend, 'cleanup').mockResolvedValue();
          expect(
            await recoverCloudCommandOperations({ database: db, backend }),
          ).toMatchObject({ recovered: 0 });
          expect(inspect).not.toHaveBeenCalled();
          const containerId = createHash('sha256')
            .update(binding.attempt.attemptId)
            .digest('hex');
          await db`update allrice_cloud_execution_attempts set container_id=${containerId},outcome=${db.json(
            {
              containerId,
              stopped: true,
              reason: 'canceled',
              exitCode: 137,
              output: '',
              imageDigest: created.payload.imageDigest,
              elapsedMs: 1,
              artifacts: [],
            },
          )} where operation_id=${operationId} and lease_token=${leaseToken}`;
          await created.ledger.cancelDEntryOperation(
            scope,
            operationId,
            randomUUID(),
          );
          expect(
            await recoverCloudCommandOperations({ database: db, backend }),
          ).toMatchObject({ recovered: 1, failed: 0 });
          expect(cleanup).toHaveBeenCalledOnce();
          expect(
            (await created.ledger.readOperation(scope, operationId)).status,
          ).toBe('canceled');
          expect(
            await db`select state from allrice_task_resource_waits where operation_id=${operationId}`,
          ).toEqual([{ state: 'canceled' }]);
          return;
        }
        const started = deferred();
        const closed = deferred();
        class IsolatedBackend extends CloudRunnerBackend {
          override async execute(
            ...[payload, inputs, options]: Parameters<
              CloudRunnerBackend['execute']
            >
          ) {
            expect(inputs).toHaveLength(kind === 'reconciliation' ? 2 : 0);
            await options.observe?.({
              stage: 'queued',
              reason: 'sandbox_capacity',
            });
            expect(await options.isTurn?.()).toBe(true);
            expect(await options.maintainLease()).toBe(true);
            await options.observe?.({ stage: 'executing' });
            const containerId = createHash('sha256')
              .update(options.attemptId)
              .digest('hex');
            await options.onCreated?.(containerId);
            if (outcome === 'revoked' || outcome === 'skill_revoked') {
              const lifetime = options.signal!;
              const stopped = lifetime.aborted
                ? Promise.resolve()
                : new Promise<void>((resolve) => {
                    lifetime.addEventListener('abort', () => resolve(), {
                      once: true,
                    });
                  });
              started.resolve();
              await stopped;
              await closed.promise;
              await options.observe?.({ stage: 'canceled' });
              return {
                stopped: true,
                reason: 'canceled' as const,
                containerId,
                exitCode: 137,
                output: '',
                elapsedMs: 1,
                imageDigest: payload.imageDigest,
                artifacts: [],
              };
            }
            let artifacts = [
              {
                path: 'answer.txt',
                contentBase64: Buffer.from('42').toString('base64'),
              },
            ];
            if (kind === 'reconciliation') {
              if ('kind' in payload) throw Error('Unexpected project command');
              const directory = await mkdtemp(
                join(tmpdir(), 'allrice-a5-reconciliation-'),
              );
              try {
                await mkdir(join(directory, 'input'));
                await mkdir(join(directory, 'output'));
                for (const file of inputs) {
                  if (
                    !('open' in file) ||
                    !['invoices.csv', 'payments.csv'].includes(file.path)
                  )
                    throw Error('Unexpected unbound reconciliation input');
                  const bytes = await new Response(
                    await file.open(signal),
                  ).arrayBuffer();
                  await writeFile(
                    join(directory, 'input', file.path),
                    Buffer.from(bytes),
                  );
                }
                const script = join(directory, 'reconcile.mjs');
                await writeFile(script, payload.arguments.script);
                execFileSync(process.execPath, [script], {
                  cwd: directory,
                  timeout: 5_000,
                  maxBuffer: 65_536,
                });
                artifacts = await Promise.all(
                  ['reconciliation.json', 'reconciliation.csv'].map(
                    async (path) => ({
                      path,
                      contentBase64: (
                        await readFile(join(directory, 'output', path))
                      ).toString('base64'),
                    }),
                  ),
                );
              } finally {
                await rm(directory, { recursive: true, force: true });
              }
            }
            await options.observe?.({ stage: 'completed' });
            return {
              stopped: true,
              reason: 'completed' as const,
              containerId,
              exitCode: 0,
              output: '',
              elapsedMs: 1,
              imageDigest: payload.imageDigest,
              artifacts,
            };
          }
          override async cleanup() {}
        }
        const backend = new IsolatedBackend();
        const execute = vi.spyOn(backend, 'execute');
        const cleanup = vi.spyOn(backend, 'cleanup');
        const options = {
          storage,
          backend,
          database: db,
          signal,
        };
        if (outcome === 'revoked' || outcome === 'skill_revoked') {
          const dispatched = runCloudCommandOperation(created, options);
          try {
            await Promise.race([
              started.promise,
              dispatched.then(() => {
                throw Error(
                  'Cloud runner finished before recording the attempt',
                );
              }),
            ]);
            if (outcome === 'skill_revoked') {
              await manageOfficialVocationalSkill(
                f.context,
                {
                  source: 'official',
                  installationId: pinned.source.id,
                  workspaceId,
                  instanceId: f.a.employeeInstanceId,
                  expectedRevision: 0,
                  requestId: randomUUID(),
                  operation: 'disable',
                },
                async () => {},
                tools,
              );
              const sibling = await readActiveOfficialSkills(
                f.context,
                f.b.employeeInstanceId,
                signal,
                undefined,
                tools,
              );
              expect(
                sibling.skills.some(
                  ({ source }) => source.id === pinned.source.id,
                ),
              ).toBe(true);
            } else {
              await revokeSession(f.login.token);
            }
            expect(cleanup).not.toHaveBeenCalled();
          } finally {
            closed.resolve();
            await dispatched;
          }
          expect(await dispatched).toMatchObject({
            status: 'canceled',
            stopped: true,
            cleanupConfirmed: true,
            artifacts: [],
          });
          expect(execute).toHaveBeenCalledOnce();
          expect(cleanup).toHaveBeenCalledOnce();
          expect(
            await db`select version_id from allrice_workbench_artifacts where run_id=${runId}`,
          ).toHaveLength(0);
          expect(
            await db`select state from allrice_task_resource_waits where operation_id=${operationId}`,
          ).toEqual([{ state: 'canceled' }]);
          return;
        }
        const result = await runCloudCommandOperation(created, options);
        expect(result.status).toBe('succeeded');
        if (kind === 'reconciliation') {
          expect(result.artifacts).toHaveLength(2);
          const original = result.artifacts.find(
            ({ fileName }) => fileName === 'reconciliation.json',
          )!;
          const exportArguments = {
            artifactId: original.versionId,
            fileName: '核对.xlsx',
          };
          const exportCall = randomUUID();
          const exportWitness = randomUUID();
          const exportObserved = {
            ...observed,
            callId: exportCall,
            callSequence: observed.callSequence + 1,
            tool: 'workspace.reconciliation.export',
            argumentsDigest: runtimePolicyDigest(exportArguments),
          };
          await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            select ${exportWitness},${organizationId},${workspaceId},${runId},max(sequence)+1,'harness.native',
              ${db.json({ ...exportObserved, source: 'dsh-native-tool-operation-v1', kind: 'witness' })}
            from allrice_run_events where run_id=${runId}`;
          const exportClaim = {
            ...claim,
            tool: exportObserved.tool,
            callId: exportCall,
            callSequence: exportObserved.callSequence,
            argumentsDigest: exportObserved.argumentsDigest,
            witnessId: exportWitness,
            callKey: runtimePolicyDigest([nativeSessionId, 1, exportCall]),
          };
          const plan = (argumentsInput: unknown) =>
            db.begin((transaction) =>
              createDEntryReconciliationExport(
                {
                  arguments: argumentsInput,
                  claim: exportClaim,
                  runId,
                  workerId,
                  transaction,
                  signal,
                  requestId: randomUUID(),
                },
                db,
              ),
            );
          await expect(
            plan({ ...exportArguments, artifactId: randomUUID() }),
          ).rejects.toThrow('reconciliation_source_unavailable');
          const planned = await plan(exportArguments);
          const workbook = await publishDEntryReconciliationExport(
            planned,
            storage,
            async (bytes, source) => {
              const rendered = await reconciliationWorkbook(
                JSON.parse(bytes.toString()),
                source,
              );
              expect(rendered.report.totals.difference_cents).toBe(525);
              return rendered.bytes;
            },
            db,
          );
          expect(workbook.sourceChecksum).toBe(original.checksum);
          expect(workbook.version.fileName).toBe('核对.xlsx');
          const duplicateRenderer = vi.fn(async () => {
            throw Error('A settled XLSX was rendered again');
          });
          const replayed = await publishDEntryReconciliationExport(
            planned,
            storage,
            duplicateRenderer,
            db,
          );
          expect(replayed.version.id).toBe(workbook.version.id);
          expect(duplicateRenderer).not.toHaveBeenCalled();
          expect(
            (
              await planned.ledger.readOperation(
                planned.snapshot.binding.task.scope,
                planned.snapshot.binding.attempt.operationId,
              )
            ).status,
          ).toBe('succeeded');
          return;
        }
        expect(result.artifacts).toHaveLength(1);
        const [artifact] =
          await db`select run_id,provenance from allrice_workbench_artifacts where version_id=${result.artifacts[0]!.versionId}`;
        expect(artifact).toMatchObject({
          run_id: runId,
          provenance: { operationId, runId },
        });
        const [wait] =
          await db`select job_id,a5_call_id,state from allrice_task_resource_waits where operation_id=${operationId}`;
        expect(wait).toEqual({
          job_id: null,
          a5_call_id: created.snapshot.binding.policy.snapshotId,
          state: 'completed',
        });
        const replay = await runCloudCommandOperation(created, options);
        expect(replay).toEqual(result);
        expect(execute).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledOnce();
        await revokeSession(f.login.token);
        await expect(
          runCloudCommandOperation(created, options),
        ).rejects.toThrow('d_entry_tool_authority_unavailable');
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        await closeDEntryAuthorityFeeds();
        for (const [key, value] of previous) vi.stubEnv(key, value);
      }
    },
  );

  it.each(['schedule', 'mixed'] as const)(
    'admits every accepted schedule contributor on one A4 slot for a %s turn',
    async (mode) => {
      const f = await setup();
      await openModelGate();
      const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
      await queue.configureAccount(f.initial.personId, 1);
      const requestId = 'mixed-source';
      const human =
        mode === 'mixed'
          ? await queue.enqueuePrompt(
              f.context,
              f.a,
              { requestId, input: {} },
              signal,
            )
          : undefined;
      let promptMessage: ReturnType<typeof acceptance> | undefined;
      if (human) {
        const reserved = (await queue.reserve(f.initial))!;
        const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
        promptMessage = acceptance(armed);
        await queue.accepted(f.initial, armed, promptMessage);
      }
      const at = '2026-11-30T17:45:00.000Z';
      const makeScheduleMessage = (cursor: number, batch: number) => {
        const messageId = MessageId(randomUUID());
        const catalog = Array.from(
          { length: batch },
          () =>
            ({
              ...createEveryScheduleRecord(
                ScheduleId(randomUUID()),
                'Reminder',
                60,
                Date.parse(at),
                'Scheduled fixture',
              ),
              sessionId: SessionId(f.a.nativeSessionId),
              status: 'active',
              lastDelivery: { messageId, scheduledAt: at, deliveredAt: at },
            }) satisfies ScheduleCatalogEntry,
        );
        const scheduleIds = catalog.map(({ id }) => id);
        const digest = createHash('sha256')
          .update(
            renderRecurringReminderBatchFraming(
              catalog.map((record) => ({ record, occurrenceAt: at })),
            ),
          )
          .digest('hex');
        return {
          catalog,
          receipt: { receiptId: digest, messageId, cursor, scheduleIds },
          native: { messageId, scheduleIds, digest },
        };
      };
      const first = makeScheduleMessage(23, 2);
      const second = makeScheduleMessage(25, 1);
      const schedule = { turn: 1, messages: [first.receipt, second.receipt] };
      const acceptedMessages = new Map([
        [first.receipt.messageId, first.receipt],
      ]);
      let adopted = [first.native, second.native];
      const lifetime = new AbortController();
      const scopeId = randomUUID();
      let nativeTurn = 1;
      let attemptId = randomUUID();
      const guest = {
        modelAdapterId: 'd'.repeat(64),
        nativeInstanceId: randomUUID(),
        revoked: lifetime.signal,
        readNativeAttemptFor: vi.fn(async () => ({
          kind: 'assistant' as const,
          id: attemptId,
          turn: nativeTurn,
          cursor: SessionSeq(44),
          sourceTurn: nativeTurn,
          rootSessionId: f.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'e'.repeat(43),
          prompts: promptMessage
            ? [
                {
                  messageId: promptMessage.messageId,
                  sessionId: f.a.nativeSessionId,
                  requestId,
                  scopeId,
                  turn: nativeTurn,
                },
              ]
            : [],
          promptIds: promptMessage ? [requestId] : [],
          scheduled: adopted,
        })),
        readScheduleCatalog: vi.fn(
          async (): Promise<ScheduleCatalogEntry[]> => [
            ...first.catalog,
            ...second.catalog,
          ],
        ),
        readScheduleDelivery: vi.fn(async () => undefined),
        readManagedModelImageFor: vi.fn(async () => {
          throw Error('No image in the fixture');
        }),
      };
      const readAcceptedMessage = vi.fn(
        async (_id: string, messageId: string) =>
          [...acceptedMessages.values()].find(
            (receipt) => receipt.messageId === messageId,
          ) ?? null,
      );
      const current = createProductionPersonVmAuthority(lifetime.signal);
      const execution = createProductionNativeModelExecution();
      type Attach = typeof execution.attach;
      const reserveNativeModelCall =
        vi.fn<Parameters<Attach>[0]['reserveNativeModelCall']>();
      const issueReference: Parameters<Attach>[0]['issueReference'] = async (
        call,
        active,
        issue,
      ) => {
        await current.authority.authorize(call.context, 'read', active);
        return issue(active);
      };
      const issueCall = vi.fn(async () => 'fixture-reference');
      const fallback = { provider: 'deepseek' as const, model: 'fixture' };
      const connectionId = human
        ? (await readPlatformModelSettings(isolated.db)).configuration
            .connectionId
        : undefined;
      const selection = connectionId
        ? {
            provider: 'openai-codex',
            model: 'gpt-6.1-sol',
            reasoningEffort: 'high',
          }
        : fallback;
      if (connectionId) {
        await isolated.db`update allrice_model_connections set status='ready' where id=${connectionId}`;
        await saveDEntryAccountModelSelection(
          f.context,
          f.initial,
          f.a,
          connectionId,
          selection,
          signal,
        );
      }
      const attached = await execution.attach(
        {
          lifetime: lifetime.signal,
          current,
          issueReference,
          reserveNativeModelCall,
          providers: { applicationBuild: { manifestDigest: 'fixture-build' } },
          account: {
            runJournalOwners: () => [],
            currentModel: async () => ({
              key: f.initial,
              guest,
              sessions: f.sessionNative,
              readAcceptedMessage,
            }),
          },
        } as unknown as Parameters<Attach>[0],
        {
          routeRevoked: lifetime.signal,
          route: {
            ...fallback,
            transport: 'sse',
            classify: () => null,
          },
          assertRouteCurrent: async () => lifetime.signal,
          bindReference() {},
          issueCall,
          confirmTransportStopped: vi.fn(),
          readModelMetadata: vi.fn(),
          ...(connectionId && {
            scoped: {
              accountModelSelection: { connectionId, reasoningEffort: 'high' },
              allowsAccountSelection: () => true,
              accountModelPin: () => undefined,

              select: () => fallback,
              assertCurrent: async () => lifetime.signal,
              guestCatalog: vi.fn(),
              applies: () => false,
            },
          }),
        },
      );

      async function issue(
        route: { provider: string; model: string } = selection,
      ) {
        const content = Buffer.from(
          JSON.stringify({
            sessionId: f.a.nativeSessionId,
            adapterId: guest.modelAdapterId,
            recipient: 'e'.repeat(43),
            provider: route.provider,
            model: route.model,
          }),
        );
        const request = Object.assign(Readable.from([content]), {
          headers: {
            'content-length': String(content.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const response = new ServerResponse(request);
        const ref = await attached.references![0]!.resolve!(
          request,
          f.initial,
          signal,
        );
        await ref.dispatch(response, signal);
        return response.statusCode;
      }
      try {
        // The first native receipt alone must not open a paid call.
        await expect(issue()).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
        expect(reserveNativeModelCall).not.toHaveBeenCalled();
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: human ? 1 : 0,
          uncertain: 0,
        });
        adopted = [first.native];
        if (connectionId) {
          await expect(issue(fallback)).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
        }
        await expect(issue()).resolves.toBe(200);
        expect(reserveNativeModelCall.mock.calls[0]?.[0]).toMatchObject({
          provider: selection.provider,
          model: selection.model,
          employeeInstanceId: f.a.employeeInstanceId,
          allriceThreadRef: f.a.threadId,
          ...(connectionId && {
            accountModelSelection: { connectionId, reasoningEffort: 'high' },
          }),
        });
        const modelCall = reserveNativeModelCall.mock.calls[0]![0];
        const runId = modelCall.execution.runId;
        if (human) expect(runId).toBe(human.id);
        const redeemed = new AbortController();
        attached.redeem!(modelCall, redeemed.signal);
        try {
          const write = vi.fn(async () => {});
          const grant = (tx: TransactionSql) =>
            withDEntryAccountFirstModelDispatch(
              human ? f.context : undefined,
              f.a,
              redeemed.signal,
              write,
              tx,
              (locked) =>
                execution.authority.lockAccountExecution!(
                  modelCall,
                  redeemed.signal,
                  locked,
                ),
            );
          await isolated.db.begin(grant);
          expect(write).toHaveBeenCalledOnce();
          const rollback = Error('restore the exact fixture fence');
          await expect(
            isolated.db.begin(async (tx) => {
              await tx`delete from allrice_d_entry_account_execution_fences
                where execution_id=${runId}`;
              await expect(grant(tx)).rejects.toMatchObject({
                code: 'AUTHORIZATION_DENIED',
              });
              throw rollback;
            }),
          ).rejects.toBe(rollback);
          expect(write).toHaveBeenCalledOnce();
        } finally {
          redeemed.abort();
        }
        const found = await queue.readModelAdmission(
          f.initial,
          f.a,
          human ? 'prompt' : 'schedule',
          promptMessage?.messageId ?? first.receipt.messageId,
          44,
          undefined,
          { ...schedule, messages: [first.receipt] },
        );
        expect(found?.id).toBe(runId);

        // A later step can adopt another schedule without changing the Run
        // anchor. Both original exact receipts survive in its durable ledger.
        acceptedMessages.set(second.receipt.messageId, second.receipt);
        adopted = [first.native, second.native];
        attemptId = randomUUID();
        await expect(issue()).resolves.toBe(200);
        expect(issueCall).toHaveBeenCalledTimes(2);
        expect(reserveNativeModelCall).toHaveBeenCalledTimes(2);
        expect(reserveNativeModelCall.mock.calls[1]![0].execution.runId).toBe(
          runId,
        );
        expect(
          await isolated.db`select execution_spec from allrice_runs where id=${runId}`,
        ).toEqual([
          {
            execution_spec: expect.objectContaining(
              human
                ? {
                    source: 'dsh-native-prompt',
                    loginSessionId: f.context.sessionId,
                  }
                : {
                    source: 'dsh-native-schedule',
                    scheduledMessageIds: [first.receipt.messageId],
                  },
            ),
          },
        ]);
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: 1,
          uncertain: 0,
        });
        expect(
          await isolated.db`select payload from allrice_run_events
          where run_id=${runId} and event_type='step.started' order by sequence`,
        ).toEqual([
          {
            payload: expect.objectContaining({
              accountScheduleTurn: 1,
              accountScheduleContributors: [first.receipt],
            }),
          },
          {
            payload: expect.objectContaining({
              accountScheduleTurn: 1,
              accountScheduleContributors: schedule.messages,
            }),
          },
        ]);

        nativeTurn = 2;
        attemptId = randomUUID();
        await expect(issue()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        nativeTurn = 1;
        acceptedMessages.set(second.receipt.messageId, {
          ...second.receipt,
          cursor: 27,
        });
        await expect(issue()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        acceptedMessages.set(second.receipt.messageId, second.receipt);
        guest.readScheduleCatalog.mockResolvedValue([
          ...first.catalog,
          { ...second.catalog[0]!, status: 'inactive' },
        ]);
        await expect(issue()).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
        expect(reserveNativeModelCall).toHaveBeenCalledTimes(2);
        expect(issueCall).toHaveBeenCalledTimes(2);
        await expect(
          queue.readModelAdmission(
            f.initial,
            f.b,
            human ? 'prompt' : 'schedule',
            promptMessage?.messageId ?? first.receipt.messageId,
            44,
            undefined,
            schedule,
          ),
        ).resolves.toBeNull();
        const other = makeScheduleMessage(26, 1);
        await expect(
          queue.adoptDeliveredSchedule(
            f.initial,
            f.b,
            { turn: 1, messages: [other.receipt] },
            44,
            async () => {},
            signal,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(await queue.reserve(f.initial)).toBeNull();
        f.observe.mockResolvedValue({
          ...witness(found!),
          kind: 'succeeded',
          acceptance: promptMessage ?? first.receipt,
        });
        await f.worker().observeRunning(signal);
        expect(await f.state(runId)).toBe('running');
        // The real A5 origin is already written. Settle its journal projection
        // in this fixture, then observe the same exact native terminal again.
        await isolated.db`update allrice_runs set state='succeeded' where id=${runId}`;
        await f.worker().observeRunning(signal);
        expect(await f.state(runId)).toBe('succeeded');
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: 0,
          uncertain: 0,
        });
      } finally {
        await attached.close();
        await current.close();
      }
    },
  );
});
