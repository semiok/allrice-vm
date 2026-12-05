import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  authenticateSession,
  createChatSession,
  createDedicatedDatabase,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
} from '@allrice/database';
import {
  createModelGateway,
  createPostgresModelGatewayStore,
  MODEL_GATEWAY_CONTRACT_VERSION,
  ModelGatewayError,
  type ModelAttemptStart,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { PersonVmService, PostgresPersonVmStore } from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../../packages/database/src/runtime.fixture.ts';
import {
  closeServer,
  deferred,
  listen,
  nativeProviderFixture,
  upstreamFixture,
} from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import { unknownUsage } from '../../../../../packages/model-gateway/src/usage.ts';
import { harness } from '../../../../../packages/person-vm/src/test-support.ts';
import { createEmployeeSessionAuthority } from '../../native-web/employee-session-authority.js';
import { createProductionPersonVmAuthority } from '../production-authority.js';
import { createProductionDEntryBusiness } from '../production-dentry-business.js';
import {
  assertAccountExecutionProjection,
  persistExecution,
  readAccountExecutionProjection,
  type NativeExecutionProjection,
} from './execution-record.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite(
  'ordinary account reservation and execution evidence on PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    const signal = new AbortController().signal;

    beforeAll(async () => {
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
        if (fixture)
          expect(await fixture.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }, 30_000);

    async function account() {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('Fixture login unavailable');
      await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const vm = {
        personId: f.user,
        organizationId: f.org,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: 'Reservation fixture' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'Fixture root',
        },
        { executionGeneration: '4.0' },
      );
      await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${vm.personId},${vm.vmId},${vm.organizationId},'running','warm',true,${vm.instanceId},1,'{}')`;
      const cwd = '/work/employees/' + employee.id;
      let nativeSession: Awaited<
        ReturnType<DEntryEmployeeSessionNativePort['inspect']>
      >;
      const session: DEntryEmployeeSessionNativePort = {
        async ensurePreset() {},
        async create({ workspaceId, agentPreset }) {
          const sessionId = randomUUID();
          nativeSession = {
            nativeSessionId: sessionId,
            nativeWorkspaceId: workspaceId,
            cwd,
            agentPreset,
            liveAgentPreset: agentPreset,
            parentNativeSessionId: null,
            started: false,
            subagent: false,
          };
          return { sessionId, agentPreset };
        },
        async inspect() {
          if (!nativeSession) throw Error('Missing fixture session');
          return nativeSession;
        },
        async selectBlankPreset() {},
      };
      const target = {
        personId: vm.personId,
        organizationId: vm.organizationId,
        vmId: vm.vmId,
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        cwd,
      };
      const address = await createEmployeeSessionAuthority(session).open(
        context,
        vm,
        target,
        signal,
      );
      let onSource: (() => Promise<void>) | undefined;
      const business = createProductionDEntryBusiness({
        host: vm,
        session,
        lifetime: signal,
        async assertHostCurrent(active) {
          active.throwIfAborted();
        },
        proof: {
          async assertSource(source, bound, active) {
            expect(source.kind).toBe('human');
            expect(bound).toEqual(address);
            await onSource?.();
            active.throwIfAborted();
          },
          async assertBuiltinModule() {
            throw Error('Unexpected module read');
          },
          async assertScheduleAdmission() {
            throw Error('Unexpected schedule');
          },
        },
      });
      const proposed: ModelCallBinding = {
        context,
        vm,
        provider: 'deepseek',
        model: 'fixture',
        execution: { runId: randomUUID(), executionId: randomUUID() },
        employeeInstanceId: employee.id,
        employeeRelease: employee.source.employeeVersionId,
        allriceThreadRef: thread.id,
        executionGeneration: '4.0',
        gatewayRelease: 'fixture',
        native: {
          instanceId: 'test-native-owner',
          profile: 'account-host',
          sessionId: address.nativeSessionId,
          rootSessionId: address.nativeSessionId,
          parentSessionId: null,
          callId: randomUUID(),
          attemptKind: 'assistant',
          attemptId: randomUUID(),
          attemptCursor: 3,
          attemptTurn: 1,
        },
      };
      const bind = (call = proposed) =>
        business.bindModel(
          { address, host: vm, source: { kind: 'human', context } },
          call,
          signal,
        );
      const persist = (bound: Awaited<ReturnType<typeof bind>>) =>
        persistExecution(
          bound.call,
          {
            identity: {
              organizationId: f.org,
              workspaceId: f.workspace,
              personId: f.user,
              employeeInstanceId: employee.id,
              employeeVersionId: employee.source.employeeVersionId,
              employeeRevision: employee.revision,
              threadId: thread.id,
            },
            requestId: 'adopted-human-request',
            adapterId: proposed.native.profile,
          },
          ['adopted-human-request'],
          ['adopted-human-request'],
          false,
          {
            build: null,
            observation: null,
            prompts: [],
          },
          signal,
          bound,
        );
      const reserve = async (bound: Awaited<ReturnType<typeof bind>>) => {
        const { projection, loginDeadline } =
          await readAccountExecutionProjection(bound.call, bound, signal);
        if (performance.now() >= loginDeadline)
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        await createPostgresModelGatewayStore(db).reserveNativeCall!(
          bound.call,
        );
        return projection;
      };
      const issue = async (bound: Awaited<ReturnType<typeof bind>>) => {
        await persist(bound);
        return { call: bound, value: await reserve(bound) };
      };
      const ledger = () => db`select binding from allrice_model_gateway_calls
       where person_id=${f.user} and organization_id=${f.org}`;
      return {
        db,
        bind,
        issue,
        persist,
        reserve,
        ledger,
        proposed,
        pauseSource(next: () => Promise<void>) {
          onSource = next;
        },
      };
    }

    it('gives a competing native attempt exactly one committed reservation and rejects a changed execution or VM epoch', async () => {
      const f = await account();
      const first = await f.bind();
      const second = await f.bind({
        ...f.proposed,
        native: { ...f.proposed.native, callId: randomUUID() },
      });
      const results = await Promise.allSettled([first, second].map(f.issue));
      expect(
        results.filter(({ status }) => status === 'fulfilled'),
      ).toHaveLength(1);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject(
        {
          reason: { code: 'DUPLICATE_CALL' },
        },
      );
      const accepted = results.find(({ status }) => status === 'fulfilled');
      if (!accepted || accepted.status !== 'fulfilled')
        throw new Error('Expected the winning reservation');
      const { call: winner, value } = accepted.value;
      expect(await f.ledger()).toEqual([{ binding: winner.call }]);
      const verify = () =>
        assertAccountExecutionProjection(winner.call, value, winner, signal);
      await expect(verify()).resolves.toBeUndefined();
      await f.db`update allrice_run_events set payload=payload || '{"unexpected":true}'::jsonb
      where id=${value.executionId}`;
      await expect(verify()).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      await f.db`update allrice_run_events set payload=${f.db.json(value.attempt)}
      where id=${value.executionId}`;
      await f.db`update person_virtual_machines set lease_epoch=lease_epoch+1
      where vm_id=${winner.call.vm.vmId}`;
      await expect(verify()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    }, 20_000);

    it('does not write the Run, step, or reservation after the login is revoked during native admission', async () => {
      const f = await account();
      const bound = await f.bind();
      const entered = deferred();
      const resume = deferred();
      f.pauseSource(async () => {
        entered.resolve();
        await resume.promise;
      });
      const issuing = f.issue(bound);
      void issuing.catch(() => {});
      try {
        await Promise.race([entered.promise, issuing]);
        await f.db`update allrice_sessions set revoked_at=clock_timestamp()
        where id=${bound.call.context.sessionId}`;
      } finally {
        resume.resolve();
      }
      await expect(issuing).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await f.ledger()).toEqual([]);
      expect(
        await f.db`select id from allrice_runs where id=${bound.call.execution.runId}`,
      ).toEqual([]);
    }, 20_000);

    it('rechecks the login deadline after the step commits and before reserving', async () => {
      const f = await account();
      const bound = await f.bind();
      await f.persist(bound);
      await expect(
        f.reserve({
          ...bound,
          withDispatch: (active, read) =>
            bound.withDispatch(active, async (tx, locked) => {
              // Expire the login after A5 has locked the live principal.
              // A lock cannot prevent a deadline from elapsing.
              await tx`update allrice_sessions set expires_at=clock_timestamp()
                  where id=${bound.call.context.sessionId}`;
              return read(tx, locked);
            }),
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(await f.ledger()).toEqual([]);
      expect(
        await f.db`select id from allrice_run_events where id=${bound.call.execution.executionId}`,
      ).toEqual([{ id: bound.call.execution.executionId }]);
    }, 20_000);

    it('can reserve the exact matching step previously written without a reservation', async () => {
      const f = await account();
      const bound = await f.bind();
      await f.persist(bound);
      expect(await f.ledger()).toEqual([]);
      await expect(f.reserve(bound)).resolves.toEqual(
        expect.objectContaining({
          executionId: bound.call.execution.executionId,
        }),
      );
      expect(await f.ledger()).toEqual([{ binding: bound.call }]);
    }, 20_000);

    it('keeps competing stream entries behind one claim, real PG capacity and current authorization', async () => {
      const f = await account();
      const upstream = await upstreamFixture();
      const native = await nativeProviderFixture(upstream.url);
      const ownerId = randomUUID();
      const dispose = new AbortController();
      const current = AbortSignal.any([
        dispose.signal,
        AbortSignal.timeout(15_000),
      ]);
      const quotaBlocked = deferred();
      const store = createPostgresModelGatewayStore(f.db);
      const openSql = vi.fn(() => createDedicatedDatabase(f.db));
      const physicalStore = new PostgresPersonVmStore(openSql);
      const authority = createProductionPersonVmAuthority(current);
      const vm = new PersonVmService({
        ...harness(physicalStore).options,
        store: physicalStore,
        authority: authority.authority,
      });
      const admission = vm.createAdmissionHost({ openSql });
      const fillers: ModelAttemptStart[] = [];
      const closeAttempt = (attempt: ModelAttemptStart) =>
        store.finishAttempt({
          ...attempt,
          dispatchObserved: false,
          httpStatus: null,
          terminal: null,
          outcome: 'canceled',
          usage: unknownUsage(),
        });
      const bound = await f.bind({ ...f.proposed, ...native.route });
      let projection: NativeExecutionProjection | undefined;
      const verify = (current: AbortSignal) =>
        assertAccountExecutionProjection(
          bound.call,
          projection!,
          bound,
          current,
        ).catch(() => {
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        });
      const businessCheck = vi.fn(verify);
      const releaseModelRead = authority.registerModelRead(
        bound.call.context,
        current,
        businessCheck,
      );
      let recipientCurrent = false;
      const checkRecipient = vi.fn(async (signal: AbortSignal) => {
        if (!recipientCurrent)
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        await verify(signal);
      });
      const gateway = createModelGateway({
        ownerId,
        admission: {
          boundary: admission,
          participant: admission.participant('gateway'),
        },
        provider: native.provider,
        store: {
          ...store,
          async tryStartAttempt(attempt) {
            const accepted = await store.tryStartAttempt(attempt);
            if (!accepted) quotaBlocked.resolve();
            return accepted;
          },
        },
        authority: {
          assertCall: (_call, current) => checkRecipient(current),
          openDelivery() {
            return {
              signal: dispose.signal,
              close: async () => {},
            };
          },
          async authorizeUsage() {
            throw Error('Unexpected usage request');
          },
          async confirmOwnerStopped() {
            throw Error('Unexpected recovery request');
          },
        },
      });
      const server = createServer((request, response) => {
        void gateway
          .handle(request, response, bound.call, current)
          .catch((error: unknown) => response.destroy(error as Error));
      });
      const requests: Promise<{ status: number; frames: unknown[] }>[] = [];
      try {
        projection = (await f.issue(bound)).value;
        for (let slot = 0; slot < 8; slot++) {
          const call: ModelCallBinding = {
            ...bound.call,
            native: {
              ...bound.call.native,
              callId: randomUUID(),
              attemptId: undefined,
              attemptKind: undefined,
              attemptTurn: undefined,
              attemptCursor: undefined,
            },
          };
          const attempt = {
            id: randomUUID(),
            callId: await store.claimCall(call, randomUUID()),
            ownerId,
            personId: call.vm.personId,
            kind: 'model',
            protocol: 'openai-chat-completions',
          } as const;
          expect(await store.tryStartAttempt(attempt)).toBe(true);
          fillers.push(attempt);
        }
        const address = await listen(server);
        const send = () =>
          fetch(address + '/v1/stream', {
            method: 'POST',
            headers: {
              'x-allrice-model-contract': String(
                MODEL_GATEWAY_CONTRACT_VERSION,
              ),
            },
            body: JSON.stringify({
              messages: [
                {
                  role: 'user',
                  content: [{ type: 'text', text: 'Fixture input' }],
                },
              ],
            }),
            signal: current,
          }).then(async (response) => {
            const body = await response.text();
            return {
              status: response.status,
              frames: body
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as unknown),
            };
          });
        const refusal = (code: string) => ({
          type: 'finish',
          reason: {
            kind: 'error',
            failure: expect.objectContaining({ code }),
          },
        });
        // The exact native recipient can retire even when the A5 Run is live.
        // Reject before A3 opens the transaction that could queue either kind
        // of permit, including a deferred permit on a frozen VM.
        await expect(verify(current)).resolves.toBeUndefined();
        expect(await send()).toEqual({
          status: 403,
          frames: [refusal('AUTHORIZATION_DENIED')],
        });
        expect(checkRecipient).toHaveBeenCalledTimes(1);
        expect(businessCheck).not.toHaveBeenCalled();
        expect(openSql).not.toHaveBeenCalled();
        recipientCurrent = true;
        requests.push(send(), send());
        for (const request of requests) void request.catch(() => {});
        expect(await Promise.race(requests)).toEqual({
          status: 409,
          frames: [refusal('DUPLICATE_CALL')],
        });
        await Promise.race([
          quotaBlocked.promise,
          Promise.all(requests).then(() => {
            throw Error('Expected real PG quota wait');
          }),
        ]);
        expect(upstream.requests).toHaveLength(0);
        await f.db`update allrice_sessions set revoked_at=clock_timestamp()
          where id=${bound.call.context.sessionId}`;
        await closeAttempt(fillers[0]!);
        // The winning HTTP stream already owns a 200 response. Its only
        // frame must be the authorization error, with no provider dispatch.
        expect(await Promise.all(requests)).toEqual(
          expect.arrayContaining([
            { status: 200, frames: [refusal('AUTHORIZATION_DENIED')] },
            { status: 409, frames: [refusal('DUPLICATE_CALL')] },
          ]),
        );
        const opened = openSql.mock.calls.length;
        expect(await send()).toEqual({
          status: 403,
          frames: [refusal('AUTHORIZATION_DENIED')],
        });
        expect(openSql).toHaveBeenCalledTimes(opened);
        expect(
          await f.db`select permit_id from person_vm_admission_permits
            where person_id=${bound.call.vm.personId}`,
        ).toEqual([]);
        expect(upstream.requests).toHaveLength(0);
      } finally {
        dispose.abort();
        await Promise.allSettled(requests);
        releaseModelRead();
        try {
          await gateway.close();
          await Promise.all(fillers.map(closeAttempt));
        } finally {
          await closeServer(server);
          await native.close();
          await upstream.close();
        }
      }
    }, 30_000);
  },
);
