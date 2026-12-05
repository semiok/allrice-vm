import { randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryAccountHistoryCatalog,
  readDEntryDelegationTeam,
} from '@allrice/database';
import { teamTaskPluginSettingKey } from '@allrice/database/team-task-plugin';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../packages/model-gateway/src/gateway.fixture.ts';
import { createAccountHostCapabilityHandler } from '../src/native-web/account-host/capabilities.js';
import { createAccountHostNative } from '../src/native-web/account-host/native.js';
import { createAccountHostReverseService } from '../src/native-web/account-host/reverse-envelope.js';
import type {
  AccountHostInput,
  Entry,
} from '../src/native-web/account-host/state.js';
import { touchAccountToolGrants } from '../src/native-web/account-host/team-lease.js';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'account read publication under a real Host writer',
  () => {
    let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let useDatabase: MockInstance<typeof database.getDatabase>;
    const selections: { organizationId: string; personId: string }[] = [];

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      isolated = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        ownDatabase: true,
      });
      if (!isolated.databaseUrl) throw Error('Isolated database required');
      vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
      useDatabase = vi
        .spyOn(database, 'getDatabase')
        .mockReturnValue(isolated.db);
      const cutover = createDEntryCutoverGateStore(isolated.db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41' as const,
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await cutover.freeze(plan);
      const receipt = 'b'.repeat(64);
      await cutover.openOnce(plan, receipt, async () => receipt);
    }, 120_000);

    afterAll(async () => {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        if (isolated)
          expect(await isolated.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      }
    }, 30_000);

    async function setup() {
      const { db } = isolated;
      const fixture = await createRunAuthorityFixture(db, { configure: false });
      const {
        org: organizationId,
        workspace: workspaceId,
        user: personId,
      } = fixture;
      selections.push({ organizationId, personId });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections,
        })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      const login = await createSession(personId);
      const context = await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('Missing login');
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Read publication fixture' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employee.id,
          title: 'Original root',
        },
        { executionGeneration: '4.0' },
      );
      const host: DEntryAccountHostKey = {
        personId,
        organizationId,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = randomUUID();
      const target = {
        personId,
        organizationId,
        workspaceId,
        vmId: host.vmId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employees/' + employee.id,
      };
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          employee.revision,
          employee.source.employeeVersionId,
        ),
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      };
      const root = await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${host.vmId},${organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${personId},${organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},clock_timestamp())`;
        await claimDEntryEmployeeSessionRoot(tx, target, {
          ...preset,
          instructions: 'fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...target,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset,
        });
      });
      const epoch = randomUUID();
      await db`insert into allrice_settings(scope_type,scope_id,key,value)
        values('user',${personId},${teamTaskPluginSettingKey(root)},${db.json({
          schemaVersion: 1,
          revision: 1,
          installed: true,
          grants: [{ workspaceId, employeeInstanceId: employee.id, epoch }],
        })})`;
      const hostStore = createDEntryAccountHostStore(db);
      const entry: Entry = {
        host,
        secret: 'a'.repeat(64),
        launch: {} as Entry['launch'],
        web: {} as Entry['web'],
        profiles: new Map(),
        stop: new AbortController(),
        job: { binding: host, jobId, wait: vi.fn(), cancelAndWait: vi.fn() },
      };
      const entries = new Map([[personId, entry]]);
      // The synthetic Guest owns a sealed job. All PG authority checks are
      // production calls, including the reverse handler's locked projection.
      const input = {} as AccountHostInput;
      const native = {
        ...createAccountHostNative(input, entries),
        assertExact: async (_entry: Entry, signal: AbortSignal) =>
          signal.throwIfAborted(),
      };
      const handler = createAccountHostCapabilityHandler(
        input,
        { entries, uploads: new Map() },
        native,
        vi.fn().mockRejectedValue(Error('Unexpected delegation')),
      );
      const service = createAccountHostReverseService(entries, native, handler);
      async function reverse(
        command: 'read-ant-collab-grant' | 'watch-tool-grants',
        signal: AbortSignal,
      ) {
        const request = new IncomingMessage(new Socket());
        request.headers = { 'x-allrice-account-control': entry.secret };
        request.push(
          JSON.stringify({
            command,
            generation: host.generation,
            args: { id: root.nativeSessionId },
          }),
        );
        request.push(null);
        const resolved = await service.resolve(request, host, signal);
        await resolved.assertCurrent(signal);
        const response = new ServerResponse(request);
        const frames: unknown[] = [];
        const streamed = vi
          .spyOn(response, 'write')
          .mockImplementation((chunk) => {
            frames.push(JSON.parse(String(chunk)));
            return true;
          });
        const end = vi.spyOn(response, 'end');
        const run = () => resolved.dispatch(response, signal);
        return { run, response, end, frames, streamed };
      }
      return {
        db,
        context,
        host,
        hostStore,
        entry,
        root,
        epoch,
        fixture,
        reverse,
      };
    }

    type Fixture = Awaited<ReturnType<typeof setup>>;
    type Writer = Parameters<
      Parameters<Fixture['hostStore']['withWriter']>[1]
    >[0];
    async function holdHost(
      f: Fixture,
      beforeCommit?: (writer: Writer) => Promise<void>,
      touch = true,
    ) {
      const ready = deferred<number>();
      const unblock = deferred<void>();
      const writer = f.hostStore
        .withWriter(f.host, async (locked) => {
          const [row] = await locked.tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          ready.resolve(row!.pid);
          await unblock.promise;
          if (touch) locked.touch();
          await beforeCommit?.(locked);
        })
        .catch((error: unknown) => {
          ready.reject(error);
          throw error;
        });
      void writer.catch(() => {});
      const pid = await ready.promise;
      return {
        async waiting() {
          await vi.waitFor(
            async () => {
              const rows = await f.db`select pid from pg_stat_activity
              where query like '%select phase from allrice_d_entry_account_hosts%'
                and ${pid}=any(pg_blocking_pids(pid))`;
              expect(rows).toHaveLength(1);
            },
            { timeout: 1_200, interval: 10 },
          );
        },
        release() {
          unblock.resolve();
          return writer;
        },
      };
    }

    const paths = ['catalog', 'board', 'grant', 'renewal'] as const;
    type Path = (typeof paths)[number];
    async function publication(f: Fixture, path: Path, signal: AbortSignal) {
      const writes: unknown[] = [];
      const record = (value: unknown, assertLive: () => void) => {
        assertLive();
        writes.push(value);
      };
      if (path === 'catalog')
        return {
          writes,
          run: () =>
            publishDEntryAccountHistoryCatalog(
              f.context,
              f.host,
              [f.root],
              signal,
              record,
            ),
        };
      if (path === 'board')
        return {
          writes,
          run: () =>
            readDEntryDelegationTeam(
              f.context,
              f.host,
              f.root.threadId,
              signal,
              {
                write: (board, _roots, assertLive) => record(board, assertLive),
              },
            ),
        };
      const reverse = await f.reverse(
        path === 'grant' ? 'read-ant-collab-grant' : 'watch-tool-grants',
        signal,
      );
      if (path === 'grant')
        return {
          writes,
          async run() {
            await reverse.run();
            const [head] = reverse.end.mock.calls;
            if (head) writes.push(JSON.parse(String(head[0])));
          },
          end: reverse.end,
        };
      const stream = reverse.run();
      void stream.catch(() => {});
      await vi.waitFor(() => expect(reverse.frames).toHaveLength(1));
      return {
        writes: reverse.frames,
        async run() {
          touchAccountToolGrants(f.entry, f.root.nativeSessionId, randomUUID());
          await Promise.race([
            stream,
            vi.waitFor(() => expect(reverse.frames.length).toBeGreaterThan(1), {
              timeout: 2_000,
              interval: 10,
            }),
          ]);
        },
        stream,
      };
    }

    it.each(['release-before-timeout', '55P03', '40001'] as const)(
      'publishes one current result per path after %s',
      async (mode) => {
        const f = await setup();
        const readDb = database.createDedicatedDatabase(
          {
            options: {
              ...f.db.options,
              connection: {
                ...f.db.options.connection,
                // Exercise a real serialization failure on exact-job reads too.
                default_transaction_isolation: 'repeatable read',
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1_500 },
        );
        useDatabase.mockReturnValue(readDb);
        const failures: string[] = [];
        let onConflict: (() => Promise<void>) | undefined;
        const begin = readDb.begin;
        vi.spyOn(readDb, 'begin').mockImplementation(((...args: unknown[]) =>
          (Reflect.apply(begin, readDb, args) as Promise<unknown>).catch(
            async (error: { code?: string }) => {
              if (error.code) failures.push(error.code);
              if (error.code === '55P03') await onConflict?.();
              throw error;
            },
          )) as typeof begin);
        try {
          for (const path of paths) {
            failures.length = 0;
            const active = new AbortController();
            const read = await publication(f, path, active.signal);
            const start = read.writes.length;
            const lock = await holdHost(
              f,
              undefined,
              mode !== 'release-before-timeout',
            );
            const save = read.run();
            void save.catch(() => {});
            if (mode === '55P03')
              onConflict = async () => {
                await lock.release();
              };
            try {
              await lock.waiting();
              if (mode !== '55P03') await lock.release();
              await save;
              expect(read.writes).toHaveLength(start + 1);
              if (path === 'catalog')
                expect(read.writes.at(-1)).toEqual(new Set([f.root.threadId]));
              if (path === 'board')
                expect(read.writes.at(-1)).toMatchObject({
                  lead: { threadId: f.root.threadId },
                  tasks: [],
                });
              if (path === 'grant')
                expect(read.writes.at(-1)).toEqual({ epoch: f.epoch });
              if (path === 'renewal')
                expect(read.writes.at(-1)).toMatchObject({
                  type: 'snapshot',
                  team: f.epoch,
                });
              expect(failures).toEqual(
                mode === 'release-before-timeout' ? [] : [mode],
              );
            } finally {
              onConflict = undefined;
              active.abort();
              await lock.release();
              await Promise.allSettled([save, read.stream]);
            }
          }
        } finally {
          useDatabase.mockReturnValue(isolated.db);
          await readDb.end({ timeout: 2 });
        }
      },
      25_000,
    );

    it.each([
      ['catalog', 'login'],
      ['board', 'membership'],
      ['catalog', 'generation'],
      ['grant', 'job'],
      ['grant', 'membership'],
      ['renewal', 'job'],
      ['renewal', 'membership'],
    ] as const)(
      'publishes no %s bytes when %s changes first',
      async (path, revocation) => {
        const f = await setup();
        const active = new AbortController();
        const read = await publication(f, path, active.signal);
        const start = read.writes.length;
        const lock = await holdHost(f, async ({ tx }) => {
          if (revocation === 'login')
            await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.context.sessionId}`;
          else if (revocation === 'membership')
            await tx`update allrice_memberships set active=false where id=${f.fixture.membership}`;
          else if (revocation === 'generation')
            await tx`update allrice_d_entry_account_hosts set generation=${randomUUID()}
            where person_id=${f.host.personId}`;
          else
            await tx`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
            where person_id=${f.host.personId}`;
        });
        const attempted = read.run();
        void attempted.catch(() => {});
        try {
          await lock.waiting();
          await lock.release();
          await expect(attempted).rejects.toBeInstanceOf(Error);
          expect(read.writes).toHaveLength(start);
          if (path === 'grant') expect(read.end).not.toHaveBeenCalled();
        } finally {
          active.abort();
          await lock.release();
          await Promise.allSettled([attempted, read.stream]);
        }
      },
      15_000,
    );

    it('does not reopen after the caller deadline', async () => {
      const f = await setup();
      const active = new AbortController();
      const read = await publication(f, 'catalog', active.signal);
      const timeout = new DOMException('Caller deadline', 'TimeoutError');
      const lock = await holdHost(f);
      const attempted = read.run();
      void attempted.catch(() => {});
      try {
        await lock.waiting();
        active.abort(timeout);
        await lock.release();
        await expect(attempted).rejects.toBe(timeout);
        expect(read.writes).toEqual([]);
      } finally {
        active.abort(timeout);
        await lock.release();
        await Promise.allSettled([attempted]);
      }
    });

    it('does not replay a catalog callback that has already been invoked', async () => {
      const f = await setup();
      const conflict =
        await f.db`do $$ begin raise serialization_failure; end $$`.catch(
          (error: unknown) => error,
        );
      expect(conflict).toMatchObject({ code: '40001' });
      const deliver = vi.fn(
        (_roots: ReadonlySet<string>, assertLive: () => void) => {
          assertLive();
          throw conflict;
        },
      );
      await expect(
        publishDEntryAccountHistoryCatalog(
          f.context,
          f.host,
          [f.root],
          new AbortController().signal,
          deliver,
        ),
      ).rejects.toBe(conflict);
      expect(deliver).toHaveBeenCalledOnce();
    });
  },
);
