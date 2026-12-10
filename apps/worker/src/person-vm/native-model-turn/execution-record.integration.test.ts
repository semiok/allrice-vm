import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDedicatedDatabase,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
} from '@allrice/database';
import {
  createModelGateway,
  createNativeModelCallReferences,
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
  MODEL_GATEWAY_CONTRACT_VERSION,
  ModelGatewayError,
  type ModelAttemptStart,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import {
  createDedicatedPostgresClient,
  createPostgresShortReadPool,
  PersonVmService,
  PostgresPersonVmStore,
  type PersonVmSqlFactory,
} from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../../packages/database/src/runtime.fixture.ts';
import {
  MODEL_CALL_RECIPIENT_HEADER,
  MODEL_CALL_REFERENCE_HEADER,
} from '../../../../../packages/model-gateway/src/contract.ts';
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
import { createAccountHostNative } from '../../native-web/account-host/native.js';
import type {
  Entry,
  AccountHostInput,
} from '../../native-web/account-host/state.js';
import type {
  AccountNativeModelGuest,
  ProductionAccountModelOwner,
} from '../model-authorization/contracts.js';
import { createProductionEgressAuthority } from '../production-egress-authority.js';
import { createProductionPersonVmAuthority } from '../production-authority.js';
import { createProductionAccountModelDispatch } from '../production-sources.js';
import { createProductionDEntryBusiness } from '../production-dentry-business.js';
import { createProductionNativeModelExecution } from './execution.js';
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
        const { projection } = await readAccountExecutionProjection(
          bound.call,
          bound,
          signal,
          undefined,
          (tx) =>
            createPostgresModelGatewayStore(db, undefined, tx)
              .reserveNativeCall!(bound.call),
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
        address,
        db,
        bind,
        issue,
        persist,
        reserve,
        ledger,
        proposed,
        session,
        pauseSource(next: () => Promise<void>) {
          onSource = next;
        },
      };
    }

    it('issues and redeems one ordinary human model reference with current PG evidence', async () => {
      const f = await account();
      const { db } = f;
      const lifetime = new AbortController();
      const active = lifetime.signal;
      const cleanup: (() => void | Promise<void>)[] = [];
      const failures: unknown[] = [];
      try {
        const key = { ...f.proposed.vm, generation: randomUUID() };
        const jobId = randomUUID();
        await db`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_account_cutover',${db.json({
          state: 'new-open',
          cutoverId: randomUUID(),
          fence: 'test',
          plan: 'a'.repeat(64),
          activation: 'b'.repeat(64),
          generation: '1',
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
        await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${key.personId},${key.organizationId},${key.vmId},${key.instanceId},${key.leaseEpoch},
          ${key.generation},'running',${jobId},clock_timestamp())`;
        const hostStore = createDEntryAccountHostStore(db, undefined, {
          requireCutover: true,
        });
        const queue = createDEntryTaskQueue(db, hostStore, {
          requireCutover: true,
        });
        const requestId = randomUUID();
        const text = 'Check the ordinary model turn';
        const task = await queue.enqueuePrompt(
          f.proposed.context,
          f.address,
          { requestId, input: { text } },
          active,
        );
        const claim = await queue.reserve(key);
        expect(claim?.id).toBe(task.id);
        const armed = (await queue.arm(key, claim!, 'dispatch'))!;
        const messageId = armed.attempt!.attemptId;
        const cursor = SessionSeq(7);
        expect(
          await queue.accepted(key, armed, {
            receiptId: randomUUID(),
            messageId,
            cursor,
          }),
        ).toBe(true);

        type Sample = { start: number; sql: number; shortReads: number };
        const samples = new AsyncLocalStorage<Sample>();
        const observed = createDedicatedPostgresClient(
          {
            ...db.options,
            debug() {
              const sample = samples.getStore();
              if (sample) sample.sql++;
            },
          },
          { max: 10, lockTimeoutMs: 500, statementTimeoutMs: 1_500 },
        );
        cleanup.push(() => observed.end());
        const pool = createPostgresShortReadPool(observed.options, {
          max: 4,
          retain: true,
        });
        cleanup.push(() => pool.close());
        const shortRead: NonNullable<
          ReturnType<PersonVmSqlFactory>['shortRead']
        > = (signal, read, options) =>
          pool.read(
            signal,
            (tx, current) => {
              const sample = samples.getStore();
              if (sample) sample.shortReads++;
              return read(tx, current);
            },
            undefined,
            options,
          );
        const instrumented = Object.assign(observed, { shortRead });
        vi.mocked(database.getDatabase).mockReturnValue(instrumented);
        cleanup.push(closeDEntryAuthorityFeeds);
        const openSql = () =>
          Object.assign(createDedicatedDatabase(instrumented), { shortRead });
        const vmStore = new PostgresPersonVmStore(openSql);
        const current = createProductionPersonVmAuthority(active);
        cleanup.push(() => current.close());
        const vmBinding = f.proposed.vm;
        const vmFixture = harness(vmStore).options;
        const egressReceipt = await vmFixture.egress!.prepare(
          vmBinding,
          { gatewayPorts: [38990], mount: '/work' },
          active,
        );
        await db`update person_virtual_machines set egress_receipt=${db.json(egressReceipt)}
        where vm_id=${vmBinding.vmId}`;
        const vm = new PersonVmService({
          ...vmFixture,
          authority: current.authority,
        });
        const admission = vm.createAdmissionHost({ openSql });
        const entry = { host: key, stop: lifetime, job: { jobId } } as Entry;
        const native = createAccountHostNative(
          {
            vmStore,
            store: createDEntryAccountHostStore(instrumented),
          } as unknown as AccountHostInput,
          new Map([[key.personId, entry]]),
        );
        const recipient = 'e'.repeat(43);
        let recipientLive = true;
        let afterPreset: (() => void) | undefined;
        let afterAttempt: (() => Promise<void>) | undefined;
        const guest: AccountNativeModelGuest = {
          nativeInstanceId: jobId,
          modelAdapterId: 'a'.repeat(64),
          revoked: active,
          async readNativeAttemptFor(_context, _address, signal, _kind, check) {
            await check?.(signal);
            if (!recipientLive) return null;
            const attempt = {
              kind: 'assistant' as const,
              id: messageId,
              turn: 1,
              cursor,
              sourceTurn: 1,
              rootSessionId: f.address.nativeSessionId,
              delegated: false,
              inheritedPromptIndexes: [],
              observation: null,
              recipient,
              prompts: [
                {
                  sessionId: f.address.nativeSessionId,
                  scopeId: messageId,
                  requestId,
                  messageId,
                  turn: 1,
                },
              ],
              promptIds: [],
              scheduled: undefined,
            };
            await check?.(signal);
            await afterAttempt?.();
            return attempt;
          },
          async readScheduleCatalog() {
            return [];
          },
          async readScheduleDelivery() {
            return undefined;
          },
          async readManagedModelImageFor() {
            throw Error('No image expected');
          },
        };
        const owner: ProductionAccountModelOwner = {
          runJournalOwners: () => [],
          async currentModel(_key, signal, tx) {
            const options = tx
              ? { transaction: tx }
              : { shortRead: true as const };
            await native.readExact(entry, signal, false, undefined, options);
            if (!tx)
              await native.readExact(entry, signal, false, undefined, options);
            return {
              key,
              guest,
              sessions: {
                ...f.session,
                async inspect(id, workspaceId, active, check) {
                  const verify =
                    check ??
                    (() =>
                      native.assertExact(entry, active, false, undefined, {
                        shortRead: true,
                      }));
                  await verify(active);
                  const observed = await f.session.inspect(
                    id,
                    workspaceId,
                    active,
                  );
                  await verify(active);
                  afterPreset?.();
                  return observed;
                },
              },
              async readAcceptedMessage() {
                return null;
              },
            };
          },
        };
        const execution = createProductionNativeModelExecution();
        const references = createNativeModelCallReferences(
          execution.authority,
          active,
        );
        const route = {
          provider: 'deepseek',
          model: 'fixture',
          transport: 'sse' as const,
          classify: () => ({
            kind: 'model' as const,
            protocol: 'openai-chat-completions' as const,
          }),
        };
        const egress = createProductionEgressAuthority({
          startup: {
            catalog() {
              throw Error('Unexpected legacy model');
            },
          },
          modelAuthority: execution.authority,
          modelRoute: route,
          accountHost: true,
          lifetime: active,
        });
        const upstream = await upstreamFixture();
        cleanup.push(() => upstream.close());
        const transport = createOwnedModelTransport('account-evidence-fixture');
        cleanup.push(() => transport.close());
        const store = createPostgresModelGatewayStore(instrumented);
        let firstFetch: ReturnType<typeof summarize> | undefined;
        const summarize = (sample: Sample) => ({
          ms: performance.now() - sample.start,
          sql: sample.sql,
          shortReads: sample.shortReads,
        });
        const measure = <T>(run: () => Promise<T>) =>
          samples.run({ start: performance.now(), sql: 0, shortReads: 0 }, run);
        const gateway = createModelGateway({
          ownerId: randomUUID(),
          admission: {
            boundary: admission,
            participant: admission.participant('gateway'),
          },
          store,
          authority: {
            ...execution.authority,
            withAccountModelDispatch: createProductionAccountModelDispatch(
              execution.authority,
              { matches: () => true, accountModelSelection: undefined },
            ),
          },
          provider: {
            classify: route.classify,
            fetchOwned(...args) {
              const sample = samples.getStore();
              if (sample) firstFetch ??= summarize(sample);
              return transport.fetchOwned(...args);
            },
            requireTransportProof: true,
            async *stream(_call, _input, signal) {
              const reply = await fetch(upstream.url + '/v1/chat/completions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: route.model }),
                signal,
              });
              await reply.text();
              yield { type: 'text-delta', index: 0, text: 'Fixture answer' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            },
          },
        });
        cleanup.push(() => gateway.close());
        let issuedCall: ModelCallBinding | undefined;
        const attached = await execution.attach(
          {
            lifetime: active,
            current,
            issueReference: gateway.issueReference,
            reserveNativeModelCall: store.reserveNativeCall!,
            providers: {
              applicationBuild: { manifestDigest: 'fixture-build' },
            },
            account: owner,
          } as unknown as Parameters<typeof execution.attach>[0],
          {
            route,
            routeRevoked: active,
            assertRouteCurrent: async () => active,
            readModelMetadata: vi.fn(),
            confirmTransportStopped: vi.fn(),
            bindReference(call, signal) {
              issuedCall = call;
              egress.bindModelCall(call, signal, 'model-reference');
            },
            issueCall: references.issue,
          },
        );
        cleanup.push(() => attached.close());
        let issuance: ReturnType<typeof summarize> | undefined;
        const stream: { binding?: ModelCallBinding } = {};
        const referenceRoute = attached.references![0]!;
        const server = createServer((request, response) => {
          const resolve = async (request: IncomingMessage) => {
            if (request.url === '/v1/reference')
              return measure(async () => {
                const resolved = await referenceRoute.resolve!(
                  request,
                  vmBinding,
                  active,
                  () => {},
                );
                await vm.assertAdmissionBinding(
                  resolved.context,
                  vmBinding,
                  active,
                );
                await egress.authority.allow(
                  resolved.context,
                  vmBinding,
                  'model-reference',
                  active,
                );
                await resolved.dispatch(response, active);
                issuance = summarize(samples.getStore()!);
              });
            const call = stream.binding;
            if (!call) throw Error('Missing stream binding');
            await measure(() =>
              gateway.handle(request, response, call, active),
            );
          };
          void resolve(request).catch((error: unknown) => {
            if (response.headersSent) response.destroy(error as Error);
            else response.writeHead(403).end(String(error));
          });
        });
        cleanup.push(() => closeServer(server));
        const url = await listen(server);
        const issued = await fetch(url + '/v1/reference', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: f.address.nativeSessionId,
            adapterId: guest.modelAdapterId,
            provider: route.provider,
            model: route.model,
            recipient,
          }),
        });
        expect(issued.status, await issued.clone().text()).toBe(200);
        const { reference } = (await issued.json()) as { reference: string };
        const headers = {
          [MODEL_CALL_REFERENCE_HEADER]: reference,
          [MODEL_CALL_RECIPIENT_HEADER]: recipient,
        };
        console.info('A5_ISSUE_WORKER_PG', JSON.stringify(issuance));
        stream.binding = await references.resolveCall(
          headers,
          vmBinding,
          active,
        );
        await attached.redeem!(stream.binding, active);
        const result = await fetch(url + '/v1/stream', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
          },
          body: JSON.stringify({
            messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          }),
        });
        const body = await result.text();
        expect(result.status, body).toBe(200);
        expect(body).toContain('Fixture answer');
        expect(upstream.requests).toHaveLength(1);
        await expect(
          references.resolveCall(headers, vmBinding, active),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        expect(issuance?.sql).toBeGreaterThan(0);
        expect(firstFetch?.sql).toBeGreaterThan(0);
        console.info(
          'A5_EVIDENCE_WORKER_PG',
          JSON.stringify({ issuance, firstFetch }),
        );
        // A subsequent authority snapshot must see a revocation even when
        // native identity, recipient, and persisted step have not changed.
        await expect(
          execution.authority.assertCall(issuedCall!, active),
        ).resolves.toBeUndefined();
        await db`update allrice_d_entry_account_hosts set generation=${randomUUID()}
          where person_id=${key.personId} and generation=${key.generation}`;
        await expect(
          execution.authority.assertCall(issuedCall!, active),
        ).rejects.toBeInstanceOf(Error);
        await db`update allrice_d_entry_account_hosts set generation=${key.generation}
          where person_id=${key.personId}`;
        afterPreset = () => {
          afterPreset = undefined;
          recipientLive = false;
        };
        await expect(
          execution.authority.assertCall(issuedCall!, active),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        recipientLive = true;
        afterAttempt = async () => {
          afterAttempt = undefined;
          await db`update allrice_sessions set revoked_at=clock_timestamp()
            where id=${f.proposed.context.sessionId}`;
        };
        await expect(
          execution.authority.assertCall(issuedCall!, active),
        ).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      } catch (error) {
        failures.push(error);
      } finally {
        lifetime.abort();
        for (const close of cleanup.reverse()) {
          try {
            await close();
          } catch (error) {
            failures.push(error);
          }
        }
        vi.mocked(database.getDatabase).mockReturnValue(db);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(
          failures,
          'Fixture failed during its run or cleanup',
        );
    }, 45_000);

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
      const { projection } = await readAccountExecutionProjection(
        bound.call,
        bound,
        signal,
        undefined,
        async (tx) => {
          await expect(
            f.db`select id from allrice_sessions
              where id=${bound.call.context.sessionId} for update nowait`,
          ).rejects.toMatchObject({ code: '55P03' });
          await createPostgresModelGatewayStore(f.db, undefined, tx)
            .reserveNativeCall!(bound.call);
          expect(await f.ledger()).toEqual([]);
        },
      );
      expect(projection.executionId).toBe(bound.call.execution.executionId);
      expect(await f.ledger()).toEqual([{ binding: bound.call }]);
    }, 20_000);

    it('cannot reserve with a revoked login after a successful earlier execution read', async () => {
      const f = await account();
      const bound = await f.bind();
      await f.persist(bound);
      await readAccountExecutionProjection(bound.call, bound, signal);
      const reading = deferred();
      const release = deferred();
      f.pauseSource(async () => {
        reading.resolve();
        await release.promise;
      });
      const reserving = f.reserve(bound);
      void reserving.catch(() => {});
      try {
        await Promise.race([reading.promise, reserving]);
        await f.db`update allrice_sessions set revoked_at=clock_timestamp()
          where id=${bound.call.context.sessionId}`;
      } finally {
        release.resolve();
      }
      await expect(reserving).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await f.ledger()).toEqual([]);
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

    async function runAtRunsWriteGate<T>(
      db: Awaited<ReturnType<typeof account>>['db'],
      expectedWaiters: number,
      launch: () => Promise<T>,
    ): Promise<T> {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let notifyPid!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        notifyPid = resolve;
      });
      const locker = db.begin(async (tx) => {
        await tx`lock table allrice_runs in share mode`;
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyPid(row!.pid);
        await wait;
      });
      const pid = await Promise.race([
        held,
        locker.then(() => {
          throw Error('Fixture allrice_runs share lock closed early');
        }),
      ]);
      const running = launch();
      void running.catch(() => {});
      let released = false;
      try {
        await expect
          .poll(
            async () => {
              const [row] = await db<
                { count: number }[]
              >`select count(*)::int count
                from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))`;
              return row?.count ?? 0;
            },
            { timeout: 10_000, interval: 10 },
          )
          .toBeGreaterThanOrEqual(expectedWaiters);
        released = true;
      } finally {
        release();
        await locker;
        if (!released) await Promise.allSettled([running]);
      }
      return running;
    }

    it('handles concurrent persistExecution on the same runId without 23505 and enforces strict scope checks', async () => {
      const f = await account();
      const withGateTimeout = (
        bound: Awaited<ReturnType<typeof f.bind>>,
      ): Awaited<ReturnType<typeof f.bind>> => ({
        ...bound,
        persist: (active, work) =>
          bound.persist(active, async (tx, inner) => {
            // Lift the 500ms lock timeout inside the persist callback only for
            // the test write-gate barrier so slow CI runners never flake.
            await tx`set local lock_timeout = '10s'`;
            await tx`set local statement_timeout = '10s'`;
            return work(tx, inner);
          }),
      });

      // 1. 4-way concurrent persistExecution for the same runId with distinct executionIds.
      for (let round = 0; round < 5; round++) {
        const sharedRunId = randomUUID();
        const calls = Array.from({ length: 4 }, (_, index) => ({
          ...f.proposed,
          execution: { runId: sharedRunId, executionId: randomUUID() },
          native: {
            ...f.proposed.native,
            callId: randomUUID(),
            attemptId: randomUUID(),
            attemptCursor: 3 + index,
          },
        }));
        const bindings = await Promise.all(
          calls.map(async (call) => withGateTimeout(await f.bind(call))),
        );

        await runAtRunsWriteGate(f.db, 4, () =>
          Promise.all(bindings.map((bound) => f.persist(bound))),
        );

        const runs = await f.db<
          { id: string; state: string }[]
        >`select id,state from allrice_runs where id=${sharedRunId}`;
        expect(runs).toEqual([{ id: sharedRunId, state: 'running' }]);

        const allEvents = await f.db<
          { id: string; sequence: number; event_type: string }[]
        >`select id,sequence,event_type from allrice_run_events
          where run_id=${sharedRunId} order by sequence`;
        expect(allEvents.map(({ sequence }) => sequence)).toEqual(
          allEvents.map((_, index) => index),
        );
        const stepEvents = allEvents.filter(
          ({ event_type }) => event_type === 'step.started',
        );
        expect(stepEvents).toHaveLength(4);
        expect(stepEvents.map(({ id }) => id).sort()).toEqual(
          calls.map(({ execution }) => execution.executionId).sort(),
        );
        for (let i = 1; i < stepEvents.length; i++) {
          expect(stepEvents[i]!.sequence).toBeGreaterThan(
            stepEvents[i - 1]!.sequence,
          );
        }
      }

      // 2. Concurrent idempotent replay (identical runId and executionId) emits one step.started.
      const replayRunId = randomUUID();
      const replayExecutionId = randomUUID();
      const replayCall = {
        ...f.proposed,
        execution: { runId: replayRunId, executionId: replayExecutionId },
        native: {
          ...f.proposed.native,
          callId: randomUUID(),
          attemptId: randomUUID(),
          attemptCursor: 10,
        },
      };
      const replayBoundA = withGateTimeout(await f.bind(replayCall));
      const replayBoundB = withGateTimeout(await f.bind(replayCall));
      await runAtRunsWriteGate(f.db, 2, () =>
        Promise.all([f.persist(replayBoundA), f.persist(replayBoundB)]),
      );
      const replaySteps = await f.db<
        { id: string; sequence: number }[]
      >`select id,sequence from allrice_run_events
        where run_id=${replayRunId} and event_type='step.started' order by sequence`;
      expect(replaySteps).toEqual([{ id: replayExecutionId, sequence: 0 }]);

      // 3. Same-owner mismatched execution_spec (different requestId) on an existing
      // runId is denied with ZERO 23505.
      const mismatchedSpecCall = {
        ...f.proposed,
        execution: { runId: replayRunId, executionId: randomUUID() },
        native: {
          ...f.proposed.native,
          callId: randomUUID(),
          attemptId: randomUUID(),
          attemptCursor: 12,
        },
      };
      const mismatchedBound = await f.bind(mismatchedSpecCall);
      await expect(
        persistExecution(
          mismatchedBound.call,
          {
            identity: {
              organizationId: mismatchedBound.call.vm.organizationId,
              workspaceId: mismatchedBound.call.context.workspaceId!,
              personId: mismatchedBound.call.vm.personId,
              employeeInstanceId: mismatchedBound.call.employeeInstanceId,
              employeeVersionId: mismatchedBound.call.employeeRelease,
              employeeRevision: 1,
              threadId: mismatchedBound.call.allriceThreadRef,
            },
            requestId: 'tampered-request-id',
            adapterId: mismatchedBound.call.native.profile,
          },
          ['tampered-request-id'],
          ['tampered-request-id'],
          false,
          { build: null, observation: null, prompts: [] },
          signal,
          mismatchedBound,
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });

      // 4. Cross-tenant collision on an existing runId is denied with ZERO 23505
      // and leaves the owner's run and events untouched.
      const other = await account();
      const crossTenantCall = {
        ...other.proposed,
        execution: { runId: replayRunId, executionId: randomUUID() },
        native: {
          ...other.proposed.native,
          callId: randomUUID(),
          attemptId: randomUUID(),
          attemptCursor: 11,
        },
      };
      const crossTenantBound = await other.bind(crossTenantCall);
      await expect(other.persist(crossTenantBound)).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });

      expect(
        await f.db`select id from allrice_run_events
          where run_id=${replayRunId} and event_type='step.started'`,
      ).toEqual([{ id: replayExecutionId }]);
    }, 30_000);
  },
);
