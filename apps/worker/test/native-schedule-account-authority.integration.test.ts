import { randomUUID } from 'node:crypto';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  authenticateSession,
  createChatSession,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  updateEmployeeInstance,
} from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { SessionId } from '@deepseek-ai/dsh-session';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createEmployeeSessionAuthority } from '../src/native-web/employee-session-authority.js';
import type { NativeWebOwner } from '../src/native-web/owner.js';
import { deferredPromptFact } from '../src/native-web/prompt-observation.js';
import {
  lockAccountSchedule,
  readProductionAccountSchedule,
} from '../src/native-web/production-account-schedules.js';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'production account schedule authority on PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    const signal = new AbortController().signal;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        ownDatabase: true,
      });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
      const cutover = createDEntryCutoverGateStore(fixture.db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const receipt = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, receipt, async () => receipt);
    }, 120_000);

    afterAll(async () => {
      try {
        if (fixture)
          expect(await fixture.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      } finally {
        vi.restoreAllMocks();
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
      if (!context) throw Error('fixture login');
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: f.org, personId: f.user }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const host = {
        organizationId: f.org,
        personId: f.user,
        instanceId: randomUUID(),
        vmId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name: '定时事务夹具' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: '原生提醒',
        },
        { executionGeneration: '4.0' },
      );
      const target = {
        organizationId: f.org,
        personId: f.user,
        workspaceId: f.workspace,
        vmId: host.vmId,
        threadId: thread.id,
        employeeInstanceId: employee.id,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employees/' + employee.id,
      };
      const nativeSessionId = randomUUID();
      let preset: string | undefined;
      const guest: DEntryEmployeeSessionNativePort = {
        async ensurePreset() {},
        async create({ agentPreset }) {
          preset = agentPreset;
          return { sessionId: nativeSessionId, agentPreset };
        },
        async inspect() {
          return {
            nativeSessionId,
            nativeWorkspaceId: target.nativeWorkspaceId,
            cwd: target.cwd,
            agentPreset: preset,
            liveAgentPreset: preset,
            parentNativeSessionId: null,
            started: false,
            subagent: false,
          };
        },
        async selectBlankPreset() {},
      };
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
      const root = await createEmployeeSessionAuthority(guest).open(
        context,
        host,
        target,
        signal,
      );
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,
          ${host.generation},'running',${randomUUID()},clock_timestamp())`;
      const selector = {
        sessionId: SessionId(root.nativeSessionId),
        id: 'schedule-' + randomUUID(),
      };
      const directory = vi.fn(async () => {
        throw Error('Unexpected full root directory');
      });
      return { db, context, host, selector, directory, employee };
    }

    // The test Guest can delay the offer ACK or the exact operation. The
    // account root, admission transaction and all PG lock telemetry are real.
    function owner(
      selector: Awaited<ReturnType<typeof setup>>['selector'],
      afterMarker: () => Promise<void>,
      nativeDelete: () => Promise<boolean>,
      afterAdmission: () => void | Promise<void> = () => {},
    ) {
      return {
        resolveScheduleTarget: vi.fn<NativeWebOwner['resolveScheduleTarget']>(
          async (id, current, caller) => {
            await current(caller);
            expect(id).toBe(selector.id);
            return selector.sessionId;
          },
        ),
        runSchedule: vi.fn<NativeWebOwner['runSchedule']>(
          async (endpoint, args, current, caller, admit) => {
            if (endpoint !== 'schedule/edit' || !admit)
              throw Error(
                'Unexpected full Guest catalog or missing write admission',
              );
            const { boundSessionId, ...nativeArgs } = args;
            expect(boundSessionId).toBe(selector.sessionId);
            await current(caller);
            await afterMarker();
            let offered: Promise<boolean> | undefined;
            await admit(caller, () => {
              expect(offered).toBeUndefined();
              offered = nativeDelete();
              void offered.catch(() => {});
            });
            await afterAdmission();
            expect(offered).toBeDefined();
            const deleted = await offered!;
            const { request } = TYPERT_REMOTE.methods[endpoint]
              .input()
              .create()
              .parse(nativeArgs);
            expect(request).toEqual({ id: selector.id, action: 'delete' });
            const value = TYPERT_REMOTE.methods[endpoint].result.create().parse(
              deleted
                ? { id: request.id, deleted }
                : {
                    id: request.id,
                    code: 'schedule_not_found',
                  },
            );
            await current(caller);
            return { ok: true, value };
          },
        ),
      };
    }

    async function noGuestWaitLocks(db: typeof fixture.db, stage: string) {
      const [counts] = await db<{ idle: number; advisory: number }[]>`
        select (select count(*)::int from pg_stat_activity
          where datname=current_database() and state='idle in transaction') idle,
          (select count(*)::int from pg_locks l join pg_stat_activity a using (pid)
            where a.datname=current_database() and l.locktype='advisory' and l.granted) advisory`;
      console.info('T4_SCHEDULE_LOCKS', JSON.stringify({ stage, ...counts }));
      expect(counts).toEqual({ idle: 0, advisory: 0 });
    }

    async function holdSharedFirstWrite(f: Awaited<ReturnType<typeof setup>>) {
      const shared = deferredPromptFact<void>();
      const releaseShared = deferredPromptFact<void>();
      const priorWrite = f.db.begin(async (tx) => {
        expect(
          await lockAccountSchedule(
            tx,
            f.host,
            f.selector.sessionId,
            f.selector.id,
          ),
        ).toBe(true);
        shared.resolve();
        await releaseShared.promise;
      });
      void priorWrite.catch(shared.reject);
      await shared.promise;
      return { priorWrite, releaseShared };
    }

    async function observeExclusiveWait(db: typeof fixture.db) {
      await vi.waitFor(
        async () => {
          const [waiting] = await db<{ waiting: boolean }[]>`
            select exists (select 1 from pg_locks l join pg_stat_activity a using (pid)
              where a.datname=current_database() and l.locktype='advisory' and not l.granted) waiting`;
          expect(waiting?.waiting).toBe(true);
        },
        { timeout: 2_000, interval: 10 },
      );
    }

    it('joins the shared first-write fence before offering, then awaits the Guest with no PG locks', async () => {
      const f = await setup();
      const { priorWrite, releaseShared } = await holdSharedFirstWrite(f);
      const offered = deferredPromptFact<void>();
      const admitted = deferredPromptFact<void>();
      const confirm = deferredPromptFact<void>();
      const nativeDelete = vi.fn(async () => {
        offered.resolve();
        await confirm.promise;
        return true;
      });
      const guest = owner(
        f.selector,
        async () => {},
        nativeDelete,
        admitted.resolve,
      );
      const result = readProductionAccountSchedule(
        {
          ...f,
          owner: guest,
          assertCurrent: async (active) => active.throwIfAborted(),
        },
        'schedule/edit',
        { request: { id: f.selector.id, action: 'delete' } },
        signal,
      );
      void offered.promise.catch(() => {});
      void result.catch(offered.reject);
      try {
        await observeExclusiveWait(f.db);
        expect(nativeDelete).not.toHaveBeenCalled();
        releaseShared.resolve();
        await priorWrite;
        await offered.promise;
        await Promise.race([admitted.promise, result]);
        await noGuestWaitLocks(f.db, 'waiting for exact delete');
        expect(f.directory).not.toHaveBeenCalled();
        expect(guest.runSchedule.mock.calls.map(([method]) => method)).toEqual([
          'schedule/edit',
        ]);
        expect(guest.resolveScheduleTarget).toHaveBeenCalledTimes(1);
      } finally {
        releaseShared.resolve();
        confirm.resolve();
        await priorWrite;
        await result.catch(() => {});
      }
      await expect(result).resolves.toMatchObject({
        result: { ok: true, value: { id: f.selector.id, deleted: true } },
      });
      expect(nativeDelete).toHaveBeenCalledOnce();
    });

    it('rechecks a revoked login after the Guest marker and before offering the exact mutation', async () => {
      const f = await setup();
      const waiting = deferredPromptFact<void>();
      const acknowledge = deferredPromptFact<void>();
      const nativeDelete = vi.fn(async () => true);
      const guest = owner(
        f.selector,
        async () => {
          waiting.resolve();
          await acknowledge.promise;
        },
        nativeDelete,
      );
      const result = readProductionAccountSchedule(
        {
          ...f,
          owner: guest,
          assertCurrent: async (active) => active.throwIfAborted(),
        },
        'schedule/edit',
        { request: { id: f.selector.id, action: 'delete' } },
        signal,
      );
      void result.catch(waiting.reject);
      try {
        await waiting.promise;
        await noGuestWaitLocks(f.db, 'waiting for Guest marker');
        await f.db`update allrice_sessions set revoked_at=now() where id=${f.context.sessionId}`;
      } finally {
        acknowledge.resolve();
      }
      await expect(result).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(nativeDelete).not.toHaveBeenCalled();
    });

    it('declines the native write when the login expires during the exclusive fence wait', async () => {
      const f = await setup();
      const { priorWrite, releaseShared } = await holdSharedFirstWrite(f);
      const nativeDelete = vi.fn(async () => true);
      const guest = owner(
        f.selector,
        async () => {
          await f.db`update allrice_sessions set expires_at=clock_timestamp() + interval '300ms'
          where id=${f.context.sessionId}`;
        },
        nativeDelete,
      );
      const result = readProductionAccountSchedule(
        {
          ...f,
          owner: guest,
          assertCurrent: async (active) => active.throwIfAborted(),
        },
        'schedule/edit',
        { request: { id: f.selector.id, action: 'delete' } },
        signal,
      );
      void result.catch(() => {});
      try {
        await observeExclusiveWait(f.db);
        await vi.waitFor(
          async () => {
            const [login] = await f.db<{ expired: boolean }[]>`
              select expires_at <= clock_timestamp() as expired
              from allrice_sessions where id=${f.context.sessionId}`;
            expect(login?.expired).toBe(true);
          },
          { timeout: 500, interval: 10 },
        );
        expect(nativeDelete).not.toHaveBeenCalled();
      } finally {
        releaseShared.resolve();
        await priorWrite;
      }
      await expect(result).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(nativeDelete).not.toHaveBeenCalled();
    });

    it('withholds publication when the employee revision changes while awaiting the native receipt', async () => {
      const f = await setup();
      const offered = deferredPromptFact<void>();
      const admitted = deferredPromptFact<void>();
      const confirm = deferredPromptFact<void>();
      const nativeDelete = vi.fn(async () => {
        offered.resolve();
        await confirm.promise;
        return true;
      });
      const result = readProductionAccountSchedule(
        {
          ...f,
          owner: owner(
            f.selector,
            async () => {},
            nativeDelete,
            admitted.resolve,
          ),
          assertCurrent: async (active) => active.throwIfAborted(),
        },
        'schedule/edit',
        { request: { id: f.selector.id, action: 'delete' } },
        signal,
      );
      void result.catch(offered.reject);
      try {
        await offered.promise;
        await Promise.race([admitted.promise, result]);
        await noGuestWaitLocks(f.db, 'awaiting receipt before revision change');
        const edited = await updateEmployeeInstance(f.context, f.employee.id, {
          workspaceId: f.employee.workspaceId,
          requestId: randomUUID(),
          expectedRevision: f.employee.revision,
          profile: { name: '已更新的定时事务员工' },
        });
        expect(edited.revision).not.toBe(f.employee.revision);
      } finally {
        confirm.resolve();
      }
      await expect(result).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(nativeDelete).toHaveBeenCalledOnce();
    });

    it('offers under the login fence before a waiting revocation can commit', async () => {
      const f = await setup();
      const { priorWrite, releaseShared } = await holdSharedFirstWrite(f);
      const offered = deferredPromptFact<void>();
      const confirm = deferredPromptFact<void>();
      let revoked = false;
      let revoke: Promise<void> | undefined;
      const nativeDelete = vi.fn(async () => {
        expect(revoked).toBe(false);
        offered.resolve();
        await confirm.promise;
        return true;
      });
      const guest = owner(
        f.selector,
        async () => {},
        nativeDelete,
        () => revoke,
      );
      const result = readProductionAccountSchedule(
        {
          ...f,
          owner: guest,
          assertCurrent: async (active) => active.throwIfAborted(),
        },
        'schedule/edit',
        { request: { id: f.selector.id, action: 'delete' } },
        signal,
      );
      void result.catch(offered.reject);
      void offered.promise.catch(() => {});
      try {
        await observeExclusiveWait(f.db);
        revoke = f.db`/* t4 queued login revocation */ update allrice_sessions
          set revoked_at=clock_timestamp() where id=${f.context.sessionId}`.then(
          () => {
            revoked = true;
          },
        );
        void revoke.catch(offered.reject);
        await vi.waitFor(
          async () => {
            const [waiting] = await f.db<{ waiting: boolean }[]>`
            select exists (select 1 from pg_stat_activity where datname=current_database()
              and wait_event_type='Lock' and query like '/* t4 queued login revocation */%') waiting`;
            expect(waiting?.waiting).toBe(true);
          },
          { timeout: 2_000, interval: 10 },
        );
        releaseShared.resolve();
        await offered.promise;
        await revoke;
        await noGuestWaitLocks(
          f.db,
          'awaiting accepted delete after revocation',
        );
      } finally {
        releaseShared.resolve();
        confirm.resolve();
        await priorWrite;
        await revoke;
      }
      await expect(result).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(nativeDelete).toHaveBeenCalledOnce();
    });

    it('denies foreign scope and preserves the denial for a sibling or missing native task', async () => {
      const f = await setup();
      const nativeDelete = vi.fn(async () => false);
      const guest = owner(f.selector, async () => {}, nativeDelete);
      const input = {
        ...f,
        owner: guest,
        assertCurrent: async (active: AbortSignal) => active.throwIfAborted(),
      };
      const invoke = (context: typeof f.context) =>
        readProductionAccountSchedule(
          { ...input, context },
          'schedule/edit',
          { request: { id: f.selector.id, action: 'delete' } },
          signal,
        );
      await expect(
        invoke({ ...f.context, workspaceId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        invoke({ ...f.context, organizationId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(guest.runSchedule).not.toHaveBeenCalled();
      await expect(invoke(f.context)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(guest.runSchedule).toHaveBeenCalledOnce();
      expect(f.directory).not.toHaveBeenCalled();
    });
  },
);
