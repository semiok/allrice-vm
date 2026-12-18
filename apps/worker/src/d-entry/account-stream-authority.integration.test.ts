import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createEmployeeInstance,
  createDEntryCutoverGateStore,
  createSession,
  dEntryReleasePolicyKey,
  DEntryAccountHostLeaseBusy,
  DEntryAccountPublicationUnavailable,
  publishDEntryAccountOutput,
  publishDEntryAccountSocketOutput,
  revokeSession,
  requireEmployeePanelsAccess,
  requireCurrentWorkspaceWriteAuthority,
  subscribeDEntryScopedChanges,
  withDEntryAccountFirstModelDispatch,
} from '@allrice/database';
import {
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
} from '@allrice/model-gateway';
import { readTeamTaskPluginGrant } from '@allrice/database/team-task-plugin';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { withLegacy3xRolloutPolicy } from '../../../../packages/database/src/d-entry-release-policy.fixture.ts';
import {
  closeServer,
  deferred,
  listen,
  modelBinding,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  createMeteredTransport,
  installScopedFetch,
} from '../../../../packages/model-gateway/src/transport.ts';
import { withNativeModelWritePin } from '../native-web/owner.js';
import { waitForPromptFact } from '../native-web/prompt-observation.js';
import { lockSteerDispatchLogins } from '../person-vm/native-model-turn/execution.js';
import { openAccountStreamAuthority } from './account-stream-authority.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('account stream authority on committed PostgreSQL changes', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
  }, 120_000);

  afterAll(async () => {
    try {
      await closeDEntryAuthorityFeeds();
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('keeps 13 model proofs current across permit counters and observes real VM changes', async () => {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, { configure: false });
    const signal = new AbortController().signal;
    const scope = {
      organizationId: f.org,
      workspaceId: f.workspace,
      personId: f.user,
      employeeInstanceId: randomUUID(),
    };
    const vm = randomUUID();
    const native = randomUUID();
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,verified_web_slot_capacity,egress_receipt)
      values (${f.user},${vm},${f.org},'running','warm',true,${native},1,20,'{}')`;
    const observe = async (semanticVm: boolean) => {
      const seen = vi.fn();
      const watch = await subscribeDEntryScopedChanges(
        scope,
        undefined,
        signal,
        seen,
        vi.fn(),
        undefined,
        false,
        true,
        undefined,
        semanticVm,
      );
      return { watch, seen };
    };
    const semantic = await observe(true);
    const raw = await observe(false);
    const retired = Error('fixture VM epoch retired');
    const openModel = (verify: (signal: AbortSignal) => Promise<void>) =>
      openAccountStreamAuthority(
        {
          ...scope,
          employeeRevision: 1,
          employeeVersionId: f.version,
          threadId: f.session,
        },
        undefined,
        signal,
        verify,
        undefined,
        { modelDelivery: true },
      );
    const opened = await Promise.allSettled(
      Array.from({ length: 13 }, () =>
        openModel(async (active) => {
          const [row] = await db<{ current: boolean }[]>`
            select lease_epoch=1 as current from person_virtual_machines
            where person_id=${f.user}`;
          active.throwIfAborted();
          if (!row?.current) throw retired;
        }),
      ),
    );
    const models = opened.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const preparations = models.map((model) => model.firstWriteProof());
    const churn = () => db`update person_virtual_machines
      set admission_revision=admission_revision+1
      where person_id=${f.user}`;
    try {
      for (const result of opened)
        if (result.status === 'rejected') throw result.reason;
      for (let i = 0; i < 13; i++) await churn();
      await semantic.watch.throughCommit(signal);
      expect(raw.seen).toHaveBeenCalledTimes(13);
      expect(semantic.seen).not.toHaveBeenCalled();
      for (const proof of preparations)
        expect(proof().reason).not.toBe('proof_changed');
      const patches = [
        { binding: { vmId: vm, instanceId: native } },
        { round: { frozen: ['gateway'] } },
        { revoked: 'withdrawn' },
      ];
      for (const patch of patches) {
        await db`update person_virtual_machines
          set admission_state=admission_state || ${db.json(patch)},
              admission_revision=admission_revision+1
          where person_id=${f.user}`;
      }
      await db`update person_virtual_machines
        set lease_owner=${randomUUID()},lease_expires_at=clock_timestamp()+interval '1 minute',
            lease_epoch=lease_epoch+1,instance_id=${randomUUID()}
        where person_id=${f.user}`;
      await semantic.watch.throughCommit(signal);
      expect(semantic.seen).toHaveBeenCalledTimes(4);
      await vi.waitFor(() => {
        for (const model of models) expect(model.signal.reason).toBe(retired);
      });
      for (const proof of preparations) expect(proof).toThrow(retired);
    } finally {
      semantic.watch.close();
      raw.watch.close();
      await Promise.all(models.map((model) => model.close()));
    }
    await db`alter table person_virtual_machines disable trigger allrice_d_entry_vm_route_changed`;
    try {
      const fallback = await observe(true);
      const model = await openModel(async () => {});
      try {
        const proof = model.firstWriteProof();
        await churn();
        await fallback.watch.throughCommit(signal);
        expect(fallback.seen).toHaveBeenCalledWith(
          expect.objectContaining({
            table: 'person_virtual_machines',
            schema: '*',
            personId: f.user,
          }),
        );
        expect(proof().reason).toBe('proof_changed');
      } finally {
        fallback.watch.close();
        await model.close();
      }
    } finally {
      await db`alter table person_virtual_machines enable trigger allrice_d_entry_vm_route_changed`;
    }
  });

  it.each(['employee archive', 'session archive', 'logout'] as const)(
    'stops sending within one second of %s',
    async (action) => {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const scope = { organizationId: f.org, workspaceId: f.workspace };
      const context = await authenticateSession(login.token, scope);
      if (!context?.sessionId) throw Error('missing fixture login');
      await db`update allrice_sessions set last_seen_at='2000-01-01T00:00:00Z'
        where id=${context.sessionId}`;
      const employee = await withLegacy3xRolloutPolicy(db, () =>
        createEmployeeInstance(context, {
          assignmentId: f.assignment,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name: 'Stream authority fixture' },
        }),
      );
      const caller = new AbortController();
      const withdrawn = Error(action);
      const authority = await openAccountStreamAuthority(
        {
          ...scope,
          personId: f.user,
          employeeInstanceId: employee.id,
          employeeVersionId: f.version,
          employeeRevision: 1,
          threadId: f.session,
        },
        context.sessionId,
        caller.signal,
        async (signal) => {
          const [person, [row]] = await Promise.all([
            authenticateSession(login.token, scope, undefined, {
              recordActivity: false,
            }),
            db<{ allowed: boolean }[]>`select exists (
              select 1 from allrice_employee_instances i
              join allrice_chat_sessions c on c.owner_id=i.owner_id
              where i.id=${employee.id} and c.id=${f.session}
                and i.archived_at is null and c.archived_at is null
            ) allowed`,
          ]);
          signal.throwIfAborted();
          if (!person || !row?.allowed) throw withdrawn;
        },
        undefined,
        { modelDelivery: true },
      );
      let writes = 0;
      const writer = setInterval(() => {
        try {
          authority.assertCurrent();
          writes++;
        } catch {
          // The delivery gate must stay closed even if the producer is active.
        }
      }, 5);
      try {
        await vi.waitFor(() => expect(writes).toBeGreaterThan(0));
        const started = performance.now();
        if (action === 'employee archive')
          await db`update allrice_employee_instances set archived_at=now() where id=${employee.id}`;
        else if (action === 'session archive')
          await db`update allrice_chat_sessions set archived_at=now() where id=${f.session}`;
        else await revokeSession(login.token);

        await vi.waitFor(
          () => expect(authority.signal.reason).toBe(withdrawn),
          {
            timeout: 1000,
            interval: 5,
          },
        );
        expect(performance.now() - started).toBeLessThan(1000);
        const atWithdrawal = writes;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(writes).toBe(atWithdrawal);
        const [activity] = await db<{ unchanged: boolean }[]>`
          select last_seen_at='2000-01-01T00:00:00Z' as unchanged
          from allrice_sessions where id=${context.sessionId}
        `;
        expect(activity?.unchanged).toBe(true);
      } finally {
        clearInterval(writer);
        caller.abort();
        await authority.close();
      }
    },
  );

  it.each(['renew', 'revoke'] as const)(
    'joins the real first-write grant, socket and durable receipt on %s',
    async (mode) => {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, {
        configure: false,
        executionGeneration: '4.0',
      });
      const scope = { organizationId: f.org, workspaceId: f.workspace };
      const logins = await Promise.all(
        Array.from({ length: mode === 'renew' ? 13 : 1 }, () =>
          createSession(f.user),
        ),
      );
      const contexts = await Promise.all(
        logins.map(async ({ token }) => {
          const context = await authenticateSession(token, scope);
          if (!context?.sessionId) throw Error('missing fixture login');
          return context;
        }),
      );
      const employee = await withLegacy3xRolloutPolicy(db, () =>
        createEmployeeInstance(contexts[0]!, {
          assignmentId: f.assignment,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name: 'First write fixture' },
        }),
      );
      await db`update allrice_chat_sessions
        set employee_instance_id=${employee.id}, visibility='private'
        where id=${f.session}`;
      const target = {
        ...scope,
        personId: f.user,
        employeeInstanceId: employee.id,
        threadId: f.session,
      };
      const vm = {
        ...scope,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,verified_web_slot_capacity,egress_receipt)
        values (${f.user},${vm.vmId},${f.org},'running','warm',true,${vm.instanceId},1,20,'{}')`;
      const entered = deferred();
      const continueWrite = deferred();
      const renewalStarted = deferred();
      const retryJoined = deferred();
      const continueRead = deferred();
      const stop = new AbortController();
      const signal = AbortSignal.any([
        stop.signal,
        AbortSignal.timeout(15_000),
      ]);
      const bodies: string[] = [];
      let bytes = 0;
      const server = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        bodies.push(Buffer.concat(chunks).toString());
        response.end('ok');
      });
      server.on('connection', (socket) => {
        socket.on('data', (chunk) => (bytes += chunk.byteLength));
      });
      const endpoint = await listen(server);
      const releaseFetch = installScopedFetch();
      const bodyFor = (index: number) =>
        JSON.stringify({
          messages: [{ role: 'user', content: String(index) }],
        });
      const transport = createOwnedModelTransport('first-write-pg');
      const store = createPostgresModelGatewayStore(db);
      let startRenewal = false;
      const watches: Awaited<ReturnType<typeof openAccountStreamAuthority>>[] =
        [];
      const meters: ReturnType<typeof createMeteredTransport>[] = [];
      const posts: Promise<unknown>[] = [];
      try {
        const calls = await Promise.all(
          contexts.map(async (context, index) => {
            const prototype = modelBinding();
            const binding = {
              ...prototype,
              context,
              vm,
              employeeInstanceId: employee.id,
              employeeRelease: f.version,
              allriceThreadRef: f.session,
              native: {
                ...prototype.native,
                attemptId: randomUUID(),
                attemptKind: 'assistant' as const,
                attemptTurn: 1,
                attemptCursor: 1,
              },
            };
            await store.reserveNativeCall!(binding);
            const callId = await store.claimCall(
              binding,
              'synthetic-first-write',
            );
            const verify = async (active: AbortSignal) => {
              await requireCurrentWorkspaceWriteAuthority(context, f.workspace);
              if (index === 0 && startRenewal) {
                renewalStarted.resolve();
                await waitForPromptFact(continueRead.promise, active);
              }
              active.throwIfAborted();
            };
            const watch = await openAccountStreamAuthority(
              { ...target, employeeRevision: 1, employeeVersionId: f.version },
              context.sessionId,
              signal,
              verify,
              undefined,
              { modelDelivery: true },
            );
            watches.push(watch);
            let pinned = false;
            let preparing = 0;
            let locked = false;
            const meter = createMeteredTransport({
              binding,
              callId,
              ownerId: randomUUID(),
              store,
              signal: watch.signal,
              assertCurrent: verify,
              async activate() {},
              provider: {
                classify: () => ({
                  kind: 'model',
                  protocol: 'openai-chat-completions',
                }),
                async *stream() {},
                fetchOwned: transport.fetchOwned,
                requireTransportProof: true,
              },
              reuseModelDeliveryObservation: true,
              waitForModelDelivery: true,
              canDispatchModel: watch.canDispatch,
              async firstWriteProof(active) {
                expect(pinned).toBe(false);
                expect(locked).toBe(false);
                if (index === 0 && preparing > 0) retryJoined.resolve();
                await watch.pending(active);
                return watch.firstWriteProof();
              },
              async withFirstWritePreparation(active, send) {
                preparing++;
                await withNativeModelWritePin({
                  signal: active,
                  purpose: 'assistant',
                  nativeAttemptId: binding.native.attemptId,
                  async begin() {
                    expect(pinned).toBe(false);
                    pinned = true;
                    return 'true';
                  },
                  async write() {
                    if (mode === 'revoke') {
                      entered.resolve();
                      await waitForPromptFact(continueWrite.promise, active);
                    }
                    await send();
                  },
                  async release() {
                    expect(locked).toBe(false);
                    pinned = false;
                  },
                });
              },
              async withContextCurrent(active, _authority, write) {
                locked = true;
                try {
                  await withDEntryAccountFirstModelDispatch(
                    context,
                    target,
                    active,
                    async (guard, writer) => {
                      if (mode === 'renew' && index === 0 && preparing === 1) {
                        entered.resolve();
                        await waitForPromptFact(continueWrite.promise, active);
                      }
                      await write(undefined, guard, writer);
                    },
                  );
                } finally {
                  locked = false;
                }
              },
            });
            meters.push(meter);
            return {
              id: callId,
              post: () => {
                const sent = meter.run(async () => {
                  const response = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: bodyFor(index),
                  });
                  return response.text();
                });
                posts.push(sent);
                void sent.catch(() => {});
                return sent;
              },
            };
          }),
        );
        const lead = calls[0]!.post();
        await Promise.race([entered.promise, lead]);
        if (mode === 'revoke') {
          await revokeSession(logins[0]!.token);
          await vi.waitFor(() => expect(watches[0]!.signal.aborted).toBe(true));
          continueWrite.resolve();
          await expect(lead).rejects.toMatchObject({
            code: 'authorization_denied',
          });
          expect(bytes).toBe(0);
          expect(bodies).toEqual([]);
        } else {
          await expect(
            db`select id from allrice_sessions where id=${contexts[0]!.sessionId!} for update nowait`,
          ).rejects.toMatchObject({ code: '55P03' });
          startRenewal = true;
          await db`update person_virtual_machines set admission_state=admission_state || ${db.json(
            {
              binding: { vmId: vm.vmId, instanceId: vm.instanceId },
            },
          )}
            where person_id=${f.user}`;
          await waitForPromptFact(renewalStarted.promise, signal);
          expect(bytes).toBe(0);
          continueWrite.resolve();
          await waitForPromptFact(retryJoined.promise, signal);
          // The same login was locked during the first writer. Its grant
          // transaction must be gone while the shared renewal is still held.
          await db`select id from allrice_sessions where id=${contexts[0]!.sessionId!} for update nowait`;
          continueRead.resolve();
          await expect(
            Promise.all([lead, ...calls.slice(1).map((call) => call.post())]),
          ).resolves.toEqual(Array.from({ length: 13 }, () => 'ok'));
          expect(bodies.sort()).toEqual(
            Array.from({ length: 13 }, (_, index) => bodyFor(index)).sort(),
          );
        }
        for (const call of calls) {
          expect(await store.attempts(call.id)).toMatchObject([
            {
              dispatchObserved: mode === 'renew',
              outcome: mode === 'renew' ? 'closed' : 'canceled',
            },
          ]);
        }
      } finally {
        stop.abort();
        continueWrite.resolve();
        continueRead.resolve();
        await Promise.allSettled(posts);
        await Promise.allSettled(meters.map((meter) => meter.drain()));
        await Promise.all(watches.map((watch) => watch.close()));
        try {
          await transport.close();
        } finally {
          releaseFetch();
          await closeServer(server);
        }
      }
    },
    25_000,
  );

  it('locks every contributing login and uses the earliest expiry at the write edge', async () => {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, { configure: false });
    const primary = await createSession(f.user);
    const steer = await createSession(f.user);
    await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 minute' where id=${steer.id}`;
    await db.begin(async (tx) => {
      const guard = await lockSteerDispatchLogins(tx, f.user, [
        primary.id,
        steer.id,
      ]);
      expect(guard).not.toThrow();
      await expect(
        db`select id from allrice_sessions where id=${steer.id} for update nowait`,
      ).rejects.toMatchObject({ code: '55P03' });
      const clock = vi
        .spyOn(performance, 'now')
        .mockReturnValue(performance.now() + 61_000);
      try {
        expect(guard).toThrow('AUTHORIZATION_DENIED');
      } finally {
        clock.mockRestore();
      }
    });
    await revokeSession(steer.token);
    await expect(
      db.begin((tx) =>
        lockSteerDispatchLogins(tx, f.user, [primary.id, steer.id]),
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  });

  it.each([
    'source session',
    'target session',
    'lead session',
    'source plugin',
  ] as const)(
    'observes committed %s withdrawal for the team stream',
    async (change) => {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context?.sessionId) throw Error('missing fixture login');
      const employee = await withLegacy3xRolloutPolicy(db, () =>
        createEmployeeInstance(context, {
          assignmentId: f.assignment,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name: 'Team authority fixture' },
        }),
      );
      await db`insert into allrice_settings (scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ personId: f.user, organizationId: f.org }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const identity = await requireEmployeePanelsAccess(
        context,
        { workspaceId: f.workspace, employeeInstanceId: employee.id },
        db,
      );
      const actual = { ...identity, threadId: f.session };
      const other = {
        ...actual,
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: randomUUID(),
      };
      const source =
        change === 'target session' || change === 'lead session'
          ? other
          : actual;
      const target =
        change === 'target session'
          ? actual
          : { ...other, workspaceId: randomUUID(), threadId: randomUUID() };
      const caller = new AbortController();
      const plugin = change === 'source plugin';
      if (plugin) {
        await changeTeamTaskPlugin(
          context,
          identity,
          { operation: 'install', revision: 0, employeeIds: [employee.id] },
          caller.signal,
          db,
        );
      }
      const withdrawn = Error(change);
      const authority = await openAccountStreamAuthority(
        target,
        context.sessionId,
        caller.signal,
        async (signal) => {
          const allowed = plugin
            ? await readTeamTaskPluginGrant(db, source)
            : (
                await db`select id from allrice_chat_sessions
                where id=${f.session} and archived_at is null`
              ).length;
          signal.throwIfAborted();
          if (!allowed) throw withdrawn;
        },
        undefined,
        { workbenchDelivery: true, accountTeam: true },
      );
      const writes: string[] = [];
      const deliver = (marker: string) =>
        authority.deliver(async (assertObserved) => {
          assertObserved();
          writes.push(marker);
        }, caller.signal);
      try {
        await deliver('before');
        if (plugin) {
          await changeTeamTaskPlugin(
            context,
            identity,
            { operation: 'uninstall', revision: 1 },
            caller.signal,
            db,
          );
        } else {
          await db`update allrice_chat_sessions set archived_at=now()
            where id=${f.session}`;
        }
        // This case covers the account-scoped LISTEN fan-out. The carrier's
        // separate final-write test withholds that notification.
        await vi.waitFor(
          () => expect(authority.signal.reason).toBe(withdrawn),
          {
            timeout: 1_000,
            interval: 5,
          },
        );
        await expect(deliver('after')).rejects.toBe(withdrawn);
        expect(writes).toEqual(['before']);
      } finally {
        caller.abort();
        await authority.close();
      }
    },
  );

  it('bounds a busy Host downlink and never retries a frame after enqueue', async () => {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, { configure: false });
    const login = await createSession(f.user);
    const cutover = createDEntryCutoverGateStore(db);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    await cutover.freeze(plan);
    await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    const owner = {
      accountId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
      jobId: randomUUID(),
    };
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,
       lease_epoch,lease_owner,lease_expires_at,egress_receipt,verified_web_slot_capacity)
      values (${f.user},${owner.vmId},${f.org},'running','warm',true,${owner.instanceId},
       1,${randomUUID()},clock_timestamp()+interval '1 minute','{}',20)`;
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${f.user},${f.org},${owner.vmId},${owner.instanceId},1,${owner.generation},
       'running',${owner.jobId},clock_timestamp())`;
    const proof = {
      organizationId: f.org,
      personId: f.user,
      workspaceId: f.workspace,
      loginSessionId: login.id,
      owner,
      sources: [],
    };
    const publish = vi.fn<typeof publishDEntryAccountOutput>(
      (input, token, signal, enqueue, _sql, budget, streamTerminal) =>
        publishDEntryAccountOutput(
          input,
          token,
          signal,
          enqueue,
          db,
          budget,
          streamTerminal,
        ),
    );
    const signal = new AbortController().signal;
    const enqueue = vi.fn();
    await expect(
      publishDEntryAccountSocketOutput(
        publish,
        proof,
        login.token,
        signal,
        enqueue,
      ),
    ).rejects.toBeInstanceOf(DEntryAccountHostLeaseBusy);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
    expect(publish.mock.calls[0]?.[2]).toBe(publish.mock.calls[1]?.[2]);
    await publishDEntryAccountSocketOutput(
      publish,
      proof,
      login.token,
      signal,
      enqueue,
      true,
    );
    expect(enqueue).toHaveBeenCalledOnce();
    await db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.user}`;
    const busy = new DEntryAccountHostLeaseBusy();
    publish.mockImplementationOnce(
      async (input, token, active, write, _sql, budget) => {
        await publishDEntryAccountOutput(
          input,
          token,
          active,
          write,
          db,
          budget,
        );
        throw busy;
      },
    );
    await expect(
      publishDEntryAccountSocketOutput(
        publish,
        proof,
        login.token,
        signal,
        enqueue,
      ),
    ).rejects.toBe(busy);
    expect(publish).toHaveBeenCalledTimes(4);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await db.begin(async (blocker) => {
      await blocker`select person_id from person_virtual_machines where person_id=${f.user} for update`;
      const protectedFrame = vi.fn();
      await expect(
        publishDEntryAccountSocketOutput(
          publish,
          proof,
          login.token,
          signal,
          protectedFrame,
          undefined,
          { isolate: true },
        ),
      ).rejects.toMatchObject({ reason: 'pg-contention' });
      expect(protectedFrame).not.toHaveBeenCalled();
    });
    await revokeSession(login.token);
    const staleFrame = vi.fn();
    const revoked = await publishDEntryAccountSocketOutput(
      publish,
      proof,
      login.token,
      signal,
      staleFrame,
      undefined,
      { isolate: true },
    ).catch((error: unknown) => error);
    expect(revoked).toBeInstanceOf(Error);
    expect(revoked).not.toBeInstanceOf(DEntryAccountPublicationUnavailable);
    expect(staleFrame).not.toHaveBeenCalled();
  });
});
