import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  makeObjectKey,
  encodeEmployeeFileMention,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalModelReceipt,
} from '@allrice/contracts';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { EgressError } from '@allrice/egress-gateway';
import {
  accountRootModelRoutingProof,
  createPostgresModelGatewayStore,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { MessageId } from '@deepseek-ai/dsh-llm';
import {
  PersonVmError,
  PostgresPersonVmStore,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import { LlmAttemptId } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session/types';
import {
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDedicatedDatabase,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createPersonalEmployeeMemory,
  createSession,
  dEntryReleasePolicyKey,
  dEntryGoalRoundFromModelReceipt,
  dEntryGoalRunId,
  getDEntryNativeRootPin,
  getRunForRead,
  assertDEntryNativeDeliveryRun,
  findDEntryNativeDelivery,
  publishCapturedDEntryDelivery,
  publishReference,
  listDEntryNativeRunCandidates,
  listDEntryRetiredGoalRunCandidates,
  isDEntryRetiredGoalJournalCurrent,
  publishDEntryNativeRunTerminal,
  preparePersonNativeWebRoster,
  recordDEntryA2Write,
  withDatabaseShortRead,
  type DEntryBusinessRequest,
  type DEntryBusinessSource,
} from '@allrice/database';
import { teamTaskPluginSettingKey } from '@allrice/database/team-task-plugin';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { createEmployeeSessionAuthority } from '../native-web/employee-session-authority.js';
import { resolveAccountModelRoute } from '../native-web/account-model-selection.js';
import { createStageAAccountRuntime } from '../native-web/account-runtime.js';
import {
  createProductionStageAAccountControl,
  readCurrentAccountGuestSessionOrigin,
} from '../native-web/production-account-control.js';
import { accountGuestProviderProof } from '../native-web/account-terminal-provider.js';
import { accountEmployeeToolPromptProof } from '../native-web/account-employee-tool-guard.js';
import * as nativeWeb from '../native-web/owner.js';
import { createProductionDEntryBusiness } from '../person-vm/production-dentry-business.js';
import {
  assertPersistedExecution,
  persistExecution,
} from '../person-vm/native-model-turn/execution-record.js';
import {
  createProductionAccountModel,
  type AccountNativeModelGuest,
} from '../person-vm/production-account-model.js';
import {
  reconcileNativeDeliveries,
  reconcileNativeRunTerminals,
} from '../person-vm/production-native-run-reconciliation.js';
import { createDEntryAccountWorkbenchHandlers } from './account-workbench-http.js';
import { createStageAAccountWorkbenchOwner } from './account-workbench-owner.js';
import { createProductionFileMentionContext } from '../person-vm/production-file-mentions.js';
import {
  createAccountScheduleRetirementOwner,
  createDEntryBusinessScheduleRetirement,
} from './business-schedule-retirement.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('4.1 account Host business attribution on PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  const signal = new AbortController().signal;

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    fixture = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    if (!fixture.databaseUrl) throw Error('Isolated database required');
    vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);

  afterAll(async () => {
    try {
      await closeDEntryAuthorityFeeds();
    } finally {
      try {
        if (fixture)
          expect(await fixture.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }
  }, 30_000);

  async function setup() {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, { configure: false });
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    // Each test has a fresh fixture account. Keep all established 4.0 cases.
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const host = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };

    const sessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const paths = new Map<string, string>();
    const session: DEntryEmployeeSessionNativePort = {
      async ensurePreset() {},
      async create({ workspaceId, agentPreset }) {
        const sessionId = randomUUID();
        sessions.set(sessionId, {
          nativeSessionId: sessionId,
          nativeWorkspaceId: workspaceId,
          cwd: paths.get(workspaceId),
          agentPreset,
          liveAgentPreset: agentPreset,
          parentNativeSessionId: null,
          started: false,
          subagent: false,
        });
        return { sessionId, agentPreset };
      },
      async inspect(id) {
        const observed = sessions.get(id);
        if (!observed) throw Error('fixture_unknown_session');
        return observed;
      },
      async selectBlankPreset() {},
    };
    const authority = createEmployeeSessionAuthority(session);
    async function create(name: string) {
      const employee = await createEmployeeInstance(context!, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const thread = await createChatSession(
        context!,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: name,
        },
        { executionGeneration: '4.0' },
      );
      const target = {
        organizationId: host.organizationId,
        personId: host.personId,
        vmId: host.vmId,
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employees/' + employee.id,
      };
      paths.set(target.nativeWorkspaceId, target.cwd);
      const [assignment] = await db<{ employee_id: string }[]>`
        select employee_id from allrice_employee_assignments where id=${employee.assignmentId}`;
      return { employee, employeeId: assignment!.employee_id, target };
    }
    const first = await create('employee A');
    const second = await create('employee B');
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = {
      ...first,
      address: await authority.open(context, host, first.target, signal),
    };
    const b = {
      ...second,
      address: await authority.open(context, host, second.target, signal),
    };
    const adopted = new WeakMap<DEntryBusinessSource, string>();
    function requests(currentHost: typeof host) {
      return createProductionDEntryBusiness({
        host: currentHost,
        session,
        lifetime: signal,
        async assertHostCurrent() {},
        proof: {
          async assertBuiltinModule() {},
          async assertScheduleAdmission(occurrenceId, session) {
            if (
              occurrenceId !== 'pending-task-B' ||
              session.nativeSessionId !== b.address.nativeSessionId
            )
              throw Error('fixture_schedule_admission_denied');
          },
          async assertSource(source, session) {
            if (adopted.get(source) !== session.nativeSessionId)
              throw Error('fixture_native_occurrence_denied');
          },
        },
      });
    }
    function request(
      address: DEntryEmployeeSessionBinding,
      source: DEntryBusinessSource = { kind: 'human', context: context! },
      currentHost = host,
    ): DEntryBusinessRequest {
      adopted.set(source, address.nativeSessionId);
      return { address, host: currentHost, source };
    }
    function call(
      member: typeof a,
      address = member.address,
      currentHost = host,
      runId: string = randomUUID(),
    ): ModelCallBinding {
      return {
        provider: 'deepseek',
        model: 'test',
        context: context!,
        vm: currentHost,
        execution: { runId, executionId: randomUUID() },
        employeeInstanceId: member.employee.id,
        employeeRelease: member.employee.source.employeeVersionId,
        allriceThreadRef: address.threadId,
        native: {
          instanceId: 'authenticated-test-host',
          profile: 'account-host',
          sessionId: address.nativeSessionId,
          rootSessionId: member.address.nativeSessionId,
          parentSessionId: address.parentNativeSessionId,
          callId: randomUUID(),
        },
        executionGeneration: '4.0',
        gatewayRelease: 'test',
      };
    }
    const business = requests(host);
    async function issue(
      request: DEntryBusinessRequest,
      proposed: ModelCallBinding,
      owner = business,
    ) {
      const admission = await owner.bindModel(request, proposed, signal);
      const { call } = admission;
      return admission.persist(signal, async (tx) => {
        const { runId } = call.execution;
        await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${runId},${f.org},${f.workspace},${f.user},'running',${tx.json(
            {
              generation: '4.0',
              threadId: call.allriceThreadRef,
              employeeInstanceId: call.employeeInstanceId,
              vmId: host.vmId,
              rootSessionId: call.native.rootSessionId,
            },
          )}) on conflict (id) do nothing`;
        return runId;
      });
    }
    async function seedMemory(member: typeof a, summary: string) {
      const memory = await createPersonalEmployeeMemory(context!, {
        workspaceId: f.workspace,
        instanceId: member.employee.id,
        idempotencyKey: randomUUID(),
        summary,
        details: 'private detail',
      });
      return memory.id;
    }
    async function child(member = a) {
      const parent = member.address.nativeSessionId;
      const id = randomUUID();
      sessions.set(id, {
        ...sessions.get(parent)!,
        nativeSessionId: id,
        parentNativeSessionId: parent,
        subagent: true,
      });
      return authority.inherit(
        context!,
        host,
        member.target,
        parent,
        id,
        signal,
      );
    }
    return {
      db,
      context,
      a,
      b,
      host,
      business,
      requests,
      request,
      call,
      issue,
      seedMemory,
      child,
      session,
    };
  }

  it.each([
    ['persisted Run dispatch', 'allrice_d_entry_employee_presets'],
    ['guest receipt', 'allrice_d_entry_employee_presets'],
    ['legacy root pin', 'allrice_chat_sessions'],
    ['account model selection', 'allrice_d_entry_account_model_selections'],
  ] as const)(
    'cancels a locked authority lookup for %s without waiting for the writer',
    async (path, relation) => {
      const f = await setup();
      const request = f.request(f.a.address);
      const call = f.call(f.a);
      await f.issue(request, call);
      const host = { ...f.host, generation: randomUUID() };
      const { workspaceId, employeeInstanceId, threadId, nativeSessionId } =
        f.a.address;
      const target = { workspaceId, employeeInstanceId, threadId };
      const legacy = path === 'legacy root pin';
      if (legacy) {
        const birth = {
          schemaVersion: 1,
          identity: {
            ...target,
            organizationId: host.organizationId,
            personId: host.personId,
            employeeRevision: f.a.employee.revision,
            employeeVersionId: f.a.employee.source.employeeVersionId,
          },
          host: {
            binding: f.host,
            bindingRef: randomUUID(),
            rosterDigest: 'sha256:' + 'a'.repeat(64),
          },
          operationId: randomUUID(),
          releaseRevision: 'fixture-release',
        };
        await f.db.begin(async (tx) => {
          await tx`update allrice_chat_sessions set d_entry_native_root_claim =
            ${tx.json(birth)} where id = ${threadId}`;
          await tx`update allrice_chat_sessions set d_entry_native_root =
            ${tx.json({ ...birth, nativeSessionId })} where id = ${threadId}`;
        });
      }
      const caller = new AbortController();
      const reason = Error('model origin proof revoked');
      const option = { connectionId: randomUUID() };
      const lookup = (active: AbortSignal) => {
        if (legacy)
          return getDEntryNativeRootPin(f.context, target, { signal: active });
        if (path === 'guest receipt')
          return readCurrentAccountGuestSessionOrigin(
            host,
            nativeSessionId,
            active,
          );
        if (path === 'account model selection')
          return withDatabaseShortRead(
            active,
            (tx) =>
              resolveAccountModelRoute(
                f.a.address,
                option,
                { provider: 'openai-codex', model: 'gpt-6.2-sol' },
                false,
                tx,
              ),
            f.db,
          );
        return f.business.assertModelCall(request, call, active);
      };
      try {
        await f.db.begin(async (writer) => {
          await writer`lock table ${writer(relation)} in access exclusive mode`;
          const reading = lookup(caller.signal);
          const outcome = reading.catch((error: unknown) => error);
          const appName = String(f.db.options.connection.application_name);
          let pid: number | undefined;
          await vi.waitFor(async () => {
            const [row] = await f.db<
              { pid: number; application_name: string }[]
            >`
              select pid, application_name from pg_stat_activity
              where application_name in (${appName}, ${appName + '-short-read'})
                and wait_event_type = 'Lock'
                and position(${relation} in query) > 0`;
            expect(row?.application_name).toBe(appName + '-short-read');
            pid = row?.pid;
          });
          caller.abort(reason);
          await expect(
            Promise.race([
              outcome,
              delay(1_500, 'still blocked', { ref: false }),
            ]),
          ).resolves.toBe(reason);
          await vi.waitFor(async () => {
            const rows =
              await f.db`select pid from pg_stat_activity where pid = ${pid!}`;
            expect(rows).toHaveLength(0);
          });
        });
      } finally {
        caller.abort(reason);
      }
      await expect(lookup(signal)).resolves.toEqual(
        legacy
          ? expect.objectContaining({ rootNativeSessionId: nativeSessionId })
          : path === 'guest receipt'
            ? expect.objectContaining({ binding: f.a.address })
            : path === 'account model selection'
              ? null
              : undefined,
      );
    },
    15_000,
  );

  it('returns all four short-read slots while the denial audits wait for their writer', async () => {
    const f = await setup();
    const other = await createRunAuthorityFixture(f.db, { configure: false });
    const { workspaceId, threadId, employeeInstanceId } = f.a.address;
    await f.db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
      values (${f.host.organizationId},${workspaceId},${other.user},'member')`;
    const login = await createSession(other.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.host.organizationId,
      workspaceId,
    });
    if (!context) throw Error('fixture_audit_caller_login');
    const attempts: Promise<unknown>[] = [];
    try {
      await f.db.begin(async (writer) => {
        await writer`lock table allrice_audit_events in access exclusive mode`;
        for (let index = 0; index < 4; index++)
          attempts.push(
            getDEntryNativeRootPin(
              { ...context, requestId: randomUUID() },
              { workspaceId, threadId, employeeInstanceId },
              { signal },
            ).catch((error: unknown) => error),
          );
        const application = String(f.db.options.connection.application_name);
        await vi.waitFor(async () => {
          const [row] =
            await f.db`select count(*)::int as n from pg_stat_activity
            where application_name = ${application} and wait_event_type = 'Lock'
              and position('insert into allrice_audit_events' in query) > 0`;
          expect(row?.n).toBe(4);
        });
        await expect(
          withDatabaseShortRead(
            AbortSignal.timeout(1_500),
            async (tx) => tx`select 1 as ready`,
            f.db,
          ),
        ).resolves.toEqual([{ ready: 1 }]);
      });
    } finally {
      await Promise.allSettled(attempts);
    }
    for (const result of await Promise.all(attempts))
      expect(result).toMatchObject({ code: 'authorization_denied' });
    await expect(f.db`select count(*)::int as n from allrice_audit_events
      where actor_id=${other.user} and resource_id=${threadId}
        and action='session.read' and decision='denied'`).resolves.toEqual([
      { n: 4 },
    ]);
  }, 12_000);

  it('serializes Run steps and accepts only exact replays on the authorized root', async () => {
    const f = await setup();
    const root = f.a.address.nativeSessionId;
    const request = f.request(f.a.address);
    const original = f.call(f.a);
    async function bind(executionId: string, cursor: number) {
      return f.business.bindModel(
        request,
        {
          ...original,
          execution: { ...original.execution, executionId },
          native: {
            ...original.native,
            callId: randomUUID(),
            attemptId: 'attempt-' + cursor,
            attemptKind: 'assistant',
            attemptTurn: 1,
            attemptCursor: cursor,
          },
        },
        signal,
      );
    }
    const first = await bind(randomUUID(), 4);
    const second = await bind(randomUUID(), 8);
    const prompt = {
      identity: {
        organizationId: f.host.organizationId,
        workspaceId: f.a.address.workspaceId,
        personId: f.host.personId,
        employeeInstanceId: f.a.employee.id,
        employeeRevision: f.a.employee.revision,
        employeeVersionId: first.call.employeeRelease,
        threadId: f.a.address.threadId,
      },
      requestId: 'native-input',
      adapterId: first.call.native.profile,
    };
    const provenance = { build: null, observation: null, prompts: [] };
    const write = (bound: typeof first, requestId = prompt.requestId) =>
      persistExecution(
        bound.call,
        prompt,
        [requestId],
        [],
        false,
        provenance,
        signal,
        bound,
      );
    const rows = () => f.db`select id,sequence,payload from allrice_run_events
      where run_id=${first.call.execution.runId} and event_type='step.started' order by sequence`;
    const [one, two, exact] = await Promise.all([
      write(first),
      write(second),
      write(first),
    ]);
    expect(one?.request).toEqual(exact?.request);
    expect(two?.request.nativeCursor).toBe(8);
    const durable = await rows();
    expect(durable).toHaveLength(2);
    expect(durable[0]?.sequence).toBe(0);
    expect(Number(durable[1]?.sequence)).toBeGreaterThan(0);
    expect(durable.map(({ id }) => id).sort()).toEqual(
      [
        first.call.execution.executionId,
        second.call.execution.executionId,
      ].sort(),
    );
    expect(durable.every(({ payload }) => payload.sessionId === root)).toBe(
      true,
    );
    await expect(write(first, 'different-contribution')).rejects.toMatchObject({
      code: '23505',
    });
    expect(await rows()).toEqual(durable);
    await assertPersistedExecution(first.call, signal, undefined, first);
    await expect(
      assertPersistedExecution(
        {
          ...first.call,
          context: { ...first.call.context, organizationId: randomUUID() },
        },
        signal,
        undefined,
        first,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  }, 20_000);

  it('issues A5 for the real A4 Goal receipt and keeps stable per-round Runs', async () => {
    const f = await setup();
    const host = { ...f.host, generation: randomUUID() };
    const nativeInstanceId = 'native-goal-guest-job';
    const store = createDEntryAccountHostStore(f.db, undefined, {
      requireCutover: true,
    });
    const queue = createDEntryTaskQueue(f.db, store, { requireCutover: true });
    const gate = createDEntryCutoverGateStore(f.db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    const gateReceipt = 'b'.repeat(64);
    await gate.freeze(plan);
    await gate.openOnce(plan, gateReceipt, async () => gateReceipt);
    try {
      await f.db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${nativeInstanceId},clock_timestamp())`;
      const activation = await queue.reserveGoal(
        host,
        f.context,
        f.a.address,
        {
          requestId: randomUUID(),
          mutation: {
            operation: 'create',
            objective: 'Check the retained workspace',
            maxGoalRounds: 2,
          },
        },
        signal,
      );
      if (!activation) throw Error('fixture_goal_not_reserved');
      const { scope } = activation;
      const mutation = {
        scope,
        operation: 'create' as const,
        goalId: 'native-goal',
        revision: 1,
        maxRounds: 2,
        nextRound: 1,
        mutationCursor: 4,
        receiptId: randomUUID(),
      };
      expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
        true,
      );
      expect(
        await queue.fenceGoalClose(host, activation, undefined, true),
      ).toBe(false);
      function modelAttempt(round: number): DEntryGoalModelReceipt {
        const ref = {
          goalId: mutation.goalId,
          revision: mutation.revision,
          round,
        };
        return {
          ...ref,
          scope,
          nativeInstanceId,
          nativeTurn: round,
          nativeTurnStartSequence: 10 * round,
          cursor: 10 * round + 1,
          messageId: randomUUID(),
          receiptId: randomUUID(),
          nativeAttemptId: randomUUID(),
          nativeAttemptCursor: 10 * round + 3,
          runId: dEntryGoalRunId(scope, ref),
        };
      }
      const first = modelAttempt(1);
      const second = modelAttempt(2);
      let current = first;
      let fromGuest = first;
      const provider = vi.fn(async () => {});
      const recipient = 'a'.repeat(43);
      const modelAdapterId = 'test-goal-adapter';
      const guest: AccountNativeModelGuest = {
        nativeInstanceId,
        modelAdapterId,
        revoked: signal,
        async readNativeAttemptFor() {
          const {
            goalId,
            revision,
            round,
            messageId,
            cursor,
            nativeTurn,
            nativeTurnStartSequence,
          } = current;
          return {
            kind: 'assistant',
            id: LlmAttemptId(current.nativeAttemptId),
            cursor: SessionSeq(current.nativeAttemptCursor),
            turn: nativeTurn,
            sourceTurn: nativeTurn,
            rootSessionId: scope.nativeSessionId,
            recipient,
            prompts: [],
            promptIds: [],
            observation: null,
            scheduled: undefined,
            delegated: false,
            inheritedPromptIndexes: [],
            goal: {
              goalId,
              revision,
              round,
              messageId,
              cursor,
              nativeTurn,
              nativeTurnStartSequence,
            },
          };
        },
        readScheduleCatalog: vi.fn(),
        readScheduleDelivery: vi.fn(),
        readScheduleDeliveries: async () => new Map(),
        readManagedModelImageFor: vi.fn(),
      };
      const authorize = createProductionAccountModel({
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest,
            sessions: f.session,
            async readAcceptedMessage() {
              return null;
            },
            async readGoalAttempt() {
              return fromGuest;
            },
          };
        },
      });
      const admit = () =>
        authorize(
          host,
          {
            sessionId: scope.nativeSessionId,
            adapterId: modelAdapterId,
            recipient,
          },
          'assistant',
          signal,
        );
      async function issue() {
        const selection = await admit();
        expect(selection.execution.runId).toBe(current.runId);
        const proposed = f.call(f.a);
        const bound = await selection.bind(
          {
            ...proposed,
            context: selection.context,
            execution: selection.execution,
            native: {
              ...proposed.native,
              instanceId: nativeInstanceId,
              profile: modelAdapterId,
              attemptKind: 'assistant',
              attemptId: current.nativeAttemptId,
              attemptTurn: current.nativeTurn,
              attemptCursor: current.nativeAttemptCursor,
              goal: {
                messageId: current.messageId,
                receiptId: current.receiptId,
              },
            },
          },
          signal,
        );
        await persistExecution(
          bound.call,
          {
            identity: selection.identity,
            requestId: current.messageId,
            adapterId: modelAdapterId,
          },
          [current.messageId],
          [],
          false,
          { build: null, observation: null, prompts: [], accountGoal: current },
          signal,
          bound,
        );
        await assertPersistedExecution(
          bound.call,
          signal,
          undefined,
          bound,
          undefined,
          current,
        );
        await bound.withDispatch(signal, provider);
        return bound;
      }
      expect(
        await queue.recordGoalRound(
          host,
          activation,
          dEntryGoalRoundFromModelReceipt(first),
        ),
      ).toBe(true);
      const firstCall = await issue();
      current = fromGuest = {
        ...first,
        nativeAttemptCursor: first.nativeAttemptCursor + 1,
        nativeAttemptId: randomUUID(),
      };
      const nextStep = await issue();
      expect(nextStep.call.execution.runId).toBe(
        firstCall.call.execution.runId,
      );
      expect(nextStep.call.execution.executionId).not.toBe(
        firstCall.call.execution.executionId,
      );

      expect(
        await queue.recordGoalRound(
          host,
          activation,
          dEntryGoalRoundFromModelReceipt(second),
        ),
      ).toBe(true);
      current = second;
      await expect(admit()).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      await expect(firstCall.withDispatch(signal, provider)).rejects.toThrow();
      fromGuest = second;
      const secondCall = await issue();
      expect(secondCall.call.execution.runId).not.toBe(
        firstCall.call.execution.runId,
      );
      expect(await queue.fenceGoalClose(host, activation)).toBe(true);
      await expect(secondCall.withDispatch(signal, provider)).rejects.toThrow();
      expect(provider).toHaveBeenCalledTimes(3);
      const origins = await f.db`select origin->'source' as source
        from allrice_d_entry_business_run_origins where run_id in (${first.runId},${second.runId})`;
      expect(origins).toHaveLength(2);
      expect(origins).toEqual(
        expect.arrayContaining(
          [first, second].map((receipt) => ({
            source: {
              kind: 'goal',
              round: dEntryGoalRoundFromModelReceipt(receipt),
            },
          })),
        ),
      );

      expect(
        await store.confirmStopped({
          kind: 'job-joined',
          host,
          jobId: 'foreign-job',
          receiptId: 'foreign-job',
        }),
      ).toBe(false);
      expect((await listDEntryRetiredGoalRunCandidates()).candidates).toEqual(
        [],
      );
      expect(
        await store.confirmStopped({
          kind: 'job-joined',
          host,
          jobId: nativeInstanceId,
          receiptId: nativeInstanceId,
        }),
      ).toBe(true);
      const { record: successor } = await store.reserve(host);
      const jobId = 'successor-goal-job';
      await store.registerJob(successor.key, jobId);
      for (const prior of await store.readRecoveryCandidates(successor.key))
        await store.recordRecovery(successor.key, prior, {
          state: 'needs-reconciliation',
        });
      await store.publishReady(successor.key);

      // Archive revokes execution, but the original retained-disk journal
      // still has the only authority to finish the existing attributed Runs.
      await f.db`update allrice_chat_sessions set archived_at=clock_timestamp()
        where id=${f.a.address.threadId}`;
      const { candidates: retired } =
        await listDEntryRetiredGoalRunCandidates();
      const original = retired.find(
        ({ candidate }) => candidate.runId === second.runId,
      );
      if (!original) throw Error('fixture_retired_goal_not_found');
      const { candidate, owner } = original;
      const reader = { host: successor.key, jobId };
      const terminal = {
        sessionId: scope.nativeSessionId,
        turn: second.nativeTurn,
        sequence: second.nativeAttemptCursor + 2,
        reason: 'completed' as const,
        occurredAt: new Date().toISOString(),
      };
      const settle = (end = terminal) =>
        publishDEntryNativeRunTerminal(candidate, end, signal, {
          owner,
          retiredGoalReader: reader,
        });
      const read = () =>
        isDEntryRetiredGoalJournalCurrent(candidate, owner, reader, signal);
      expect(await read()).toBe(true);
      expect(
        await isDEntryRetiredGoalJournalCurrent(
          candidate,
          owner,
          { ...reader, jobId: nativeInstanceId },
          signal,
        ),
      ).toBe(false);
      const [join] =
        await f.db`select input->'retired' as receipt from allrice_d_entry_task_queue where id=${scope.executionId}`;
      await f.db`update allrice_d_entry_task_queue set input=input - 'retired' where id=${scope.executionId}`;
      expect(await settle()).toBe(false);
      await f.db`update allrice_d_entry_task_queue set input=jsonb_set(input, '{retired}', ${f.db.json(join!.receipt)}) where id=${scope.executionId}`;
      expect(
        await publishDEntryNativeRunTerminal(
          candidate,
          { ...terminal, reason: 'interrupted' },
          signal,
          { owner, retiredGoalReader: reader },
        ),
      ).toBe(false);

      const callId = randomUUID();
      const meterId = randomUUID();
      await f.db`insert into allrice_model_gateway_calls(id,native_key,person_id,organization_id,binding,request_digest)
        values(${callId},${callId},${host.personId},${host.organizationId},${f.db.json(secondCall.call)},'fixture')`;
      await f.db`insert into allrice_model_gateway_attempts(id,call_id,person_id,owner_id,kind,protocol)
        values(${meterId},${callId},${host.personId},'fixture','model','openai-responses')`;
      expect(await read()).toBe(false);
      expect(await settle()).toBe(false);
      await f.db`update allrice_model_gateway_attempts set closed_at=clock_timestamp(),receipt='{"outcome":"unknown"}' where id=${meterId}`;
      await f.db`insert into allrice_model_gateway_slots (person_id,slot,attempt_id,owner_id)
        values(${host.personId},1,${meterId},'fixture')`;
      expect(await read()).toBe(false);
      expect(await settle()).toBe(false);
      expect(
        await createPostgresModelGatewayStore(f.db).reconcileOwner(
          'fixture',
          'fixture-verified-transport-stop',
        ),
      ).toBe(1);
      expect(await settle()).toBe(true);
      expect(await settle()).toBe(false);
      expect(
        await f.db`select receipt->>'outcome' as outcome,recovery_evidence_ref
          from allrice_model_gateway_attempts where id=${meterId}`,
      ).toEqual([
        {
          outcome: 'unknown',
          recovery_evidence_ref: 'fixture-verified-transport-stop',
        },
      ]);
      expect(
        (await f.db`select state from allrice_runs where id=${second.runId}`)[0]
          ?.state,
      ).toBe('succeeded');
      expect(await queue.settleRetiredGoals(successor.key, signal)).toBe(0);
      const firstRetired = retired.find(
        ({ candidate }) => candidate.runId === first.runId,
      );
      if (!firstRetired) throw Error('fixture_first_retired_goal_not_found');
      expect(
        await publishDEntryNativeRunTerminal(
          firstRetired.candidate,
          {
            ...terminal,
            turn: first.nativeTurn,
            sequence: first.nativeAttemptCursor + 3,
          },
          signal,
          { owner: firstRetired.owner, retiredGoalReader: reader },
        ),
      ).toBe(true);
      expect(await queue.settleRetiredGoals(successor.key, signal)).toBe(1);
      expect(await queue.settleRetiredGoals(successor.key, signal)).toBe(0);
    } finally {
      await f.db`delete from allrice_settings where scope_type='system' and key='d_entry_account_cutover'`;
    }
  }, 30_000);

  it('settles a delivered tool turn with a page PTY before the next prompt and prepares the same Host', async () => {
    const f = await setup();
    const { db } = f;
    const store = createDEntryAccountHostStore(db);
    const { record } = await store.reserve(f.host);
    const host = record.key;
    const jobId = 'authenticated-test-host';
    const profile = 'account-host';
    await store.registerJob(host, jobId);
    await store.publishReady(host);
    const queue = createDEntryTaskQueue(db, store);
    await queue.configureAccount(host.personId, 2);

    const runState = async (id: string) => {
      const [row] = await db`select state from allrice_runs where id=${id}`;
      return row?.state;
    };
    async function acknowledge(member: typeof f.a) {
      const requestId = randomUUID();
      const ticket = await queue.enqueuePrompt(
        f.context,
        member.address,
        { requestId, input: {} },
        signal,
      );
      const reserved = await queue.reserve(host);
      expect(reserved?.id).toBe(ticket.id);
      const task = await queue.arm(host, reserved!, 'dispatch');
      if (!task?.attempt) throw Error('No exact dispatch attempt');
      const receipt = {
        receiptId: randomUUID(),
        messageId: randomUUID(),
        cursor: 7,
      };
      expect(await queue.accepted(host, task, receipt)).toBe(true);
      const model = f.call(member, member.address, f.host, task.id);
      await f.issue(f.request(member.address, undefined, f.host), model);
      await db.begin(async (tx) => {
        await tx`update allrice_runs set execution_spec=execution_spec || ${tx.json(
          {
            source: 'dsh-native-prompt',
            personId: host.personId,
            employeeRelease: model.employeeRelease,
            loginSessionId: f.context.sessionId,
            adapterId: profile,
            nativeRequestId: requestId,
          },
        )} where id=${task.id}`;
        await tx`insert into allrice_run_events
          (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
          values(${model.execution.executionId},${host.organizationId},${task.workspaceId},${task.id},0,'step.started',
            ${tx.json({
              source: 'dsh-native-attempt',
              profile,
              sessionId: task.nativeSessionId,
              parentSessionId: null,
              nativeInstanceId: jobId,
              vmInstanceId: host.instanceId,
              leaseEpoch: host.leaseEpoch,
              attemptId: randomUUID(),
              kind: 'assistant',
              cursor: 9,
              turn: 1,
              contributingRequestIds: [requestId],
            })})`;
      });
      return { task, receipt };
    }

    const pageTerminal = randomUUID();
    await store.withWriter(host, ({ tx }) =>
      recordDEntryA2Write(
        tx,
        host,
        jobId,
        f.a.address,
        pageTerminal,
        'page-terminal',
      ),
    );
    const first = await acknowledge(f.a);
    await acknowledge(f.b);
    await db`insert into allrice_run_events
      (organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${host.organizationId},${f.a.address.workspaceId},${first.task.id},1,'harness.native',
       ${db.json({ source: 'dsh-native-execution-evidence-v1', kind: 'memory-tool' })})`;
    const second = await queue.enqueuePrompt(
      f.context,
      f.a.address,
      {
        requestId: randomUUID(),
        input: {},
      },
      signal,
    );
    expect(await queue.reserve(host)).toBeNull();
    const finish = () =>
      queue.terminal(
        host,
        first.task,
        'succeeded',
        first.receipt.receiptId,
        first.receipt,
      );
    expect(await finish()).toBe(false);

    const stop = new AbortController();
    let showTerminal = false;
    let revision = 0;
    let startSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      startSlow = resolve;
    });
    const owner = {
      modelAdapterId: profile,
      nativeInstanceId: jobId,
      nativeActivityRevision: () => revision,
      async readPersistedRunTerminalFor(
        wanted: { sessionId: string },
        verify: (signal: AbortSignal) => Promise<void>,
        active: AbortSignal,
      ) {
        await verify(active);
        if (wanted.sessionId === f.b.address.nativeSessionId) {
          startSlow();
          await delay(60_000, undefined, { signal: active });
          throw Error('Slow proof should be canceled');
        }
        if (!showTerminal) return null;
        // A normal Guest can take over two seconds to read a long journal.
        await delay(2_100, undefined, { signal: active });
        return {
          sessionId: wanted.sessionId,
          turn: 1,
          sequence: 12,
          reason: 'completed' as const,
          occurredAt: new Date().toISOString(),
        };
      },
      async exchangeNativeDeliveryFor() {
        throw Error('Unexpected delivery read');
      },
    };
    const observing = reconcileNativeRunTerminals(
      {
        runJournalOwners: () =>
          [f.b, f.a].map(({ employee, address }) => ({
            owner,
            revoked: stop.signal,
            receipt: { binding: host },
            endpoint: {
              workspaceId: address.workspaceId,
              employeeInstanceId: address.employeeInstanceId,
              employeeVersionId: employee.source.employeeVersionId,
            },
          })),
      },
      stop.signal,
    );
    try {
      await slowStarted;
      showTerminal = true;
      revision++;
      await expect
        .poll(() => runState(first.task.id), { timeout: 8_000 })
        .toBe('succeeded');
      expect(await finish()).toBe(true);
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${first.task.id}`,
      ).toEqual([{ state: 'succeeded' }]);
      const next = await queue.reserve(host);
      expect(next?.id).toBe(second.id);
      const armed = await queue.arm(host, next!, 'dispatch');
      expect(
        await queue.accepted(host, armed!, {
          receiptId: randomUUID(),
          messageId: randomUUID(),
          cursor: 14,
        }),
      ).toBe(true);

      // Retained Host adoption requires a materialized roster for every
      // assignment, including the unused assignment seeded by setup().
      await preparePersonNativeWebRoster(f.context, db);
      // Seed the already-open release within this isolated schema. Other
      // fixture schemas share the database-level cutover advisory lock.
      await db`insert into allrice_settings(scope_type,key,value) values
        ('system','d_entry_account_cutover',${db.json({
          state: 'new-open',
          cutoverId: randomUUID(),
          generation: '41',
          fence: randomUUID(),
          plan: 'a'.repeat(64),
          activation: 'b'.repeat(64),
        })})`;
      const vmStore = new PostgresPersonVmStore(() =>
        createDedicatedDatabase(db),
      );
      const nonce = randomUUID();
      const egress = { origin: 'http://127.0.0.1:2', capability: 'fixture' };
      const adapter = {
        ...egress,
        provider: 'openai-codex',
        model: 'fixture-model',
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-model',
          name: 'Fixture model',
        },
      };
      const routeProof = {
        legacyModelCarrier: true as const,
        rootModelRouting: accountRootModelRoutingProof(adapter, false),
      };
      const unused = async (): Promise<never> => {
        throw Error('Reentry must not allocate a replacement VM or job');
      };
      const account = createProductionStageAAccountControl({
        store,
        vmStore,
        lifetime: stop.signal,
        native: {
          openAccountWebGuest: vi.fn().mockResolvedValue({
            receipt: { endpoints: [], slots: [{ hostPort: 1 }] },
            async readRetainedControl() {
              return {
                host,
                nonce,
                origin: 'http://127.0.0.1:1/',
                secret: '1'.repeat(64),
                modelAdapterId: '2'.repeat(64),
                egressOrigin: egress.origin,
                egressDigest: createHash('sha256')
                  .update(egress.capability)
                  .digest('hex'),
              };
            },
          }),
        },
        configuration: {
          publicOrigin: 'http://127.0.0.1:1',
          cliPath: '/fixture/dsh/bin.js',
          startupTimeoutMs: 10_000,
          cleanupTimeoutMs: 3_000,
          nativeMemoryEnabled: true,
          terminalEnabled: true,
        },
        async readEgress() {
          return egress;
        },
        prepareGuestModelAdapter: async () => adapter,
      });
      const job = {
        binding: f.host,
        jobId,
        wait: unused,
        cancelAndWait: vi.fn(unused),
      } satisfies PersonVmManagedJob;
      const transportLost = new AbortController();
      const replacement = new AbortController();
      let terminalProved = false;
      const readAccountControl = async () => ({
        value: {
          host,
          providers: accountGuestProviderProof,
          toolPrompt: accountEmployeeToolPromptProof,
        },
      });
      const release = vi.fn(async () => {
        if (!terminalProved) throw new PersonVmError('RUNTIME_NOT_READY');
      });
      const open = vi
        .spyOn(nativeWeb, 'openNativeWebOwner')
        .mockResolvedValueOnce({
          ...routeProof,
          revoked: transportLost.signal,
          jobExited: stop.signal,
          readAccountControl,
          nativeActivityRevision: () => 0,
          releaseLostAccountCarrier: release,
          releasedAccountCarrier: () => false,
          retireAfterJobExit: () => undefined,
          async close() {},
        } as unknown as nativeWeb.NativeWebOwner)
        .mockResolvedValueOnce({
          ...routeProof,
          revoked: replacement.signal,
          readAccountControl,
          nativeActivityRevision: () => 0,
          releasedAccountCarrier: () => false,
          retireAfterJobExit: () => undefined,
          async close() {},
        } as unknown as nativeWeb.NativeWebOwner);
      const runtime = {
        ...createStageAAccountRuntime({
          accountStore: store,
          vmStore,
          control: account.control,
          lifetime: stop.signal,
          native: {
            attestAccountGuest: unused,
            launchPreparedAccountGuest: unused,
            inspectAccountGuestJob: unused,
          },
          disk: { inspect: unused },
          resolveLaunchProfile() {
            throw Error('No VM launch during reentry');
          },
          memoryGuestPlan: unused,
        }),
        service: { resolve: async () => f.host },
      } as unknown as Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'];
      const workbench = createStageAAccountWorkbenchOwner({
        runtime,
        lifetime: stop.signal,
        openCarrier: unused,
        startVm: unused,
        async waitForStartupMemory(_active, ready) {
          await expect.poll(ready, { timeout: 5_000 }).toBe(true);
        },
      });
      const handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => workbench,
        authenticate: authenticateSession,
        assertOpen: async () => {},
      });
      const reverseCompleted = vi.fn();
      const readWarnings = vi.spyOn(console, 'warn');
      let afterReverseIngress: (() => Promise<void>) | undefined;
      const server = createServer((req, res) => {
        if (req.url !== '/v1/account-control') {
          void handlers.handle(req, res);
          return;
        }
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const active = AbortSignal.any([stop.signal, disconnected.signal]);
        void account.service
          .resolve(req, f.host, active, () => {})
          .then(async (resolved) => {
            await resolved.assertCurrent(active);
            await afterReverseIngress?.();
            await resolved.dispatch(res, active);
            reverseCompleted();
          })
          .catch((error: unknown) => {
            if (!res.headersSent && !res.destroyed)
              res
                .writeHead(
                  error instanceof EgressError && error.code === 'DENIED'
                    ? 403
                    : 502,
                )
                .end();
          });
      });
      try {
        await account.control.recoverRetained!(
          host,
          jobId,
          stop.signal,
          async (active) => ({
            scope: {
              binding: f.host,
              signal: active,
              async assertCurrent() {},
            },
            mount: '/fixture/mount',
            job,
          }),
        );
        expect(await runtime.runningControl(f.host, stop.signal)).toMatchObject(
          {
            host,
            jobId,
            revoked: transportLost.signal,
          },
        );
        const fresh = await createSession(host.personId);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw Error('Fixture did not listen');
        const epoch = randomUUID();
        const setting = teamTaskPluginSettingKey(host);
        await db`insert into allrice_settings (scope_type,scope_id,key,value)
          values ('user', ${host.personId}, ${setting}, ${db.json({
            schemaVersion: 1,
            revision: 1,
            installed: true,
            grants: [
              {
                workspaceId: f.a.address.workspaceId,
                employeeInstanceId: f.a.address.employeeInstanceId,
                epoch,
              },
            ],
          })})`;
        const readVm = vmStore.read.bind(vmStore);
        let requests = 0;
        for (const scenario of ['grant', 'revoked', 'session'] as const) {
          let archivedColleagues: { id: string }[] = [];
          const leaseOwner = randomUUID();
          const releaseLease = () => db`update person_virtual_machines
            set lease_owner=null, lease_expires_at=null where person_id=${host.personId}
              and lease_owner=${leaseOwner}`;
          let checks = 0;
          let sawLeaseDuringPublication = false;
          const observe = vi
            .spyOn(vmStore, 'read')
            .mockImplementation(async (personId, signal, tx) => {
              ++checks;
              const sampled = await readVm(personId, signal, tx);
              if (sampled?.leaseOwner === leaseOwner) {
                sawLeaseDuringPublication = true;
                await releaseLease();
              }
              return sampled;
            });
          afterReverseIngress = async () => {
            expect(checks).toBe(1);
            // The request has its ingress proof. Delivery must see this
            // revocation or wait for the newly committed physical lease.
            if (scenario === 'revoked') {
              archivedColleagues = await db<{ id: string }[]>`
                update allrice_employee_instances set archived_at=clock_timestamp()
                where owner_id=${host.personId} and organization_id=${host.organizationId}
                  and id<>${f.a.address.employeeInstanceId} and archived_at is null
                returning id`;
              expect(archivedColleagues).toContainEqual({
                id: f.b.employee.id,
              });
            } else {
              await db`update person_virtual_machines set lease_owner=${leaseOwner},
                lease_expires_at=clock_timestamp() + interval '10 seconds'
                where person_id=${host.personId}`;
            }
          };
          const active = AbortSignal.any([
            stop.signal,
            AbortSignal.timeout(3_000),
          ]);
          try {
            const response = await fetch(
              `http://127.0.0.1:${address.port}/v1/account-control`,
              {
                method: 'POST',
                headers: { 'x-allrice-account-control': '1'.repeat(64) },
                body: JSON.stringify({
                  generation: host.generation,
                  ...(scenario === 'session'
                    ? {
                        command: 'read-session',
                        args: { id: f.a.address.nativeSessionId },
                      }
                    : {
                        command: 'read-ant-collab-grant',
                        args: {
                          id: f.a.address.nativeSessionId,
                          forExecution: true,
                        },
                      }),
                }),
                signal: active,
              },
            );
            expect(response.status).toBe(200);
            if (scenario === 'session') {
              await expect(response.json()).resolves.toMatchObject({
                binding: { nativeSessionId: f.a.address.nativeSessionId },
              });
              expect(sawLeaseDuringPublication).toBe(true);
              expect(checks).toBeGreaterThanOrEqual(4);
              expect(readWarnings).not.toHaveBeenCalledWith(
                '[person-vm] account Guest session read failed',
                expect.anything(),
              );
            } else {
              await expect(response.json()).resolves.toEqual({
                epoch: scenario === 'revoked' ? null : epoch,
              });
              expect(sawLeaseDuringPublication).toBe(scenario === 'grant');
            }
            const completed = ++requests;
            await vi.waitFor(() =>
              expect(reverseCompleted).toHaveBeenCalledTimes(completed),
            );
          } finally {
            afterReverseIngress = undefined;
            observe.mockRestore();
            await releaseLease();
            if (archivedColleagues.length)
              await db`update allrice_employee_instances set archived_at=null
                where id in ${db(archivedColleagues.map(({ id }) => id))}`;
          }
        }
        const readGrant = (
          id: string,
          command:
            'read-session' | 'read-ant-collab-grant' = 'read-ant-collab-grant',
        ) =>
          fetch(`http://127.0.0.1:${address.port}/v1/account-control`, {
            method: 'POST',
            headers: { 'x-allrice-account-control': '1'.repeat(64) },
            body: JSON.stringify({
              generation: host.generation,
              command,
              args: {
                id,
                ...(command === 'read-ant-collab-grant' && {
                  forExecution: true,
                }),
              },
            }),
            signal: stop.signal,
          });
        const idleStopId = randomUUID();
        const restoreHost = () => db`update allrice_d_entry_account_hosts
          set phase='running', stop_reason=null, stop_id=null, stop_freeze_owner=null
          where person_id=${host.personId} and stop_id=${idleStopId}`;
        const readHost = store.read.bind(store);
        let hostReads = 0;
        let sawIdleStopDuringPublication = false;
        const idle = vi
          .spyOn(store, 'read')
          .mockImplementation(async (personId, tx) => {
            hostReads++;
            const current = await readHost(personId, tx);
            if (
              current?.phase === 'stopping' &&
              current.stopReason === 'idle'
            ) {
              sawIdleStopDuringPublication = true;
              await restoreHost();
            }
            return current;
          });
        afterReverseIngress = async () => {
          expect(hostReads).toBe(1);
          await db`update allrice_d_entry_account_hosts
            set phase='stopping', stop_reason='idle',
              stop_id=${idleStopId}, stop_freeze_owner=${idleStopId}
            where person_id=${host.personId}`;
        };
        try {
          const resumed = await readGrant(f.a.address.nativeSessionId);
          expect(resumed.status).toBe(200);
          await expect(resumed.json()).resolves.toEqual({ epoch });
          expect(sawIdleStopDuringPublication).toBe(true);
        } finally {
          afterReverseIngress = undefined;
          idle.mockRestore();
          await restoreHost();
        }
        const missingOrigin = await readGrant(randomUUID());
        expect(missingOrigin.status).toBe(403);
        await missingOrigin.text();
        const missingBinding = await readGrant(randomUUID(), 'read-session');
        expect(missingBinding.status).toBe(403);
        await missingBinding.text();
        const replacedVm = vi
          .spyOn(vmStore, 'read')
          .mockImplementationOnce(async (personId) => {
            const current = await readVm(personId);
            return current ? { ...current, instanceId: randomUUID() } : current;
          });
        try {
          const deniedVm = await readGrant(f.a.address.nativeSessionId);
          expect(deniedVm.status).toBe(403);
          await deniedVm.text();
        } finally {
          replacedVm.mockRestore();
        }
        expect(readWarnings).toHaveBeenCalledWith(
          '[person-vm] account Guest session read failed',
          expect.objectContaining({
            stage: 'root-origin',
            errorCode: 'AUTHORIZATION_DENIED',
          }),
        );
        let archiveChecks = 0;
        const archived = vi
          .spyOn(vmStore, 'read')
          .mockImplementation(async (personId, signal, tx) => {
            if (++archiveChecks === 3)
              await db`update allrice_chat_sessions set archived_at=clock_timestamp()
              where id=${f.a.address.threadId}`;
            return readVm(personId, signal, tx);
          });
        try {
          const deniedBinding = await readGrant(
            f.a.address.nativeSessionId,
            'read-session',
          );
          expect(deniedBinding.status).toBe(403);
          await deniedBinding.text();
          expect(readWarnings).toHaveBeenCalledWith(
            '[person-vm] account Guest session read failed',
            expect.objectContaining({
              stage: 'delivery',
              errorCode: 'AUTHORIZATION_DENIED',
            }),
          );
        } finally {
          archived.mockRestore();
          await db`update allrice_chat_sessions set archived_at=null
            where id=${f.a.address.threadId}`;
        }
        const { organizationId, workspaceId, employeeInstanceId } = f.a.address;
        await db`insert into allrice_d_entry_a2_revocation_freezes
          (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values (${organizationId},'instance',${workspaceId},${employeeInstanceId},1,
            clock_timestamp()+interval '1 minute')`;
        try {
          const frozen = await readGrant(f.a.address.nativeSessionId);
          expect(frozen.status).toBe(503);
          expect(frozen.headers.get('x-allrice-account-retry')).toBe(
            'a2-write-frozen',
          );
          await frozen.text();
        } finally {
          await db`delete from allrice_d_entry_a2_revocation_freezes
            where organization_id=${organizationId} and scope_kind='instance'
            and workspace_id=${workspaceId} and subject_id=${employeeInstanceId}`;
        }
        const prepare = async () => {
          const response = await fetch(
            `http://127.0.0.1:${address.port}/internal/d-entry/account/prepare`,
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer ' + fresh.token,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                organizationId: host.organizationId,
                selection: {
                  workspaceId: f.a.address.workspaceId,
                  employeeInstanceId: f.a.address.employeeInstanceId,
                  threadId: f.a.address.threadId,
                },
              }),
              signal: stop.signal,
            },
          );
          return { status: response.status, body: await response.json() };
        };
        transportLost.abort();
        expect(await prepare()).toEqual({
          status: 200,
          body: { state: 'preparing' },
        });
        await expect.poll(() => release.mock.calls.length).toBe(1);
        expect(release).toHaveBeenCalledWith(host);
        expect(open).toHaveBeenCalledOnce();
        terminalProved = true;
        await expect.poll(prepare, { timeout: 5_000 }).toEqual({
          status: 200,
          body: { state: 'ready' },
        });
        expect(await runtime.runningControl(f.host, stop.signal)).toMatchObject(
          {
            host,
            jobId,
            revoked: replacement.signal,
          },
        );
        expect(open).toHaveBeenCalledTimes(2);
        expect(job.cancelAndWait).not.toHaveBeenCalled();
      } finally {
        try {
          await handlers.close();
          await workbench.close();
          await runtime.close();
          await account.close();
        } finally {
          readWarnings.mockRestore();
          open.mockRestore();
          if (server.listening)
            await new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            );
        }
      }
      expect(
        await db`select finished_at from allrice_d_entry_a2_write_operations where operation_id=${pageTerminal}`,
      ).toEqual([{ finished_at: null }]);
    } finally {
      stop.abort();
      try {
        await observing;
      } finally {
        await db`delete from allrice_settings
          where scope_type='system' and key='d_entry_account_cutover'`;
      }
    }
  }, 30_000);

  it(
    'interleaves two employees, and binds model admission, recovery, child, and schedule to the real origin',
    { timeout: 30_000 },
    async () => {
      const f = await setup();
      await expect(
        f.business.scheduledEmployee(
          f.host,
          f.b.address.nativeSessionId,
          signal,
        ),
      ).resolves.toBe(f.b.employee.id);
      await expect(
        f.business.scheduledEmployee(f.host, randomUUID(), signal),
      ).resolves.toBeNull();
      const reqA = f.request(f.a.address);
      const reqB = f.request(f.b.address);
      const callA = f.call(f.a);
      const callB = f.call(f.b);
      await Promise.all([f.issue(reqA, callA), f.issue(reqB, callB)]);
      await Promise.all([
        f.business.assertModelCall(reqA, callA, signal),
        f.business.assertModelCall(reqB, callB, signal),
      ]);
      const [ma, mb] = await Promise.all([
        f.seedMemory(f.a, 'employee A only'),
        f.seedMemory(f.b, 'employee B only'),
      ]);
      const [a, b] = await Promise.all([
        f.business.memoryIndex(reqA, signal),
        f.business.memoryIndex(reqB, signal),
      ]);
      expect(a).toEqual([
        { id: ma, summary: 'employee A only', details: null, revision: 1 },
      ]);
      expect(b).toEqual([
        { id: mb, summary: 'employee B only', details: null, revision: 1 },
      ]);
      await expect(f.business.memoryDetail(reqA, mb, signal)).rejects.toThrow();
      await expect(
        f.business.memoryDetail({ ...reqA, address: f.b.address }, mb, signal),
      ).rejects.toThrow('fixture_native_occurrence_denied');
      await expect(
        f.business.assertModelCall(reqA, callB, signal),
      ).rejects.toThrow();
      await expect(
        f.business.assertModelCall(
          reqA,
          { ...callA, employeeRelease: randomUUID() },
          signal,
        ),
      ).rejects.toThrow();
      await expect(
        f.business.memoryIndex(
          {
            ...reqA,
            address: { ...reqA.address, organizationId: randomUUID() },
          },
          signal,
        ),
      ).rejects.toThrow();
      const inherited = randomUUID();
      await f.db`update allrice_runs set execution_spec=execution_spec || ${f.db.json(
        {
          source: 'dsh-native-prompt',
          personId: f.host.personId,
          employeeRelease: randomUUID(),
          loginSessionId: callA.context.sessionId,
          adapterId: callA.native.profile,
          nativeRequestId: inherited,
        },
      )} where id=${callA.execution.runId}`;
      await f.db`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${callA.execution.executionId},${f.host.organizationId},${f.a.address.workspaceId},
          ${callA.execution.runId},0,'step.started',${f.db.json({
            source: 'dsh-native-attempt',
            sessionId: f.a.address.nativeSessionId,
            parentSessionId: null,
            profile: 'current-account-adapter',
            nativeInstanceId: callA.native.instanceId,
            vmInstanceId: f.host.instanceId,
            leaseEpoch: f.host.leaseEpoch,
            attemptId: 'accepted-A',
            kind: 'assistant',
            cursor: 1,
            turn: 1,
            contributingRequestIds: [inherited],
          })})`;
      await expect(
        getRunForRead(
          f.context!,
          f.a.address.workspaceId,
          callA.execution.runId,
        ),
      ).resolves.toMatchObject({
        generation: '4.0',
        id: callA.execution.runId,
      });
      await f.db`update allrice_runs set execution_spec=jsonb_set(execution_spec,'{rootSessionId}',to_jsonb(${f.b.address.nativeSessionId}::text))
        where id=${callA.execution.runId}`;
      await expect(
        getRunForRead(
          f.context!,
          f.a.address.workspaceId,
          callA.execution.runId,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await f.db`update allrice_runs set execution_spec=jsonb_set(execution_spec,'{rootSessionId}',to_jsonb(${f.a.address.nativeSessionId}::text))
        where id=${callA.execution.runId}`;
      const journalOwner = {
        organizationId: f.host.organizationId,
        workspaceId: f.a.address.workspaceId,
        personId: f.host.personId,
        vmId: f.host.vmId,
        vmInstanceId: f.host.instanceId,
        leaseEpoch: f.host.leaseEpoch,
        employeeInstanceId: f.a.employee.id,
        employeeRelease: callA.employeeRelease,
      };
      const journal = await listDEntryNativeRunCandidates(journalOwner);
      const run = journal.candidates.find(
        ({ runId }) => runId === callA.execution.runId,
      );
      expect(run?.executionId).toBe(callA.execution.executionId);
      expect(run).toBeDefined();
      const storage = runtimeFixtureStorage(f.db);
      const path = '/work/a5-report.txt';
      await publishCapturedDEntryDelivery(
        run!,
        {
          ticket: randomUUID(),
          sessionId: f.a.address.nativeSessionId,
          turn: 1,
          callId: 'original-delivery',
          callSequence: 2,
          attemptId: run!.attempt.attemptId,
          cursor: run!.attempt.cursor,
          files: [
            {
              path,
              base64: Buffer.from('A owns the original').toString('base64'),
            },
          ],
        },
        storage,
        (tx) => assertDEntryNativeDeliveryRun(tx, run!, journalOwner, signal),
        signal,
      );
      const coordinate = createHash('sha256')
        .update(JSON.stringify([f.a.address.nativeSessionId, path]))
        .digest('hex');
      const objectId = await findDEntryNativeDelivery(
        f.context!,
        f.a.address,
        coordinate,
      );
      await expect(
        findDEntryNativeDelivery(f.context!, f.b.address, coordinate),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        publishReference(
          f.context!,
          {
            workspaceId: f.a.address.workspaceId,
            requestId: randomUUID(),
            origin: 'file',
            objectId,
            purpose: 'A5 owned capture',
            audience: { scope: 'company', departmentIds: [] },
          },
          storage,
        ),
      ).resolves.toMatchObject({ revisionId: expect.any(String) });
      const child = await f.child();
      const childReq = f.request(child, {
        kind: 'child',
        parentSessionId: f.a.address.nativeSessionId,
        parentRunId: callA.execution.runId,
        inheritedRequestIds: [inherited],
      });
      const childCall = f.call(f.a, child);
      await expect(f.issue(childReq, childCall)).resolves.toBe(
        childCall.execution.runId,
      );
      await expect(
        f.business.memoryDetail(childReq, ma, signal),
      ).resolves.toMatchObject({ id: ma, details: 'private detail' });
      await expect(
        f.issue(
          f.request(child, {
            kind: 'child',
            parentSessionId: f.a.address.nativeSessionId,
            parentRunId: callB.execution.runId,
            inheritedRequestIds: [inherited],
          }),
          f.call(f.a, child),
        ),
      ).rejects.toThrow();
      const fire = vi.fn(async () => 'actual inbox ACK');
      await expect(
        f.business.scheduleAuthority.withCurrent(
          f.host,
          f.a.address,
          'pending-task-B',
          signal,
          fire,
        ),
      ).rejects.toThrow('fixture_schedule_admission_denied');
      expect(fire).not.toHaveBeenCalled();
      await expect(
        f.business.scheduleAuthority.withCurrent(
          f.host,
          f.b.address,
          'pending-task-B',
          signal,
          fire,
        ),
      ).resolves.toBe('actual inbox ACK');

      const scheduled = f.request(f.b.address, {
        kind: 'schedule',
        scheduleId: 'official-task',
        messageId: 'adopted-message',
      });
      const scheduleBase = f.call(f.b);
      const scheduleCall = {
        ...scheduleBase,
        native: {
          ...scheduleBase.native,
          scheduledMessageIds: ['adopted-message'],
        },
      };
      await f.issue(scheduled, scheduleCall);
      await expect(
        f.business.memoryDetail(scheduled, mb, signal),
      ).resolves.toMatchObject({ id: mb });
      await expect(
        f.business.assertModelCall(
          f.request(f.b.address, {
            kind: 'schedule',
            scheduleId: 'different-task',
            messageId: 'adopted-message',
          }),
          scheduleCall,
          signal,
        ),
      ).rejects.toThrow();

      await f.db`update allrice_runs set execution_spec=execution_spec || ${f.db.json(
        {
          source: 'dsh-native-schedule',
          personId: f.host.personId,
          employeeRelease: scheduleCall.employeeRelease,
          adapterId: scheduleCall.native.profile,
          nativeRequestId: 'adopted-message',
          scheduledMessageIds: ['adopted-message'],
        },
      )} where id=${scheduleCall.execution.runId}`;
      const scheduledAttempt = {
        ...run!.attempt,
        sessionId: f.b.address.nativeSessionId,
        turn: 1,
        attemptId: 'native-schedule-assistant',
        contributingRequestIds: ['adopted-message'],
        scheduledMessageIds: ['adopted-message'],
      };
      await f.db`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${scheduleCall.execution.executionId},${f.host.organizationId},${f.b.address.workspaceId},
          ${scheduleCall.execution.runId},0,'step.started',${f.db.json(scheduledAttempt)})`;
      const scheduleOwner = {
        ...journalOwner,
        employeeInstanceId: f.b.employee.id,
        employeeRelease: scheduleCall.employeeRelease,
      };
      const scheduleRun = (
        await listDEntryNativeRunCandidates(
          scheduleOwner,
          undefined,
          64,
          scheduledAttempt,
        )
      ).candidates.find(
        (record) => record.runId === scheduleCall.execution.runId,
      );
      expect(scheduleRun?.prompt.source).toBe('dsh-native-schedule');
      await publishCapturedDEntryDelivery(
        scheduleRun!,
        {
          ticket: randomUUID(),
          sessionId: f.b.address.nativeSessionId,
          turn: 1,
          callId: 'scheduled-delivery',
          callSequence: 2,
          attemptId: scheduledAttempt.attemptId,
          cursor: scheduledAttempt.cursor,
          files: [
            {
              path: '/work/scheduled.txt',
              base64: Buffer.from('owned scheduled result').toString('base64'),
            },
          ],
        },
        storage,
        (tx) =>
          assertDEntryNativeDeliveryRun(
            tx,
            scheduleRun!,
            scheduleOwner,
            signal,
          ),
        signal,
      );

      const scheduledChild = await f.child(f.b);
      const inheritedSchedule = f.request(scheduledChild, {
        kind: 'child',
        parentSessionId: f.b.address.nativeSessionId,
        parentRunId: scheduleCall.execution.runId,
        inheritedRequestIds: ['adopted-message'],
      });
      const childOfSchedule = f.call(f.b, scheduledChild);
      const childAdmission = await f.business.bindModel(
        inheritedSchedule,
        childOfSchedule,
        signal,
      );
      expect(childAdmission.childParentRunId).toBe(
        scheduleCall.execution.runId,
      );
      expect(() =>
        childAdmission.assertInherited(['adopted-message']),
      ).not.toThrow();
      expect(() => childAdmission.assertInherited(['wrong-message'])).toThrow();
      await expect(
        childAdmission.assertCanIssue(signal),
      ).resolves.toBeUndefined();
      await expect(childAdmission.assertCurrent(signal)).rejects.toThrow();
      await expect(f.issue(inheritedSchedule, childOfSchedule)).resolves.toBe(
        childOfSchedule.execution.runId,
      );
      await expect(
        childAdmission.assertCurrent(signal),
      ).resolves.toBeUndefined();
      const continuationChild = await f.child();
      const next = { ...f.host, instanceId: randomUUID(), leaseEpoch: 2 };
      await f.db`update person_virtual_machines set instance_id=${next.instanceId},lease_epoch=2 where vm_id=${next.vmId}`;
      await expect(
        f.business.assertModelCall(reqA, callA, signal),
      ).rejects.toThrow();
      const resumed = f.requests(next);
      const resumedRequest = f.request(
        f.a.address,
        { kind: 'resume', runId: callA.execution.runId },
        next,
      );
      const recovered = await resumed.bindModel(
        resumedRequest,
        f.call(f.a, f.a.address, next),
        signal,
      );
      await expect(
        recovered.withConfirmedMemory(signal, async (index) => index),
      ).resolves.toContain('employee A only');
      expect(recovered.call.execution.runId).toBe(callA.execution.runId);
      expect(recovered.root.rootNativeSessionId).toBe(
        f.a.address.nativeSessionId,
      );
      await f.db`update allrice_sessions set revoked_at=now() where id=${f.context!.sessionId}`;
      const recoveredExecution = recovered.call.execution.executionId;
      const resumedAttempt = {
        ...run!.attempt,
        vmInstanceId: next.instanceId,
        leaseEpoch: next.leaseEpoch,
        attemptId: 'resumed-attempt-for-delivery',
        recoveredAccount: true,
      };
      await recovered.persist(signal, async (tx) => {
        await tx`insert into allrice_run_events
          (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
          values(${recoveredExecution},${f.host.organizationId},${f.a.address.workspaceId},
            ${callA.execution.runId},1,'step.started',${tx.json(resumedAttempt)})`;
      });
      const recoveredOwner = {
        ...journalOwner,
        vmInstanceId: next.instanceId,
        leaseEpoch: next.leaseEpoch,
      };
      const recoveredRun = (
        await listDEntryNativeRunCandidates(recoveredOwner, undefined, 64, {
          sessionId: resumedAttempt.sessionId,
          turn: 1,
          attemptId: resumedAttempt.attemptId,
          cursor: resumedAttempt.cursor,
        })
      ).candidates.find((record) => record.executionId === recoveredExecution);
      expect(recoveredRun?.attempt.recoveredAccount).toBe(true);
      await f.db.begin((tx) =>
        assertDEntryNativeDeliveryRun(
          tx,
          recoveredRun!,
          recoveredOwner,
          signal,
        ),
      );
      const inheritedRecovery = f.request(
        continuationChild,
        {
          kind: 'child',
          parentSessionId: f.a.address.nativeSessionId,
          parentRunId: callA.execution.runId,
          inheritedRequestIds: [inherited],
        },
        next,
      );
      const childOfRecovery = f.call(f.a, continuationChild, next);
      await expect(
        f.issue(inheritedRecovery, childOfRecovery, resumed),
      ).resolves.toBe(childOfRecovery.execution.runId);
      await expect(recovered.assertCurrent(signal)).resolves.toBeUndefined();
      await expect(
        resumed.assertModelCall(
          f.request(
            f.b.address,
            {
              kind: 'resume',
              runId: callA.execution.runId,
            },
            next,
          ),
          f.call(f.b, f.b.address, next, callA.execution.runId),
          signal,
        ),
      ).rejects.toThrow();
      const liveCharge = randomUUID();
      const liveIntent = randomUUID();
      await f.db`insert into allrice_model_gateway_calls(id,native_key,person_id,organization_id,binding,request_digest)
        values (${liveCharge},${randomUUID()},${f.host.personId},${f.host.organizationId},${f.db.json(recovered.call)},'current')`;
      await f.db`insert into allrice_model_gateway_attempts(id,call_id,person_id,owner_id,kind,protocol)
        values (${liveIntent},${liveCharge},${f.host.personId},'current-account-host','model','opaque')`;
      await expect(recovered.assertCurrent(signal)).resolves.toBeUndefined();
      const charge = randomUUID();
      const intent = randomUUID();
      await f.db`insert into allrice_model_gateway_calls(id,native_key,person_id,organization_id,binding,request_digest)
        values (${charge},${randomUUID()},${f.host.personId},${f.host.organizationId},${f.db.json(callA)},'original')`;
      await f.db`insert into allrice_model_gateway_attempts(id,call_id,person_id,owner_id,kind,protocol)
        values (${intent},${charge},${f.host.personId},'old-account-host','model','opaque')`;
      await expect(recovered.assertCurrent(signal)).rejects.toThrow();
      expect(run).toBeDefined();
      const closeOriginal = () =>
        publishDEntryNativeRunTerminal(
          run!,
          {
            sessionId: f.a.address.nativeSessionId,
            turn: 1,
            sequence: 2,
            reason: 'completed',
            occurredAt: new Date().toISOString(),
          },
          signal,
          {
            owner: {
              ...journalOwner,
              vmInstanceId: next.instanceId,
              leaseEpoch: next.leaseEpoch,
            },
          },
        );
      await expect(closeOriginal()).resolves.toBe(false);
      await f.db`update allrice_model_gateway_attempts set closed_at=now(),receipt='{"outcome":"closed"}'
        where id in (${intent},${liveIntent})`;
      await expect(closeOriginal()).resolves.toBe(true);
      const rows = await f.db<
        { count: string }[]
      >`select count(*) from allrice_d_entry_business_run_origins
      where run_id in (${callA.execution.runId},${callB.execution.runId},${childCall.execution.runId},${scheduleCall.execution.runId})`;
      expect(Number(rows[0]?.count)).toBe(4);
    },
  );

  it('pauses a running VM schedule through freeze and resumes the same native definition on thaw', async () => {
    const f = await setup();
    const address = {
      id: 'frozen-schedule',
      sessionId: f.a.address.nativeSessionId,
    };
    const remove = vi.fn();
    const sweep = createDEntryBusinessScheduleRetirement({
      host: f.host,
      async assertHostCurrent() {},
      native: { active: async () => [address], delete: remove },
    });
    const personId = f.host.personId;
    await f.db`update allrice_users set status='disabled' where id=${personId}`;
    try {
      expect(await sweep(signal)).toEqual([
        { nativeSessionId: address.sessionId, kind: 'paused' },
      ]);
      await expect(
        f.issue(f.request(f.a.address), f.call(f.a)),
      ).rejects.toThrow();
    } finally {
      await f.db`update allrice_users set status='active' where id=${personId}`;
    }
    expect(await sweep(signal)).toEqual([
      { nativeSessionId: address.sessionId, kind: 'current' },
    ]);
    expect(remove).not.toHaveBeenCalled();
    await expect(
      f.issue(f.request(f.a.address), f.call(f.a)),
    ).resolves.toBeDefined();
  }, 30_000);

  it.each(['withdraw', 'archive', 'purge'] as const)(
    'refuses new work and retires exact native tasks with readback after %s',
    { timeout: 30_000 },
    async (transition) => {
      const f = await setup();
      const reqA = f.request(f.a.address);
      const reqB = f.request(f.b.address);
      const addressA = {
        id: 'occurrence-A',
        sessionId: f.a.address.nativeSessionId,
      };
      const addressB = {
        id: 'occurrence-B',
        sessionId: f.b.address.nativeSessionId,
      };
      const unknown = { id: 'unattributed', sessionId: randomUUID() };
      let catalog = [addressA, addressB, unknown];
      const remove = vi.fn(async (address: typeof addressA) => {
        expect(address).toEqual(addressA);
        catalog = catalog.filter(({ id }) => id !== address.id);
        throw Error('native acknowledgement lost after commit');
      });
      const sweep = createDEntryBusinessScheduleRetirement({
        host: f.host,
        async assertHostCurrent() {},
        native: { active: async () => catalog, delete: remove },
      });
      await sweep(signal);
      expect(remove).not.toHaveBeenCalled();
      if (transition === 'withdraw')
        await f.db`update allrice_employee_assignments set active=false where id=${f.a.employee.assignmentId}`;
      if (transition === 'archive')
        await f.db`update allrice_employee_instances set archived_at=now() where id=${f.a.employee.id}`;
      if (transition === 'purge')
        await f.db`delete from allrice_chat_sessions where id=${f.a.address.threadId}`;
      await expect(f.business.memoryIndex(reqA, signal)).rejects.toThrow();
      const blockedCall = f.call(f.a);
      await expect(f.issue(reqA, blockedCall)).rejects.toThrow();
      expect(
        await f.db`select id from allrice_runs where id=${blockedCall.execution.runId}`,
      ).toEqual([]);
      await expect(f.business.memoryIndex(reqB, signal)).resolves.toEqual([]);
      expect(await sweep(signal)).toContainEqual({
        nativeSessionId: addressA.sessionId,
        kind: 'retired',
        value: 1,
      });
      expect(catalog).toEqual([addressB, unknown]);
      await sweep(signal);
      expect(remove).toHaveBeenCalledTimes(1);
      await expect(f.issue(reqB, f.call(f.b))).resolves.toBeDefined();
    },
  );
  it('owns archive and authority notifications on the exact production account generation', async () => {
    const f = await setup();
    const host = { ...f.host, generation: randomUUID() };
    const jobId = randomUUID();
    const gate = createDEntryCutoverGateStore(f.db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    const receipt = 'b'.repeat(64);
    await gate.freeze(plan);
    await gate.openOnce(plan, receipt, async () => receipt);
    await f.db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
    let catalog = [
      { id: 'A-task', sessionId: f.a.address.nativeSessionId },
      { id: 'B-task', sessionId: f.b.address.nativeSessionId },
    ];
    const failures = vi.fn();
    const revoked = new AbortController();
    const remove = vi.fn(async (target: (typeof catalog)[number]) => {
      catalog = catalog.filter(({ id }) => id !== target.id);
    });
    const owner = createAccountScheduleRetirementOwner({
      store: createDEntryAccountHostStore(f.db, undefined, {
        requireCutover: true,
      }),
      lifetime: signal,
      reportFailure: failures,
    });
    const accepted = {
      host,
      jobId,
      revoked: revoked.signal,
      native: { active: async () => catalog, delete: remove },
    };
    try {
      await owner.ready(accepted, signal);
      expect(remove).not.toHaveBeenCalled();
      await f.db`update allrice_employee_instances set archived_at=now() where id=${f.a.employee.id}`;
      await vi.waitFor(() =>
        expect(remove).toHaveBeenCalledExactlyOnceWith(
          catalog.find((task) => task.id === 'A-task') ?? {
            id: 'A-task',
            sessionId: f.a.address.nativeSessionId,
          },
          expect.any(AbortSignal),
        ),
      );
      await f.db`update allrice_employee_assignments set active=false where id=${f.b.employee.assignmentId}`;
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
      expect(catalog).toEqual([]);
      expect(failures).not.toHaveBeenCalled();
      revoked.abort();
      await expect(owner.ready(accepted, signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      revoked.abort();
      await owner.close();
      await closeDEntryAuthorityFeeds();
      await f.db`delete from allrice_settings where scope_type='system' and key='d_entry_account_cutover'`;
    }
  }, 15_000);

  it(
    'preserves delivery thread ACL and the current enterprise reference policy',
    { timeout: 30_000 },
    async () => {
      const f = await setup();
      const { db } = f;
      const { organizationId, personId } = f.host;
      const { workspaceId, threadId } = f.a.address;
      const object = randomUUID();
      const referenceObject = randomUUID();
      const delivery = randomUUID();
      const source = randomUUID();
      const revision = randomUUID();
      const checksum = 'sha256:' + 'b'.repeat(64);
      const key = (objectId: string, category: 'artifacts' | 'uploads') =>
        makeObjectKey({
          organizationId,
          workspaceId,
          ownerId: personId,
          objectId,
          category,
        });
      await db`insert into allrice_storage_objects
      (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,state,immutable)
      values (${object},${organizationId},${workspaceId},${personId},${key(object, 'artifacts')},'artifacts','text/plain',1,${checksum},'ready',true),
        (${referenceObject},${organizationId},${workspaceId},${personId},${key(referenceObject, 'uploads')},'uploads','text/plain',1,${checksum},'ready',true)`;
      await db`insert into allrice_deliverable_versions
      (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
      values (${delivery},${organizationId},${workspaceId},${personId},${object},${randomUUID()},1,${threadId},'a.txt','text')`;
      await db`insert into allrice_knowledge_sources (id,organization_id,workspace_id,slug,name,description,created_by,ownership)
      values (${source},${organizationId},${workspaceId},${'test-' + source},'company reference','',
        ${personId},${db.json({ organizationId, scope: 'company' })})`;
      await db`insert into allrice_knowledge_revisions
      (id,organization_id,workspace_id,knowledge_source_id,revision,name,description,definition,checksum,created_by,
        published_at,file_object_id,file_name,request_id,request_input)
      values (${revision},${organizationId},${workspaceId},${source},1,'test','','{}',${checksum},${personId},
        now(),${referenceObject},'source.txt',${randomUUID()},'{}')`;
      const a = f.request(f.a.address);
      const b = f.request(f.b.address);
      await expect(
        f.business.deliveryVersion(a, delivery, signal),
      ).resolves.toMatchObject({ object: { id: object } });
      await expect(
        f.business.deliveryVersion(b, delivery, signal),
      ).resolves.toMatchObject({ object: { id: object } });
      await expect(
        f.business.deliveryVersion(b, randomUUID(), signal),
      ).rejects.toThrow();
      const receiver = f.call(f.b);
      await f.issue(b, receiver);
      const siblingReference = await f.business.bindModel(b, receiver, signal);
      const deliveryPin = {
        kind: 'deliverable' as const,
        objectId: object,
        checksum,
      };
      await expect(
        siblingReference.withReferences(
          [deliveryPin],
          signal,
          async ([file]) => file?.object.id,
        ),
      ).resolves.toBe(object);
      await expect(
        siblingReference.withReferences(
          [{ ...deliveryPin, checksum: 'sha256:' + 'c'.repeat(64) }],
          signal,
          async ([file]) => file,
        ),
      ).rejects.toThrow();
      await expect(
        f.business.enterpriseReference(b, revision, signal),
      ).rejects.toThrow();
      const webp = await publishReference(
        f.context,
        {
          origin: 'upload',
          workspaceId,
          requestId: randomUUID(),
          audience: { scope: 'personal', departmentIds: [] },
          fileName: 'original.webp',
          mediaType: 'image/webp',
          contentBase64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvDIACAAdQ2sqUrP+BiOh/AAA=',
        },
        runtimeFixtureStorage(db),
      );
      const visual = await f.business.enterpriseReference(
        b,
        webp.revisionId,
        signal,
      );
      const pin = {
        kind: 'material' as const,
        sourceId: webp.sourceId,
        revisionId: webp.revisionId,
        revision: visual.selection.revision,
        digest: visual.selection.digest,
        checksum: visual.selection.checksum,
      };
      const check = (target: typeof pin) =>
        siblingReference.withReferences([target], signal, async ([file]) => ({
          image: file?.image,
          type: file?.object.mediaType,
        }));
      await expect(check(pin)).resolves.toEqual({
        image: true,
        type: 'image/webp',
      });
      await expect(
        check({ ...pin, revision: pin.revision + 1 }),
      ).rejects.toThrow();
      const published = await publishReference(
        f.context,
        {
          origin: 'upload',
          workspaceId,
          requestId: randomUUID(),
          audience: { scope: 'personal', departmentIds: [] },
          fileName: 'source.txt',
          mediaType: 'text/plain',
          contentBase64: Buffer.from('employee-shared content').toString(
            'base64',
          ),
        },
        runtimeFixtureStorage(db),
      );
      await expect(
        f.business.enterpriseReference(b, published.revisionId, signal),
      ).resolves.toMatchObject({
        selection: {
          revisionId: published.revisionId,
          sourceId: published.sourceId,
        },
      });
      const reference = await f.business.enterpriseReference(
        b,
        published.revisionId,
        signal,
      );
      const scheduled = f.request(f.b.address, {
        kind: 'schedule',
        scheduleId: 'native-schedule',
        messageId: 'scheduled-message',
      });
      const proposed = f.call(f.b);
      const call = {
        ...proposed,
        native: {
          ...proposed.native,
          scheduledOnly: true as const,
          scheduledMessageIds: ['scheduled-message'],
        },
      };
      await f.issue(scheduled, call);
      const admission = await f.business.bindModel(scheduled, call, signal);
      const mention = encodeEmployeeFileMention({
        threadId: f.b.address.threadId,
        label: 'source.txt',
        pin: {
          kind: 'material',
          sourceId: published.sourceId,
          revisionId: published.revisionId,
          revision: reference.selection.revision,
          checksum: reference.object.checksum,
        },
      });
      const frame =
        '[SCHEDULE REMINDER BATCH]\nNative framing\nreminders_json: ' +
        JSON.stringify([
          { schedule_id: 'native-schedule', reminder_prompt: mention },
        ]);
      const nativeMessage = {
        id: MessageId('scheduled-message'),
        role: 'user' as const,
        source: { kind: 'user' as const },
        content: [{ type: 'text' as const, text: frame }],
      };
      const receipt = [
        {
          messageId: nativeMessage.id,
          scheduleIds: ['native-schedule'],
          digest: createHash('sha256').update(frame).digest('hex'),
        },
      ];
      const parse = createProductionFileMentionContext(
        runtimeFixtureStorage(db),
      );
      const prepared = await parse(
        call,
        [nativeMessage],
        new Set(),
        signal,
        admission,
        receipt,
      );
      expect(JSON.stringify(prepared?.messages)).toContain(
        'employee-shared content',
      );
      await expect(
        parse(
          call,
          [
            {
              ...nativeMessage,
              content: [{ type: 'text', text: frame + '\nextra' }],
            },
          ],
          new Set(),
          signal,
          admission,
          receipt,
        ),
      ).rejects.toThrow();
      await db`update allrice_knowledge_sources set status='archived' where id=${published.sourceId}`;
      const dispatch = vi.fn(async () => {});
      await expect(
        prepared?.withCurrent(signal, undefined, dispatch),
      ).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      await expect(
        f.business.enterpriseReference(b, published.revisionId, signal),
      ).rejects.toThrow();
    },
  );

  it('keeps sessions.inspect and business.dispatch strictly outside PG for Goal+@file and ConfirmedMemory+@file (PG-B02)', async () => {
    const f = await setup();
    const db = f.db;
    const { organizationId, workspaceId, personId } = f.a.address;
    await f.seedMemory(f.a, '记忆核对摘要');
    const published = await publishReference(
      f.context,
      {
        origin: 'upload',
        workspaceId,
        requestId: randomUUID(),
        audience: { scope: 'personal', departmentIds: [] },
        fileName: 'pg-b02-ref.txt',
        mediaType: 'text/plain',
        contentBase64: Buffer.from('pg-b02-reference-payload').toString(
          'base64',
        ),
      },
      runtimeFixtureStorage(db),
    );
    const refEntry = await f.business.enterpriseReference(
      f.request(f.a.address),
      published.revisionId,
      signal,
    );
    const mentionPin = {
      kind: 'material' as const,
      sourceId: published.sourceId,
      revisionId: published.revisionId,
      revision: refEntry.selection.revision,
      checksum: refEntry.object.checksum,
    };

    // Instrument sessions.inspect to fail immediately if ever invoked while an
    // explicit business transaction is open.
    let openTxDepth = 0;
    let inspectCalls = 0;
    let inTxInspectCalls = 0;
    const probedSession: DEntryEmployeeSessionNativePort = {
      ...f.session,
      async inspect(id, workspace, active, verify, liveModel) {
        inspectCalls += 1;
        if (openTxDepth > 0) {
          inTxInspectCalls += 1;
          throw Error('IN_TX_GUEST_INSPECT_VIOLATION');
        }
        return f.session.inspect(id, workspace, active, verify, liveModel);
      },
    };

    // 1. Confirmed Memory -> nested withReferences({ transaction: tx })
    const memBusiness = createProductionDEntryBusiness({
      host: f.host,
      session: probedSession,
      lifetime: signal,
      async assertHostCurrent() {},
      proof: {
        async assertBuiltinModule() {},
        async assertScheduleAdmission() {},
        async assertSource() {},
      },
    });
    const humanReq = f.request(f.a.address);
    const humanCall = f.call(f.a);
    await f.issue(humanReq, humanCall, memBusiness);
    const humanAdmission = await memBusiness.bindModel(
      humanReq,
      humanCall,
      signal,
    );
    const inspectBeforeMemRef = inspectCalls;
    const memRefResult = await humanAdmission.withConfirmedMemory(
      signal,
      async (index, tx, active) => {
        openTxDepth += 1;
        try {
          return await humanAdmission.withReferences(
            [mentionPin],
            active,
            async (files, innerTx) => {
              expect(innerTx).toBe(tx);
              await humanAdmission.assertCurrent(active, innerTx);
              return { index, objectId: files[0]?.object.id };
            },
            { transaction: tx },
          );
        } finally {
          openTxDepth -= 1;
        }
      },
    );
    expect(memRefResult.index).toContain('记忆核对摘要');
    expect(memRefResult.objectId).toBe(refEntry.object.id);
    expect(inTxInspectCalls).toBe(0);
    // Only the single outer out-of-PG sessions.inspect runs before BEGIN.
    expect(inspectCalls - inspectBeforeMemRef).toBe(1);

    // Fail-closed: calling withReferences({ transaction: externalTx }) without
    // an enclosing out-of-PG preset proof or sessionForDispatch denies with 0 in-tx RPCs.
    const inspectBeforeExternal = inspectCalls;
    await expect(
      db.begin(async (externalTx) => {
        openTxDepth += 1;
        try {
          await humanAdmission.withReferences(
            [mentionPin],
            signal,
            async () => {},
            { transaction: externalTx },
          );
        } finally {
          openTxDepth -= 1;
        }
      }),
    ).rejects.toThrow('D_ENTRY_BUSINESS_ATTRIBUTION_DENIED');
    expect(inspectCalls - inspectBeforeExternal).toBe(0);
    expect(inTxInspectCalls).toBe(0);

    // 2. Goal first-write (account-model withPreparedGoalWrite -> withDispatch
    //    -> nested withReferences({ transaction: tx }) + unprepared externalTx fail-closed)
    const host = { ...f.host, generation: randomUUID() };
    const nativeInstanceId = 'native-goal-pg-b02';
    const store = createDEntryAccountHostStore(db, undefined, {
      requireCutover: true,
    });
    const queue = createDEntryTaskQueue(db, store, { requireCutover: true });
    const gate = createDEntryCutoverGateStore(db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'c'.repeat(64),
    };
    const gateReceipt = 'd'.repeat(64);
    await gate.freeze(plan);
    await gate.openOnce(plan, gateReceipt, async () => gateReceipt);
    try {
      await db`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
            ${host.generation},'running',${nativeInstanceId},clock_timestamp())`;
      const activation = await queue.reserveGoal(
        host,
        f.context,
        f.a.address,
        {
          requestId: randomUUID(),
          mutation: {
            operation: 'create',
            objective: '核对 Goal + @文件 零事务内 RPC',
            maxGoalRounds: 2,
          },
        },
        signal,
      );
      if (!activation) throw Error('fixture_goal_not_reserved');
      const goalMutation = {
        scope: activation.scope,
        operation: 'create' as const,
        goalId: 'native-goal-b02',
        revision: 1,
        maxRounds: 2,
        nextRound: 1,
        mutationCursor: 4,
        receiptId: randomUUID(),
      };
      expect(
        await queue.recordGoalMutation(host, activation, goalMutation),
      ).toBe(true);
      const goalReceipt: DEntryGoalModelReceipt = {
        scope: activation.scope,
        runId: dEntryGoalRunId(activation.scope, {
          goalId: goalMutation.goalId,
          revision: goalMutation.revision,
          round: 1,
        }),
        goalId: goalMutation.goalId,
        revision: 1,
        round: 1,
        messageId: randomUUID(),
        cursor: 11,
        nativeTurn: 1,
        nativeTurnStartSequence: 10,
        nativeAttemptId: randomUUID(),
        nativeAttemptCursor: 13,
        nativeInstanceId,
        receiptId: randomUUID(),
      };
      expect(
        await queue.recordGoalRound(
          host,
          activation,
          dEntryGoalRoundFromModelReceipt(goalReceipt),
        ),
      ).toBe(true);
      const modelAdapterId = 'b'.repeat(64);
      const recipient = 'r'.repeat(43);
      const goalGuest: AccountNativeModelGuest = {
        nativeInstanceId,
        modelAdapterId,
        revoked: signal,
        async readNativeAttemptFor() {
          if (openTxDepth > 0) throw Error('IN_TX_GUEST_ATTEMPT_VIOLATION');
          return {
            kind: 'assistant',
            id: LlmAttemptId(goalReceipt.nativeAttemptId),
            cursor: SessionSeq(goalReceipt.nativeAttemptCursor),
            turn: goalReceipt.nativeTurn,
            sourceTurn: goalReceipt.nativeTurn,
            rootSessionId: f.a.address.nativeSessionId,
            recipient,
            prompts: [],
            promptIds: [],
            observation: null,
            scheduled: undefined,
            delegated: false,
            inheritedPromptIndexes: [],
            goal: {
              goalId: goalReceipt.goalId,
              revision: goalReceipt.revision,
              round: goalReceipt.round,
              messageId: goalReceipt.messageId,
              cursor: goalReceipt.cursor,
              nativeTurn: goalReceipt.nativeTurn,
              nativeTurnStartSequence: goalReceipt.nativeTurnStartSequence,
            },
          };
        },
        readScheduleCatalog: vi.fn(),
        readScheduleDelivery: vi.fn(),
        readScheduleDeliveries: async () => new Map(),
        readManagedModelImageFor: vi.fn(),
      };
      const authorizeGoal = createProductionAccountModel({
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest: goalGuest,
            sessions: probedSession,
            async readAcceptedMessage() {
              return null;
            },
            async readGoalAttempt() {
              return goalReceipt;
            },
          };
        },
      });
      const goalSelection = await authorizeGoal(
        host,
        {
          sessionId: f.a.address.nativeSessionId,
          adapterId: modelAdapterId,
          recipient,
        },
        'assistant',
        signal,
      );
      expect(goalSelection.withPreparedFirstWrite).toBeDefined();
      const goalProposed = f.call(f.a);
      const goalBound = await goalSelection.bind(
        {
          ...goalProposed,
          context: goalSelection.context,
          execution: goalSelection.execution,
          native: {
            ...goalProposed.native,
            instanceId: nativeInstanceId,
            profile: modelAdapterId,
            attemptKind: 'assistant',
            attemptId: goalReceipt.nativeAttemptId,
            attemptTurn: goalReceipt.nativeTurn,
            attemptCursor: goalReceipt.nativeAttemptCursor,
            goal: {
              messageId: goalReceipt.messageId,
              receiptId: goalReceipt.receiptId,
            },
          },
        },
        signal,
      );
      await persistExecution(
        goalBound.call,
        {
          identity: goalSelection.identity,
          requestId: goalReceipt.messageId,
          adapterId: modelAdapterId,
        },
        [goalReceipt.messageId],
        [],
        false,
        {
          build: null,
          observation: null,
          prompts: [],
          accountGoal: goalReceipt,
        },
        signal,
        goalBound,
      );
      const inspectBeforeGoalWrite = inspectCalls;
      let resolvedGoalObjectId: string | undefined;
      await goalSelection.withPreparedFirstWrite!(signal, () =>
        db.begin((outerTx) =>
          goalBound.withDispatch(
            signal,
            async (tx, active) => {
              openTxDepth += 1;
              try {
                await goalBound.withReferences(
                  [mentionPin],
                  active,
                  async (files, innerTx) => {
                    expect(innerTx).toBe(tx);
                    await goalBound.assertCurrent(active, innerTx);
                    resolvedGoalObjectId = files[0]?.object.id;
                  },
                  { transaction: tx },
                );
              } finally {
                openTxDepth -= 1;
              }
            },
            outerTx,
          ),
        ),
      );
      expect(resolvedGoalObjectId).toBe(refEntry.object.id);
      expect(inTxInspectCalls).toBe(0);
      // Prepared Goal write runs exactly 1 out-of-PG sessions.inspect and 0 in-tx.
      expect(inspectCalls - inspectBeforeGoalWrite).toBe(1);

      // Unprepared external tx directly calling goalBound.withReferences(..., { transaction })
      // fails closed with LEASE_CONFLICT and ZERO in-tx sessions.inspect RPCs.
      const inspectBeforeUnpreparedGoal = inspectCalls;
      await expect(
        db.begin(async (externalTx) => {
          openTxDepth += 1;
          try {
            await goalBound.withReferences(
              [mentionPin],
              signal,
              async () => {},
              { transaction: externalTx },
            );
          } finally {
            openTxDepth -= 1;
          }
        }),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(inspectCalls - inspectBeforeUnpreparedGoal).toBe(0);
      expect(inTxInspectCalls).toBe(0);

      // 2b. P0-1 regression: non-Goal human account turn (!messages && !goal)
      //     with external PG tx (vocationalFiles publishDEntryVocationalInputs /
      //     withDEntryVocationalInputTransaction and Adopted Memory dispatchRoot + @file)
      //     succeeds under withPreparedFirstWrite with 0 in-tx sessions.inspect,
      //     and fails closed without it.
      const humanQueue = createDEntryTaskQueue(db, store, {
        requireCutover: true,
      });
      await humanQueue.configureAccount(host.personId, 2);
      const humanPromptReqId = randomUUID();
      await humanQueue.enqueuePrompt(
        f.context,
        f.b.address,
        { requestId: humanPromptReqId, input: { text: '分析附件数据' } },
        signal,
      );
      const humanReserved = (await humanQueue.reserve(host))!;
      const humanArmed = (await humanQueue.arm(
        host,
        humanReserved,
        'dispatch',
      ))!;
      const humanMsgId = randomUUID();
      expect(
        await humanQueue.accepted(host, humanArmed, {
          messageId: humanMsgId,
          receiptId: humanMsgId,
          cursor: 20,
        }),
      ).toBe(true);
      const humanAttemptId = randomUUID();
      const humanGuest: AccountNativeModelGuest = {
        nativeInstanceId,
        modelAdapterId,
        revoked: signal,
        async readNativeAttemptFor() {
          if (openTxDepth > 0) throw Error('IN_TX_GUEST_ATTEMPT_VIOLATION');
          return {
            kind: 'assistant',
            id: LlmAttemptId(humanAttemptId),
            cursor: SessionSeq(21),
            turn: 1,
            sourceTurn: 1,
            rootSessionId: f.b.address.nativeSessionId,
            recipient,
            prompts: [
              {
                sessionId: f.b.address.nativeSessionId,
                messageId: humanMsgId,
                requestId: humanPromptReqId,
                scopeId: randomUUID(),
                turn: 1,
              },
            ],
            promptIds: [humanPromptReqId],
            observation: null,
            scheduled: undefined,
            delegated: false,
            inheritedPromptIndexes: [],
          };
        },
        readScheduleCatalog: vi.fn(),
        readScheduleDelivery: vi.fn(),
        readScheduleDeliveries: async () => new Map(),
        readManagedModelImageFor: vi.fn(),
      };
      const authorizeHuman = createProductionAccountModel({
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest: humanGuest,
            sessions: probedSession,
            async readAcceptedMessage() {
              return null;
            },
          };
        },
      });
      const humanSelection = await authorizeHuman(
        host,
        {
          sessionId: f.b.address.nativeSessionId,
          adapterId: modelAdapterId,
          recipient,
        },
        'assistant',
        signal,
      );
      expect(humanSelection.withPreparedFirstWrite).toBeDefined();
      const humanBound = await humanSelection.bind(
        {
          ...f.call(f.b),
          context: humanSelection.context,
          execution: humanSelection.execution,
          native: {
            ...f.call(f.b).native,
            instanceId: nativeInstanceId,
            profile: modelAdapterId,
            attemptKind: 'assistant',
            attemptId: humanAttemptId,
            attemptTurn: 1,
            attemptCursor: 21,
          },
        },
        signal,
      );
      await persistExecution(
        humanBound.call,
        {
          identity: humanSelection.identity,
          requestId: humanPromptReqId,
          adapterId: modelAdapterId,
        },
        [humanPromptReqId],
        [],
        false,
        {
          build: null,
          observation: null,
          prompts: [
            {
              sessionId: f.b.address.nativeSessionId,
              messageId: humanMsgId,
              requestId: humanPromptReqId,
              scopeId: randomUUID(),
              turn: 1,
            },
          ],
        },
        signal,
        humanBound,
      );
      const inspectBeforeHumanExtTx = inspectCalls;
      const humanExtRefId = await humanSelection.withPreparedFirstWrite!(
        signal,
        () =>
          db.begin(async (externalTx) => {
            openTxDepth += 1;
            try {
              return await humanBound.withDispatch(
                signal,
                (tx, active) =>
                  humanBound.withReferences(
                    [mentionPin],
                    active,
                    async (files, innerTx) => {
                      expect(innerTx).toBe(tx);
                      return files[0]?.object.id;
                    },
                    { transaction: tx },
                  ),
                externalTx,
              );
            } finally {
              openTxDepth -= 1;
            }
          }),
      );
      expect(humanExtRefId).toBe(refEntry.object.id);
      expect(inspectCalls - inspectBeforeHumanExtTx).toBe(1);
      expect(inTxInspectCalls).toBe(0);

      // Without withPreparedFirstWrite, external tx fails closed with 0 in-tx RPCs.
      const inspectBeforeUnpreparedHuman = inspectCalls;
      await expect(
        db.begin(async (externalTx) => {
          openTxDepth += 1;
          try {
            await humanBound.withDispatch(signal, async () => {}, externalTx);
          } finally {
            openTxDepth -= 1;
          }
        }),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(inspectCalls - inspectBeforeUnpreparedHuman).toBe(0);
      expect(inTxInspectCalls).toBe(0);

      // 2c. P1-2 regression: authorizeQueuedSchedule reuses the caller's open PG tx
      //     with ZERO nested PG connection checkouts and ZERO in-tx sessions.inspect RPCs.
      let hostCheckInTxCalls = 0;
      let hostCheckOutOfTxCalls = 0;
      const queuedScheduleBusiness = createProductionDEntryBusiness({
        host,
        session: probedSession,
        lifetime: signal,
        async assertHostCurrent(_active, tx) {
          if (tx) hostCheckInTxCalls += 1;
          else hostCheckOutOfTxCalls += 1;
        },
        proof: {
          async assertBuiltinModule() {},
          async assertScheduleAdmission() {},
          async assertSource() {},
        },
      });
      const inspectBeforeQueuedSchedule = inspectCalls;
      await db.begin(async (externalTx) => {
        openTxDepth += 1;
        try {
          await queuedScheduleBusiness.scheduleAuthority.authorizeQueuedSchedule(
            externalTx,
            f.a.address,
            'p1-2-occurrence',
            signal,
          );
        } finally {
          openTxDepth -= 1;
        }
      });
      expect(hostCheckInTxCalls).toBeGreaterThanOrEqual(1);
      expect(hostCheckOutOfTxCalls).toBe(0);
      expect(inspectCalls - inspectBeforeQueuedSchedule).toBe(0);
      expect(inTxInspectCalls).toBe(0);
    } finally {
      await db`delete from allrice_d_entry_account_hosts where person_id=${personId}`;
      await db`delete from allrice_settings where scope_type='system' and key='d_entry_account_cutover'`;
    }

    // 3. business.dispatch runs remote Guest callback with ZERO PG tx / row locks held,
    //    and rechecks authority after the callback completes.
    let releaseDispatch!: () => void;
    const inDispatch = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    let enteredDispatch!: () => void;
    const dispatchEntered = new Promise<void>((resolve) => {
      enteredDispatch = resolve;
    });
    const dispatched = memBusiness.dispatch(
      humanReq,
      signal,
      async (sessionId) => {
        expect(sessionId).toBe(f.a.address.nativeSessionId);
        enteredDispatch();
        await inDispatch;
        return 'guest-rpc-reply';
      },
    );
    await dispatchEntered;
    // While business.dispatch awaits the Guest callback, the thread row is NOT
    // locked in PG and no idle-in-transaction connection exists for this db.
    const appName = String(db.options.connection.application_name);
    const [idle] = await db<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database()
          and application_name = ${appName}
          and state = 'idle in transaction'
          and pid <> pg_backend_pid()`;
    expect(idle?.n).toBe(0);
    await db.begin(async (tx) => {
      await tx`set local lock_timeout = '50ms'`;
      const [unlocked] =
        await tx`select id from allrice_chat_sessions where id=${f.a.address.threadId} for update nowait`;
      expect(unlocked?.id).toBe(f.a.address.threadId);
    });
    releaseDispatch();
    await expect(dispatched).resolves.toBe('guest-rpc-reply');

    // Revoking the thread while business.dispatch awaits Guest RPC causes
    // post-RPC authority verification to fail closed.
    let releaseRevoked!: () => void;
    const holdRevoked = new Promise<void>((resolve) => {
      releaseRevoked = resolve;
    });
    let enteredRevoked!: () => void;
    const revokedEntered = new Promise<void>((resolve) => {
      enteredRevoked = resolve;
    });
    const revokedDispatch = memBusiness
      .dispatch(humanReq, signal, async () => {
        enteredRevoked();
        await holdRevoked;
        return 'should-not-leak';
      })
      .catch((error: unknown) => error);
    await revokedEntered;
    await db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.a.employee.id}`;
    try {
      releaseRevoked();
      expect(await revokedDispatch).toMatchObject({
        code: 'instance_archived',
      });
    } finally {
      await db`update allrice_employee_instances set archived_at=null where id=${f.a.employee.id}`;
    }
    expect(organizationId).toBe(f.host.organizationId);
  }, 30_000);

  it(
    'releases PG locks across delivery-read, delivery-live, and schedule native.delete RPCs while preserving fail-closed boundaries (PG-B06)',
    { timeout: 30_000 },
    async () => {
      const f = await setup();
      const { db } = f;
      const reqA = f.request(f.a.address);
      const callA = f.call(f.a);
      await f.issue(reqA, callA);
      const nativeRequestId = randomUUID();
      await db`update allrice_runs set execution_spec=execution_spec || ${db.json(
        {
          source: 'dsh-native-prompt',
          personId: f.host.personId,
          employeeRelease: callA.employeeRelease,
          loginSessionId: callA.context.sessionId,
          adapterId: callA.native.profile,
          nativeRequestId,
        },
      )} where id=${callA.execution.runId}`;
      await db`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values(${callA.execution.executionId},${f.host.organizationId},${f.a.address.workspaceId},
          ${callA.execution.runId},0,'step.started',${db.json({
            source: 'dsh-native-attempt',
            sessionId: f.a.address.nativeSessionId,
            parentSessionId: null,
            profile: callA.native.profile,
            nativeInstanceId: callA.native.instanceId,
            vmInstanceId: f.host.instanceId,
            leaseEpoch: f.host.leaseEpoch,
            attemptId: 'accepted-pg-b06',
            kind: 'assistant',
            cursor: 1,
            turn: 1,
            contributingRequestIds: [nativeRequestId],
          })})`;

      // 1) Delivery reconciliation: delivery-read and delivery-live run outside PG locks
      const journalOwner = {
        organizationId: f.host.organizationId,
        workspaceId: f.a.address.workspaceId,
        personId: f.host.personId,
        vmId: f.host.vmId,
        vmInstanceId: f.host.instanceId,
        leaseEpoch: f.host.leaseEpoch,
        employeeInstanceId: f.a.employee.id,
        employeeRelease: callA.employeeRelease,
      };
      const journal = await listDEntryNativeRunCandidates(journalOwner);
      const run = journal.candidates.find(
        ({ runId }) => runId === callA.execution.runId,
      );
      if (!run) throw Error('expected delivery candidate');
      const offer = {
        ticket: randomUUID(),
        sessionId: f.a.address.nativeSessionId,
        turn: 1,
        callId: 'pg-b06-delivery',
        callSequence: run.attempt.cursor + 2,
        attemptId: run.attempt.attemptId,
        cursor: run.attempt.cursor,
      };
      const path = '/work/pg-b06-report.txt';
      const payload = Buffer.from('PG-B06 decoupled delivery').toString(
        'base64',
      );
      const storage = runtimeFixtureStorage(db);

      let readEntered!: () => void;
      const inDeliveryRead = new Promise<void>((r) => {
        readEntered = r;
      });
      let liveEntered!: () => void;
      const inDeliveryLive = new Promise<void>((r) => {
        liveEntered = r;
      });
      let acked!: () => void;
      const deliveryAcked = new Promise<void>((r) => {
        acked = r;
      });
      let pendingDelivered = true;
      const stopReconcile = new AbortController();
      const reconcileTask = reconcileNativeDeliveries(
        {
          runJournalOwners: () => [
            {
              owner: {
                modelAdapterId: callA.native.profile,
                nativeInstanceId: callA.native.instanceId,
                async readPersistedRunTerminalFor() {
                  return null;
                },
                async exchangeNativeDeliveryFor(request) {
                  if (request.action === 'delivery-pending')
                    return pendingDelivered ? [offer] : [];
                  if (request.action === 'delivery-read') {
                    readEntered();
                    await delay(850);
                    return { ...offer, files: [{ path, base64: payload }] };
                  }
                  if (request.action === 'delivery-live') {
                    liveEntered();
                    await delay(850);
                    return true;
                  }
                  if (request.action === 'delivery-ack') {
                    pendingDelivered = false;
                    acked();
                    return true;
                  }
                  throw Error(`Unexpected action ${request.action}`);
                },
              },
              receipt: { binding: f.host },
              endpoint: {
                workspaceId: f.a.address.workspaceId,
                employeeInstanceId: f.a.employee.id,
                employeeVersionId: callA.employeeRelease,
              },
              revoked: stopReconcile.signal,
            },
          ],
        },
        storage,
        stopReconcile.signal,
      );

      try {
        // During delivery-read (850ms): employee instance, run, and workspace storage must be unlocked.
        await inDeliveryRead;
        await db.begin(async (tx) => {
          await tx`set local lock_timeout = '50ms'`;
          const [emp] =
            await tx`select id from allrice_employee_instances where id=${f.a.employee.id} for update nowait`;
          const [r] =
            await tx`select id from allrice_runs where id=${callA.execution.runId} for update nowait`;
          expect(emp?.id).toBe(f.a.employee.id);
          expect(r?.id).toBe(callA.execution.runId);
        });

        // During delivery-live (850ms): storage object reservation + employee instance + run must be unlocked.
        await inDeliveryLive;
        await db.begin(async (tx) => {
          await tx`set local lock_timeout = '50ms'`;
          const [emp] =
            await tx`select id from allrice_employee_instances where id=${f.a.employee.id} for update nowait`;
          const objects = await tx<{ id: string }[]>`
            select id from allrice_storage_objects
            where organization_id=${f.host.organizationId}
              and workspace_id=${f.a.address.workspaceId}
              and owner_id=${f.host.personId}
              and state='pending'
            order by id for update nowait`;
          const [r] =
            await tx`select id from allrice_runs where id=${callA.execution.runId} for update nowait`;
          expect(emp?.id).toBe(f.a.employee.id);
          expect(objects.length).toBeGreaterThanOrEqual(1);
          expect(r?.id).toBe(callA.execution.runId);
        });

        await deliveryAcked;
      } finally {
        stopReconcile.abort();
        await reconcileTask;
      }

      const coordinate = createHash('sha256')
        .update(JSON.stringify([f.a.address.nativeSessionId, path]))
        .digest('hex');
      await expect(
        findDEntryNativeDelivery(f.context!, f.a.address, coordinate),
      ).resolves.toBeTruthy();

      // 2) Fail-closed: delivery-live returning false prevents publishing deliverable_versions
      const canceledPath = '/work/pg-b06-canceled.txt';
      const canceledOffer = {
        ...offer,
        ticket: randomUUID(),
        callId: 'pg-b06-canceled',
        callSequence: run.attempt.cursor + 3,
      };
      let canceledLiveDone!: () => void;
      const canceledLiveChecked = new Promise<void>((r) => {
        canceledLiveDone = r;
      });
      const ackCanceled = vi.fn(async () => true);
      const stopCanceled = new AbortController();
      let sentCanceled = true;
      const canceledTask = reconcileNativeDeliveries(
        {
          runJournalOwners: () => [
            {
              owner: {
                modelAdapterId: callA.native.profile,
                nativeInstanceId: callA.native.instanceId,
                async readPersistedRunTerminalFor() {
                  return null;
                },
                async exchangeNativeDeliveryFor(request) {
                  if (request.action === 'delivery-pending') {
                    if (!sentCanceled) return [];
                    sentCanceled = false;
                    return [canceledOffer];
                  }
                  if (request.action === 'delivery-read')
                    return {
                      ...canceledOffer,
                      files: [{ path: canceledPath, base64: payload }],
                    };
                  if (request.action === 'delivery-live') {
                    canceledLiveDone();
                    return false;
                  }
                  if (request.action === 'delivery-ack') return ackCanceled();
                  throw Error(`Unexpected action ${request.action}`);
                },
              },
              receipt: { binding: f.host },
              endpoint: {
                workspaceId: f.a.address.workspaceId,
                employeeInstanceId: f.a.employee.id,
                employeeVersionId: callA.employeeRelease,
              },
              revoked: stopCanceled.signal,
            },
          ],
        },
        storage,
        stopCanceled.signal,
      );
      try {
        await canceledLiveChecked;
        await delay(150);
      } finally {
        stopCanceled.abort();
        await canceledTask;
      }
      expect(ackCanceled).not.toHaveBeenCalled();
      const canceledCoordinate = createHash('sha256')
        .update(JSON.stringify([f.a.address.nativeSessionId, canceledPath]))
        .digest('hex');
      await expect(
        findDEntryNativeDelivery(f.context!, f.a.address, canceledCoordinate),
      ).rejects.toMatchObject({ code: 'not_found' });

      // 2b) Fail-closed across retry (P1-4): beforePublish is re-checked before each publish retry attempt
      const retryPath = '/work/pg-b06-retry-canceled.txt';
      const retryCapture = {
        ...offer,
        ticket: randomUUID(),
        callId: 'pg-b06-retry-canceled',
        callSequence: run.attempt.cursor + 4,
        files: [{ path: retryPath, base64: payload }],
      };
      let holdQuota!: () => void;
      const quotaHeld = new Promise<void>((r) => {
        holdQuota = r;
      });
      let releaseQuota!: () => void;
      const quotaRelease = new Promise<void>((r) => {
        releaseQuota = r;
      });
      let beforePublishChecks = 0;
      const bounded = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 120,
        statementTimeoutMs: 800,
      });
      let quotaHolder: Promise<void> | undefined;
      try {
        await expect(
          publishCapturedDEntryDelivery(
            run,
            retryCapture,
            storage,
            (tx) =>
              assertDEntryNativeDeliveryRun(tx, run, journalOwner, signal),
            signal,
            bounded,
            async () => {
              beforePublishChecks += 1;
              if (beforePublishChecks === 1) {
                // Hold the workspace storage quota lock so publish attempt #1 hits 55P03.
                quotaHolder = db.begin(async (tx) => {
                  await tx`select id from allrice_workspaces
                    where organization_id=${f.host.organizationId} and id=${f.a.address.workspaceId}
                    for update`;
                  holdQuota();
                  await quotaRelease;
                });
                await quotaHeld;
                return;
              }
              // Release lock and report delivery-live=false before attempt #2.
              releaseQuota();
              throw new PersonVmError('LEASE_LOST');
            },
          ),
        ).rejects.toMatchObject({ code: 'LEASE_LOST' });
        expect(beforePublishChecks).toBe(2);
      } finally {
        releaseQuota?.();
        await quotaHolder?.catch(() => {});
        await bounded.end({ timeout: 1 });
      }
      const retryCoordinate = createHash('sha256')
        .update(JSON.stringify([f.a.address.nativeSessionId, retryPath]))
        .digest('hex');
      await expect(
        findDEntryNativeDelivery(f.context!, f.a.address, retryCoordinate),
      ).rejects.toMatchObject({ code: 'not_found' });

      // 3) Schedule retirement: native.delete blocked 850ms must NOT hold PG locks on employee/assignment/thread/VM
      await db`update allrice_employee_instances set archived_at=now() where id=${f.a.employee.id}`;
      const schedA = {
        id: 'pg-b06-occ-A',
        sessionId: f.a.address.nativeSessionId,
      };
      let catalog = [schedA];
      let deleteEntered!: () => void;
      const inDelete = new Promise<void>((r) => {
        deleteEntered = r;
      });
      const sweep = createDEntryBusinessScheduleRetirement({
        host: f.host,
        async assertHostCurrent() {},
        native: {
          async active() {
            return catalog;
          },
          async delete(target) {
            deleteEntered();
            await delay(850);
            catalog = catalog.filter(({ id }) => id !== target.id);
          },
        },
      });
      const sweeping = sweep(signal);
      await inDelete;
      const appName = String(db.options.connection.application_name);
      const [idle] = await db<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database()
          and application_name = ${appName}
          and state = 'idle in transaction'
          and pid <> pg_backend_pid()`;
      expect(idle?.n).toBe(0);
      await db.begin(async (tx) => {
        await tx`set local lock_timeout = '50ms'`;
        const [emp] =
          await tx`select id from allrice_employee_instances where id=${f.a.employee.id} for update nowait`;
        const [asgn] =
          await tx`select id from allrice_employee_assignments where id=${f.a.employee.assignmentId} for update nowait`;
        const [sess] =
          await tx`select id from allrice_chat_sessions where id=${f.a.address.threadId} for update nowait`;
        const [vm] =
          await tx`select vm_id from person_virtual_machines where vm_id=${f.host.vmId} for update nowait`;
        expect(emp?.id).toBe(f.a.employee.id);
        expect(asgn?.id).toBe(f.a.employee.assignmentId);
        expect(sess?.id).toBe(f.a.address.threadId);
        expect(vm?.vm_id).toBe(f.host.vmId);
      });
      await expect(sweeping).resolves.toContainEqual({
        nativeSessionId: schedA.sessionId,
        kind: 'retired',
        value: 1,
      });
      expect(catalog).toEqual([]);

      // 4) Fail-closed: concurrent employee un-archive between initial evaluation and beforeDelete aborts deletion
      await db`update allrice_employee_instances set archived_at=now() where id=${f.b.employee.id}`;
      const schedB = {
        id: 'pg-b06-occ-B',
        sessionId: f.b.address.nativeSessionId,
      };
      let activeCalls = 0;
      const deleteB = vi.fn(async () => {});
      const sweepB = createDEntryBusinessScheduleRetirement({
        host: f.host,
        async assertHostCurrent() {},
        native: {
          async active() {
            activeCalls += 1;
            if (activeCalls === 2) {
              // Second active() call runs inside retire() after initial evaluateRetirement released locks.
              await db`update allrice_employee_instances set archived_at=null where id=${f.b.employee.id}`;
            }
            return [schedB];
          },
          delete: deleteB,
        },
      });
      await expect(sweepB(signal)).resolves.toContainEqual({
        nativeSessionId: schedB.sessionId,
        kind: 'current',
      });
      expect(deleteB).not.toHaveBeenCalled();
    },
  );
});
