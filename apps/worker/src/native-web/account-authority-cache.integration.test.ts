import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  authenticateSession,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  subscribeDEntryAccountRouteChanges,
  type DEntryAuthorityChange,
} from '@allrice/database';
import { PostgresPersonVmStore } from '@allrice/person-vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { withLegacy3xRolloutPolicy } from '../../../../packages/database/src/d-entry-release-policy.fixture.ts';
import { deferred } from '../d-entry/native-entry.fixture.js';
import {
  createAccountAuthorityCache,
  type AccountRouteScope,
} from './account-authority-cache.js';
import { createAccountHostNative } from './account-host/native.js';
import type { AccountHostInput, Entry } from './account-host/state.js';
import { createStageAAccountRuntime } from './account-runtime.js';
import type { NativeWebOwner } from './owner.js';
import { waitForPromptFact } from './prompt-observation.js';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'Account routing preparation with committed PostgreSQL hints',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let db: ReturnType<typeof database.getDatabase>;
    let checkouts = 0;
    let ordinaryCheckouts: ReturnType<typeof countOrdinaryTransactions>;
    let afterSnapshot: (() => Promise<void>) | undefined;
    const signal = new AbortController().signal;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({
        ownDatabase: true,
        ownSchemaOnly: true,
      });
      vi.stubEnv('DATABASE_URL', fixture.databaseUrl!);
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      const begin = fixture.db.begin.bind(fixture.db);
      const shortRead: NonNullable<typeof db.shortRead> = async (
        active,
        read,
      ) => {
        checkouts += 1;
        active.throwIfAborted();
        const { result } = await begin('read only', async (tx) => ({
          result: await read(tx, active),
        }));
        await afterSnapshot?.();
        active.throwIfAborted();
        return result;
      };
      db = Object.assign(fixture.db, { shortRead });
      vi.spyOn(database, 'getDatabase').mockReturnValue(db);
      const cutover = createDEntryCutoverGateStore(db);
      const record = {
        cutoverId: randomUUID(),
        fence: 'fixture',
        generation: '1',
        plan: 'a'.repeat(64),
      };
      await cutover.freeze(record);
      await cutover.openOnce(record, 'b'.repeat(64), async () =>
        'b'.repeat(64),
      );
      ordinaryCheckouts = countOrdinaryTransactions();
    }, 120_000);

    function countOrdinaryTransactions() {
      return vi.spyOn(db, 'begin');
    }

    afterAll(async () => {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        await fixture?.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }, 30_000);

    async function seed() {
      const f = await createRunAuthorityFixture(db, {
        configure: false,
        executionGeneration: '4.0',
      });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('Fixture login missing');
      const employee = await withLegacy3xRolloutPolicy(db, () =>
        createEmployeeInstance(context, {
          assignmentId: f.assignment,
          workspaceId: f.workspace,
          requestId: randomUUID(),
          profile: { name: 'Routing fixture' },
        }),
      );
      const thread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'Routing fixture',
        },
        { executionGeneration: '4.0' },
      );
      const host = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = randomUUID();
      await db`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},
          ${host.leaseEpoch},'running','warm',true,'{}')`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},
          ${host.leaseEpoch},${host.generation},'running',${jobId},clock_timestamp())`;
      const scope: AccountRouteScope = {
        host,
        jobId,
        loginId: login.id,
        root: {
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: f.user,
          employeeInstanceId: employee.id,
          vmId: host.vmId,
          threadId: thread.id,
          nativeWorkspaceId: 'shared-native-workspace',
          nativeSessionId: 'shared-native-session',
        },
      };
      return { scope, employeeId: f.employee };
    }

    async function observe() {
      const changes: DEntryAuthorityChange[] = [];
      const handle = await subscribeDEntryAccountRouteChanges(
        signal,
        (change) => changes.push(change),
        () => {},
      );
      await handle.throughCommit(signal);
      changes.length = 0;
      return {
        changes,
        committed: () => handle.throughCommit(signal),
        [Symbol.dispose]: handle.close,
      };
    }

    function runtime(scopes: AccountRouteScope[]) {
      const lifetime = new AbortController();
      const store = createDEntryAccountHostStore(db);
      const vmStore = new PostgresPersonVmStore(() =>
        database.createDedicatedDatabase(db),
      );
      const entries = new Map(
        scopes.map(({ host, jobId }) => {
          const entry: Entry = {
            host,
            secret: 'fixture',
            launch: {} as Entry['launch'],
            web: {} as Entry['web'],
            stop: new AbortController(),
            profiles: new Map(),
            job: {
              binding: host,
              jobId,
              wait: vi.fn(),
              cancelAndWait: vi.fn(),
            },
          };
          return [host.personId, entry];
        }),
      );
      const owner = { revoked: lifetime.signal } as NativeWebOwner;
      for (const entry of entries.values()) entry.owner = owner;
      const native = createAccountHostNative(
        { store, vmStore } as unknown as AccountHostInput,
        entries,
      );
      const never = async (): Promise<never> => {
        throw Error('Unexpected native lifecycle operation');
      };
      const runtime = createStageAAccountRuntime({
        native: {
          attestAccountGuest: never,
          launchPreparedAccountGuest: never,
          inspectAccountGuestJob: never,
        },
        disk: { inspect: never, inspectMount: never },
        vmStore,
        accountStore: store,
        requireCutover: true,
        lifetime: lifetime.signal,
        resolveLaunchProfile() {
          throw Error('Unexpected launch');
        },
        memoryGuestPlan: never,
        control: {
          command: never,
          retireAfterPhysicalStop: never,
          async get(host, jobId, active, options) {
            const entry = entries.get(host.personId)!;
            await native.assertExact(entry, active, true, undefined, options);
            return {
              host,
              jobId,
              revoked: owner.revoked,
              sessions: {} as never,
              employeeWorkspace: never,
              editor: never,
              activity: never,
              assertScheduledReady: never,
            };
          },
        },
      });
      return {
        async route(
          scope: AccountRouteScope,
          run?: (active: AbortSignal) => Promise<void>,
          liveCarrier?: true,
        ) {
          await runtime.checkWorkbenchRoute(
            scope,
            scope.host,
            signal,
            async ({ host, jobId }, active) => {
              expect(host).toEqual(scope.host);
              expect(jobId).toBe(scope.jobId);
              await run?.(active);
              if (liveCarrier)
                await native.assertCarrier(
                  entries.get(host.personId)!,
                  owner,
                  active,
                );
            },
          );
        },
        [Symbol.asyncDispose]: runtime.close,
      };
    }

    it('hits at zero checkouts across two tenants and fills only the committed dirty scope', async () => {
      const { scope: one } = await seed();
      const { scope: two } = await seed();
      expect(one.root.nativeSessionId).toBe(two.root.nativeSessionId);
      await using routing = runtime([one, two]);
      using observed = await observe();
      const initial = checkouts;
      const initialOrdinary = ordinaryCheckouts.mock.calls.length;
      await Promise.all([routing.route(one), routing.route(two)]);
      expect(checkouts - initial).toBe(2);
      expect(ordinaryCheckouts.mock.calls.length).toBe(initialOrdinary);

      const finalRead = checkouts;
      const beforeCarrier = ordinaryCheckouts.mock.calls.length;
      await routing.route(one, undefined, true);
      expect(checkouts - finalRead).toBe(1);
      expect(ordinaryCheckouts.mock.calls.length).toBe(beforeCarrier);

      const rollback = Error('rollback fixture');
      await expect(
        db.begin(async (tx) => {
          await tx`update person_virtual_machines set admission_state='{"revoked":"test"}'
          where person_id=${one.host.personId}`;
          throw rollback;
        }),
      ).rejects.toThrow(rollback.message);
      await db`update person_virtual_machines set
        last_activity_at=clock_timestamp(), admission_revision=admission_revision+1,
        admission_state=jsonb_set(admission_state,'{gateway}','{"revision":"2"}')
        where person_id=${one.host.personId}`;
      await observed.committed();
      expect(observed.changes).toEqual([]);
      const warmReads = checkouts;
      const warmTransactions = ordinaryCheckouts.mock.calls.length;
      await Promise.all([routing.route(one), routing.route(two)]);
      expect(checkouts).toBe(warmReads);
      expect(ordinaryCheckouts.mock.calls.length).toBe(warmTransactions);

      await db`update person_virtual_machines set admission_state=
        jsonb_set(admission_state,'{sourceId}',to_jsonb(${randomUUID()}::text))
        where person_id=${one.host.personId}`;
      await observed.committed();
      expect(observed.changes).toEqual([
        expect.objectContaining({
          table: 'person_virtual_machines',
          personId: one.host.personId,
          organizationId: one.host.organizationId,
        }),
      ]);
      const dirty = checkouts;
      const beforeDirty = ordinaryCheckouts.mock.calls.length;
      await Promise.all([
        routing.route(two),
        ...Array.from({ length: 4 }, () => routing.route(one)),
      ]);
      expect(checkouts - dirty).toBe(1);
      expect(ordinaryCheckouts.mock.calls.length).toBe(beforeDirty);
    });

    it('emits both sides of a Host or A2 scope replacement and extends existing settings and chat hints', async () => {
      const { scope, employeeId } = await seed();
      const toPerson = randomUUID();
      const toOrg = randomUUID();
      using observed = await observe();
      await db.begin(async (tx) => {
        await tx`update allrice_d_entry_account_hosts set person_id=${toPerson},
          organization_id=${toOrg},generation=${randomUUID()} where person_id=${scope.host.personId}`;
        await tx`insert into allrice_d_entry_a2_revocation_freezes
          (organization_id,workspace_id,scope_kind,subject_id,cutoff,retry_until)
          values (${scope.root.organizationId},${scope.root.workspaceId},'assignment',
            ${employeeId},1,clock_timestamp())`;
        await tx`update allrice_d_entry_a2_revocation_freezes set
          organization_id=${toOrg},workspace_id=null,scope_kind='member',
          subject_id=${toPerson},cutoff=2 where subject_id=${employeeId}`;
        await tx`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${toPerson}`;
        await tx`insert into allrice_settings(scope_type,key,value)
          values ('system','unrelated_fixture','{}')`;
        await tx`update allrice_settings set value=jsonb_set(value,'{fence}','"new-fixture-fence"')
          where scope_type='system' and key='d_entry_account_cutover'`;
        await tx`update allrice_chat_sessions set visibility='workspace'
          where id=${scope.root.threadId!}`;
      });
      await observed.committed();
      expect(observed.changes).toHaveLength(6);
      expect(observed.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'allrice_d_entry_account_hosts',
            personId: scope.host.personId,
            organizationId: scope.host.organizationId,
          }),
          expect.objectContaining({
            table: 'allrice_d_entry_account_hosts',
            personId: toPerson,
            organizationId: toOrg,
          }),
          expect.objectContaining({
            table: 'allrice_d_entry_a2_revocation_freezes',
            scopeKind: 'assignment',
            subjectId: employeeId,
            workspaceId: scope.root.workspaceId,
          }),
          expect.objectContaining({
            table: 'allrice_d_entry_a2_revocation_freezes',
            scopeKind: 'member',
            subjectId: toPerson,
            workspaceId: null,
          }),
          expect.objectContaining({ table: 'allrice_settings' }),
          expect.objectContaining({
            table: 'allrice_chat_sessions',
            id: scope.root.threadId,
          }),
        ]),
      );
      expect(
        observed.changes.every(
          (change) => !('jobId' in change) && !('value' in change),
        ),
      ).toBe(true);
    });

    it('expires the login during a route and refuses a subsequent warm read without session DML', async () => {
      const { scope } = await seed();
      await using routing = runtime([scope]);
      await db`update allrice_sessions set expires_at=clock_timestamp()+interval '600 milliseconds'
        where id=${scope.loginId}`;
      using observed = await observe();
      const usingRoute = routing.route(scope, (active) =>
        waitForPromptFact(new Promise<void>(() => {}), active),
      );
      await expect(usingRoute).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      await vi.waitFor(async () => {
        const [login] = await db`select expires_at<=clock_timestamp() as expired
          from allrice_sessions where id=${scope.loginId}`;
        expect(login?.expired).toBe(true);
      });
      await expect(routing.route(scope)).rejects.toMatchObject({
        code: 'authentication_required',
      });
      expect(observed.changes).toEqual([]);
    });

    it('rechecks the live Host on carrier release even before a committed hint is observed', async () => {
      const { scope } = await seed();
      await using routing = runtime([scope]);
      using observed = await observe();
      await routing.route(scope);
      // Suppress only this fixture's Host notification to hold the cache at
      // its pre-commit view while the real primary row changes.
      await db`alter table allrice_d_entry_account_hosts disable trigger allrice_d_entry_host_route_changed`;
      try {
        await db`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
          where person_id=${scope.host.personId}`;
        await observed.committed();
        expect(observed.changes).toEqual([]);
        const called = vi.fn(async () => {});
        const before = checkouts;
        await expect(routing.route(scope, called, true)).rejects.toMatchObject({
          code: 'RUNTIME_NOT_READY',
        });
        expect(called).toHaveBeenCalledOnce();
        expect(checkouts - before).toBe(1);
      } finally {
        await db`alter table allrice_d_entry_account_hosts enable trigger allrice_d_entry_host_route_changed`;
      }
    });

    it('rejects login expiry while a busy snapshot falls back to the live carrier', async () => {
      const { scope } = await seed();
      await using routing = runtime([scope]);
      await db`update person_virtual_machines set lease_owner=${randomUUID()},
        lease_expires_at=clock_timestamp()+interval '10 seconds' where person_id=${scope.host.personId}`;
      await db`update allrice_sessions set expires_at=clock_timestamp()+interval '600 milliseconds'
        where id=${scope.loginId}`;
      const snapshot = deferred<void>();
      const release = deferred<void>();
      afterSnapshot = async () => {
        afterSnapshot = undefined;
        snapshot.resolve();
        await release.promise;
      };
      const verifying = vi.fn(async () => {});
      const result = expect(
        routing.route(scope, verifying, true),
      ).rejects.toMatchObject({
        code: 'authentication_required',
      });
      try {
        await snapshot.promise;
        // Restore the VM fixture without a second notification between the
        // declined snapshot and its fallback. No session write follows setup.
        await delay(650);
        await db.begin(async (tx) => {
          await tx`alter table person_virtual_machines disable trigger allrice_d_entry_vm_route_changed`;
          await tx`update person_virtual_machines set lease_owner=null,lease_expires_at=null
            where person_id=${scope.host.personId}`;
          await tx`alter table person_virtual_machines enable trigger allrice_d_entry_vm_route_changed`;
        });
      } finally {
        release.resolve();
        afterSnapshot = undefined;
      }
      await result;
      expect(verifying).toHaveBeenCalledOnce();
    });

    it('runs the final login and exact carrier proof on the dedicated connection', async () => {
      const { scope } = await seed();
      await using routing = runtime([scope]);
      const dedicated = vi.spyOn(PostgresPersonVmStore, 'readDedicatedSql');
      const sharedBefore = checkouts;
      let dedicatedBeforeCarrier = 0;
      try {
        await PostgresPersonVmStore.withDedicatedReads(() =>
          routing.route(
            scope,
            async () => {
              dedicatedBeforeCarrier = dedicated.mock.calls.length;
            },
            true,
          ),
        );
        expect(dedicated).toHaveBeenCalledTimes(dedicatedBeforeCarrier + 1);
        expect(checkouts).toBe(sharedBefore);
      } finally {
        dedicated.mockRestore();
      }
    });

    it('discards an overtaken fill and joins exactly one replacement fill', async () => {
      const { scope, employeeId } = await seed();
      await using routing = runtime([scope]);
      using observed = await observe();
      const snapshot = deferred<void>();
      const release = deferred<void>();
      afterSnapshot = async () => {
        afterSnapshot = undefined;
        snapshot.resolve();
        await release.promise;
      };
      const initial = checkouts;
      const calls = Promise.allSettled(
        Array.from({ length: 4 }, () => routing.route(scope)),
      );
      try {
        await snapshot.promise;
        await db`insert into allrice_d_entry_a2_revocation_freezes
          (organization_id,workspace_id,scope_kind,subject_id,cutoff,retry_until)
          values (${scope.root.organizationId},${scope.root.workspaceId},'assignment',
            ${employeeId},1,clock_timestamp())`;
        await observed.committed();
      } finally {
        release.resolve();
        afterSnapshot = undefined;
      }
      expect((await calls).map(({ status }) => status)).toEqual(
        Array(4).fill('fulfilled'),
      );
      expect(checkouts - initial).toBe(2);
    });

    it('aborts bound work after LRU eviction and refills on a new PG listener', async () => {
      const { scope: one } = await seed();
      const { scope: two } = await seed();
      const stop = new AbortController();
      await using cache = {
        ...createAccountAuthorityCache(
          stop.signal,
          subscribeDEntryAccountRouteChanges,
          1,
        ),
        [Symbol.asyncDispose]() {
          stop.abort();
          return this.close();
        },
      };
      const read = vi.fn(async () => ({
        employeeId: null,
        loginDeadline: performance.now() + 5_000,
      }));
      const entered = deferred<AbortSignal>();
      const work = cache.withRoute(one, signal, read, async (active) => {
        entered.resolve(active);
        await waitForPromptFact(new Promise<void>(() => {}), active);
      });
      const outcome = expect(work).rejects.toBeInstanceOf(Error);
      const bound = await entered.promise;
      await cache.withRoute(two, signal, read, async () => true);
      expect(bound.aborted).toBe(false);
      const [listener] = await db<
        { pid: number }[]
      >`select pid from pg_stat_activity
        where datname=current_database() and application_name='allrice-d-entry-authority'`;
      expect(listener).toBeDefined();
      const [terminated] = await db<{ stopped: boolean }[]>`
        select pg_terminate_backend(${listener!.pid}) stopped`;
      expect(terminated?.stopped).toBe(true);
      await outcome;
      expect(bound.aborted).toBe(true);
      await expect(
        cache.withRoute(two, signal, read, async () => true),
      ).resolves.toBe(true);
      expect(read).toHaveBeenCalledTimes(3);
      const [reconnected] = await db<
        { pid: number }[]
      >`select pid from pg_stat_activity
        where datname=current_database() and application_name='allrice-d-entry-authority'`;
      expect(reconnected?.pid).not.toBe(listener!.pid);
    });
  },
);
