import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createRuntimeFixtureDatabase } from '../../database/src/runtime.fixture.ts';
import { createDedicatedDatabase } from '../../database/src/core/client.ts';
import { createDEntryAccountHostStore } from '../../database/src/d-entry-account-host.ts';
import {
  createDEntryAuthorityFeed,
  watchPersonVmEntryAdmission,
} from '../../database/src/d-entry-authority.ts';
import { createPostgresPersonVmScheduledWakeStore } from '../../database/src/capabilities/person-vm-scheduled-wake.ts';
import {
  PersonVmError,
  PersonVmUpgradeBlocked,
  type PersonVmBinding,
} from './contract.ts';
import { PersonVmService } from './person-vm.ts';
import { createPostgresShortReadPool } from './postgres-short-read.ts';
import { PostgresPersonVmStore, type PersonVmSqlFactory } from './store.ts';
import { PERSON_VM_IDLE_MS } from './contract.ts';
import type { PersonVmAdmissionBindingPort } from './index.ts';
import {
  NativeWebGuestLaunchUnacknowledged,
  NATIVE_ROSTER_PREPARATION_OPERATION,
  type PersonVmAdmissionPermit,
} from './admission-boundary.ts';
import {
  advanceIdleCandidate,
  type PersonVmAdmissionHost,
} from './admission-host.ts';
import {
  PostgresPersonVmAdmissionStore,
  type AdmissionState,
} from './admission-store.ts';
import type {
  PersonVmAdmissionLease,
  PersonVmIdleCoverage,
} from './admission-contract.ts';
import { context, harness, running } from './test-support.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'shared PG admission through actual PersonVmService composition; synthetic native, no VM/model',
  () => {
    let schema: string;
    const prefix = 'vma-' + randomUUID(); // Keep exact PG application_name under 63 bytes, including role/counter.
    const clients = new Set<postgres.Sql>();
    const handles: [PersonVmAdmissionHost, PersonVmAdmissionPermit][] = [];
    const releases = new Set<() => void>();
    const work = new Set<Promise<unknown>>();
    let caller = new AbortController();
    const signal = () => caller.signal;
    function own<T>(promise: Promise<T>) {
      work.add(promise);
      void promise.finally(() => work.delete(promise)).catch(() => {});
      return promise;
    }
    let admin: postgres.Sql, db: postgres.Sql;
    let database: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    function latch() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      releases.add(resolve);
      return { promise, resolve };
    }
    function factory(
      role: string,
      afterCommit?: (name: string) => Promise<void>,
      afterClose?: (name: string) => void,
      unlistenFailure?: Error,
      listenerEndFailure?: Error,
    ) {
      const names: string[] = [];
      const events: string[] = [];
      const open: PersonVmSqlFactory = () => {
        const name = prefix + '-' + role + '-' + names.length;
        names.push(name);
        const sql = postgres(process.env.ALLRICE_TEST_DATABASE_URL!, {
          max: 1,
          onnotice: () => {},
          onclose: () => {
            events.push(name + ':close');
            afterClose?.(name);
          },
          debug: (_id, query) => {
            events.push(
              name + ':' + query.trim().split(/\s/)[0]!.toLowerCase(),
            );
          },
          connection: { search_path: schema, application_name: name },
        });
        const end = sql.end.bind(sql);
        let endReported = false;
        sql.end = async (options) => {
          events.push(name + ':end');
          await end(options);
          if (
            listenerEndFailure &&
            !endReported &&
            events.includes(name + ':listen')
          ) {
            endReported = true;
            throw listenerEndFailure;
          }
        };
        if (afterCommit) {
          const unsafe = sql.unsafe.bind(sql);
          sql.unsafe = ((text, ...args) => {
            const query = unsafe(text, ...args);
            return text === 'commit'
              ? query.then(async (rows) => {
                  await afterCommit(name);
                  return rows;
                })
              : query;
          }) as typeof sql.unsafe;
        }
        if (unlistenFailure) {
          const listen = sql.listen.bind(sql);
          sql.listen = ((...args: Parameters<typeof sql.listen>) =>
            listen(...args).then((metadata) => ({
              ...metadata,
              unlisten: async () => {
                await metadata.unlisten();
                throw unlistenFailure;
              },
            }))) as typeof sql.listen;
        }
        clients.add(sql);
        return sql;
      };
      return { open, names, events };
    }
    beforeAll(async () => {
      // Wake revocation is installed on the real tenant tables by 0258.
      database = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      db = database.db;
      const [current] = await db<
        { schema: string }[]
      >`select current_schema() as schema`;
      schema = current!.schema;
      admin = postgres(process.env.ALLRICE_TEST_DATABASE_URL!, {
        max: 2,
        onnotice: () => {},
      });
    });
    beforeEach(() => {
      caller = new AbortController();
    });
    afterEach(async () => {
      caller.abort(new Error('test owner finally cancel/join'));
      for (const release of releases) release();
      releases.clear();
      await Promise.allSettled(
        handles.splice(0).map(([host, permit]) => host.finish(permit)),
      );
      await Promise.allSettled([...work]);
      await Promise.all([...clients].map((sql) => sql.end({ timeout: 0 })));
      clients.clear();
      await db.unsafe(
        'drop trigger if exists fixture_block_delete on person_vm_admission_permits',
      );
      await db.unsafe('drop function if exists fixture_block_delete()');
      await db.unsafe(
        'truncate person_vm_admission_permits,person_vm_audit,person_virtual_machines,person_vm_scheduled_wakes',
      );
    });
    afterAll(async () => {
      try {
        await database?.close();
      } finally {
        await admin?.end({ timeout: 2 });
      }
    });
    async function setup(
      sharedFactory?: PersonVmSqlFactory,
      idleMs?: number,
      watchEntry?: Parameters<
        PersonVmService['createAdmissionHost']
      >[0]['watchEntry'],
    ) {
      const physical = factory('physicalA'),
        remote = factory('physicalB');
      const open = sharedFactory ?? physical.open;
      const store = new PostgresPersonVmStore(open);
      const h = harness(store),
        { rc, binding } = await running(h);
      let mono = 0;
      const host = h.service.createAdmissionHost({
        openSql: open,
        watchEntry,
        idleMs,
        monotonic: () => mono,
      });
      const peerStore = new PostgresPersonVmStore(remote.open);
      const peerService = new PersonVmService({
        ...h.options,
        store: peerStore,
      });
      const peer = peerService.createAdmissionHost({
        openSql: remote.open,
        idleMs,
        monotonic: () => mono,
      });
      return {
        ...h,
        host,
        peer,
        peerStore,
        peerService,
        rc,
        binding,
        physical,
        advanceMono: (ms: number, advanceUtc = true) => {
          mono += ms;
          if (advanceUtc) h.advance(ms);
        },
      };
    }
    it('keeps gateway admission open while an entry permit protects roster preparation', async () => {
      const f = await setup();
      const store = new PostgresPersonVmStore(f.physical.open);
      const check = async (active: AbortSignal) => active.throwIfAborted();
      let ran = false;
      await f.host.withActivityRosterEntry(
        f.binding,
        check,
        async (active) => {
          ran = true;
          expect((await store.read(f.binding.personId))?.leaseOwner).toBeNull();
          const accepted = await f.host.admit(
            f.rc,
            f.binding,
            {
              participant: 'gateway',
              operationId: randomUUID(),
            },
            active,
          );
          expect(accepted.disposition).toBe('queued');
          await f.host.activate(
            accepted,
            async (active) => active.throwIfAborted(),
            active,
          );
          await expect(
            store.withLease(
              f.binding.personId,
              { now: f.now, ttlMs: 90_000 },
              (lease) => lease.assertAdmissionOpen(true),
            ),
          ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
          expect((await store.read(f.binding.personId))?.leaseOwner).toBeNull();
          const later = await f.host.admit(
            f.rc,
            f.binding,
            { participant: 'gateway', operationId: randomUUID() },
            active,
          );
          expect(later.disposition).toBe('queued');
          await f.host.finish(later);
          await f.host.finish(accepted);
        },
        signal(),
      );
      expect(ran).toBe(true);
      await store.withLease(
        f.binding.personId,
        { now: f.now, ttlMs: 90_000 },
        async (lease) => {
          await lease.assertAdmissionOpen(true);
          const prepare = vi.fn(async () => {});
          await expect(
            f.host.withActivityRosterEntry(f.binding, check, prepare, signal()),
          ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
          expect(prepare).not.toHaveBeenCalled();
        },
      );
    });
    it('does not publish a lease on a snapshot that predates a concurrent roster permit', async () => {
      const f = await setup();
      const store = new PostgresPersonVmStore(f.physical.open);
      const leaseWork = vi.fn(async () => {});
      const { binding } = f;
      const previousConnections = f.physical.names.length;
      let acquiring: Promise<unknown> | undefined;
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set admission_revision=admission_revision+1
          where person_id=${binding.personId}`;
        await tx`insert into person_vm_admission_permits(
          permit_id, person_id, vm_id, organization_id, instance_id, lease_epoch,
          participant, operation_id, owner_ref, disposition
        ) values (${randomUUID()}, ${binding.personId}, ${binding.vmId},
          ${binding.organizationId}, ${binding.instanceId}, ${binding.leaseEpoch},
          'entry', ${NATIVE_ROSTER_PREPARATION_OPERATION}, ${randomUUID()}, 'active')`;
        acquiring = own(
          store.withLease(
            binding.personId,
            { now: f.now, ttlMs: 90_000 },
            leaseWork,
          ),
        );
        await expect
          .poll(async () => {
            const name = f.physical.names[previousConnections];
            if (!name) return null;
            const [row] =
              await admin`select wait_event_type from pg_stat_activity
            where application_name=${name}`;
            return row?.wait_event_type;
          })
          .toBe('Lock');
      });
      await expect(acquiring).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(leaseWork).not.toHaveBeenCalled();
      expect((await store.read(binding.personId))?.leaseOwner).toBeNull();
    });

    it('never starts roster preparation while only the gateway is frozen', async () => {
      const f = await setup();
      const lease = await f.host.issue(f.rc, f.binding, signal());
      await f.host.participant('gateway').freeze(lease, signal());
      const prepare = vi.fn(async () => {});
      await expect(
        f.host.withActivityRosterEntry(
          f.binding,
          async () => {},
          prepare,
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(prepare).not.toHaveBeenCalled();
    });

    it('rejects idle roster preparation when fresh activity lands before activation', async () => {
      const f = await setup();
      const idleBefore = f.now().getTime() - 1_000;
      const stale = new Date(idleBefore - 1_000);
      await db`update person_virtual_machines set last_activity_at=${stale}
        where person_id=${f.binding.personId}`;
      let checks = 0;
      const prepare = vi.fn(async () => {});
      await expect(
        f.host.withActivityRosterEntry(
          f.binding,
          async () => {
            if (++checks === 2)
              await db`update person_virtual_machines set last_activity_at=${f.now()}
                where person_id=${f.binding.personId}`;
          },
          prepare,
          signal(),
          idleBefore,
        ),
      ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
      expect(checks).toBe(2);
      expect(prepare).not.toHaveBeenCalled();
    });

    it('does not activate preparation after a new Gateway request queues', async () => {
      const f = await setup();
      const prepare = vi.fn(async () => {});
      let checks = 0;
      let competing: PersonVmAdmissionPermit | undefined;
      try {
        await expect(
          f.host.withActivityRosterEntry(
            f.binding,
            async (active) => {
              if (++checks === 2)
                competing = await f.host.admit(
                  f.rc,
                  f.binding,
                  { participant: 'gateway', operationId: randomUUID() },
                  active,
                );
            },
            prepare,
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
        expect(competing?.disposition).toBe('queued');
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        if (competing) await f.host.finish(competing);
      }
    });

    it.each(['shutdown', 'foreground', 'upgrade', 'stop'] as const)(
      'recovers an unacknowledged probe with original ownership and native stop proof for %s',
      async (route) => {
        const f = await setup();
        const store = new PostgresPersonVmStore(f.physical.open);
        await expect(
          f.host.withActivityRosterEntry(
            f.binding,
            async () => {},
            async () => {
              throw new NativeWebGuestLaunchUnacknowledged(
                f.binding,
                new PersonVmError('CLEANUP_INCOMPLETE'),
              );
            },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        await f.service.recoverStoppedEntryWork(f.binding, signal());
        await expect(
          store.withLease(
            f.binding.personId,
            { now: f.now, ttlMs: 90_000 },
            (lease) => lease.assertAdmissionOpen(true),
          ),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });

        f.states.set(f.binding.vmId, 'stopped');
        await f.peerService.recoverStoppedEntryWork(f.binding, signal());
        await expect(
          db`select permit_id from person_vm_admission_permits
          where person_id=${f.binding.personId} and participant='entry'`,
        ).resolves.toHaveLength(1);
        if (route === 'shutdown') {
          f.native.stop = vi
            .fn(f.native.stop)
            .mockRejectedValueOnce(
              Error('fixture native join remains unconfirmed'),
            );
          await expect(
            f.service.recoverStoppedEntryWork(f.binding, signal()),
          ).rejects.toThrow('fixture native join remains unconfirmed');
          expect(await counts(f.binding.personId)).toEqual([
            { count: 1, disposition: 'active' },
          ]);
        }
        if (route === 'foreground') {
          await expect(
            f.service.reconcileStoppedEntryForPrewarm(
              f.rc,
              f.binding,
              signal(),
            ),
          ).resolves.toBe(true);
        } else if (route === 'upgrade') {
          f.disk.verifyAttachedMount = async ({ vmId }) =>
            f.mounts.has(vmId) ? '/synthetic/' + vmId : null;
          f.native.readAttachedStatus = (binding, _mount, active) =>
            f.native.status(binding, active);
          const prepare = vi.fn(async () => {
            throw new Error('already stopped');
          });
          const detach = f.disk.detach;
          f.disk.detach = vi
            .fn(detach)
            .mockImplementationOnce(async (...args) => {
              await detach(...args);
              throw Error('fixture detach committed without acknowledgement');
            });
          const reopen = f.service.fenceWorkerStartup();
          const drain = () =>
            f.service.stopRunningForUpgrade(
              f.binding,
              randomUUID(),
              signal(),
              async () => {},
              prepare,
              prepare,
            );
          try {
            await expect(drain()).rejects.toMatchObject({
              code: 'CLEANUP_INCOMPLETE',
            });
            expect(await store.read(f.binding.personId)).toMatchObject({
              phase: 'failed',
              egressReceipt: expect.any(Object),
              diskRetained: true,
            });
            expect(f.mounts.has(f.binding.vmId)).toBe(false);
            await drain();
            expect(await store.read(f.binding.personId)).toMatchObject({
              phase: 'stopped',
              egressReceipt: null,
              diskRetained: true,
            });
          } finally {
            reopen();
          }
          expect(prepare).not.toHaveBeenCalled();
        } else if (route === 'stop') {
          await expect(f.service.stop(f.rc, signal())).resolves.toMatchObject({
            phase: 'stopped',
            diskRetained: true,
          });
        } else {
          await expect(
            f.service.recoverStoppedEntryWork(f.binding, signal()),
          ).resolves.toBe(true);
        }
        await expect(
          db`select permit_id from person_vm_admission_permits
          where person_id=${f.binding.personId} and participant='entry'`,
        ).resolves.toHaveLength(0);
      },
    );

    it.each(['drain', 'drain after lease loss', 'prewarm after lease loss'])(
      'recovers an ordinary entry after exact native stop: %s',
      async (route) => {
        const f = await setup();
        const item = await permit(f, 'entry');
        await expect(
          f.host.activate(
            item,
            async () => {
              throw new NativeWebGuestLaunchUnacknowledged(
                f.binding,
                new PersonVmError('CLEANUP_INCOMPLETE'),
              );
            },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        await expect(f.host.finish(item)).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        f.states.set(f.binding.vmId, 'stopped');
        f.disk.verifyAttachedMount = async ({ vmId }) =>
          f.mounts.has(vmId) ? '/synthetic/' + vmId : null;
        f.native.readAttachedStatus = (binding, _mount, active) =>
          f.native.status(binding, active);
        const foreground = route === 'prewarm after lease loss';
        const restore = foreground ? undefined : f.service.fenceWorkerStartup();
        try {
          const recover = () =>
            foreground
              ? f.service.reconcileStoppedEntryForPrewarm(
                  f.rc,
                  f.binding,
                  signal(),
                )
              : f.service.stopRunningForUpgrade(
                  f.binding,
                  randomUUID(),
                  signal(),
                  async (active) => active.throwIfAborted(),
                  async () => {
                    throw Error(
                      'ordinary stopped recovery must not reopen the guest',
                    );
                  },
                );
          if (route !== 'drain') {
            const stop = f.native.stop;
            f.native.stop = vi
              .fn(stop)
              .mockImplementationOnce(async (...args) => {
                await stop(...args);
                const backends = await admin`select a.pid, a.application_name
              from pg_stat_activity a join pg_locks l on l.pid=a.pid
              where a.application_name like ${prefix + '-physicalA-%'}
                and l.locktype='advisory' and l.granted`;
                expect(backends).toHaveLength(1);
                const backend = backends[0]!;
                await admin`select pg_terminate_backend(${backend.pid})`;
                await expect
                  .poll(() => f.physical.events)
                  .toContain(backend.application_name + ':close');
              });
            await expect(recover()).rejects.toBeDefined();
            expect(await counts(f.binding.personId)).toEqual([
              { count: 1, disposition: 'active' },
            ]);
            expect(
              (await f.store.read(f.binding.personId))?.leaseOwner,
            ).toEqual(expect.any(String));
          }
          await recover();
          expect(await counts(f.binding.personId)).toEqual([]);
          expect((await f.store.read(f.binding.personId))?.phase).toBe(
            'stopped',
          );
        } finally {
          restore?.();
        }
      },
    );

    it.each([false, true])(
      'PG releases a stalled admission writer before its callback resumes (bounded=%s)',
      async (bounded) => {
        const f = await setup();
        const writer = factory('stalled');
        const waiter = factory('waiter');
        const held = latch();
        const paused = latch();
        const resume = latch();
        await f.host.participant('entry').observe(f.binding, signal());
        const personId = f.binding.personId;
        const [before] = await db`select admission_revision, admission_state
          from person_virtual_machines where person_id=${personId}`;
        let pid!: number;
        let pause = false;
        let finished = false;
        const blocked = own(
          new PostgresPersonVmAdmissionStore(writer.open)
            .transaction(
              personId,
              signal(),
              async (tx) => {
                const [backend] = await tx.sql<
                  { pid: number }[]
                >`select pg_backend_pid() as pid`;
                pid = backend!.pid;
                held.resolve();
                // Arm the idle gap only after PG reports the real waiter.
                while (!pause) await tx.sql`select pg_sleep(0.05)`;
                paused.resolve();
                await resume.promise;
                tx.touch('entry', true);
              },
              false,
              bounded,
            )
            .catch((error: unknown) => error)
            .finally(() => {
              finished = true;
            }),
        );
        try {
          await Promise.race([
            held.promise,
            blocked.then((error) => {
              throw error;
            }),
          ]);
          let acquired = false;
          const waiting = own(
            new PostgresPersonVmAdmissionStore(waiter.open).transaction(
              personId,
              signal(),
              async (tx) => {
                tx.touch('gateway', true);
                acquired = true;
                return tx.row.admission_revision;
              },
            ),
          );
          await vi.waitFor(
            async () => {
              const [row] =
                await admin`select ${pid}::int=any(pg_blocking_pids(pid)) as blocked, query
              from pg_stat_activity where application_name=${waiter.names[0]!}`;
              expect(row?.blocked).toBe(true);
              expect(row?.query).toMatch(
                /select .* from person_virtual_machines .* for update/i,
              );
              expect(acquired).toBe(false);
            },
            { timeout: 1500, interval: 10 },
          );
          pause = true;
          await Promise.race([
            paused.promise,
            blocked.then((error) => {
              throw error;
            }),
          ]);
          const waitingSince = performance.now();
          await vi.waitFor(() => expect(acquired).toBe(true), {
            timeout: 3000,
          });
          expect(await waiting).toBe(before!.admission_revision);
          expect(finished).toBe(false);
          expect(
            await admin`select pid from pg_stat_activity where pid=${pid}`,
          ).toEqual([]);
          console.info('[vm-admission-lock] waiter completed', {
            bounded,
            ms: Math.round(performance.now() - waitingSince),
          });
        } finally {
          pause = true;
          resume.resolve();
          await blocked;
        }
        expect(await blocked).toMatchObject({
          code: expect.stringMatching(/^(25P03|CONNECTION_CLOSED)$/),
        });
        const name = writer.names[0]!;
        expect(
          writer.events.slice(writer.events.indexOf(name + ':close')),
        ).toEqual([name + ':close', name + ':end']);
        const [after] = await db`select admission_revision, admission_state
          from person_virtual_machines where person_id=${personId}`;
        expect(BigInt(after!.admission_revision)).toBe(
          BigInt(before!.admission_revision) + 1n,
        );
        expect(after!.admission_state.entry).toEqual(
          before!.admission_state.entry,
        );
        expect(BigInt(after!.admission_state.gateway.idleRevision)).toBe(
          BigInt(before!.admission_state.gateway.idleRevision) + 1n,
        );
      },
    );

    it('PG ends an admission transaction during an active statement', async () => {
      const f = await setup();
      const writer = factory('lifetime');
      const store = new PostgresPersonVmAdmissionStore(writer.open);
      const personId = f.binding.personId;
      const outcome = own(
        store
          .transaction(personId, signal(), async (tx) => {
            await tx.sql`update person_virtual_machines
          set admission_revision=admission_revision+100 where person_id=${personId}`;
            // Isolate the total transaction timer from the statement timer.
            await tx.sql`set local statement_timeout=0`;
            await tx.sql`select pg_sleep(7)`;
          })
          .catch((error: unknown) => error),
      );
      const name = writer.names[0]!;
      await vi.waitFor(
        async () => {
          const [backend] = await admin`select state, wait_event
          from pg_stat_activity where application_name=${name}`;
          expect(backend).toEqual({ state: 'active', wait_event: 'PgSleep' });
        },
        { timeout: 2000 },
      );
      expect(await outcome).toMatchObject({
        code: expect.stringMatching(/^(25P04|CONNECTION_CLOSED)$/),
      });
      expect(writer.events).not.toContain(name + ':commit');
      expect(writer.events).not.toContain(name + ':rollback');
      expect(
        await admin`select pid from pg_stat_activity where application_name=${name}`,
      ).toEqual([]);
      const [row] =
        await db`select admission_revision from person_virtual_machines where person_id=${personId}`;
      expect(BigInt(row!.admission_revision)).toBe(0n);
    }, 15000);

    it('PG closes an aborted admission transaction even if the caller delays rollback', async () => {
      const f = await setup();
      const writer = factory('aborted');
      const failed = latch();
      const resume = latch();
      const store = new PostgresPersonVmAdmissionStore(() => {
        const client = writer.open();
        client.options.connection.transaction_timeout = '900ms';
        return client;
      });
      const blocked = own(
        store
          .transaction(f.binding.personId, signal(), async (tx) => {
            const [setting] = await tx.sql`select
              current_setting('idle_in_transaction_session_timeout') as idle`;
            expect(setting?.idle).toBe('899ms');
            await expect(tx.sql`select 1/0`).rejects.toMatchObject({
              code: '22012',
            });
            failed.resolve();
            await resume.promise;
          })
          .catch((error: unknown) => error),
      );
      try {
        await Promise.race([
          failed.promise,
          blocked.then((error) => {
            throw error;
          }),
        ]);
        const name = writer.names[0]!;
        const activity = () =>
          admin`select state from pg_stat_activity where application_name=${name}`;
        expect(await activity()).toEqual([
          { state: 'idle in transaction (aborted)' },
        ]);
        await vi.waitFor(
          async () => {
            expect(await activity()).toEqual([]);
          },
          { timeout: 3000 },
        );
      } finally {
        resume.resolve();
        await blocked;
      }
      expect(await blocked).toMatchObject({
        code: expect.stringMatching(/^(25P03|CONNECTION_CLOSED)$/),
      });
    });

    it('does not return the admission result if COMMIT reports ROLLBACK', async () => {
      const f = await setup();
      await f.host.participant('entry').observe(f.binding, signal());
      const writer = factory('rolledback');
      const store = new PostgresPersonVmAdmissionStore(writer.open);
      await expect(
        store.transaction(f.binding.personId, signal(), async (tx) => {
          await expect(tx.sql`select 1/0`).rejects.toMatchObject({
            code: '22012',
          });
          return 'uncommitted result';
        }),
      ).rejects.toThrow('VM_ADMISSION_COMMIT_NOT_CONFIRMED');
    });

    it('bounds only the dedicated admission connection and preserves tighter factory limits', async () => {
      const f = await setup();
      const parent = factory('budget').open();
      Object.assign(parent.options.connection, {
        transaction_timeout: '4s',
        idle_in_transaction_session_timeout: '600ms',
        lock_timeout: '500ms',
        statement_timeout: '1.5s',
      });
      const before = { ...parent.options.connection };
      const limits = (source: postgres.Sql, bounded: boolean) =>
        new PostgresPersonVmAdmissionStore(() =>
          createDedicatedDatabase(source),
        ).transaction(
          f.binding.personId,
          signal(),
          async (tx) => {
            const [settings] = await tx.sql`select
              current_setting('transaction_timeout') as lifetime,
              current_setting('idle_in_transaction_session_timeout') as idle,
              current_setting('lock_timeout') as lock_wait,
              current_setting('statement_timeout') as statement`;
            return settings;
          },
          false,
          bounded,
        );
      const parentLimits = {
        lifetime: '4s',
        idle: '600ms',
        lock_wait: '500ms',
        statement: '1500ms',
      };
      expect(await limits(parent, true)).toEqual({
        ...parentLimits,
        lock_wait: '250ms',
      });
      expect(await limits(parent, false)).toEqual(parentLimits);
      expect(parent.options.connection).toEqual(before);
      expect(
        await parent`select current_setting('lock_timeout') as lock_wait`,
      ).toEqual([{ lock_wait: parentLimits.lock_wait }]);
      const defaults = factory('default-budget').open();
      expect(await limits(defaults, true)).toEqual({
        lifetime: '5s',
        idle: '1s',
        lock_wait: '250ms',
        statement: '2s',
      });
      expect(await limits(defaults, false)).toEqual({
        lifetime: '5s',
        idle: '1s',
        lock_wait: '2s',
        statement: '3s',
      });
    });

    it.each(['current', 'revoked'] as const)(
      'joins a busy VM row checkout before retrying with %s authority',
      async (authority) => {
        const f = await setup();
        const writer = factory('vm-lock-retry');
        const store = new PostgresPersonVmAdmissionStore(() => {
          const client = writer.open();
          client.options.connection.lock_timeout = 75;
          return client;
        });
        const acquired = latch();
        const release = latch();
        const held = own(
          db.begin(async (tx) => {
            await tx`select 1 from person_virtual_machines
              where person_id=${f.binding.personId} for update`;
            acquired.resolve();
            await release.promise;
          }),
        );
        const callback = vi.fn(async () => 'registered');
        const reauthorize = vi.fn(async () => {
          const first = writer.names.at(0);
          expect(writer.names).toHaveLength(1);
          expect(writer.events).toContain(first + ':rollback');
          expect(writer.events).toContain(first + ':end');
          expect(callback).not.toHaveBeenCalled();
          if (authority === 'revoked')
            throw new PersonVmError('AUTHORIZATION_DENIED');
          release.resolve();
          await held;
        });
        try {
          await Promise.race([acquired.promise, held]);
          const result = store.transaction(
            f.binding.personId,
            signal(),
            callback,
            false,
            false,
            reauthorize,
          );
          if (authority === 'revoked') {
            await expect(result).rejects.toMatchObject({
              code: 'AUTHORIZATION_DENIED',
            });
            expect(writer.names).toHaveLength(1);
            expect(callback).not.toHaveBeenCalled();
          } else {
            await expect(result).resolves.toBe('registered');
            expect(writer.names).toHaveLength(2);
            expect(callback).toHaveBeenCalledOnce();
          }
          expect(reauthorize).toHaveBeenCalledOnce();
        } finally {
          release.resolve();
          await held;
        }
      },
    );

    it('keeps a lock error from inside admission work as the terminal error', async () => {
      const f = await setup();
      const writer = factory('vm-lock-after-work');
      const store = new PostgresPersonVmAdmissionStore(writer.open);
      const failure = Object.assign(new Error('fixture busy row'), {
        code: '55P03',
      });
      const callback = vi.fn(async () => {
        throw failure;
      });
      const reauthorize = vi.fn(async () => {});
      await expect(
        store.transaction(
          f.binding.personId,
          signal(),
          callback,
          false,
          false,
          reauthorize,
        ),
      ).rejects.toBe(failure);
      expect(writer.names).toHaveLength(1);
      expect(reauthorize).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledOnce();
    });

    it('bounds roster SQL lock waits and recovers only the joined permit', async () => {
      const f = await setup();
      const check = async (active: AbortSignal) => active.throwIfAborted();
      const prepare = vi.fn(async () => {});
      const lock = (tx: postgres.TransactionSql) =>
        tx`select 1 from person_virtual_machines
          where person_id=${f.binding.personId} for update`;
      await db.begin(async (tx) => {
        await lock(tx);
        await expect(
          f.host.withActivityRosterEntry(f.binding, check, prepare, signal()),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      });
      expect(prepare).not.toHaveBeenCalled();

      const held = latch();
      const unlock = latch();
      let transaction: Promise<unknown> | undefined;
      try {
        await expect(
          f.host.withActivityRosterEntry(
            f.binding,
            check,
            async () => {
              transaction = own(
                db.begin(async (tx) => {
                  await lock(tx);
                  held.resolve();
                  await unlock.promise;
                }),
              );
              await held.promise;
            },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      } finally {
        unlock.resolve();
        await transaction;
      }
      await expect(
        db`select disposition from person_vm_admission_permits
          where person_id=${f.binding.personId} and participant='entry'`,
      ).resolves.toEqual([{ disposition: 'active' }]);
      await f.host.recoverJoinedPermits(f.binding.personId, signal());
      await expect(
        db`select disposition from person_vm_admission_permits
          where person_id=${f.binding.personId} and participant='entry'`,
      ).resolves.toHaveLength(0);
    });

    it.each([
      'stopped',
      'running',
      'absent',
      'unfenced',
      'wrong epoch',
      'local activity',
      'gateway',
      'mixed gateway',
      'roster',
      'join fails',
      'caller leaves before stop',
      'detach acknowledgement lost',
      'final save rolls back',
      'worker exited after detach',
      'wrong detach token',
    ] as const)(
      'upgrade reconciles only fenced, stopped and exact predecessor entry rows: %s',
      async (mode) => {
        const h = await setup();
        const store = new PostgresPersonVmStore(h.physical.open);
        let fenced = false;
        let stopCalls = 0;
        let detachFailed = false;
        let interruptedRemount = false;
        const joining = latch();
        const joined = latch();
        const disconnect = new AbortController();
        const gone = Error('fixture upgrade caller disconnected');
        const vm = new PersonVmService({
          ...h.options,
          store,
          disk: {
            ...h.options.disk,
            async verifyAttachedMount({ vmId }) {
              return h.mounts.has(vmId) ? '/synthetic/' + vmId : null;
            },
            async detach(...args) {
              await h.options.disk.detach(...args);
              if (mode === 'detach acknowledgement lost' && !detachFailed) {
                detachFailed = true;
                throw new Error('lost detach acknowledgement');
              }
            },
          },
          native: {
            ...h.native,
            async readAttachedStatus(binding, _mount, active, options) {
              expect(fenced).toBe(true);
              expect(binding).toEqual(h.binding);
              if (interruptedRemount)
                expect(options?.restoreSocketAlias).toBe(true);
              return h.native.status(binding, active);
            },
            async stop(...args) {
              if (mode === 'caller leaves before stop') {
                disconnect.abort(gone);
                await args[2]?.beforeDispatch?.();
              }
              stopCalls++;
              expect(fenced).toBe(true);
              if (mode === 'join fails')
                throw new Error('unjoined native exit');
              if (mode === 'stopped') {
                joining.resolve();
                await joined.promise;
              }
              await h.native.stop(...args);
            },
          },
          ownsEgressReceipt: () => false,
          async withPreviousGatewayFenced(binding, _ports, active, stop) {
            expect(binding).toEqual(h.binding);
            active.throwIfAborted();
            if (mode === 'unfenced') throw new PersonVmError('LEASE_CONFLICT');
            fenced = true;
            try {
              return await stop();
            } finally {
              fenced = false;
            }
          },
        });
        const next = vm.createAdmissionHost({ openSql: h.physical.open });
        const { personId, vmId, organizationId, instanceId, leaseEpoch } =
          h.binding;
        if (mode === 'local activity') {
          const item = await next.admit(
            h.rc,
            h.binding,
            {
              participant: 'entry',
              operationId: randomUUID(),
            },
            signal(),
          );
          handles.push([next, item]);
          await expect(
            next.activate(
              item,
              async () => {
                throw new Error('current owner cannot confirm its join');
              },
              signal(),
            ),
          ).rejects.toThrow('cannot confirm its join');
          await expect(next.finish(item)).rejects.toMatchObject({
            code: 'CLEANUP_INCOMPLETE',
          });
        } else if (
          mode !== 'worker exited after detach' &&
          mode !== 'wrong detach token'
        ) {
          // The predecessor format has no process witness. Only the exact
          // stopped instance plus the independent old Worker fence can qualify it.
          const participants =
            mode === 'mixed gateway'
              ? ['entry', 'gateway']
              : [mode === 'gateway' ? 'gateway' : 'entry'];
          for (const participant of participants)
            await db`insert into person_vm_admission_permits
              (permit_id,person_id,vm_id,organization_id,instance_id,lease_epoch,
              participant,operation_id,owner_ref,disposition)
              values (${randomUUID()},${personId},${vmId},${organizationId},${instanceId},
                ${mode === 'wrong epoch' ? leaseEpoch - 1 : leaseEpoch},
                ${participant},${mode === 'roster' ? NATIVE_ROSTER_PREPARATION_OPERATION : randomUUID()},${randomUUID()},'active')`;
        }
        const originals = await counts(personId);
        const nextState =
          mode === 'running' || mode === 'absent' ? mode : 'stopped';
        h.states.set(vmId, nextState);
        if (
          mode === 'worker exited after detach' ||
          mode === 'wrong detach token'
        ) {
          const departedLease = randomUUID();
          await db.begin(async (sql) => {
            await sql`update person_virtual_machines
              set lease_owner=${departedLease},lease_expires_at=now()+interval '5 minutes'
              where person_id=${personId}`;
            await sql`insert into person_vm_audit
              (request_id,person_id,vm_id,organization_id,lease_epoch,action,result)
              values
              (${randomUUID()},${personId},${vmId},${organizationId},${leaseEpoch},'stop.upgrade-dispatch','succeeded'),
              (${mode === 'wrong detach token' ? randomUUID() : departedLease},${personId},${vmId},${organizationId},${leaseEpoch},'stop.upgrade-detach','succeeded')`;
          });
          h.mounts.delete(vmId);
        }
        if (mode === 'final save rolls back') {
          await db.unsafe(`create function reject_upgrade_save() returns trigger language plpgsql
            as $$ begin if new.phase='stopped' then raise exception 'fixture stop DB write'; end if; return new; end $$`);
          await db.unsafe(`create trigger reject_upgrade_save before update on person_virtual_machines
            for each row execute function reject_upgrade_save()`);
        }
        const restore = vm.fenceWorkerStartup();
        try {
          const drain = () =>
            vm.stopRunningForUpgrade(
              h.binding,
              randomUUID(),
              AbortSignal.any([signal(), disconnect.signal]),
              async (active) => active.throwIfAborted(),
              async () => {
                throw new Error('must not adopt the old running Host');
              },
            );
          if (mode === 'join fails' || mode === 'caller leaves before stop') {
            if (mode === 'caller leaves before stop') {
              await expect(drain()).rejects.toBe(gone);
              expect(stopCalls).toBe(0);
            } else {
              await expect(drain()).rejects.toThrow('unjoined native exit');
              expect(stopCalls).toBe(1);
            }
            expect(await counts(personId)).toEqual(originals);
            expect(h.mounts.has(vmId)).toBe(true);
            return;
          }
          if (mode === 'detach acknowledgement lost') {
            await expect(drain()).rejects.toMatchObject({
              code: 'CLEANUP_INCOMPLETE',
            });
            expect(await counts(personId)).toEqual([]);
            expect(h.mounts.has(vmId)).toBe(false);
            expect(await store.read(personId)).toMatchObject({
              phase: 'failed',
              egressReceipt: expect.any(Object),
            });
            await drain();
          } else if (mode === 'final save rolls back') {
            try {
              await expect(drain()).rejects.toThrow('fixture stop DB write');
              expect(await counts(personId)).toEqual([]);
              expect(h.mounts.has(vmId)).toBe(false);
              expect(await store.read(personId)).toMatchObject({
                phase: 'running',
                egressReceipt: expect.any(Object),
              });
            } finally {
              await db.unsafe(
                'drop trigger reject_upgrade_save on person_virtual_machines',
              );
            }
            // A prior recovery can attach the original disk and then lose
            // its request before the native socket alias is restored.
            h.mounts.add(vmId);
            interruptedRemount = true;
            await drain();
          } else if (mode === 'wrong detach token') {
            await expect(drain()).rejects.toMatchObject({
              code: 'LEASE_CONFLICT',
            });
            expect(stopCalls).toBe(0);
            expect(h.mounts.has(vmId)).toBe(false);
            return;
          } else if (
            mode === 'absent' ||
            mode === 'roster' ||
            mode === 'worker exited after detach'
          ) {
            await drain();
            expect(stopCalls).toBe(1);
          } else if (mode === 'stopped') {
            const stopping = drain();
            try {
              await Promise.race([joining.promise, stopping]);
              expect(await counts(personId)).toEqual(originals);
              expect(h.mounts.has(vmId)).toBe(true);
            } finally {
              joined.resolve();
              await stopping;
            }
          } else {
            await expect(drain()).rejects.toMatchObject({
              code: mode === 'unfenced' ? 'LEASE_CONFLICT' : 'VM_ACTIVE',
            });
            expect(await counts(personId)).toEqual(originals);
            expect(h.mounts.has(vmId)).toBe(true);
            expect(h.states.get(vmId)).toBe(nextState);
            expect(stopCalls).toBe(0);
            return;
          }
          expect(await counts(personId)).toEqual([]);
          expect(await store.read(personId)).toMatchObject({
            phase: 'stopped',
            diskRetained: true,
            leaseEpoch,
          });
          expect(h.mounts.has(vmId)).toBe(false);
          expect(h.disks.has(vmId)).toBe(true);
        } finally {
          restore();
        }
      },
    );

    it.each([
      ['prior idle', undefined, undefined, 2],
      [
        'prior control lost',
        'ACTIVITY_UNKNOWN',
        'PREDECESSOR_CONTROL_UNCONFIRMED',
        0,
      ],
      [
        'prior census changed',
        'ACTIVITY_UNKNOWN',
        'PREDECESSOR_ACTIVITY_UNCONFIRMED',
        2,
      ],
      ['prior pending delivery', 'ACTIVITY_UNKNOWN', 'PENDING_DELIVERY', 1],
      ['current active', 'VM_ACTIVE', 'CURRENT_ACTIVE', 1],
    ] as const)(
      'drains an exact VM only with current activity and dispatch proof: %s',
      async (mode, code, phase, expectedSamples) => {
        const h = await setup();
        const store = new PostgresPersonVmStore(h.physical.open);
        const current = mode === 'current active';
        let fenced = false;
        let samples = 0;
        const stopped = vi.fn(h.native.stopIdle);
        const dispatch = vi.fn(async (active, stop) => {
          expect(fenced).toBe(!current);
          expect(samples).toBe(2);
          await stop(active);
        });
        const vm = new PersonVmService({
          ...h.options,
          store,
          ownsEgressReceipt: () => current,
          disk: {
            ...h.options.disk,
            async verifyAttachedMount({ vmId }) {
              return h.mounts.has(vmId) ? '/synthetic/' + vmId : null;
            },
          },
          native: {
            ...h.native,
            stopIdle: stopped,
            async readAttachedStatus(binding, _mount, active, options) {
              expect(fenced).toBe(true);
              expect(options?.requireUnambiguousName).toBe(true);
              return mode === 'prior control lost'
                ? 'unknown'
                : h.native.status(binding, active);
            },
          },
          async withPreviousGatewayFenced(binding, _ports, active, work) {
            active.throwIfAborted();
            expect(binding).toEqual(h.binding);
            fenced = true;
            try {
              return await work();
            } finally {
              fenced = false;
            }
          },
          upgradeActivity: {
            async observeJoinedPredecessor(scope, mount, owner) {
              expect(fenced).toBe(true);
              expect(scope.binding).toEqual(h.binding);
              expect(mount).toBe('/synthetic/' + h.binding.vmId);
              expect(typeof owner).toBe('string');
              await scope.assertCurrent();
              samples++;
              if (mode === 'prior pending delivery')
                throw new PersonVmUpgradeBlocked(
                  'ACTIVITY_UNKNOWN',
                  'PENDING_DELIVERY',
                );
              return {
                sourceId: 'previous-generation',
                revision:
                  mode === 'prior census changed' ? String(samples) : '1',
              };
            },
            async observe(binding) {
              expect(fenced).toBe(!current);
              samples++;
              const at = h.now().toISOString();
              return {
                activity: {
                  binding,
                  observedAt: at,
                  state: 'known',
                  activeTurns: current ? 1 : 0,
                  activeJobs: 0,
                  activeSubtasks: 0,
                  pendingApprovals: 0,
                },
                activeScheduleDeliveries:
                  mode === 'prior pending delivery' ? 1 : 0,
                scheduleFingerprints: [],
                coverage: {
                  state: 'sampled',
                  cursor: {
                    sourceId: 'previous-generation',
                    revision:
                      mode === 'prior census changed' ? String(samples) : '1',
                  },
                  from: at,
                  through: at,
                  idleSince: at,
                },
              };
            },
            assertSampleCurrent(binding, cursor) {
              expect(binding).toEqual(h.binding);
              expect(cursor).toEqual({
                sourceId: 'previous-generation',
                revision: '1',
              });
            },
          },
        });
        vm.createAdmissionHost({ openSql: h.physical.open });
        const reopen = vm.fenceWorkerStartup();
        try {
          const drain = vm.stopRunningForUpgrade(
            h.binding,
            randomUUID(),
            signal(),
            async (active) => active.throwIfAborted(),
            async () => ({
              nextWakeAt: null,
              scheduleFingerprints: [],
              dispatch,
            }),
          );
          if (code) {
            await expect(drain).rejects.toMatchObject({ code, phase });
            expect(dispatch).not.toHaveBeenCalled();
            expect(
              (await store.read(h.binding.personId))?.egressReceipt,
            ).toBeTruthy();
            expect(h.states.get(h.binding.vmId)).toBe('running');
            expect(h.mounts.has(h.binding.vmId)).toBe(true);
          } else {
            await drain;
            expect(dispatch).toHaveBeenCalledOnce();
            expect(h.states.get(h.binding.vmId)).toBe('stopped');
            expect((await store.read(h.binding.personId))?.phase).toBe(
              'stopped',
            );
            expect(h.mounts.has(h.binding.vmId)).toBe(false);
          }
          expect(samples).toBe(expectedSamples);
        } finally {
          reopen();
        }
      },
    );

    it.each(['prewarm', 'upgrade'] as const)(
      'releases a foreground entry stop whose terminal write committed before PG loss: %s',
      async (route) => {
        const f = await setup();
        let interrupted = false;
        const item = await permit(f, 'entry');
        await expect(
          f.host.activate(
            item,
            async () => {
              throw new NativeWebGuestLaunchUnacknowledged(
                f.binding,
                new PersonVmError('CLEANUP_INCOMPLETE'),
              );
            },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        await expect(f.host.finish(item)).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        f.states.set(f.binding.vmId, 'stopped');
        const withLease = f.store.withLease.bind(f.store);
        vi.spyOn(f.store, 'withLease').mockImplementationOnce(
          (personId, options, work) =>
            withLease(personId, options, async (lease) => {
              const save = lease.save.bind(lease);
              lease.save = async (row, details) => {
                await save(row, details);
                if (row.phase !== 'stopped') return;
                const backends = await admin`select a.pid, a.application_name
                  from pg_stat_activity a join pg_locks l on l.pid=a.pid
                  where a.application_name like ${prefix + '-physicalA-%'}
                    and l.locktype='advisory' and l.granted`;
                expect(backends).toHaveLength(1);
                const backend = backends[0]!;
                await admin`select pg_terminate_backend(${backend.pid})`;
                await expect
                  .poll(() => f.physical.events)
                  .toContain(backend.application_name + ':close');
                interrupted = true;
              };
              return work(lease);
            }),
        );
        const reconcile = (retained: boolean) =>
          f.service.reconcileStoppedEntryForPrewarm(
            f.rc,
            f.binding,
            signal(),
            retained,
          );
        await expect(reconcile(false)).rejects.toBeDefined();
        expect(interrupted).toBe(true);
        expect(await counts(f.binding.personId)).toEqual([]);
        expect(await f.store.read(f.binding.personId)).toMatchObject({
          phase: 'stopped',
          leaseOwner: expect.any(String),
        });
        const effects = f.log.length;
        if (route === 'prewarm')
          await expect(reconcile(true)).resolves.toBe(true);
        else {
          const restore = f.service.fenceWorkerStartup();
          try {
            await f.service.stopRunningForUpgrade(
              f.binding,
              randomUUID(),
              signal(),
              async (active) => active.throwIfAborted(),
              async () => {
                throw Error('must not reopen a terminal native binding');
              },
            );
          } finally {
            restore();
          }
        }
        expect(await f.store.read(f.binding.personId)).toMatchObject({
          phase: 'stopped',
          leaseOwner: null,
        });
        expect(f.log.slice(effects)).not.toContain('native:stop');
        expect(f.log.slice(effects)).not.toContain('disk:detach');
      },
    );

    it.each(['original', 'rewritten', 'lost release reply'] as const)(
      'releases a lost terminal upgrade acknowledgement only on the original published row: %s',
      async (mode) => {
        const rewritten = mode === 'rewritten';
        const h = await setup();
        const store = new PostgresPersonVmStore(h.physical.open);
        const observeOwnedStop = vi.fn();
        const vm = new PersonVmService({
          ...h.options,
          store,
          observeOwnedStop,
        });
        const { personId, vmId, organizationId, leaseEpoch } = h.binding;
        const owner = randomUUID();
        await db.begin(async (sql) => {
          await sql`update person_virtual_machines
            set phase='stopped',egress_receipt=null,lease_owner=${owner},
              lease_expires_at=now()+interval '5 minutes'
            where person_id=${personId}`;
          await sql`insert into person_vm_audit
            (request_id,person_id,vm_id,organization_id,lease_epoch,action,result)
            values (${randomUUID()},${personId},${vmId},${organizationId},${leaseEpoch},
              'stop.upgrade','succeeded')`;
        });
        if (rewritten)
          await db`update person_virtual_machines set updated_at=clock_timestamp()
            where person_id=${personId}`;
        h.mounts.delete(vmId);
        h.states.set(vmId, 'stopped');
        const effects = h.log.length;
        const restore = vm.fenceWorkerStartup();
        if (mode === 'lost release reply') {
          const release = store.releaseJoinedMaintenanceStopLease.bind(store);
          vi.spyOn(
            store,
            'releaseJoinedMaintenanceStopLease',
          ).mockImplementationOnce(async (...args) => {
            expect(await release(...args)).toBe(true);
            throw Error('fixture lost terminal lease release acknowledgement');
          });
        }
        try {
          const result = vm.stopRunningForUpgrade(
            h.binding,
            randomUUID(),
            signal(),
            async (active) => active.throwIfAborted(),
            async () => {
              throw Error('must not reopen a terminal native binding');
            },
          );
          if (rewritten)
            await expect(result).rejects.toMatchObject({
              code: 'LEASE_CONFLICT',
            });
          else await result;
          expect(await store.read(personId)).toMatchObject({
            phase: 'stopped',
            leaseOwner: rewritten ? owner : null,
          });
          expect(h.log).toHaveLength(effects);
          if (rewritten) expect(observeOwnedStop).not.toHaveBeenCalled();
          else
            expect(observeOwnedStop).toHaveBeenCalledExactlyOnceWith(h.binding);
        } finally {
          restore();
        }
      },
    );

    it('restarts an orphan only for the current foreground open and keeps the original disk', async () => {
      const h = await setup();
      const store = new PostgresPersonVmStore(h.physical.open);
      const seen: string[] = [];
      let currentEpoch = 0;
      let previousStillListening = true;
      let reconciled = false;
      let joinParallel = false;
      const entered = latch();
      const release = latch();
      const checkedLaterLogin = latch();
      const later = context(h.binding.organizationId, h.binding.personId);
      const vm = new PersonVmService({
        ...h.options,
        store,
        disk: {
          ...h.options.disk,
          async verifyAttachedMount({ vmId }) {
            return h.mounts.has(vmId) ? '/synthetic/' + vmId : null;
          },
        },
        native: {
          ...h.native,
          async readAttachedStatus(binding, mount, signal) {
            expect(mount).toBe('/synthetic/' + binding.vmId);
            return h.native.status(binding, signal);
          },
        },
        authority: {
          async authorize(request, action, signal) {
            const identity = await h.options.authority.authorize(
              request,
              action,
              signal,
            );
            if (request.sessionId === later.sessionId)
              checkedLaterLogin.resolve();
            return identity;
          },
        },
        ownsEgressReceipt: ({ binding }) => binding.leaseEpoch === currentEpoch,
        observeOwnedStart(binding) {
          currentEpoch = binding.leaseEpoch;
          seen.push('start');
        },
        async withPreviousGatewayFenced(binding, ports, _signal, stop) {
          expect(binding).toEqual(h.binding);
          expect(ports).toEqual([38990]);
          const row = await h.peerStore.read(binding.personId);
          expect(row?.leaseOwner).toBeTruthy();
          expect(row?.phase).toBe('running');
          if (previousStillListening) throw new PersonVmError('LEASE_CONFLICT');
          seen.push('fence');
          if (joinParallel) {
            entered.resolve();
            await release.promise;
          }
          const result = await stop();
          reconciled = true;
          expect(h.states.get(binding.vmId)).toBe('stopped');
          expect(h.mounts.has(binding.vmId)).toBe(false);
          const stopped = await h.peerStore.read(binding.personId);
          expect(stopped).toMatchObject({
            phase: 'stopped',
            diskRetained: true,
            leaseEpoch: 1,
          });
          seen.push('release');
          return result;
        },
      });
      vm.createAdmissionHost({ openSql: h.physical.open });
      const requestId = randomUUID();
      const events = h.log.length;
      const observed: [string, PersonVmBinding][] = [];
      const warm = (
        rc: typeof h.rc,
        trigger: 'page' | 'input' | 'open' = 'open',
      ) =>
        vm.prewarm(
          rc,
          {
            trigger,
            target: {
              vmId: h.binding.vmId,
              instanceId: null,
              leaseEpoch: 2,
              observeVmStart(binding) {
                observed.push([rc.sessionId, binding]);
              },
              assertAuthority: async () => {},
              dispatchUpgradeStop: (_binding, active, stop) => {
                active.throwIfAborted();
                return stop();
              },
            },
          },
          signal(),
        );
      for (const trigger of ['page', 'input'] as const)
        await expect(warm(h.rc, trigger)).rejects.toMatchObject({
          code: 'UPGRADE_OPEN_REQUIRED',
        });
      await expect(warm(h.rc)).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      expect(h.log.slice(events)).not.toContain('native:stop');
      expect(await store.read(h.binding.personId)).toMatchObject({
        phase: 'running',
        leaseEpoch: h.binding.leaseEpoch,
        leaseOwner: null,
      });
      previousStillListening = false;
      h.states.set(h.binding.vmId, 'unknown');
      await expect(warm(h.rc)).rejects.toMatchObject({
        code: 'ACTIVITY_UNKNOWN',
      });
      expect(h.log.slice(events)).not.toContain('native:stop');
      expect(h.log.slice(events)).not.toContain('native:prepare');
      expect(h.log.slice(events)).not.toContain('disk:attach');
      expect(reconciled).toBe(false);
      expect(await store.read(h.binding.personId)).toMatchObject({
        phase: 'running',
        leaseOwner: null,
      });
      h.states.set(h.binding.vmId, 'running');
      joinParallel = true;
      const first = own(warm({ ...h.rc, requestId }));
      let second: typeof first;
      try {
        await Promise.race([entered.promise, first]);
        second = own(warm(later));
        await Promise.race([checkedLaterLogin.promise, second]);
      } finally {
        release.resolve();
      }
      const expected = {
        phase: 'running',
        ready: true,
        vmId: h.binding.vmId,
      };
      await expect(first).resolves.toMatchObject(expected);
      await expect(second).resolves.toMatchObject(expected);
      const binding = await vm.resolve(h.rc, signal());
      expect(binding.leaseEpoch).toBe(2);
      expect(observed).toEqual([
        [h.rc.sessionId, binding],
        [later.sessionId, binding],
      ]);
      expect(seen).toEqual(['fence', 'fence', 'release', 'start']);
      expect(h.log.slice(events)).toContain('native:stop');
      expect(h.log.slice(events)).toContain('native:start');
      expect(h.log.slice(events)).not.toContain('native:create');
      const audit = await db`select phase, lease_epoch, disk_retained
        from person_virtual_machines where person_id=${h.binding.personId}`;
      expect(audit).toEqual([
        { phase: 'running', lease_epoch: '2', disk_retained: true },
      ]);
      const stops =
        await db`select result from person_vm_audit where request_id=${requestId}
        and action='stop.upgrade' order by id`;
      expect(stops).toEqual([{ result: 'started' }, { result: 'succeeded' }]);
    });

    it.each(['foreground', 'release', 'foreground detach'] as const)(
      'recovers a previous-worker stop after its terminal readback fails: %s',
      async (entry) => {
        const h = await setup();
        const store = new PostgresPersonVmStore(h.physical.open);
        let ownEpoch = 0;
        let fenced = false;
        let rejectRead = false;
        let detached = false;
        const joins: boolean[] = [];
        const vm = new PersonVmService({
          ...h.options,
          store,
          disk: {
            ...h.options.disk,
            async verifyAttachedMount({ vmId }) {
              return h.mounts.has(vmId) ? '/synthetic/' + vmId : null;
            },
            async detach(...args) {
              await h.options.disk.detach(...args);
              if (entry === 'foreground detach' && !detached) {
                detached = true;
                throw Error('fixture lost foreground detach reply');
              }
            },
          },
          native: {
            ...h.native,
            async readAttachedStatus(binding, _mount, active) {
              expect(fenced).toBe(true);
              expect(binding).toEqual(h.binding);
              expect(
                (await store.read(binding.personId))?.leaseOwner,
              ).toBeTruthy();
              return h.native.status(binding, active);
            },
            async stopIdle(...args) {
              expect(fenced).toBe(true);
              if (rejectRead) throw new PersonVmError('PROVIDER_FAILED');
              await h.native.stopIdle!(...args);
              if (entry !== 'foreground detach')
                throw new Error('synthetic failure after joined native stop');
            },
            async stop(binding, active, options) {
              joins.push(options?.requireStopped === true);
              expect(fenced).toBe(true);
              await h.native.stop(binding, active);
            },
          },
          ownsEgressReceipt: ({ binding }) => binding.leaseEpoch === ownEpoch,
          observeOwnedStart(binding) {
            ownEpoch = binding.leaseEpoch;
          },
          async withPreviousGatewayFenced(binding, ports, _signal, action) {
            expect(binding).toEqual(h.binding);
            expect(ports).toEqual([38990]);
            fenced = true;
            try {
              return await action();
            } finally {
              fenced = false;
            }
          },
        });
        vm.createAdmissionHost({ openSql: h.physical.open });
        const authorize = async (active: AbortSignal) =>
          active.throwIfAborted();
        const open = (trigger: 'page' | 'open') =>
          vm.prewarm(
            h.rc,
            {
              trigger,
              target: {
                vmId: h.binding.vmId,
                instanceId: null,
                leaseEpoch: 2,
                assertAuthority: authorize,
                dispatchUpgradeStop: (_binding, active, stop) => {
                  active.throwIfAborted();
                  return stop();
                },
              },
            },
            signal(),
          );
        await expect(open('open')).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        expect(h.states.get(h.binding.vmId)).toBe('stopped');
        expect(await store.read(h.binding.personId)).toMatchObject({
          phase: 'failed',
          leaseEpoch: 1,
          egressReceipt: expect.anything(),
        });
        await expect(open('page')).rejects.toMatchObject({
          code: 'UPGRADE_OPEN_REQUIRED',
        });
        if (entry === 'foreground detach') {
          expect(h.mounts.has(h.binding.vmId)).toBe(false);
          await expect(open('open')).resolves.toMatchObject({
            phase: 'running',
            vmId: h.binding.vmId,
          });
          await expect(store.read(h.binding.personId)).resolves.toMatchObject({
            leaseEpoch: h.binding.leaseEpoch + 1,
          });
          return;
        }
        h.states.set(h.binding.vmId, 'running');
        rejectRead = true;
        await expect(open('open')).rejects.toMatchObject({
          code: 'PROVIDER_FAILED',
        });
        rejectRead = false;
        h.states.set(h.binding.vmId, 'stopped');
        if (entry === 'foreground') {
          await expect(open('open')).resolves.toMatchObject({
            phase: 'running',
            vmId: h.binding.vmId,
          });
        } else {
          const reopen = vm.fenceWorkerStartup();
          try {
            const noWakePreparation = async () => {
              throw Error(
                'old Worker stop must be proven without adopting its runtime',
              );
            };
            h.states.set(h.binding.vmId, 'running');
            await expect(
              vm.stopRunningForUpgrade(
                h.binding,
                randomUUID(),
                signal(),
                authorize,
                noWakePreparation,
              ),
            ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
            expect(joins).toEqual([]);
            h.states.set(h.binding.vmId, 'stopped');
            await vm.stopRunningForUpgrade(
              h.binding,
              randomUUID(),
              signal(),
              authorize,
              noWakePreparation,
            );
          } finally {
            reopen();
          }
        }
        expect(joins).toEqual([true]);
        expect(await store.read(h.binding.personId)).toMatchObject({
          diskRetained: true,
          phase: entry === 'foreground' ? 'running' : 'stopped',
          leaseEpoch: entry === 'foreground' ? 2 : 1,
        });
      },
    );

    it('retries upgrade drain from the joined stop receipt and preserves the exact wake plan', async () => {
      const h = await setup();
      const store = new PostgresPersonVmStore(h.physical.open);
      const cursor = { sourceId: 'upgrade-activity', revision: 'quiescent' };
      let rejectDetach = true;
      let nativeSchedule = 'later-native-read';
      const disconnected = new AbortController();
      const stopNative = h.native.stop;
      h.native.stop = async (binding, active) => {
        disconnected.abort(new Error('operator disconnected after dispatch'));
        active.throwIfAborted();
        return stopNative(binding, active);
      };
      const vm = new PersonVmService({
        ...h.options,
        store,
        disk: {
          ...h.options.disk,
          async detach(...args) {
            if (rejectDetach) throw new Error('fixture detach failed');
            return h.options.disk.detach(...args);
          },
        },
        upgradeActivity: {
          async observe(binding) {
            const observedAt = h.now().toISOString();
            return {
              activity: {
                binding,
                observedAt,
                state: 'known',
                activeTurns: 0,
                activeJobs: 0,
                activeSubtasks: 0,
                pendingApprovals: 0,
              },
              activeScheduleDeliveries: 0,
              scheduleFingerprints: [nativeSchedule],
              coverage: {
                state: 'sampled',
                cursor,
                from: observedAt,
                through: observedAt,
                idleSince: observedAt,
              },
            };
          },
          assertSampleCurrent(binding, sampled) {
            expect(binding).toEqual(h.binding);
            expect(sampled).toEqual(cursor);
          },
        },
      });
      vm.createAdmissionHost({ openSql: h.physical.open });
      const restore = vm.fenceWorkerStartup();
      const planId = randomUUID();
      const targetAt = new Date(h.now().getTime() + 3_600_000);
      const receipt = randomUUID();
      const prepare: Parameters<typeof vm.stopRunningForUpgrade>[4] = async (
        request,
        signal,
      ) => {
        expect(request.binding).toEqual(h.binding);
        expect(request.requestId).toBe(planId);
        await request.assertStopCurrent(signal);
        const { binding } = request;
        await db`insert into person_vm_scheduled_wakes
            (person_id,organization_id,vm_id,instance_id,lease_epoch,plan_id,receipt_ids,
            wake_at,target_at,state)
            values (${binding.personId},${binding.organizationId},${binding.vmId},
            ${binding.instanceId},${binding.leaseEpoch},${planId},
            array[${receipt}]::uuid[],${targetAt},${targetAt},'waiting')
            on conflict (plan_id) do nothing`;
        return {
          nextWakeAt: targetAt.toISOString(),
          scheduleFingerprints: ['test-schedule'],
          dispatch: (active, stop) => stop(active),
        };
      };
      const authorize = async (active: AbortSignal) => active.throwIfAborted();
      try {
        await expect(
          vm.stopRunningForUpgrade(
            h.binding,
            planId,
            signal(),
            authorize,
            prepare,
          ),
        ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
        expect(h.log).not.toContain('native:stop');
        expect((await store.read(h.binding.personId))?.phase).toBe('running');
        nativeSchedule = 'test-schedule';
        await expect(
          vm.stopRunningForUpgrade(
            h.binding,
            planId,
            disconnected.signal,
            authorize,
            prepare,
          ),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        expect(h.states.get(h.binding.vmId)).toBe('stopped');
        expect(await store.idleStopReceipt(h.binding)).toEqual({
          requestId: planId,
          completed: false,
        });
        rejectDetach = false;
        const preflight = vi.fn(async () => {
          throw new Error(
            'joined stops must recover before roster preparation',
          );
        });
        await vm.stopRunningForUpgrade(
          h.binding,
          randomUUID(),
          signal(),
          authorize,
          prepare,
          preflight,
        );
        expect(preflight).not.toHaveBeenCalled();
        expect(h.log.filter((entry) => entry === 'native:stop')).toHaveLength(
          1,
        );
        expect(h.mounts.has(h.binding.vmId)).toBe(false);
        expect(await store.idleStopReceipt(h.binding)).toEqual({
          requestId: planId,
          completed: true,
        });
        expect(await store.read(h.binding.personId)).toMatchObject({
          phase: 'stopped',
          diskRetained: true,
          leaseOwner: null,
        });
      } finally {
        restore();
      }
    });

    it('takes a durable journal read lease only across idle admission and then releases it', async () => {
      const h = await setup();
      const store = new PostgresPersonVmStore(h.physical.open);
      const entered = latch(),
        finish = latch();
      const result = own(
        store.withRetainedReadLease(
          h.binding,
          signal(),
          async (scope, disk) => {
            expect(disk).toEqual({ vmId: h.binding.vmId, tier: 'warm' });
            expect(
              (await h.peerStore.read(h.binding.personId))?.leaseOwner,
            ).toBe(scope.leaseOwner);
            entered.resolve();
            await finish.promise;
            return 'physical-journal';
          },
        ),
      );
      await Promise.race([entered.promise, result]);
      const options = { now: h.now, ttlMs: 90_000 };
      await expect(
        h.peerStore.withLease(
          h.binding.personId,
          options,
          async () => undefined,
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      finish.resolve();
      await expect(result).resolves.toBe('physical-journal');
      expect(
        (await h.peerStore.read(h.binding.personId))?.leaseOwner,
      ).toBeNull();
      const stale = { ...h.binding, leaseEpoch: h.binding.leaseEpoch + 1 };
      await expect(
        store.withRetainedReadLease(stale, signal(), async () => undefined),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    });
    it('keeps the physical fence after PG loss until the owned journal read has joined', async () => {
      const h = await setup();
      const store = new PostgresPersonVmStore(h.physical.open);
      const entered = latch(),
        observedLoss = latch(),
        finish = latch();
      let physicalError: unknown;
      const result = own(
        store.withRetainedReadLease(h.binding, signal(), async (scope) => {
          scope.signal.addEventListener(
            'abort',
            () => {
              physicalError = scope.signal.reason;
              observedLoss.resolve();
            },
            {
              once: true,
            },
          );
          entered.resolve();
          await finish.promise;
          scope.signal.throwIfAborted();
        }),
      );
      const rejected = result.catch((error: unknown) => error);
      await Promise.race([entered.promise, result]);
      const connection = h.physical.names.at(-1);
      const [backend] =
        await admin`select pid from pg_stat_activity where application_name=${connection!}`;
      expect(backend).toBeDefined();
      await admin`select pg_terminate_backend(${backend!.pid})`;
      await Promise.race([observedLoss.promise, result]);
      expect(
        (await h.peerStore.read(h.binding.personId))?.leaseOwner,
      ).toBeTruthy();
      await expect(
        h.peerStore.withLease(
          h.binding.personId,
          { now: h.now, ttlMs: 90_000 },
          async () => undefined,
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      finish.resolve();
      expect(await rejected).toBe(physicalError);
      expect(physicalError).toMatchObject({
        message: 'VM_STORE_CONNECTION_LOST',
      });
    });
    it('settles an old mount under the real PG lease without touching a peer-started VM', async () => {
      const h = await setup();
      const old = h.binding;
      const leaseOptions = { now: () => new Date(), ttlMs: 5000 };
      const settled: (typeof old)[] = [];
      const owner = new PersonVmService({
        ...h.options,
        async settleSupersededBinding(binding) {
          settled.push(binding);
          await expect(
            h.peerStore.withLease(old.personId, leaseOptions, async () => {}),
          ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        },
      });
      h.states.set(old.vmId, 'stopped');
      await h.peerService.stop(h.rc, signal());
      await h.peerService.start(h.rc, signal());
      const current = await h.peerStore.read(old.personId);
      expect(current).toMatchObject({
        phase: 'running',
        leaseEpoch: old.leaseEpoch + 1,
        egressReceipt: { binding: { leaseEpoch: old.leaseEpoch + 1 } },
      });
      const before = [...h.log];
      await owner.shutdownOwned(old, false);
      expect(settled).toEqual([old]);
      expect(await h.peerStore.read(old.personId)).toEqual(current);
      expect(h.log).toEqual(before);
    });

    it('retains the stopped epoch proof when Worker shutdown only joins cleanup', async () => {
      const h = await setup();
      const owner = new PersonVmService({
        ...h.options,
        ownsEgressReceipt: () => true,
      });
      h.states.set(h.binding.vmId, 'stopped');
      const before = h.log.length;
      await owner.shutdownOwned(h.binding, false);
      expect(h.log.slice(before)).not.toContain('native:stop');
      expect(await h.peerStore.read(h.binding.personId)).toMatchObject({
        phase: 'stopped',
        egressReceipt: null,
        leaseEpoch: h.binding.leaseEpoch,
      });
      expect(
        await db`select action,result from person_vm_audit where vm_id=${h.binding.vmId}
          and lease_epoch=${h.binding.leaseEpoch}
          and action in ('stop.owner-joined','capacity.release')`,
      ).toEqual([{ action: 'stop.owner-joined', result: 'succeeded' }]);
    });

    async function permit(
      h: Awaited<ReturnType<typeof setup>>,
      participant: 'gateway' | 'entry',
      operationId = randomUUID(),
    ) {
      const value = await h.host.admit(
        h.rc,
        h.binding,
        { participant, operationId },
        signal(),
      );
      handles.push([h.host, value]);
      return value;
    }
    async function frozen(h: Awaited<ReturnType<typeof setup>>) {
      const lease = await h.host.issue(h.rc, h.binding, signal());
      await h.host.participant('gateway').freeze(lease, signal());
      await h.peer.participant('entry').freeze(lease, signal());
      return lease;
    }
    async function counts(personId: string) {
      return db`select disposition,count(*)::int as count from person_vm_admission_permits where person_id=${personId} group by disposition order by disposition`;
    }

    it('keeps 13 operations concurrent and queues their permit releases before connecting behind an issuance pin', async () => {
      const f = await setup(undefined, undefined, async () => ({
        signal: signal(),
        async close() {},
      }));
      const hostKey = { ...f.binding, generation: randomUUID() };
      const {
        personId,
        organizationId,
        vmId,
        instanceId,
        leaseEpoch,
        generation,
      } = hostKey;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${personId},${organizationId},${vmId},${instanceId},${leaseEpoch},${generation},'running','issuance-fixture',now())`;
      const store = createDEntryAccountHostStore(db);
      const permits = await Promise.all(
        Array.from({ length: 13 }, async () => {
          const item = await f.host.withGatewayPreparation(
            f.rc,
            {
              binding: f.binding,
              request: signal(),
              async prepare() {},
            },
            () =>
              f.host.admit(
                f.rc,
                f.binding,
                {
                  participant: 'gateway',
                  operationId: randomUUID(),
                },
                signal(),
              ),
          );
          handles.push([f.host, item]);
          return item;
        }),
      );
      const entering = permits.map(() => latch());
      const join = latch();
      const operations = permits.map((item, i) =>
        own(
          f.host.activate(
            item,
            async () => {
              entering[i]!.resolve();
              await join.promise;
            },
            signal(),
          ),
        ),
      );
      await Promise.all(entering.map(({ promise }) => promise));
      expect(await counts(personId)).toEqual([
        { disposition: 'active', count: 13 },
      ]);

      const issuing = latch();
      const commit = latch();
      const issue = own(
        store.withModelIssueWriter(
          hostKey,
          async (tx) => {
            await tx`select 1`;
            issuing.resolve();
            await commit.promise;
          },
          signal(),
        ),
      );
      try {
        await issuing.promise;
        // Another independent issuance can share the running generation.
        await store.withModelIssueWriter(
          hostKey,
          async (tx) => {
            await tx`select 1`;
          },
          signal(),
        );
        await expect(db`select person_id from allrice_d_entry_account_hosts
          where person_id=${personId} for update nowait`).rejects.toMatchObject(
          { code: '55P03' },
        );
        join.resolve();
        await Promise.all(operations);
        const opened = f.physical.names.length;
        const finishing = permits.map((item) => own(f.host.finish(item)));
        await vi.waitFor(
          async () => {
            const rows = await admin`select pid from pg_stat_activity
            where application_name like ${prefix + '%'}
              and wait_event_type='Lock' and query like '%person_virtual_machines%for update%'`;
            expect(rows).toHaveLength(1);
          },
          { interval: 5, timeout: 500 },
        );
        expect(f.physical.names.length - opened).toBe(1);
        commit.resolve();
        await Promise.all(finishing);
        expect(await counts(personId)).toEqual([]);
      } finally {
        commit.resolve();
        join.resolve();
        await issue;
      }
    });

    it('shares one binding read and one later invalidation across exact managed gateway permits', async () => {
      const watchers = new Set<() => void>();
      const f = await setup(undefined, undefined, async (_person, change) => {
        watchers.add(change);
        return {
          signal: new AbortController().signal,
          async close() {
            watchers.delete(change);
          },
        };
      });
      const owners = Array.from({ length: 13 }, () => new AbortController());
      const permits = await Promise.all(
        owners.map(async (owner) => {
          const item = await f.host.withGatewayPreparation(
            f.rc,
            {
              binding: f.binding,
              request: owner.signal,
              async prepare() {},
            },
            () =>
              f.host.admit(
                f.rc,
                f.binding,
                {
                  participant: 'gateway',
                  operationId: randomUUID(),
                },
                owner.signal,
              ),
          );
          handles.push([f.host, item]);
          return item;
        }),
      );
      const entering = permits.map(() => latch());
      const joined = latch();
      const activeOwners: AbortSignal[] = [];
      const operations = permits.map((item, index) =>
        own(
          f.host.activate(
            item,
            async (active) => {
              activeOwners[index] = active;
              entering[index]!.resolve();
              await joined.promise;
            },
            signal(),
          ),
        ),
      );
      await Promise.all(entering.map(({ promise }) => promise));
      const entered = latch();
      const allowResult = latch();
      const store = PostgresPersonVmAdmissionStore.prototype;
      const readBinding = store.readBinding;
      const read = vi
        .spyOn(store, 'readBinding')
        .mockImplementationOnce(async function (
          this: PostgresPersonVmAdmissionStore,
          id,
          active,
        ) {
          const observed = await readBinding.call(this, id, active);
          entered.resolve();
          await allowResult.promise;
          expect(active.aborted).toBe(false);
          return observed;
        });
      const notify = () => watchers.forEach((change) => change());
      try {
        notify();
        await entered.promise;
        expect(read).toHaveBeenCalledOnce();
        const cancelled = Error('one permit cancelled');
        owners[0]!.abort(cancelled);
        expect(activeOwners[0]?.reason).toBe(cancelled);
        expect(activeOwners.slice(1).every((active) => !active.aborted)).toBe(
          true,
        );
        // Commit a new admission source while the older read result is still
        // in flight, then deliver the raw hints to every permit observer.
        const newSource = randomUUID();
        await db`update person_virtual_machines
          set admission_state=jsonb_set(admission_state,'{sourceId}',to_jsonb(${newSource}::text)),
              admission_revision=admission_revision+1
          where person_id=${f.binding.personId}`;
        notify();
        notify();
        allowResult.resolve();
        await vi.waitFor(() => {
          for (const active of activeOwners.slice(1))
            expect(active.reason).toMatchObject({ code: 'LEASE_LOST' });
        });
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        allowResult.resolve();
        joined.resolve();
        await Promise.allSettled(operations);
        read.mockRestore();
      }
    });

    it('recovers an activated Gateway permit after both initial row-lock attempts time out', async () => {
      const writer = factory('joined-gateway');
      const h = await setup(() => {
        const sql = writer.open();
        sql.options.connection.lock_timeout = 75;
        return sql;
      });
      const active = await h.host.withGatewayPreparation(
        h.rc,
        { binding: h.binding, request: signal(), async prepare() {} },
        () => permit(h, 'gateway'),
      );
      const sibling = await permit(h, 'gateway');
      const callback = vi.fn(async () => 'joined');
      await expect(h.host.activate(active, callback, signal())).resolves.toBe(
        'joined',
      );
      const beforeRelease = writer.names.length;
      const lock = await db.reserve();
      await lock`begin`;
      try {
        await lock`select 1 from person_virtual_machines
          where person_id=${h.binding.personId} for update`;
        await expect(h.host.finish(active)).rejects.toMatchObject({
          code: '55P03',
        });
        // Both initial attempts and the bounded immediate recovery rolled
        // back their first row lock. The callback was already joined.
        const attempts = writer.names.slice(beforeRelease);
        expect(attempts).toHaveLength(4);
        for (const name of attempts) {
          expect(writer.events).toContain(name + ':rollback');
          expect(writer.events).toContain(name + ':end');
          expect(writer.events).not.toContain(name + ':delete');
        }
        expect(await counts(h.binding.personId)).toEqual([
          { count: 1, disposition: 'active' },
          { count: 1, disposition: 'queued' },
        ]);
      } finally {
        await lock`rollback`;
        lock.release();
      }
      await h.peer.recoverAllJoinedPermits(signal());
      expect(await counts(h.binding.personId)).toHaveLength(2);
      await h.host.recoverAllJoinedPermits(signal());
      expect(
        await db`select permit_id from person_vm_admission_permits
        where person_id=${h.binding.personId}`,
      ).toEqual([{ permit_id: sibling.permitId }]);
      expect(callback).toHaveBeenCalledOnce();
    });

    it('confirms an activated Gateway delete with a lost commit reply without another revision', async () => {
      let lose = false;
      const lost = vi.fn(() => {
        throw Error('joined Gateway delete reply lost');
      });
      const writer = factory('joined-ack', async () => {
        if (!lose) return;
        lose = false;
        lost();
      });
      const h = await setup(writer.open);
      const active = await permit(h, 'gateway');
      const work = vi.fn(async () => 'joined');
      await h.host.activate(active, work, signal());
      const revision = async () => {
        const [row] =
          await db`select admission_revision from person_virtual_machines
          where person_id=${h.binding.personId}`;
        return BigInt(row!.admission_revision);
      };
      const before = await revision();
      lose = true;
      await expect(h.host.finish(active)).resolves.toBeUndefined();
      await h.host.recoverAllJoinedPermits(signal());
      expect(lost).toHaveBeenCalledOnce();
      expect(work).toHaveBeenCalledOnce();
      expect(await revision()).toBe(before + 1n);
      expect(await counts(h.binding.personId)).toEqual([]);
    });

    it('a joined Gateway retry across an epoch change releases only its original record', async () => {
      const h = await setup();
      const active = await permit(h, 'gateway');
      await h.host.activate(active, async () => {}, signal());
      const error = 'hold exact permit for a new physical epoch';
      await db.unsafe(`create function fixture_block_delete() returns trigger language plpgsql
        as $$ begin raise exception '${error}'; end; $$`);
      await db.unsafe(`create trigger fixture_block_delete before delete on person_vm_admission_permits
        for each row execute function fixture_block_delete()`);
      await expect(h.host.finish(active)).rejects.toThrow(error);
      await db.unsafe(
        'drop trigger fixture_block_delete on person_vm_admission_permits',
      );
      const instanceId = randomUUID(),
        nextPermit = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set instance_id=${instanceId},lease_epoch=lease_epoch+1
          where person_id=${h.binding.personId}`;
        await tx`insert into person_vm_admission_permits
          (permit_id,person_id,vm_id,organization_id,instance_id,lease_epoch,participant,operation_id,owner_ref,disposition)
          select ${nextPermit},person_id,vm_id,organization_id,${instanceId},lease_epoch+1,participant,operation_id,${randomUUID()},'active'
          from person_vm_admission_permits where permit_id=${active.permitId}`;
      });
      await h.host.recoverAllJoinedPermits(signal());
      expect(
        await db`select permit_id from person_vm_admission_permits
        where person_id=${h.binding.personId}`,
      ).toEqual([{ permit_id: nextPermit }]);
    });

    it.each(['a removed VM row', 'a retained disk purge tombstone'] as const)(
      'confirms a lost Gateway delete acknowledgement against %s',
      async (mode) => {
        const lost = Error('fixture lost the finish commit acknowledgement');
        let loseFinish = false;
        const source = factory('finish-purged', async () => {
          if (loseFinish) {
            loseFinish = false;
            throw lost;
          }
        });
        const h = await setup(source.open);
        const item = await permit(h, 'gateway');
        loseFinish = true;
        await expect(h.host.finish(item)).rejects.toBe(lost);
        expect(await counts(h.binding.personId)).toEqual([]);
        if (mode === 'a removed VM row') {
          h.states.set(h.binding.vmId, 'stopped');
          await h.service.stop(h.rc, signal());
          const removed = await db`delete from person_virtual_machines
            where person_id=${h.binding.personId} and instance_id=${h.binding.instanceId}
              and lease_epoch=${h.binding.leaseEpoch} and phase='stopped' returning vm_id`;
          expect(removed).toEqual([{ vm_id: h.binding.vmId }]);
        } else {
          await db`update person_virtual_machines
            set phase='deleted', instance_id=null, disk_retained=false,
              native_created=false, egress_receipt=null
            where person_id=${h.binding.personId} and instance_id=${h.binding.instanceId}`;
          const tombstone =
            () => db`select admission_state, admission_version,admission_revision
            from person_virtual_machines where person_id=${h.binding.personId} and instance_id is null`;
          const before = await tombstone();
          expect(before).toHaveLength(1);
          await h.host.recoverAllJoinedPermits(signal());
          expect(await tombstone()).toEqual(before);
        }
        await expect(
          h.peer.recoverStoppedGatewayPermit(item, signal()),
        ).rejects.toMatchObject({ code: 'LEASE_LOST' });
        await expect(
          h.host.recoverStoppedGatewayPermit(item, signal()),
        ).resolves.toBeUndefined();
      },
    );

    it('retains the exact VM until a lost shutdown lease release is resolved', async () => {
      const h = await setup();
      const store = new PostgresPersonVmStore(h.physical.open);
      const observeOwnedStop = vi.fn();
      const service = new PersonVmService({
        ...h.options,
        store,
        observeOwnedStop,
      });
      const shutdown = () => service.shutdownOwned(h.binding);
      await db.unsafe(`create function fixture_fail_shutdown_lease_release() returns trigger language plpgsql
        as $$ begin perform pg_terminate_backend(pg_backend_pid()); return new; end $$`);
      await db.unsafe(`create trigger fixture_fail_shutdown_lease_release before update on person_virtual_machines
        for each row when (old.phase='stopped' and old.lease_owner is not null and new.lease_owner is null)
        execute function fixture_fail_shutdown_lease_release()`);
      try {
        await expect(shutdown()).rejects.toBeDefined();
        expect(await store.read(h.binding.personId)).toMatchObject({
          phase: 'stopped',
          egressReceipt: null,
          leaseOwner: expect.any(String),
        });
        expect(observeOwnedStop).not.toHaveBeenCalled();
      } finally {
        await db.unsafe(
          'drop trigger fixture_fail_shutdown_lease_release on person_virtual_machines',
        );
        await db.unsafe('drop function fixture_fail_shutdown_lease_release()');
      }
      const foreign = new PersonVmService({
        ...h.options,
        store: new PostgresPersonVmStore(h.physical.open),
      });
      await expect(foreign.shutdownOwned(h.binding)).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      await shutdown();
      expect(await store.read(h.binding.personId)).toMatchObject({
        phase: 'stopped',
        egressReceipt: null,
        leaseOwner: null,
      });
      expect(observeOwnedStop).toHaveBeenCalledExactlyOnceWith(h.binding);
      expect(h.log.filter((event) => event === 'native:stop')).toHaveLength(1);
    });

    async function idleInputs(
      h: Awaited<ReturnType<typeof setup>>,
      mono: number,
    ) {
      const g = await h.host
        .participant('gateway')
        .observe(h.binding, signal());
      const e = await h.host.participant('entry').observe(h.binding, signal());
      const [record] =
        await db`select admission_state from person_virtual_machines where person_id=${h.rc.actor.id}`;
      const state = record!.admission_state as AdmissionState;
      const origin = '2026-11-21T10:00:00.000Z';
      // Only native coverage is synthetic. Accepted stamps/counts above are actual PG facts.
      const coverage: PersonVmIdleCoverage[] = [
        g.coverage,
        e.coverage,
        {
          state: 'continuous',
          cursor: { sourceId: 'synthetic-native', revision: '0' },
          from: origin,
          through: new Date(Date.parse(origin) + mono).toISOString(),
          idleSince: origin,
        },
      ];
      return [
        h.binding,
        coverage,
        [state.gateway.idleRevision, state.entry.idleRevision, '0'],
        await h.store.read(h.rc.actor.id),
        mono,
      ] as const;
    }
    async function settledOrphan(h: Awaited<ReturnType<typeof setup>>) {
      const entered = latch(),
        release = latch(),
        lost = latch();
      const owned = own(
        h.store.withLease(
          h.rc.actor.id,
          { now: h.now, ttlMs: 90000 },
          async (lease) => {
            lease.signal.addEventListener('abort', lost.resolve, {
              once: true,
            });
            entered.resolve();
            await release.promise;
            await lease.guard();
          },
        ),
      );
      const outcome = owned.catch((error: unknown) => error);
      try {
        await entered.promise;
        const owners =
          await admin`select a.pid from pg_stat_activity a join pg_locks l on a.pid=l.pid
          where a.application_name like ${prefix + '-physicalA-%'} and l.locktype='advisory' and l.granted`;
        expect(owners).toHaveLength(1);
        await admin`select pg_terminate_backend(${owners[0]!.pid})`;
        await lost.promise;
        release.resolve();
        expect(await outcome).toBeInstanceOf(Error);
        h.advanceMono(90001); // Expiry fixture; actual callback has also joined.
      } finally {
        release.resolve();
        await outcome;
      }
    }

    it('public qualifier passes a committed freeze while its real physical owner is still settling; old resolve refuses', async () => {
      const committed = latch(),
        release = latch();
      let block = false;
      const sql = factory('qualify', async () => {
        if (!block) return;
        const current = lease;
        const [row] =
          await db`select admission_state from person_virtual_machines
          where person_id=${current.binding.personId} and admission_version=${current.version}`;
        const round = (row?.admission_state as AdmissionState | undefined)
          ?.round;
        if (
          !round ||
          round.lease.freezeId !== current.freezeId ||
          round.lease.version !== current.version ||
          !round.frozen.includes('gateway') ||
          round.released.includes('gateway')
        )
          return;
        block = false;
        committed.resolve();
        await release.promise;
      });
      const h = await setup(sql.open);
      const lease: PersonVmAdmissionLease = await h.host.issue(
        h.rc,
        h.binding,
        signal(),
      );
      block = true;
      const freezing = own(
        h.host.participant('gateway').freeze(lease, signal()),
      );
      await Promise.race([
        committed.promise,
        freezing.then(() => {
          throw new Error(
            'freeze completed without its exact committed-ACK barrier',
          );
        }),
      ]);
      // Independent public PG read, before freeze audit/physical release.
      expect(
        await h.peer.participant('gateway').observe(h.binding, signal()),
      ).toMatchObject({ state: 'known', frozen: lease });
      expect((await h.store.read(h.rc.actor.id))!.leaseOwner).not.toBe(null);
      const port: PersonVmAdmissionBindingPort = h.service;
      await port.assertAdmissionBinding(h.rc, h.binding, signal());
      await expect(h.service.resolve(h.rc, signal())).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      const item = await permit(h, 'gateway');
      expect(item.disposition).toBe('deferred');
      await expect(
        h.host.activate(
          item,
          async () => {
            throw new Error('forbidden dispatch');
          },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'deferred', count: 1 },
      ]);
      release.resolve();
      await freezing;
    });
    it.each([
      ['membership', 'AUTHORIZATION_DENIED'],
      ['identity', 'AUTHORIZATION_DENIED'],
      ['actor', 'AUTHORIZATION_DENIED'],
      ['person', 'AUTHORIZATION_DENIED'],
      ['tenant', 'AUTHORIZATION_DENIED'],
      ['context-tenant', 'AUTHORIZATION_DENIED'],
      ['vm', 'LEASE_LOST'],
      ['instance', 'LEASE_LOST'],
      ['epoch', 'LEASE_LOST'],
      ['revoked', 'AUTHORIZATION_DENIED'],
      ['deleted', 'NOT_FOUND'],
      ['disk', 'NOT_FOUND'],
      ['missing-receipt', 'EGRESS_UNAVAILABLE'],
      ['receipt-binding', 'EGRESS_BINDING_INVALID'],
      ['receipt-ports', 'EGRESS_BINDING_INVALID'],
      ['inactive-receipt', 'EGRESS_UNAVAILABLE'],
    ] as const)(
      'public qualification rejects %s without admitting work',
      async (kind, code) => {
        const h = await setup();
        let binding = h.binding,
          rc = h.rc;
        const record = (await h.store.read(h.rc.actor.id))!;
        switch (kind) {
          case 'membership':
            h.authorize(false);
            break;
          case 'identity':
            h.options.authority.authorize = async () => ({
              personId: randomUUID(),
              organizationId: h.rc.organizationId,
            });
            break;
          case 'actor':
            rc = { ...rc, actor: { type: 'service', id: rc.actor.id } };
            break;
          case 'person':
            binding = { ...binding, personId: randomUUID() };
            break;
          case 'tenant':
            binding = { ...binding, organizationId: randomUUID() };
            break;
          case 'context-tenant':
            rc = { ...rc, organizationId: randomUUID() };
            break;
          case 'vm':
            binding = { ...binding, vmId: randomUUID() };
            break;
          case 'instance':
            binding = { ...binding, instanceId: randomUUID() };
            break;
          case 'epoch':
            binding = { ...binding, leaseEpoch: binding.leaseEpoch + 1 };
            break;
          case 'revoked':
            await db`update person_virtual_machines set admission_state=jsonb_set(admission_state,'{revoked}','"fixture-current-disable"'::jsonb),admission_revision=admission_revision+1 where person_id=${rc.actor.id}`;
            break;
          case 'deleted':
            await db`update person_virtual_machines set phase='deleted' where person_id=${rc.actor.id}`;
            break;
          case 'disk':
            await db`update person_virtual_machines set disk_retained=false where person_id=${rc.actor.id}`;
            break;
          case 'missing-receipt':
            await db`update person_virtual_machines set phase='starting',egress_receipt=null where person_id=${rc.actor.id}`;
            break;
          case 'receipt-binding':
          case 'receipt-ports': {
            const receipt = {
              ...record.egressReceipt!,
              ...(kind === 'receipt-binding'
                ? { binding: { ...binding, instanceId: randomUUID() } }
                : { gatewayPorts: [0] }),
            };
            await db`update person_virtual_machines set egress_receipt=${db.json(receipt as unknown as postgres.JSONValue)} where person_id=${rc.actor.id}`;
            break;
          }
          case 'inactive-receipt':
            h.active.clear();
            break;
        }
        await expect(
          h.service.assertAdmissionBinding(rc, binding, signal()),
        ).rejects.toMatchObject({ code });
        expect(await counts(h.rc.actor.id)).toEqual([]);
      },
    );
    it.each([
      null,
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '1200000',
    ])(
      'rejects invalid continuous idle milliseconds %s without publishing an admission host',
      (idleMs) => {
        const physical = factory('invalid-idle');
        const h = harness(new PostgresPersonVmStore(physical.open));
        expect(() =>
          Reflect.apply(h.service.createAdmissionHost, h.service, [
            { openSql: physical.open, idleMs },
          ]),
        ).toThrowError('PROVIDER_FAILED');
        expect(() =>
          h.service.createAdmissionHost({ openSql: physical.open }),
        ).not.toThrow();
      },
    );
    it('accepts an explicit platform idle threshold without bypassing the unknown native barrier', async () => {
      const h = await setup(undefined, 45_000);
      await h.host.reconcileIdle(h.rc, h.binding, signal());
      h.advanceMono(45_000);
      await h.host.reconcileIdle(h.rc, h.binding, signal());
      const lease = await frozen(h);
      try {
        await expect(
          h.host.stopFrozen(h.rc, lease, signal()),
        ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
        expect(h.states.get(h.binding.vmId)).toBe('running');
        expect(h.log).not.toContain('native:stop');
      } finally {
        await h.host.participant('gateway').thaw(lease, signal());
        await h.peer.participant('entry').thaw(lease, signal());
      }
    });
    it.each([
      'off',
      'blocked',
      'active',
      'changed',
      'mount-change',
      'wake-plan-changed',
      'wake-plan-revoked-at-dispatch',
      'ok',
      'sampled-ok',
      'commit-rejected',
      'commit-ack-lost',
      'native-proof-rejected',
      'native-readback-failed',
      'relogin',
      'system-ok',
      'system-revoked',
      'system-late-revoked',
      'system-wake-window',
      'system-recovery',
      'system-unknown',
    ] as const)(
      'idle wake preparation and stop under one physical lease: %s',
      async (outcome) => {
        const physical = factory('idle-wake');
        let loseAcknowledgement = false;
        const open: PersonVmSqlFactory = () => {
          const sql = physical.open();
          const name = physical.names.at(-1)!;
          return new Proxy(sql, {
            apply(
              target,
              receiver,
              args: [TemplateStringsArray, ...unknown[]],
            ) {
              const query = Reflect.apply(
                target,
                receiver,
                args,
              ) as postgres.PendingQuery<postgres.Row[]>;
              if (
                !loseAcknowledgement ||
                !args[0][0]?.startsWith('with saved as (')
              )
                return query;
              return query.then(async () => {
                loseAcknowledgement = false;
                const [owner] =
                  await admin`select pid from pg_stat_activity where application_name=${name}`;
                expect(owner).toBeDefined();
                const [closed] =
                  await admin`select pg_terminate_backend(${owner!.pid}) as closed`;
                expect(closed?.closed).toBe(true);
                throw Object.assign(
                  new Error('Lost committed stop acknowledgement'),
                  {
                    code: 'CONNECTION_CLOSED',
                  },
                );
              });
            },
          });
        };
        const store = new PostgresPersonVmStore(open);
        const h = harness(store);
        let invalidSession: string | undefined;
        let authorized: ReturnType<typeof context> | undefined;
        const service = new PersonVmService({
          ...h.options,
          authority: {
            async authorize(request, action, signal) {
              if (request.sessionId === invalidSession)
                throw new PersonVmError('AUTHORIZATION_DENIED');
              return h.options.authority.authorize(request, action, signal);
            },
          },
          observeOwnedStart(_binding, request) {
            authorized = request;
          },
          observeOwnedAccess(_binding, request) {
            authorized = request;
          },
        });
        const { rc, binding } = await running({ ...h, service });
        // The service authority is synthetic, but the wake store checks the
        // retained VM owner's account directly.
        await db`insert into allrice_users(id,email,display_name,password_hash,status)
          values (${binding.personId},${`${binding.personId}@example.test`},'Idle wake fixture','not-login','active')`;
        let attempt = { ...rc, requestId: randomUUID() };
        const scheduled = outcome.startsWith('system-');
        const scheduledRoster = {
          ...binding,
          entries: [],
          digest: 'system-fixture',
        };
        let scheduledRequestId: string | undefined;
        let scheduledAuthority = true;
        if (scheduled) invalidSession = rc.sessionId;
        const since = h.now().toISOString();
        const wakeAt = new Date(h.now().getTime() + 60 * 60_000);
        const wake = createPostgresPersonVmScheduledWakeStore(db);
        const commitRejected =
          outcome === 'commit-rejected' || outcome === 'system-recovery';
        const recovering = commitRejected || outcome === 'commit-ack-lost';
        const nativeProofRejected = outcome === 'native-proof-rejected';
        const nativeReadbackFailed = outcome === 'native-readback-failed';
        if (nativeReadbackFailed) {
          const stopIdle = h.native.stopIdle!;
          h.native.stopIdle = async (...args) => {
            await stopIdle(...args);
            throw new PersonVmError('CLEANUP_INCOMPLETE');
          };
        }
        const samplePurposes: (string | undefined)[] = [];
        let mono = 0,
          runningJobs = 0,
          revision = 'first',
          prepared = 0;
        const mountNative = h.native.prepare;
        h.native.prepare = async (...args) => {
          await mountNative(...args);
          if (outcome === 'mount-change' && prepared > 0)
            revision = 'native-work-after-prepare';
        };
        const host = service.createAdmissionHost({
          openSql: open,
          idleMs: 5 * 60_000,
          monotonic: () => mono,
          scheduledIdleAuthority: {
            assertOwned(current, roster) {
              if (current.leaseEpoch !== binding.leaseEpoch)
                throw new PersonVmError('LEASE_LOST');
              expect(current).toEqual(binding);
              expect(roster).toBe(scheduledRoster);
            },
            async assertCurrent() {
              if (!scheduledAuthority)
                throw new PersonVmError('AUTHORIZATION_DENIED');
            },
            async dispatch(current, roster, requestId, active, stop) {
              this.assertOwned(current, roster);
              expect(requestId).toBe(scheduledRequestId);
              if (outcome === 'system-late-revoked')
                throw new PersonVmError('AUTHORIZATION_DENIED');
              if (outcome === 'system-wake-window')
                h.advance(wakeAt.getTime() - h.now().getTime());
              await stop(active);
            },
          },
          nativeActivity: {
            async observe(current, _signal, purpose) {
              if (outcome === 'sampled-ok') samplePurposes.push(purpose);
              const observedAt = h.now().toISOString();
              return {
                activity: {
                  binding: current,
                  observedAt,
                  state: outcome === 'system-unknown' ? 'unknown' : 'known',
                  activeTurns: 0,
                  activeJobs: runningJobs,
                  activeSubtasks: 0,
                  pendingApprovals: 0,
                },
                activeScheduleDeliveries: 0,
                coverage: {
                  cursor: { sourceId: 'native-fixture', revision },
                  from: since,
                  through: observedAt,
                  ...(outcome === 'sampled-ok'
                    ? { state: 'sampled', idleSince: since }
                    : {
                        state: 'continuous',
                        idleSince: runningJobs ? null : since,
                      }),
                },
              };
            },
            assertSampleCurrent(current, cursor, active) {
              active.throwIfAborted();
              expect(outcome).toBe('sampled-ok');
              expect(current).toEqual(binding);
              expect(cursor).toEqual({ sourceId: 'native-fixture', revision });
              samplePurposes.push('dispatch');
            },
            async subscribe() {
              throw new Error('unexpected subscription');
            },
          },
          prepareIdleStop:
            outcome === 'off'
              ? undefined
              : async (request, active) => {
                  prepared++;
                  if ('context' in request) {
                    expect(scheduled).toBe(false);
                    expect(request.context.requestId).toBe(attempt.requestId);
                  } else {
                    expect(scheduled).toBe(true);
                    expect(request.scheduledRoster).toBe(scheduledRoster);
                    scheduledRequestId ??= request.requestId;
                    expect(request.requestId).toBe(scheduledRequestId);
                  }
                  expect(request.binding).toEqual(binding);
                  expect(await store.read(binding.personId)).toMatchObject({
                    leaseOwner: expect.any(String),
                    phase: 'running',
                  });
                  await expect(
                    store.withLease(
                      binding.personId,
                      { now: h.now, ttlMs: 90_000 },
                      async () => {},
                    ),
                  ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
                  if (outcome === 'sampled-ok') {
                    const before = samplePurposes.length;
                    await Promise.all(
                      [active, active].map((signal) =>
                        request.assertStopCurrent(signal),
                      ),
                    );
                    expect(samplePurposes.slice(before)).toEqual([
                      'stop-guard',
                    ]);
                  } else await request.assertStopCurrent(active);
                  if (outcome === 'system-revoked') scheduledAuthority = false;
                  if (outcome === 'changed') revision = 'new-native-work';
                  if (
                    outcome === 'blocked' ||
                    (outcome === 'wake-plan-changed' && prepared > 1)
                  )
                    return { blocked: true };
                  if (
                    recovering ||
                    nativeProofRejected ||
                    nativeReadbackFailed
                  ) {
                    // Model the durable plan returned by the Workflow port.
                    await db`insert into person_vm_scheduled_wakes
                      (person_id,organization_id,vm_id,instance_id,lease_epoch,plan_id,receipt_ids,
                      wake_at,target_at,state)
                      values (${binding.personId},${binding.organizationId},${binding.vmId},
                      ${binding.instanceId},${binding.leaseEpoch},${scheduledRequestId ?? attempt.requestId},
                      array[${randomUUID()}]::uuid[],${wakeAt},${wakeAt},'waiting')
                      on conflict (plan_id) do nothing`;
                    return {
                      ok: true,
                      nextWakeAt: wakeAt.toISOString(),
                      ...(nativeReadbackFailed && {
                        dispatch: (
                          active: AbortSignal,
                          stop: (signal: AbortSignal) => Promise<void>,
                        ) => stop(active),
                      }),
                    };
                  }
                  if (outcome === 'wake-plan-revoked-at-dispatch')
                    return {
                      ok: true,
                      nextWakeAt: wakeAt.toISOString(),
                      async dispatch() {
                        expect(prepared).toBe(2);
                        throw new PersonVmError('AUTHORIZATION_DENIED');
                      },
                    };
                  return {
                    ok: true,
                    nextWakeAt:
                      outcome === 'system-wake-window'
                        ? wakeAt.toISOString()
                        : null,
                  };
                },
        });
        const reconcileOwned = () =>
          scheduled
            ? host.reconcileScheduledIdle(binding, scheduledRoster, signal())
            : host.reconcileIdle(attempt, binding, signal());
        if (scheduled)
          await expect(
            host.reconcileScheduledIdle(
              { ...binding, leaseEpoch: binding.leaseEpoch - 1 },
              scheduledRoster,
              signal(),
            ),
          ).rejects.toMatchObject({ code: 'LEASE_LOST' });
        await reconcileOwned();
        mono += 5 * 60_000 - 1;
        h.advance(mono);
        await reconcileOwned();
        expect(prepared).toBe(0);
        mono++;
        h.advance(1);
        if (outcome === 'active') runningJobs++;
        if (outcome === 'relogin') {
          invalidSession = rc.sessionId;
          await expect(
            host.reconcileIdle(attempt, binding, signal()),
          ).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          const newLogin = context(binding.organizationId, binding.personId);
          expect(await service.resolve(newLogin, signal())).toEqual(binding);
          expect(authorized?.sessionId).toBe(newLogin.sessionId);
          attempt = { ...authorized!, requestId: randomUUID() };
        }
        if (commitRejected)
          await db`alter table person_vm_audit add constraint fixture_reject_stop_commit
            check (action<>'stop' or result<>'succeeded')`;
        if (nativeProofRejected)
          await db`alter table person_vm_audit add constraint fixture_reject_stop_commit
            check (action<>'stop.idle-dispatch' or result<>'succeeded')`;
        loseAcknowledgement = outcome === 'commit-ack-lost';
        try {
          const reconcile = reconcileOwned();
          if (
            [
              'changed',
              'mount-change',
              'wake-plan-changed',
              'system-wake-window',
            ].includes(outcome)
          )
            await expect(reconcile).rejects.toMatchObject({
              code: 'ACTIVITY_UNKNOWN',
            });
          else if (
            outcome === 'system-revoked' ||
            outcome === 'system-late-revoked' ||
            outcome === 'wake-plan-revoked-at-dispatch'
          )
            await expect(reconcile).rejects.toMatchObject({
              code: 'AUTHORIZATION_DENIED',
            });
          else if (recovering || nativeProofRejected || nativeReadbackFailed)
            await expect(reconcile).rejects.toBeInstanceOf(Error);
          else await reconcile;
        } finally {
          if (commitRejected || nativeProofRejected)
            await db`alter table person_vm_audit drop constraint fixture_reject_stop_commit`;
        }
        if (nativeProofRejected) {
          expect(h.states.get(binding.vmId)).toBe('stopped');
          expect(await store.read(binding.personId)).toMatchObject({
            phase: 'failed',
            diskRetained: true,
            leaseOwner: null,
          });
          expect(await store.idleStopReceipt(binding)).toBeUndefined();
          await expect(
            service.assertWorkerShutdownSafe(binding, signal()),
          ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
          await host.reconcileIdle(
            { ...attempt, requestId: randomUUID() },
            binding,
            signal(),
          );
          expect(h.log.filter((entry) => entry === 'native:stop')).toHaveLength(
            1,
          );
          expect(h.log).not.toContain('egress:revoke');
          await db`update person_vm_scheduled_wakes set wake_at=least(now()-interval '1 second', target_at)
            where plan_id=${attempt.requestId}`;
          const success = await db`select 1 from person_vm_audit
            where vm_id=${binding.vmId} and request_id=${attempt.requestId}
              and action='stop' and result='succeeded'`;
          expect(success).toEqual([]);
          expect(await wake.claim(90_000)).toBeNull();
          return;
        }
        if (nativeReadbackFailed) {
          expect(await store.idleStopReceipt(binding)).toEqual({
            requestId: attempt.requestId,
            completed: false,
          });
          await expect(
            service.assertWorkerShutdownSafe(binding, signal()),
          ).rejects.toMatchObject({
            code: 'CLEANUP_INCOMPLETE',
          });
          const restarted = new PersonVmService({
            ...h.options,
            store: new PostgresPersonVmStore(open),
          });
          expect(
            (await store.listJoinedIdleStopCandidates(signal())).map(
              ({ vmId }) => vmId,
            ),
          ).toContain(binding.vmId);
          await expect(
            restarted.recoverJoinedIdleStop(binding, signal()),
          ).resolves.toBe(true);
          expect(h.log.filter((entry) => entry === 'native:stop')).toHaveLength(
            1,
          );
          expect(await store.idleStopReceipt(binding)).toEqual({
            requestId: attempt.requestId,
            completed: true,
          });
          await db`update person_vm_scheduled_wakes set wake_at=least(now()-interval '1 second', target_at)
            where plan_id=${attempt.requestId}`;
          await expect(wake.claim(90_000)).resolves.toMatchObject({
            planId: attempt.requestId,
          });
          return;
        }
        if (outcome === 'system-recovery') {
          expect(await store.idleStopReceipt(binding)).toEqual({
            requestId: scheduledRequestId,
            completed: false,
          });
          scheduledAuthority = false;
          await reconcileOwned();
          expect(await store.idleStopReceipt(binding)).toEqual({
            requestId: scheduledRequestId,
            completed: true,
          });
        } else if (recovering) {
          expect(h.states.get(binding.vmId)).toBe('stopped');
          expect(await store.read(binding.personId)).toMatchObject(
            outcome === 'commit-rejected'
              ? { phase: 'running', leaseOwner: null }
              : { phase: 'stopped', leaseOwner: expect.any(String) },
          );
          const original = await store.idleStopReceipt(binding);
          expect(original).toEqual({
            requestId: attempt.requestId,
            completed: outcome === 'commit-ack-lost',
          });
          invalidSession = attempt.sessionId;
          await expect(
            host.reconcileIdle(attempt, binding, signal()),
          ).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          const recoveryLogin = context(
            binding.organizationId,
            binding.personId,
          );
          await expect(
            service.resolve(recoveryLogin, signal()),
          ).rejects.toMatchObject({
            code:
              outcome === 'commit-ack-lost'
                ? 'LEASE_CONFLICT'
                : 'EGRESS_UNAVAILABLE',
          });
          expect(authorized?.sessionId).toBe(recoveryLogin.sessionId);
          h.advance(90_001);
          expect(
            (await store.listJoinedIdleStopCandidates(signal())).map(
              (candidate) => candidate.vmId,
            ),
          ).toContain(binding.vmId);
          if (outcome === 'commit-rejected') {
            h.states.set(binding.vmId, 'unknown');
            await expect(
              host.reconcileIdle(
                { ...authorized!, requestId: randomUUID() },
                binding,
                signal(),
              ),
            ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
            expect(await store.idleStopReceipt(binding)).toEqual(original);
            expect(
              h.log.filter((entry) => entry === 'native:stop'),
            ).toHaveLength(1);
            h.states.set(binding.vmId, 'stopped');
          }
          const restarted = new PersonVmService({
            ...h.options,
            store: new PostgresPersonVmStore(open),
          });
          await expect(
            restarted.recoverJoinedIdleStop(binding, signal()),
          ).resolves.toBe(true);
          await db`update person_vm_scheduled_wakes set wake_at=least(now()-interval '1 second', target_at)
            where plan_id=${attempt.requestId}`;
          expect(await wake.claim(90_000)).toMatchObject({
            ...binding,
            planId: attempt.requestId,
          });
          expect(await wake.claim(90_000)).toBeNull();
        }
        const stopped =
          outcome === 'ok' ||
          outcome === 'sampled-ok' ||
          outcome === 'relogin' ||
          outcome === 'system-ok' ||
          recovering;
        const rechecked =
          stopped ||
          outcome === 'wake-plan-changed' ||
          outcome === 'wake-plan-revoked-at-dispatch' ||
          outcome === 'system-late-revoked' ||
          outcome === 'system-wake-window';
        const checkedOnce = [
          'blocked',
          'changed',
          'mount-change',
          'system-revoked',
        ].includes(outcome);
        expect(prepared).toBe(rechecked ? 2 : checkedOnce ? 1 : 0);
        expect(h.log.filter((entry) => entry === 'native:stop')).toHaveLength(
          stopped ? 1 : 0,
        );
        expect(h.log.includes('egress:revoke')).toBe(stopped);
        if (stopped)
          expect(h.log.indexOf('native:stop')).toBeLessThan(
            h.log.indexOf('egress:revoke'),
          );
        expect(await store.read(binding.personId)).toMatchObject({
          phase: stopped ? 'stopped' : 'running',
          diskRetained: true,
          leaseOwner: null,
        });
        const success =
          await db`select request_id, lease_epoch from person_vm_audit
          where vm_id=${binding.vmId} and action='stop' and result='succeeded'`;
        expect(success.map((row) => row.request_id)).toEqual(
          stopped ? [scheduled ? scheduledRequestId : attempt.requestId] : [],
        );
        if (stopped)
          expect(Number(success[0]!.lease_epoch)).toBe(binding.leaseEpoch);
        if (outcome === 'sampled-ok') {
          expect(samplePurposes.slice(0, 3)).toEqual([
            'inspection',
            'inspection',
            'inspection',
          ]);
          expect(samplePurposes.slice(3, -1)).toEqual(
            Array.from(
              { length: samplePurposes.length - 4 },
              () => 'stop-guard',
            ),
          );
          expect(samplePurposes.at(-1)).toBe('dispatch');
          expect(samplePurposes.length).toBeGreaterThan(4);
        }
        if (outcome === 'ok' || outcome === 'sampled-ok') {
          expect(await service.start(rc, signal())).toMatchObject({
            vmId: binding.vmId,
            diskRetained: true,
            ready: true,
          });
          expect(
            (await service.resolve(rc, signal())).leaseEpoch,
          ).toBeGreaterThan(binding.leaseEpoch);
        }
      },
    );
    it('qualifier requires the original shared host and cannot replace its factory', async () => {
      const h = await setup();
      const other = factory('wrong').open;
      expect(() =>
        h.service.createAdmissionHost({ openSql: other }),
      ).toThrowError('LEASE_CONFLICT');
      const fresh = new PersonVmService(h.options);
      expect(() => fresh.createAdmissionHost({ openSql: other })).toThrowError(
        'PROVIDER_FAILED',
      );
      await expect(
        fresh.assertAdmissionBinding(h.rc, h.binding, signal()),
      ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
      await h.service.assertAdmissionBinding(h.rc, h.binding, signal());
      fresh.createAdmissionHost({ openSql: h.physical.open });
      await fresh.assertAdmissionBinding(h.rc, h.binding, signal());
    });
    it('starting qualification is not ordinary admission, dispatch or runtime readiness', async () => {
      const h = await setup();
      const before = [...h.log];
      await db`update person_virtual_machines set phase='starting' where person_id=${h.rc.actor.id}`;
      await h.service.assertAdmissionBinding(h.rc, h.binding, signal());
      await expect(
        h.host.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId: randomUUID() },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
      expect(await counts(h.rc.actor.id)).toEqual([]);
      expect(h.log).toEqual(before);
    });
    it('qualifies only after the previous admission round can roll over', async () => {
      const h = await setup();
      const personId = h.binding.personId;
      await h.service.assertAdmissionBinding(h.rc, h.binding, signal());
      const [prior] = await db`update person_virtual_machines
        set admission_state=jsonb_set(
          jsonb_set(admission_state,'{binding,leaseEpoch}',to_jsonb(lease_epoch-1)),
          '{round}', jsonb_build_object('released', '[]'::jsonb, 'stop', 'pending'))
        where person_id=${personId}
        returning admission_version`;
      await expect(
        h.service.assertAdmissionBinding(h.rc, h.binding, signal()),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });
      await db`update person_virtual_machines
        set admission_state=jsonb_set(admission_state,'{round}',
          jsonb_build_object('released','["gateway","entry"]'::jsonb,'stop','confirmed'))
        where person_id=${personId}`;
      await h.service.assertAdmissionBinding(h.rc, h.binding, signal());
      const [current] = await db`select admission_version,admission_state
        from person_virtual_machines where person_id=${personId}`;
      expect(current!.admission_version).not.toBe(prior!.admission_version);
      expect(current!.admission_state).toMatchObject({
        binding: h.binding,
        round: null,
        previous: { released: ['gateway', 'entry'], stop: 'confirmed' },
      });
    });
    it('qualification preserves current authority errors and cancellation after local egress checking', async () => {
      const h = await setup();
      const original = h.options.authority.authorize;
      const failure = new Error('actual current identity source failed');
      h.options.authority.authorize = async () => {
        throw failure;
      };
      await expect(
        h.service.assertAdmissionBinding(h.rc, h.binding, signal()),
      ).rejects.toBe(failure);
      h.options.authority.authorize = original;
      const abort = new AbortController();
      h.egress.assertActive = async () => {
        abort.abort(failure);
      };
      await expect(
        h.service.assertAdmissionBinding(h.rc, h.binding, abort.signal),
      ).rejects.toBe(failure);
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('reauthorizes a contended egress read before acquiring the VM row again', async () => {
      const physical = factory('vm-egress-retry');
      const f = await setup(() => {
        const client = physical.open();
        client.options.connection.lock_timeout = 75;
        return client;
      });
      await f.service.assertAdmissionBinding(f.rc, f.binding, signal());
      const original = f.options.authority.authorize;
      let checks = 0;
      f.options.authority.authorize = async (...args) => {
        if (++checks === 2) throw new PersonVmError('AUTHORIZATION_DENIED');
        return original(...args);
      };
      try {
        const firstConnection = physical.names.length;
        await db.begin(async (tx) => {
          await tx`select 1 from person_virtual_machines
            where person_id=${f.binding.personId} for update`;
          await expect(
            f.service.assertAdmissionBinding(f.rc, f.binding, signal()),
          ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        });
        expect(physical.names).toHaveLength(firstConnection + 1);
        expect(checks).toBe(2);
      } finally {
        f.options.authority.authorize = original;
      }
    });

    it('executes a pooled binding as one locked read of the requested UUID', async () => {
      const h = await setup();
      const source = factory('binding-reader').open();
      source.options.connection.idle_session_timeout = 1000;
      const pool = createPostgresShortReadPool(source.options, {
        max: 1,
        retain: true,
        purpose: 'admission-binding',
      });
      const openWriter = vi.fn(h.physical.open);
      const store = new PostgresPersonVmAdmissionStore(
        openWriter,
        pool.project,
      );
      const personId = h.binding.personId;
      try {
        await db.begin(async (tx) => {
          await tx`select 1 from person_virtual_machines
            where person_id=${personId} for update`;
          await expect(
            store.readBinding(personId, signal()),
          ).rejects.toMatchObject({ code: '55P03' });
        });
        await expect(
          store.readBinding(personId.toUpperCase(), signal()),
        ).resolves.toMatchObject({ row: { person_id: personId } });
        await expect(
          store.readBinding(randomUUID(), signal()),
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        await expect(
          store.readBinding("invalid'uuid", signal()),
        ).rejects.toMatchObject({
          code: '22P02',
        });
        expect(openWriter).not.toHaveBeenCalled();
      } finally {
        await pool.close();
      }
    });

    it('pre-freeze memory/8-slot wait stays queued; finish waits for actual cancel/join', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      const entered = latch(),
        release = latch();
      const waiting = own(
        h.host.queued(
          item,
          async (owned) => {
            entered.resolve();
            await release.promise;
            expect(owned.aborted).toBe(true);
          },
          signal(),
        ),
      );
      await entered.promise;
      const lease = await frozen(h);
      expect(
        await h.peer.participant('gateway').observe(h.binding, signal()),
      ).toMatchObject({ queued: 1, active: 0, deferred: 0 });
      const closing = own(h.host.finish(item));
      expect(h.host.finish(item)).toBe(closing);
      expect(item.signal.aborted).toBe(true);
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      h.states.set(h.binding.vmId, 'stopped');
      await expect(
        h.host.stopFrozen(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
      expect(h.log).not.toContain('native:stop');
      release.resolve();
      await waiting;
      await closing;
      expect(await counts(h.rc.actor.id)).toEqual([]);
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
    });

    it('an accepted old queue can activate behind freeze; active remains until real transport/transaction join', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      const lease = await frozen(h),
        entered = latch(),
        release = latch();
      const revision = async () => {
        const [row] = await db`select admission_revision,
          admission_state #>> '{gateway,idleRevision}' as idle_revision
          from person_virtual_machines where person_id=${h.binding.personId}`;
        return row!;
      };
      const queued = await revision();
      const transport = own(
        h.host.activate(
          item,
          async () => {
            entered.resolve();
            await release.promise;
            return 'actual-transport-closed';
          },
          signal(),
        ),
      );
      await entered.promise;
      expect(
        await h.peer.participant('gateway').observe(h.binding, signal()),
      ).toMatchObject({ active: 1, queued: 0 });
      const active = await revision();
      expect(BigInt(active.admission_revision)).toBe(
        BigInt(queued.admission_revision) + 1n,
      );
      expect(BigInt(active.idle_revision)).toBe(
        BigInt(queued.idle_revision) + 1n,
      );
      const finish = own(h.host.finish(item));
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      release.resolve();
      expect(await transport).toBe('actual-transport-closed');
      await finish;
      expect(await counts(h.rc.actor.id)).toEqual([]);
      await expect(
        h.host.activate(item, async () => 'forbidden', signal()),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
    });

    it('keeps public egress visible to a peer until its transfer joins and refuses new traffic during freeze', async () => {
      const h = await setup(),
        entered = latch(),
        release = latch();
      const transfer = own(
        h.host.withPublicEgress(h.binding, signal(), async () => {
          entered.resolve();
          await release.promise;
        }),
      );
      await entered.promise;
      const lease = await frozen(h);
      expect(
        await h.peer.participant('gateway').observe(h.binding, signal()),
      ).toMatchObject({ active: 1, queued: 0, deferred: 0 });
      const forbidden = vi.fn(async () => {});
      await expect(
        h.peer.withPublicEgress(h.binding, signal(), forbidden),
      ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
      expect(forbidden).not.toHaveBeenCalled();
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      h.states.set(h.binding.vmId, 'stopped');
      await expect(
        h.host.stopFrozen(h.rc, lease, signal()),
      ).rejects.toMatchObject({
        code: 'VM_ACTIVE',
      });
      expect(h.log).not.toContain('native:stop');
      release.resolve();
      await transfer;
      expect(await counts(h.rc.actor.id)).toEqual([]);
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
    });

    it('recovers the exact public permit after a committed admit loses its acknowledgement', async () => {
      let armed = false;
      const source = factory('proxy-lost-ack', async () => {
        if (!armed) return;
        armed = false;
        throw Object.assign(new Error('public admit COMMIT reply lost'), {
          code: 'ECONNRESET',
        });
      });
      const h = await setup(source.open);
      await h.host.participant('gateway').observe(h.binding, signal());
      const transfer = vi.fn(async () => {});
      armed = true;
      await expect(
        h.host.withPublicEgress(h.binding, signal(), transfer),
      ).rejects.toBeDefined();
      expect(transfer).not.toHaveBeenCalled();
      const active = [{ disposition: 'queued', count: 1 }];
      expect(await counts(h.rc.actor.id)).toEqual(active);
      await h.peer.recoverJoinedPermits(h.binding.personId, signal());
      expect(await counts(h.rc.actor.id)).toEqual(active);
      await h.host.recoverJoinedPermits(h.binding.personId, signal());
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('MET-305 retries only the joined managed queue deletion on its original host', async () => {
      const h = await setup();
      const live = await permit(h, 'gateway');
      const failure = Error('preparation rolled back');
      const queued = await h.host.withGatewayPreparation(
        h.rc,
        {
          binding: h.binding,
          request: signal(),
          async prepare() {
            throw failure;
          },
        },
        () => permit(h, 'gateway'),
      );
      const outcome = await h.host.queued(
        queued,
        async (active) =>
          h.host
            .prepareGatewayStream(queued, active)
            .catch((error: unknown) => ({ error })),
        signal(),
      );
      expect(outcome).toEqual({ error: failure });
      await db.unsafe(
        "create function fixture_block_delete() returns trigger language plpgsql as $$ begin raise exception 'fixture release rejected'; end; $$",
      );
      await db.unsafe(
        'create trigger fixture_block_delete before delete on person_vm_admission_permits for each row execute function fixture_block_delete()',
      );
      await expect(h.host.finish(queued)).rejects.toThrow(
        'fixture release rejected',
      );
      await db.unsafe(
        'drop trigger fixture_block_delete on person_vm_admission_permits',
      );
      await h.peer.recoverJoinedPermits(h.binding.personId, signal());
      expect(await counts(h.binding.personId)).toEqual([
        { count: 2, disposition: 'queued' },
      ]);
      await h.host.recoverJoinedPermits(h.binding.personId, signal(), true);
      expect(
        await db`select permit_id from person_vm_admission_permits where person_id=${h.binding.personId}`,
      ).toEqual([{ permit_id: live.permitId }]);
      await h.host.finish(live);
      expect(await counts(h.binding.personId)).toEqual([]);
    });

    it('releases a joined public transfer after a temporary finish write failure', async () => {
      const h = await setup();
      await db.unsafe(
        "create function fixture_block_delete() returns trigger language plpgsql as $$ begin raise exception 'fixture release rejected'; end; $$",
      );
      await db.unsafe(
        'create trigger fixture_block_delete before delete on person_vm_admission_permits for each row execute function fixture_block_delete()',
      );
      const transfer = vi.fn(async () => {});
      await expect(
        h.host.withPublicEgress(h.binding, signal(), transfer),
      ).rejects.toThrow('fixture release rejected');
      expect(transfer).toHaveBeenCalledOnce();
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      await db.unsafe(
        'drop trigger fixture_block_delete on person_vm_admission_permits',
      );
      await h.host.recoverJoinedPermits(h.binding.personId, signal());
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('two independent clients linearize ordinary admission against freeze, never lose a queue to deferred', async () => {
      const h = await setup(),
        lease = await h.host.issue(h.rc, h.binding, signal());
      const [item] = await Promise.all([
        h.host.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId: randomUUID() },
          signal(),
        ),
        h.peer.participant('gateway').freeze(lease, signal()),
      ]);
      handles.push([h.host, item]);
      const observed = await h.peer
        .participant('gateway')
        .observe(h.binding, signal());
      expect(observed.state).toBe('known');
      if (observed.state !== 'known') throw new Error('unexpected unknown');
      expect(observed.queued + observed.deferred).toBe(1);
      expect(
        item.disposition === 'queued' ? observed.queued : observed.deferred,
      ).toBe(1);
      await h.host.finish(item);
      await h.peer.participant('gateway').thaw(lease, signal());
      await h.host.participant('entry').thaw(lease, signal());
    });

    it('same-epoch thaw resumes deferred demand without a freeze error or VM restart', async () => {
      const h = await setup(),
        lease = await frozen(h),
        item = await permit(h, 'gateway');
      expect(item.disposition).toBe('deferred');
      const forbidden = async () => {
        throw new Error('must never dispatch deferred');
      };
      await expect(
        h.host.activate(item, forbidden, signal()),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      await h.host.participant('gateway').thaw(lease, signal());
      const ready = own(h.host.waitUntilReady(h.rc, item, signal()));
      const [before] =
        await db`select lease_epoch from person_virtual_machines where person_id=${h.rc.actor.id}`;
      expect(Number(before!.lease_epoch)).toBe(h.binding.leaseEpoch);
      await h.peer.participant('entry').thaw(lease, signal());
      expect(await ready).toEqual(h.binding);
      expect(h.log.filter((value) => value === 'native:start')).toEqual([]);
      await h.host.finish(item);
      const fresh = await permit(h, 'gateway');
      expect(
        await h.host.activate(
          fresh,
          async () => 'same-epoch-dispatch',
          signal(),
        ),
      ).toBe('same-epoch-dispatch');
      await h.host.finish(fresh);
    });

    it.each(['gateway', 'entry'] as const)(
      'a %s subscriber latches the peer release even before wait registration',
      async (first) => {
        const h = await setup(),
          lease = await frozen(h),
          participant = h.host.participant(first);
        await participant.thaw(lease, signal());
        const subscription = await participant.subscribe(h.binding, signal());
        try {
          const before = await participant.observe(h.binding, signal());
          await h.peer
            .participant(first === 'gateway' ? 'entry' : 'gateway')
            .thaw(lease, signal());
          await subscription.wait(before.coverage.cursor, signal());
          expect(
            (await participant.observe(h.binding, signal())).coverage.cursor,
          ).not.toEqual(before.coverage.cursor);
        } finally {
          await subscription.close();
        }
      },
    );

    it('release after the exact predicate snapshot but before wait registration is not consumed as its baseline', async () => {
      const snapshot = latch(),
        release = latch();
      let armed = false,
        commits = 0;
      const source = factory('predicate-snapshot', async () => {
        // subscribe's initial read, then the exact predicate+cursor transaction.
        if (armed && ++commits === 2) {
          snapshot.resolve();
          await release.promise;
        }
      });
      const h = await setup(source.open),
        lease = await frozen(h),
        item = await permit(h, 'gateway');
      await h.host.participant('gateway').thaw(lease, signal());
      armed = true;
      const ready = own(h.host.waitUntilReady(h.rc, item, signal()));
      try {
        expect(
          await Promise.race([snapshot.promise, ready.then(() => 'premature')]),
        ).toBeUndefined();
        await h.peer.participant('entry').thaw(lease, signal());
        release.resolve();
        expect(await ready).toEqual(h.binding);
      } finally {
        release.resolve();
      }
    });

    it('A1 blocks ALL public epoch-changing entrances after only one release; two wake callers share one ready generation', async () => {
      const h = await setup(),
        lease = await frozen(h),
        demand = await permit(h, 'entry');
      h.states.set(h.binding.vmId, 'stopped'); // Synthetic provider fact, not real VM acceptance.
      expect((await h.host.stopFrozen(h.rc, lease, signal())).phase).toBe(
        'stopped',
      );
      expect((await h.store.read(h.rc.actor.id))!.leaseOwner).toBe(null); // no nested public stop lock
      await h.host.participant('gateway').thaw(lease, signal());
      for (const operation of [
        () => h.service.start(h.rc, signal()),
        () => h.service.create(h.rc, signal()),
        () => h.service.prewarm(h.rc, { trigger: 'input' }, signal()),
        () => h.service.delete(h.rc, {}, signal()),
        () => h.service.recoverExpired(h.rc, signal()),
      ])
        await expect(operation()).rejects.toBeDefined();
      const wakeA = own(h.host.wake(h.rc, h.binding, signal())),
        wakeB = own(h.peer.wake(h.rc, h.binding, signal()));
      expect(h.log.filter((value) => value === 'native:start')).toHaveLength(0);
      await h.peer.participant('entry').thaw(lease, signal());
      const [a, b] = await Promise.all([wakeA, wakeB]);
      expect(a).toEqual(b);
      expect(a.leaseEpoch).toBe(h.binding.leaseEpoch + 1);
      expect(h.log.filter((value) => value === 'native:start')).toHaveLength(1);
      expect(a.instanceId).not.toBe(h.binding.instanceId);
      await expect(
        h.host.activate(demand, async () => 'old-envelope', signal()),
      ).rejects.toBeDefined();
      await h.host.finish(demand);
      const next = await h.host.admit(
        h.rc,
        a,
        { participant: 'entry', operationId: randomUUID() },
        signal(),
      );
      handles.push([h.host, next]);
      expect(
        await h.host.activate(
          next,
          async () => 'newly-resolved-envelope-only',
          signal(),
        ),
      ).toBe('newly-resolved-envelope-only');
      await h.host.finish(next);
    });

    it('joined deferred cleanup still releases its exact permit after an authorized VM tombstone', async () => {
      const h = await setup(),
        lease = await frozen(h),
        pending = await permit(h, 'entry');
      h.states.set(h.binding.vmId, 'stopped');
      await h.host.stopFrozen(h.rc, lease, signal());
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
      expect((await h.service.delete(h.rc, {}, signal())).phase).toBe(
        'deleted',
      );
      await h.host.finish(pending);
      expect(await counts(h.rc.actor.id)).toEqual([]);
      expect(h.disks.has(h.binding.vmId)).toBe(true);
      await expect(
        h.peer.admit(
          h.rc,
          h.binding,
          { participant: 'entry', operationId: randomUUID() },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('partial ACK cannot stop; subscription close does not release; stale thaw cannot open the next freeze', async () => {
      const h = await setup(),
        lease = await h.host.issue(h.rc, h.binding, signal());
      await h.host.participant('gateway').freeze(lease, signal());
      const subscription = await h.peer
        .participant('gateway')
        .subscribe(h.binding, signal());
      const closing = own(subscription.close());
      expect(subscription.close()).toBe(closing);
      await closing;
      expect(
        (await h.peer.participant('gateway').observe(h.binding, signal()))
          .state,
      ).toBe('known');
      h.states.set(h.binding.vmId, 'stopped');
      await expect(
        h.host.stopFrozen(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });
      expect(h.log).not.toContain('native:stop');
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
      const next = await h.host.issue(h.rc, h.binding, signal());
      await h.host.participant('gateway').freeze(next, signal());
      expect(await h.peer.participant('gateway').thaw(lease, signal())).toBe(
        'superseded',
      );
      expect(
        await h.peer.participant('gateway').observe(h.binding, signal()),
      ).toMatchObject({ frozen: next });
      await h.host.participant('gateway').thaw(next, signal());
      await h.peer.participant('entry').thaw(next, signal());
    });

    it('latched subscribe/read/wait sees a whole short start/end even when both counts are zero', async () => {
      const h = await setup(),
        participant = h.peer.participant('gateway');
      const subscription = await participant.subscribe(h.binding, signal());
      try {
        const before = await participant.observe(h.binding, signal());
        h.advanceMono(18 * 60_000);
        const item = await permit(h, 'gateway');
        await h.host.finish(item);
        h.advanceMono(2 * 60_000);
        await subscription.wait(before.coverage.cursor, signal());
        const after = await participant.observe(h.binding, signal());
        expect(after).toMatchObject({ state: 'known', active: 0, queued: 0 });
        expect(after.coverage.cursor).not.toEqual(before.coverage.cursor);
        if (after.coverage.state !== 'continuous')
          throw new Error('unexpected gap');
        expect(after.coverage.from).toBe(h.now().toISOString());
        expect(after.coverage.idleSince).toBe(after.coverage.from); // First new idle proof, not 20min old.
      } finally {
        await subscription.close();
      }
    });

    it('issue, peer freeze ACK and demand wake subscribers without resetting the accepted idle candidate', async () => {
      const h = await setup(),
        participant = h.peer.participant('gateway');
      const subscription = await participant.subscribe(h.binding, signal());
      const candidate = advanceIdleCandidate(
        undefined,
        ...(await idleInputs(h, 0)),
      );
      const cancel = new AbortController(),
        reason = new Error('join synthetic demand');
      let mono = 0,
        demand: Promise<unknown> | undefined;
      async function unchanged<T>(operation: () => Promise<T>) {
        const before = await participant.observe(h.binding, signal());
        const result = await operation();
        await subscription.wait(before.coverage.cursor, signal());
        expect(
          (await participant.observe(h.binding, signal())).coverage.cursor,
        ).not.toEqual(before.coverage.cursor);
        mono += 5 * 60_000;
        h.advanceMono(5 * 60_000, false);
        expect(
          advanceIdleCandidate(candidate, ...(await idleInputs(h, mono))),
        ).toEqual(candidate);
        return result;
      }
      try {
        const lease = await unchanged(() =>
          h.host.issue(h.rc, h.binding, signal()),
        );
        await unchanged(() =>
          h.peer.participant('entry').freeze(lease, signal()),
        );
        await unchanged(async () => {
          demand = own(
            h.host.wake(
              h.rc,
              h.binding,
              AbortSignal.any([signal(), cancel.signal]),
            ),
          ).catch((error: unknown) => error);
        });
        h.advanceMono(5 * 60_000, false);
        expect(
          advanceIdleCandidate(
            candidate,
            ...(await idleInputs(h, PERSON_VM_IDLE_MS)),
          )?.mono,
        ).toBe(0);
        expect(h.log).not.toContain('native:stop');
        cancel.abort(reason);
        expect(await demand).toBe(reason);
        await h.host.participant('gateway').thaw(lease, signal());
        await h.peer.participant('entry').thaw(lease, signal());
      } finally {
        cancel.abort(reason);
        await demand;
        await subscription.close();
      }
    });

    it.each(['gateway', 'entry'] as const)(
      'a short accepted %s start/end resets idle even at the same UTC millisecond',
      async (participant) => {
        const h = await setup(),
          before = await idleInputs(h, 0);
        const candidate = advanceIdleCandidate(undefined, ...before);
        h.advanceMono(18 * 60_000, false);
        const item = await permit(h, participant);
        await h.host.activate(
          item,
          async () => 'actual callback joined',
          signal(),
        );
        await h.host.finish(item);
        const after = await idleInputs(h, 18 * 60_000);
        expect(
          after[1].map(
            (coverage) => coverage.state === 'continuous' && coverage.idleSince,
          ),
        ).toEqual(
          before[1].map(
            (coverage) => coverage.state === 'continuous' && coverage.idleSince,
          ),
        );
        expect(after[2]).not.toEqual(before[2]);
        const reset = advanceIdleCandidate(candidate, ...after);
        expect(reset?.mono).toBe(18 * 60_000);
        h.advanceMono(2 * 60_000, false);
        expect(
          advanceIdleCandidate(
            reset,
            ...(await idleInputs(h, PERSON_VM_IDLE_MS)),
          )?.mono,
        ).toBe(18 * 60_000);
        expect(await counts(h.rc.actor.id)).toEqual([]);
      },
    );

    it('candidate continuity still resets on source/gap, monotonic rollback and real hold activity', async () => {
      const h = await setup();
      const candidate = advanceIdleCandidate(
        undefined,
        ...(await idleInputs(h, 0)),
      );
      h.advanceMono(18 * 60_000, false);
      const replaced = await idleInputs(h, 18 * 60_000);
      replaced[1][0] = (
        await h.peer.participant('gateway').observe(h.binding, signal())
      ).coverage;
      expect(advanceIdleCandidate(candidate, ...replaced)?.mono).toBe(
        18 * 60_000,
      );
      const gap = await idleInputs(h, 18 * 60_000);
      gap[1][2] = {
        state: 'unknown',
        cursor: null,
        reason: 'native source gap',
      };
      expect(advanceIdleCandidate(candidate, ...gap)).toBeUndefined();
      h.advanceMono(2 * 60_000, false);
      const fresh = advanceIdleCandidate(
        undefined,
        ...(await idleInputs(h, PERSON_VM_IDLE_MS)),
      );
      expect(fresh?.mono).toBe(PERSON_VM_IDLE_MS);
      h.advanceMono(-60_000, false);
      const rollback = advanceIdleCandidate(
        fresh,
        ...(await idleInputs(h, 19 * 60_000)),
      );
      expect(rollback?.mono).toBe(19 * 60_000);
      const hold = await h.service.acquireHold(
        h.rc,
        h.binding,
        { kind: 'host-operation', operationId: randomUUID() },
        signal(),
      );
      expect(
        advanceIdleCandidate(rollback, ...(await idleInputs(h, 19 * 60_000))),
      ).toBeUndefined();
      h.advanceMono(60_000, false);
      h.advance(1);
      await h.service.releaseHold(h.rc, h.binding, hold, signal());
      expect(
        advanceIdleCandidate(
          rollback,
          ...(await idleInputs(h, PERSON_VM_IDLE_MS)),
        )?.mono,
      ).toBe(PERSON_VM_IDLE_MS);
    });

    it('unknown native producer never gains automatic stop permission from PG/fixture zero or wall-clock time', async () => {
      const h = await setup();
      await h.service.reconcileIdle(h.rc, signal());
      h.advanceMono(7 * 24 * 60 * 60_000);
      expect((await h.service.reconcileIdle(h.rc, signal())).phase).toBe(
        'running',
      );
      const lease = await frozen(h);
      await expect(
        h.host.stopFrozen(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
      expect(h.states.get(h.binding.vmId)).toBe('running');
      expect(h.log).not.toContain('native:stop');
      // No physical stop was committed. Explicit operator reconciliation releases the exact round.
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
      expect(PERSON_VM_IDLE_MS).toBe(20 * 60_000); // Time above is a fixture, not a real wait.
    });

    it('foreign copied handles and wrong tenant authority cannot activate or finish someone else’s permit', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      await expect(
        h.peer.activate(item, async () => 'forbidden', signal()),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });
      expect(() => h.peer.finish(item)).toThrowError('LEASE_LOST');
      const other = context(randomUUID(), h.rc.actor.id);
      await expect(
        h.host.admit(
          other,
          h.binding,
          { participant: 'entry', operationId: randomUUID() },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      await h.host.finish(item);
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('owner PG loss aborts but cannot release the physical fence before blocked provider settlement; explicit recovery uses a new owner', async () => {
      const h = await setup(),
        lease = await frozen(h),
        entered = latch(),
        release = latch();
      h.states.set(h.binding.vmId, 'stopped');
      const originalStop = h.native.stop,
        originalStatus = h.native.status;
      let ownerSignal: AbortSignal | undefined;
      h.native.status = async (binding, owned) => {
        ownerSignal ??= owned;
        return originalStatus(binding, owned);
      };
      h.native.stop = async (binding, owned) => {
        entered.resolve();
        await release.promise;
        await originalStop(binding, owned);
      };
      const stop = own(h.host.stopFrozen(h.rc, lease, signal()));
      const outcome = stop.catch((error: unknown) => error);
      try {
        await entered.promise;
        const [claimed] =
          await db`select lease_owner from person_virtual_machines where person_id=${h.rc.actor.id}`;
        const oldOwner = claimed!.lease_owner;
        const owners =
          await admin`select a.pid from pg_stat_activity a join pg_locks l on a.pid=l.pid
        where a.application_name like ${prefix + '-physicalA-%'} and l.locktype='advisory' and l.granted`;
        expect(owners).toHaveLength(1);
        await admin`select pg_terminate_backend(${owners[0]!.pid})`;
        await expect.poll(() => ownerSignal?.aborted).toBe(true);
        h.advanceMono(90001); // Expiry fixture never fences the pending callback.
        await expect(
          h.peerStore.withLease(
            h.rc.actor.id,
            { now: h.now, ttlMs: 90000 },
            async () => {
              throw new Error('foreign physical callback must never run');
            },
          ),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        await expect(
          h.peer.recoverStop(h.rc, lease, signal()),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        await expect(
          h.host.participant('gateway').thaw(lease, signal()),
        ).rejects.toBeDefined();
        const [stillOwned] =
          await db`select lease_owner,admission_state from person_virtual_machines where person_id=${h.rc.actor.id}`;
        expect(stillOwned!.lease_owner).toBe(oldOwner);
        expect(stillOwned!.admission_state.round.stop).toBe('pending');
        release.resolve();
        await outcome;
        h.native.stop = originalStop;
        expect((await h.host.recoverStop(h.rc, lease, signal())).phase).toBe(
          'stopped',
        );
        const [recovered] =
          await db`select lease_owner,admission_state from person_virtual_machines where person_id=${h.rc.actor.id}`;
        expect(recovered!.lease_owner).toBe(null);
        expect(recovered!.admission_state.round.stop).toBe('confirmed');
        await h.host.participant('gateway').thaw(lease, signal());
        await h.peer.participant('entry').thaw(lease, signal());
        expect((await h.host.wake(h.rc, h.binding, signal())).leaseEpoch).toBe(
          h.binding.leaseEpoch + 1,
        );
      } finally {
        release.resolve();
        await outcome;
        h.native.stop = originalStop;
        h.native.status = originalStatus;
      }
    });

    it('a settled read/freeze owner cannot be upgraded into stop recovery with partial ACKs and accepted work', async () => {
      const h = await setup(),
        item = await permit(h, 'entry');
      const lease = await h.host.issue(h.rc, h.binding, signal());
      await h.host.participant('gateway').freeze(lease, signal());
      h.states.set(h.binding.vmId, 'stopped');
      await settledOrphan(h);
      const before = [...h.log];
      await expect(
        h.host.recoverStop(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(h.log).toEqual(before);
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      // Existing trusted host store API can explicitly fence/release a
      // non-stop owner without touching VM, independent work, or the gate.
      h.advanceMono(90001);
      await h.store.recover(
        h.rc.actor.id,
        { now: h.now, ttlMs: 90000, signal: signal() },
        async (owned) => {
          await owned.guard();
        },
      );
      expect((await h.store.read(h.rc.actor.id))!.leaseOwner).toBe(null);
      expect(h.log).toEqual(before);
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      await h.host.finish(item);
    });

    it('public recoverExpired cannot clean a native-off VM while an independent accepted host permit remains', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      h.states.set(h.binding.vmId, 'stopped');
      await settledOrphan(h);
      const before = [...h.log];
      await expect(
        h.service.recoverExpired(h.rc, signal()),
      ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
      expect(h.log).toEqual(before);
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      await h.host.finish(item);
      h.advanceMono(90001);
      expect((await h.service.recoverExpired(h.rc, signal())).phase).toBe(
        'stopped',
      );
    });

    it('even a persisted unknown-stop recovery must recheck accepted work under its new physical owner', async () => {
      const h = await setup(),
        item = await permit(h, 'entry'),
        lease = await frozen(h);
      // Negative storage-recovery matrix: a stop marker is not proof that a
      // separately durable accepted permit joined. No successful idle stop is claimed.
      await db`update person_virtual_machines set admission_state=jsonb_set(admission_state,'{round,stop}','"unknown"'::jsonb),admission_revision=admission_revision+1 where person_id=${h.rc.actor.id}`;
      h.states.set(h.binding.vmId, 'stopped');
      await settledOrphan(h);
      const before = [...h.log];
      await expect(
        h.host.recoverStop(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
      expect(h.log).toEqual(before);
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      await h.host.finish(item);
      h.advanceMono(90001);
      expect((await h.host.recoverStop(h.rc, lease, signal())).phase).toBe(
        'stopped',
      );
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
    });

    it('revoke failure still attempts stop; unknown physical cleanup cannot thaw or wake', async () => {
      const h = await setup(),
        lease = await frozen(h);
      h.states.set(h.binding.vmId, 'stopped');
      h.egress.revoke = async () => {
        h.log.push('synthetic-revoke-failure');
        throw new Error('synthetic revoke failure');
      };
      await expect(
        h.host.stopFrozen(h.rc, lease, signal()),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
      expect(h.log).toContain('native:stop');
      expect(h.states.get(h.binding.vmId)).toBe('stopped');
      await expect(
        h.peer.participant('entry').thaw(lease, signal()),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
      const caller = new AbortController();
      const wake = own(h.host.wake(h.rc, h.binding, caller.signal));
      const joined = wake.catch((error: unknown) => error);
      caller.abort(
        new Error('client cancelled while unknown cleanup remains closed'),
      );
      await joined;
      expect(h.log.filter((value) => value === 'native:start')).toHaveLength(0);
      const [row] =
        await db`select admission_state from person_virtual_machines where person_id=${h.rc.actor.id}`;
      expect(row!.admission_state.round.stop).toBe('unknown');
    });

    it.each([
      ['queued', 'operation-first'],
      ['queued', 'finish-first'],
      ['active', 'operation-first'],
      ['active', 'finish-first'],
    ] as const)(
      'an entered %s callback rejection retains its permit and rejects recovery: %s',
      async (disposition, order) => {
        const h = await setup(),
          item = await permit(h, 'gateway');
        const entered = latch(),
          release = latch(),
          failure = new Error('actual drain unknown');
        const operation = async () => {
          entered.resolve();
          await release.promise;
          throw failure;
        };
        const active = own(
          disposition === 'active'
            ? h.host.activate(item, operation, signal())
            : h.host.queued(item, operation, signal()),
        );
        const outcome = active.catch((error: unknown) => error);
        await entered.promise;
        if (order === 'operation-first') {
          release.resolve();
          expect(await outcome).toBe(failure); // pending has already settled before finish.
        }
        const closing = own(h.host.finish(item));
        const closed = closing.catch((error: unknown) => error);
        expect(await counts(h.rc.actor.id)).toEqual([
          { disposition, count: 1 },
        ]);
        release.resolve();
        expect(await outcome).toBe(failure);
        expect(await closed).toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        expect(h.host.finish(item)).toBe(closing);
        await expect(
          h.host.recoverPermit(item, signal()),
        ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        expect(await counts(h.rc.actor.id)).toEqual([
          { disposition, count: 1 },
        ]);
      },
    );

    it('an outer queued callback cannot clear an inner activation unknown join by catching its rejection', async () => {
      const h = await setup(),
        item = await permit(h, 'entry');
      const failure = new Error('inner iterator return failed');
      const outcome = await h.host.queued(
        item,
        async (queuedSignal) => {
          try {
            await h.host.activate(
              item,
              async () => {
                throw failure;
              },
              queuedSignal,
            );
            throw new Error('inner must reject');
          } catch (error) {
            return { ok: false as const, error };
          }
        },
        signal(),
      );
      expect(outcome.error).toBe(failure);
      await expect(h.host.finish(item)).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      await expect(h.host.recoverPermit(item, signal())).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
    });

    it.each(['authorization', 'cancellation'] as const)(
      'a failure before callback entry releases after its own resources join: %s',
      async (kind) => {
        const h = await setup(),
          item = await permit(h, 'entry');
        const cancel = new AbortController(),
          reason = new Error('cancel before callback');
        let entered = 0;
        if (kind === 'authorization') h.authorize(false);
        else cancel.abort(reason);
        const outcome = await h.host
          .activate(
            item,
            async () => {
              entered += 1;
            },
            AbortSignal.any([signal(), cancel.signal]),
          )
          .catch((error: unknown) => error);
        expect(entered).toBe(0);
        if (kind === 'authorization')
          expect(outcome).toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        else expect(outcome).toBe(reason);
        await h.host.finish(item);
        expect(await counts(h.rc.actor.id)).toEqual([]);
      },
    );

    it('a business error after actual child join fulfils nested callbacks and is rethrown unchanged outside them', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      const entered = latch(),
        childJoined = latch(),
        failure = new Error('provider returned a normal business failure');
      const consumer = own(
        (async () => {
          const outcome = await h.host.queued(
            item,
            (queuedSignal) =>
              h.host.activate(
                item,
                async () => {
                  entered.resolve();
                  try {
                    throw failure;
                  } catch (error) {
                    await childJoined.promise;
                    return { ok: false as const, error };
                  }
                },
                queuedSignal,
              ),
            signal(),
          );
          await h.host.finish(item);
          if (!outcome.ok) throw outcome.error;
        })(),
      );
      const result = consumer.catch((error: unknown) => error);
      await entered.promise;
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      childJoined.resolve();
      expect(await result).toBe(failure);
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('cooperative cancellation stays active until its actual child joins, then returns a local outcome and preserves the original cancel', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      const entered = latch(),
        aborted = latch(),
        childJoined = latch();
      const cancel = new AbortController(),
        reason = new Error('original caller cancellation');
      const active = own(
        h.host.activate(
          item,
          async (owned) => {
            entered.resolve();
            await new Promise<void>((resolve) => {
              const onAbort = () => {
                aborted.resolve();
                resolve();
              };
              if (owned.aborted) onAbort();
              else owned.addEventListener('abort', onAbort, { once: true });
            });
            await childJoined.promise;
            return { ok: false as const, error: owned.reason as unknown };
          },
          AbortSignal.any([signal(), cancel.signal]),
        ),
      );
      const consumer = own(
        (async () => {
          const outcome = await active;
          await h.host.finish(item);
          if (!outcome.ok) throw outcome.error;
        })(),
      );
      const result = consumer.catch((error: unknown) => error);
      await entered.promise;
      cancel.abort(reason);
      await aborted.promise;
      const closing = own(h.host.finish(item));
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      childJoined.resolve();
      await closing;
      expect(await result).toBe(reason);
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('failed finish write retains an actually joined permit, with explicit same-owner recovery rather than zeroing or TTL steal', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway');
      expect(await h.host.activate(item, async () => 42, signal())).toBe(42);
      const blocking = factory('blocker').open(),
        held = latch(),
        release = latch();
      const key = 817523;
      const owner = own(
        blocking.begin(async (sql) => {
          await sql`select pg_advisory_xact_lock(${key})`;
          held.resolve();
          await release.promise;
        }),
      );
      const ownerOutcome = owner.catch((error: unknown) => error);
      let outcome: Promise<unknown> = Promise.resolve();
      try {
        await Promise.race([held.promise, owner]);
        await db.unsafe(
          `create function fixture_block_delete() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(${key}); return old; end; $$`,
        );
        await db.unsafe(
          'create trigger fixture_block_delete before delete on person_vm_admission_permits for each row execute function fixture_block_delete()',
        );
        const finish = own(h.host.finish(item));
        outcome = finish.catch((error: unknown) => error);
        const pending = () =>
          admin`select pid from pg_stat_activity where application_name like ${prefix + '-physicalA-%'} and wait_event='advisory'`;
        await expect.poll(async () => (await pending()).length).toBe(1);
        const [backend] = await pending();
        await admin`select pg_terminate_backend(${backend!.pid})`;
        expect(await outcome).toBeInstanceOf(Error);
        expect(h.host.finish(item)).toBe(finish);
        expect(await counts(h.rc.actor.id)).toEqual([
          { disposition: 'active', count: 1 },
        ]);
        await expect(
          h.peer.recoverPermit(item, signal()),
        ).rejects.toMatchObject({ code: 'LEASE_LOST' });
        await db.unsafe(
          'drop trigger fixture_block_delete on person_vm_admission_permits',
        );
        release.resolve();
        await owner;
        await h.host.recoverPermit(item, signal());
        expect(await counts(h.rc.actor.id)).toEqual([]);
      } finally {
        release.resolve();
        await ownerOutcome;
        await outcome;
        await blocking.end({ timeout: 0 });
      }
    });

    it('lost admit ACK after a REAL PG commit has no callback; only its settled local issuer can retry that exact operation', async () => {
      let armed = false;
      const source = factory('lost-ack', async () => {
        if (armed) {
          armed = false;
          throw Object.assign(
            new Error('synthetic response lost AFTER actual COMMIT'),
            { code: 'ECONNRESET' },
          );
        }
      });
      const h = await setup(source.open),
        operationId = randomUUID();
      // Initialize the durable projection before injecting the response failure.
      await h.host.participant('gateway').observe(h.binding, signal());
      armed = true;
      await expect(
        h.host.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId },
          signal(),
        ),
      ).rejects.toBeDefined();
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      await expect(
        h.peer.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      const retry = await h.host.admit(
        h.rc,
        h.binding,
        { participant: 'gateway', operationId },
        signal(),
      );
      handles.push([h.host, retry]);
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'queued', count: 1 },
      ]);
      expect(
        await h.host.activate(
          retry,
          async () => 'only-returned-handle-runs',
          signal(),
        ),
      ).toBe('only-returned-handle-runs');
      await h.host.finish(retry);
      expect(await counts(h.rc.actor.id)).toEqual([]);
    });

    it('retries a committed entry insert without an acknowledgement before any new entry activity can dispatch', async () => {
      let armed = false;
      const source = factory('entry-ack', async () => {
        if (!armed) return;
        armed = false;
        throw Object.assign(
          Error('fixture lost entry commit acknowledgement'),
          {
            code: 'ECONNRESET',
          },
        );
      });
      const h = await setup(source.open);
      const retained = await permit(h, 'entry');
      armed = true;
      await expect(
        h.host.admit(
          h.rc,
          h.binding,
          { participant: 'entry', operationId: randomUUID() },
          signal(),
        ),
      ).rejects.toThrow('fixture lost entry commit acknowledgement');
      const permits =
        () => db`select permit_id,disposition from person_vm_admission_permits
        where person_id=${h.binding.personId} and participant='entry' order by permit_id`;
      const before = await permits();
      expect(before).toHaveLength(2);
      expect(before.every((row) => row.disposition === 'queued')).toBe(true);
      const retry = await permit(h, 'entry');
      expect(await permits()).toEqual(
        expect.arrayContaining([
          { permit_id: retained.permitId, disposition: 'queued' },
          { permit_id: retry.permitId, disposition: 'queued' },
        ]),
      );
      expect(await permits()).toHaveLength(2);
      expect(
        await h.host.activate(
          retry,
          async () => 'only the returned permit dispatches',
          signal(),
        ),
      ).toBe('only the returned permit dispatches');
      await h.host.finish(retry);
      await h.host.finish(retained);
      expect(await permits()).toEqual([]);
    });

    it('a real COMMIT followed by PG loss joins its actual delivery before end and never issues a post-close rollback', async () => {
      const committed = latch(),
        closed = latch(),
        release = latch();
      let armed = false,
        name = '',
        delivered = false,
        settled = false;
      const source = factory(
        'commit-join',
        async (currentName) => {
          if (!armed) return;
          armed = false;
          name = currentName;
          committed.resolve();
          await release.promise;
          delivered = true;
        },
        (currentName) => {
          if (currentName === name) closed.resolve();
        },
      );
      const h = await setup(source.open),
        operationId = randomUUID();
      armed = true;
      const admission = own(
        h.host.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId },
          signal(),
        ),
      );
      const outcome = own(
        admission.then(
          (value) => {
            settled = true;
            return value;
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        ),
      );
      try {
        await committed.promise;
        const [backend] =
          await admin`select pid from pg_stat_activity where application_name=${name}`;
        expect(backend).toBeDefined();
        await admin`select pg_terminate_backend(${backend!.pid})`;
        await closed.promise;
        await expect(
          h.peer.admit(
            h.rc,
            h.binding,
            { participant: 'gateway', operationId },
            signal(),
          ),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        expect(settled).toBe(false);
        expect(source.events).not.toContain(name + ':end');
        release.resolve();
        expect(await outcome).toBeInstanceOf(Error);
        expect(delivered).toBe(true);
        const tail = source.events
          .slice(source.events.indexOf(name + ':close') + 1)
          .filter((event) => event.startsWith(name + ':'));
        expect(tail).toEqual([name + ':end']);
        expect(await counts(h.rc.actor.id)).toEqual([
          { disposition: 'queued', count: 1 },
        ]);
        const retry = await h.host.admit(
          h.rc,
          h.binding,
          { participant: 'gateway', operationId },
          signal(),
        );
        handles.push([h.host, retry]);
        await h.host.finish(retry);
      } finally {
        release.resolve();
        await outcome;
      }
    });

    it('LISTEN close joins real UNLISTEN before end, preserves its first failure and closes the owner', async () => {
      const failure = new Error(
          'synthetic failure AFTER real UNLISTEN acknowledgement',
        ),
        closed = latch();
      let listenName = '';
      const source = factory(
        'listen-close',
        undefined,
        (name) => {
          if (name === listenName) closed.resolve();
        },
        failure,
      );
      const h = await setup(source.open);
      const subscription = await h.host
        .participant('gateway')
        .subscribe(h.binding, signal());
      listenName = source.events
        .find((event) => event.endsWith(':listen'))!
        .slice(0, -':listen'.length);
      const closing = own(subscription.close());
      expect(subscription.close()).toBe(closing);
      await expect(closing).rejects.toBe(failure);
      await closed.promise;
      expect(source.events.indexOf(listenName + ':unlisten')).toBeLessThan(
        source.events.indexOf(listenName + ':end'),
      );
      expect(
        source.events.filter((event) => event === listenName + ':end'),
      ).toHaveLength(1);
    });

    it('retires six joined entries on an actual PG feed disconnect and reopens the same VM', async () => {
      const notifyApplication = 'entry-retirement-' + randomUUID();
      const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
      url.searchParams.set('application_name', notifyApplication);
      const feeds: ReturnType<typeof createDEntryAuthorityFeed>[] = [];
      const openFeed = () => {
        const feed = createDEntryAuthorityFeed(url.toString());
        feeds.push(feed);
        return feed;
      };
      let feed = openFeed();
      const join = latch();
      const sql = factory('entry-feed');
      try {
        const h = await setup(
          sql.open,
          undefined,
          (personId, changed, active) => {
            if (!feed.available) feed = openFeed();
            return watchPersonVmEntryAdmission(personId, changed, active, feed);
          },
        );
        const entries = [];
        for (let index = 0; index < 6; index++)
          entries.push(await permit(h, 'entry'));
        const activities = entries.map((entry) => {
          const entered = latch();
          const cancelled = latch();
          const active = own(
            h.host.activate(
              entry,
              async (signal) => {
                signal.addEventListener('abort', () => cancelled.resolve(), {
                  once: true,
                });
                entered.resolve();
                await join.promise;
                return { cancelled: signal.aborted };
              },
              signal(),
            ),
          );
          return { entered, cancelled, active };
        });
        await Promise.all(activities.map(({ entered }) => entered.promise));
        expect(await counts(h.binding.personId)).toEqual([
          { disposition: 'active', count: 6 },
        ]);
        const backends = await admin<
          { pid: number }[]
        >`select pid from pg_stat_activity where application_name=${notifyApplication}`;
        expect(backends).toHaveLength(1);
        await admin`select pg_terminate_backend(${backends[0]!.pid})`;
        await Promise.all(activities.map(({ cancelled }) => cancelled.promise));
        const finished = entries.map((entry) => own(h.host.finish(entry)));
        expect(await counts(h.binding.personId)).toEqual([
          { disposition: 'active', count: 6 },
        ]);
        join.resolve();
        expect(
          await Promise.all(activities.map(({ active }) => active)),
        ).toEqual(entries.map(() => ({ cancelled: true })));
        await Promise.all(finished);
        expect(await counts(h.binding.personId)).toEqual([]);
        expect(sql.events.filter((event) => event.endsWith(':listen'))).toEqual(
          [],
        );
        const retry = await permit(h, 'entry');
        await expect(
          h.host.activate(retry, async () => h.binding, signal()),
        ).resolves.toEqual(h.binding);
        await h.host.finish(retry);
        expect(feeds).toHaveLength(2);
        expect(await counts(h.binding.personId)).toEqual([]);
      } finally {
        join.resolve();
        await Promise.all(feeds.map((owner) => owner.close()));
      }
    });

    it('retains the entry when its listener client does not confirm end', async () => {
      const failure = Error('fixture client end acknowledgement lost');
      const source = factory(
        'entry-end',
        undefined,
        undefined,
        undefined,
        failure,
      );
      const h = await setup(source.open);
      const entry = await permit(h, 'entry');
      await expect(
        h.host.activate(entry, async () => 'joined native work', signal()),
      ).rejects.toBe(failure);
      await expect(h.host.finish(entry)).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      await expect(h.host.recoverPermit(entry, signal())).rejects.toMatchObject(
        { code: 'CLEANUP_INCOMPLETE' },
      );
      expect(await counts(h.binding.personId)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
    });

    it('epoch/revocation invalidation cancels a tracked transport but finish still joins it before releasing durable activity', async () => {
      const h = await setup(),
        item = await permit(h, 'gateway'),
        entered = latch(),
        release = latch();
      let ownedSignal: AbortSignal | undefined;
      const active = own(
        h.host.activate(
          item,
          async (owned) => {
            ownedSignal = owned;
            entered.resolve();
            await release.promise;
          },
          signal(),
        ),
      );
      await entered.promise;
      // Simulate a trusted future revocation producer; no organization API is implemented here.
      await db`update person_virtual_machines set admission_version=${randomUUID()},
      admission_state=jsonb_set(admission_state,'{revoked}',${db.json('fixture-canonical-source')}::jsonb)
      where person_id=${h.rc.actor.id}`;
      await expect.poll(() => ownedSignal?.aborted).toBe(true);
      const finish = own(h.host.finish(item));
      expect(await counts(h.rc.actor.id)).toEqual([
        { disposition: 'active', count: 1 },
      ]);
      release.resolve();
      await active;
      await finish;
      await expect(h.service.start(h.rc, signal())).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      await expect(
        h.peer.admit(
          h.rc,
          h.binding,
          { participant: 'entry', operationId: randomUUID() },
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    });

    it('the actual public start owner aborts on shared revocation; a late provider start cannot revive the VM', async () => {
      const h = await setup();
      h.states.set(h.binding.vmId, 'stopped');
      await h.service.stop(h.rc, signal());
      const entered = latch(),
        release = latch(),
        original = h.native.start;
      let ownerSignal: AbortSignal | undefined;
      const runtimeStarts = h.log.filter(
        (item) => item === 'runtime:start',
      ).length;
      h.native.start = async (binding, owned) => {
        ownerSignal = owned;
        entered.resolve();
        await release.promise;
        await original(binding, signal()); // Intentionally ignore abort to model late external completion.
      };
      const start = own(h.service.start(h.rc, signal())),
        outcome = start.catch((error: unknown) => error);
      try {
        await entered.promise;
        await db`update person_virtual_machines set admission_version=${randomUUID()},
        admission_state=jsonb_set(admission_state,'{revoked}',${db.json('fixture-canonical-disable')}::jsonb)
        where person_id=${h.rc.actor.id}`;
        await expect.poll(() => ownerSignal?.aborted).toBe(true);
        release.resolve();
        expect(await outcome).toBeInstanceOf(Error);
        expect(h.states.get(h.binding.vmId)).toBe('stopped');
        expect(h.log.filter((item) => item === 'runtime:start')).toHaveLength(
          runtimeStarts,
        );
        expect(h.disks.has(h.binding.vmId)).toBe(true);
        expect(h.log).not.toContain('disk:delete');
        await expect(
          h.peerService.prewarm(h.rc, { trigger: 'page' }, signal()),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      } finally {
        release.resolve();
        await outcome;
        h.native.start = original;
      }
    });

    it('phase-independent assertLease/read assertions can reenter an owned final callback; a nested same-person mutation cannot', async () => {
      const h = await setup(),
        lease = await frozen(h);
      await db`update person_virtual_machines set phase='starting' where person_id=${h.rc.actor.id}`;
      await h.host.withLease(
        lease,
        async (owned) => {
          await h.host.assertLease(lease, owned);
          await h.peer.participant('gateway').assertFrozen(lease, owned);
          await h.peer.participant('entry').assertFrozen(lease, owned);
          await expect(
            h.host.withLease(
              lease,
              async () => {
                throw new Error('must not enter');
              },
              owned,
            ),
          ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        },
        signal(),
      );
      await db`update person_virtual_machines set phase='running' where person_id=${h.rc.actor.id}`;
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
    });

    it('wake never returns an unauthenticated/401-like readiness fixture as ready', async () => {
      const h = await setup(),
        lease = await frozen(h);
      h.states.set(h.binding.vmId, 'stopped');
      await h.host.stopFrozen(h.rc, lease, signal());
      await h.host.participant('gateway').thaw(lease, signal());
      await h.peer.participant('entry').thaw(lease, signal());
      h.setReadiness({
        authenticated: false,
        editorReady: false,
        canSend: false,
      });
      await expect(
        h.host.wake(h.rc, h.binding, signal()),
      ).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY' });
      expect(h.states.get(h.binding.vmId)).toBe('stopped');
    });

    it('a pending deferred request retains its exact old release receipt across another same-binding freeze and a later generation', async () => {
      const snapshot = latch(),
        release = latch();
      let armed = false,
        commits = 0;
      const source = factory('late-receipt', async () => {
        // Old binding subscribe rolls back; then old receipt and current gate commit.
        if (armed && ++commits === 2) {
          snapshot.resolve();
          await release.promise;
        }
      });
      const h = await setup(source.open),
        first = await frozen(h),
        pending = await permit(h, 'gateway');
      await h.host.participant('gateway').thaw(first, signal());
      await h.peer.participant('entry').thaw(first, signal());
      const second = await frozen(h);
      h.states.set(h.binding.vmId, 'stopped');
      await h.host.stopFrozen(h.rc, second, signal());
      await h.host.participant('gateway').thaw(second, signal());
      await h.peer.participant('entry').thaw(second, signal());
      const ready = await h.host.wake(h.rc, h.binding, signal());
      const current = await h.host.issue(h.rc, ready, signal());
      await h.host.participant('gateway').freeze(current, signal());
      await h.peer.participant('entry').freeze(current, signal());
      await h.host.participant('gateway').thaw(current, signal());
      armed = true;
      const resumed = own(h.host.waitUntilReady(h.rc, pending, signal()));
      try {
        expect(
          await Promise.race([
            snapshot.promise,
            resumed.then(() => 'premature'),
          ]),
        ).toBeUndefined();
        await h.peer.participant('entry').thaw(current, signal());
        release.resolve();
        expect(await resumed).toEqual(ready);
        expect(h.log.filter((value) => value === 'native:start')).toHaveLength(
          1,
        );
      } finally {
        release.resolve();
      }
      await h.host.finish(pending);
      expect(
        (await h.host.participant('gateway').observe(ready, signal())).state,
      ).toBe('known');
    });
  },
);
