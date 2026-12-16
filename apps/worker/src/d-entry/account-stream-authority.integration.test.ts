import { randomUUID } from 'node:crypto';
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
  subscribeDEntryScopedChanges,
} from '@allrice/database';
import {
  changeTeamTaskPlugin,
  readTeamTaskPluginGrant,
} from '@allrice/database/team-task-plugin';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { withLegacy3xRolloutPolicy } from '../../../../packages/database/src/d-entry-release-policy.fixture.ts';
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
