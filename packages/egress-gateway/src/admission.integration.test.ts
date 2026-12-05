/** Real PG admission and HTTP egress. Native VM/disk/readiness and upstream are
 * explicit fixtures; a separate connection can witness conflicting locks. */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PersonVmService,
  PostgresPersonVmStore,
  type PersonVmAdmissionBoundary,
  type PersonVmAdmissionPermit,
  type PersonVmAdmissionObservation,
  type PersonVmSqlFactory,
} from '@allrice/person-vm';
import { context, harness } from '../../person-vm/src/test-support.ts';
import { assertRuntimeFixtureDatabase } from '../../database/src/runtime-fixture-database.ts';
import { createEgressGateway } from './gateway.ts';
import type { GuestEgressAccess } from './contract.ts';

function latch<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
type Known = Extract<PersonVmAdmissionObservation, { state: 'known' }>;
suite('egress frozen admission through real PG owner and HTTP', () => {
  let admin: postgres.Sql, schema: string, caller: AbortController;
  const clients = new Set<postgres.Sql>();
  const cleanup: (() => Promise<unknown>)[] = [];
  const releases: (() => void)[] = [];
  beforeEach(async () => {
    caller = new AbortController();
    const url = process.env.ALLRICE_TEST_DATABASE_URL!;
    assertRuntimeFixtureDatabase(new URL(url));
    admin = postgres(url, { max: 1, onnotice: () => {} });
    schema = 'met269_' + randomUUID().replaceAll('-', '');
    await admin.unsafe(`create schema "${schema}"`);
    const db = open();
    for (const name of [
      '0247_person_virtual_machines.sql',
      '0250_person_vm_admission.sql',
      '0259_person_vm_verified_web_slot_capacity.sql',
    ])
      await db.unsafe(
        await readFile(
          new URL('../../database/migrations/' + name, import.meta.url),
          'utf8',
        ),
      );
  });
  afterEach(async () => {
    caller.abort();
    for (const release of releases.splice(0)) release();
    const results = await Promise.allSettled(
      cleanup.splice(0).map((fn) => fn()),
    );
    await Promise.all([...clients].map((db) => db.end({ timeout: 0 })));
    clients.clear();
    await admin.unsafe(`drop schema "${schema}" cascade`);
    await admin.end({ timeout: 0 });
    expect(results.filter((v) => v.status === 'rejected')).toEqual([]);
  });
  function open() {
    const db = postgres(process.env.ALLRICE_TEST_DATABASE_URL!, {
      max: 1,
      onnotice: () => {},
      connection: { search_path: schema },
    });
    clients.add(db);
    return db;
  }
  async function setup(managedDeadline?: AbortSignal) {
    const openSql: PersonVmSqlFactory = open;
    const store = new PostgresPersonVmStore(openSql);
    const ports = harness(store);
    const rc = context();
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    let access!: GuestEgressAccess;
    let installedMount!: string;
    const admitted = latch<PersonVmAdmissionPermit>();
    const waiting = latch<void>();
    const finished = latch<void>();
    const secondFinished = latch<void>();
    let finishCount = 0;
    const readyEntered = latch<void>(),
      readyAllowed = latch<void>();
    releases.push(() => readyAllowed.resolve());
    let blockReady = false;
    let changedReady = false;
    const events: string[] = [];
    const finishErrors: unknown[] = [];
    let waitSignal: AbortSignal | undefined;
    let beforeActivate: (() => Promise<void>) | undefined;
    let managedCalls = 0;
    const receivedSignals: AbortSignal[] = [];
    const vm = new PersonVmService({
      ...ports.options,
      egress: {
        prepare: (...args) => gateway.prepare(...args),
        assertActive: (...args) => gateway.assertActive(...args),
        revoke: (...args) => gateway.revoke(...args),
      },
      runtime: {
        ...ports.runtime,
        readiness: async (binding, signal) => {
          if (blockReady) {
            readyEntered.resolve();
            await readyAllowed.promise;
            signal.throwIfAborted();
          }
          return ports.runtime.readiness(binding, signal);
        },
      },
    });
    const host = vm.createAdmissionHost({ openSql });
    const peerVm = new PersonVmService({
      ...ports.options,
      store: new PostgresPersonVmStore(openSql),
    });
    const peer = peerVm.createAdmissionHost({ openSql });
    const permits: PersonVmAdmissionPermit[] = [];
    const boundary: PersonVmAdmissionBoundary = {
      async admit(...args) {
        events.push('admit');
        const permit = await host.admit(...args);
        permits.push(permit);
        admitted.resolve(permit);
        return permit;
      },
      queued: (...args) => host.queued(...args),
      async activate(permit, operation, signal) {
        if (beforeActivate) await beforeActivate();
        return host.activate(permit, operation, signal);
      },
      async waitUntilReady(...args) {
        waitSignal = args[2];
        waiting.resolve();
        const ready = await host.waitUntilReady(...args);
        // Contract-edge fixture: actual PG exact thaw + ready above, but a VM
        // owner may return a different generation. Never authorize its use here.
        return changedReady
          ? {
              ...ready,
              instanceId: randomUUID(),
              leaseEpoch: ready.leaseEpoch + 1,
            }
          : ready;
      },
      async finish(permit) {
        try {
          await host.finish(permit);
          events.push('finished');
          finishCount++;
          if (finishCount === 2) secondFinished.resolve();
        } catch (error) {
          finishErrors.push(error);
          throw error;
        } finally {
          finished.resolve();
        }
      },
    };
    const upstream = vi.fn(async () => ({
      status: 200,
      contentType: 'text/plain',
      body: Buffer.from('fixture'),
    }));
    async function deliverManaged(response: ServerResponse) {
      managedCalls++;
      response.end('managed');
    }
    const gateway = createEgressGateway({
      vm,
      admission: boundary,
      authority: {
        context: async (_binding, signal) => {
          events.push('authorize');
          receivedSignals.push(signal);
          return rc;
        },
        allow: async () => {},
      },
      transport: { read: upstream },
      revokeModel: async () => {},
      policy: {
        routes: [
          {
            id: 'read',
            path: '/read',
            origins: ['https://example.test'],
            target: () => new URL('https://example.test/file'),
            maxResponseBytes: 100,
            timeoutMs: 5000,
            validate: () => {},
          },
        ],
      },
      services: [
        {
          id: 'managed',
          path: '/managed',
          method: 'POST',
          admissionOwner: 'service',
          // This fixture models the service boundary, not real assertCall/native model proof.
          ...(managedDeadline
            ? {
                resolve: async () => ({
                  context: rc,
                  deadline: managedDeadline,
                  dispatch: deliverManaged,
                }),
              }
            : { handle: (_request, response) => deliverManaged(response) }),
        },
      ],
      provisioner: {
        endpoint: async () => ({
          host: '127.0.0.1',
          port,
          guestOrigin: `http://127.0.0.1:${port}`,
        }),
        install: async (_binding, mount, value) => {
          installedMount = mount;
          access = value;
        },
        remove: async () => {},
      },
    });
    await vm.prewarm(rc, { trigger: 'page' }, caller.signal);
    const binding = await vm.resolve(rc, caller.signal);
    const receipt = await gateway.prepare(
      binding,
      { gatewayPorts: [port], mount: installedMount },
      caller.signal,
    );
    cleanup.push(() =>
      gateway.revoke(receipt, 'stop', new AbortController().signal),
    );
    const participant = peer.participant('gateway'),
      entry = peer.participant('entry');
    async function observe(predicate: (value: Known) => boolean) {
      const subscription = await participant.subscribe(binding, caller.signal);
      try {
        for (;;) {
          const value = await participant.observe(binding, caller.signal);
          if (value.state !== 'known') throw Error(value.reason);
          if (predicate(value)) return value;
          await subscription.wait(value.coverage.cursor, caller.signal);
        }
      } finally {
        await subscription.close();
      }
    }
    let physicalRelease: (() => void) | undefined;
    let physicalWork: Promise<unknown> | undefined;
    async function freeze() {
      const lease = await host.issue(rc, binding, caller.signal);
      await host.participant('gateway').freeze(lease, caller.signal);
      await entry.freeze(lease, caller.signal);
      const entered = latch<void>(),
        release = latch<void>();
      physicalRelease = () => release.resolve();
      releases.push(physicalRelease);
      physicalWork = host.withLease(
        lease,
        async () => {
          entered.resolve();
          await release.promise;
        },
        caller.signal,
      );
      void physicalWork.catch(() => {});
      cleanup.push(async () => {
        release.resolve();
        await physicalWork;
      });
      await entered.promise;
      return lease;
    }
    function request(path = '/read', signal = caller.signal) {
      const promise = fetch(access.origin + path, {
        method: path === '/managed' ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + access.capability },
        signal,
      }).then(async (response) => ({
        status: response.status,
        body: await response.text(),
      }));
      void promise.catch(() => {});
      return promise;
    }
    return {
      host,
      vm,
      rc,
      binding,
      participant,
      entry,
      permits,
      admitted,
      waiting,
      finished,
      secondFinished,
      readyEntered,
      readyAllowed,
      upstream,
      receivedSignals,
      observe,
      freeze,
      request,
      get waitSignal() {
        return waitSignal;
      },
      get managedCalls() {
        return managedCalls;
      },
      async releasePhysical() {
        physicalRelease?.();
        await physicalWork;
      },
      changedReady() {
        changedReady = true;
      },
      events,
      finishErrors,
      blockReady() {
        blockReady = true;
      },
      holdQueued() {
        const hold = latch<void>(),
          entered = latch<void>();
        releases.push(() => hold.resolve());
        beforeActivate = async () => {
          entered.resolve();
          await hold.promise;
        };
        return { hold, entered };
      },
    };
  }
  async function expectDeferred(
    f: Awaited<ReturnType<typeof setup>>,
    response: ReturnType<typeof f.request>,
  ) {
    const event = await Promise.race([
      f.waiting.promise.then(() => 'deferred'),
      response.then(() => 'http-returned'),
    ]);
    expect(event, 'freeze must wait, not fail HTTP before deferred').toBe(
      'deferred',
    );
    expect(await f.observe((v) => v.deferred === 1)).toMatchObject({
      queued: 0,
      active: 0,
      deferred: 1,
    });
    expect(f.upstream).not.toHaveBeenCalled();
  }
  it('F1 preserves pre-freeze queued work and defers new requests without 403/502', async () => {
    const f = await setup();
    const hold = f.holdQueued();
    const old = f.request();
    await hold.entered.promise;
    await f.freeze();
    expect(await f.observe((v) => v.queued === 1)).toMatchObject({
      queued: 1,
      deferred: 0,
    });
    hold.hold.resolve();
    expect(await old).toMatchObject({ status: 200, body: 'fixture' });
    await f.finished.promise;
    expect(f.upstream).toHaveBeenCalledTimes(1);
    const pending = f.request();
    const event = await Promise.race([
      f.waiting.promise.then(() => 'deferred'),
      pending.then(() => 'returned'),
    ]);
    expect(event, 'new frozen request must enter deferred').toBe('deferred');
    expect(await f.observe((v) => v.deferred === 1)).toMatchObject({
      queued: 0,
      active: 0,
    });
    expect(f.upstream).toHaveBeenCalledTimes(1);
  });
  it('F2 same binding waits for both releases and ready, then fresh admission performs first IO', async () => {
    const f = await setup();
    const lease = await f.freeze();
    f.blockReady();
    let returned = false;
    const pending = f.request().then((value) => {
      returned = true;
      return value;
    });
    await expectDeferred(f, pending);
    await f.releasePhysical();
    expect(
      await f.participant.thaw({ ...lease, version: 'wrong' }, caller.signal),
    ).toBe('superseded');
    await f.participant.thaw(lease, caller.signal);
    expect(await f.observe((v) => v.deferred === 1)).toMatchObject({
      active: 0,
    });
    expect(returned).toBe(false);
    await f.entry.thaw(lease, caller.signal);
    await f.readyEntered.promise;
    expect(
      returned,
      'actual ready must complete before finishing deferred demand',
    ).toBe(false);
    expect(f.upstream).not.toHaveBeenCalled();
    f.readyAllowed.resolve();
    expect(await pending).toMatchObject({ status: 200, body: 'fixture' });
    await f.secondFinished.promise;
    await f.observe(
      (v) => v.active === 0 && v.queued === 0 && v.deferred === 0,
    );
    expect(f.events).toEqual([
      'authorize',
      'admit',
      'finished',
      'authorize',
      'admit',
      'finished',
    ]);
    expect(f.upstream).toHaveBeenCalledTimes(1);
    expect(f.permits.map((p) => p.disposition)).toEqual(['deferred', 'queued']);
  });
  it('F4 changed ready binding cancels old read without fresh admission or IO', async () => {
    const f = await setup();
    const lease = await f.freeze();
    f.changedReady();
    const pending = f.request();
    await expectDeferred(f, pending);
    await f.releasePhysical();
    await f.participant.thaw(lease, caller.signal);
    await f.entry.thaw(lease, caller.signal);
    const result = await pending;
    expect(result.status).toBe(403);
    expect(JSON.parse(result.body)).toEqual({ code: 'STALE_BINDING' });
    expect(f.permits.map((p) => p.disposition)).toEqual(['deferred']);
    expect(f.upstream).not.toHaveBeenCalled();
    await f.finished.promise;
    expect(await f.observe(() => true)).toMatchObject({
      active: 0,
      queued: 0,
      deferred: 0,
    });
  });
  it('F3 cancellation reaches deferred wait and joins it without thaw or dispatch', async () => {
    const f = await setup();
    const lease = await f.freeze();
    const cancel = new AbortController();
    const pending = f.request('/read', cancel.signal);
    await expectDeferred(f, pending);
    cancel.abort();
    await expect(pending).rejects.toThrow();
    await expect
      .poll(() => f.waitSignal?.aborted, { timeout: 1000 })
      .toBe(true);
    await f.finished.promise;
    const value = await f.observe((v) => v.deferred === 0);
    expect(value).toMatchObject({ active: 0, queued: 0, frozen: lease });
    expect(f.upstream).not.toHaveBeenCalled();
  });
  it('F5 cancellation after queued callback enters but before activation releases joined permit', async () => {
    const f = await setup();
    const hold = f.holdQueued();
    const cancel = new AbortController();
    const pending = f.request('/read', cancel.signal);
    await hold.entered.promise;
    cancel.abort();
    await expect(pending).rejects.toThrow();
    await expect
      .poll(() => f.receivedSignals[0]?.aborted, { timeout: 1000 })
      .toBe(true);
    hold.hold.resolve();
    await f.finished.promise;
    expect(
      f.finishErrors,
      'pre-activation cancellation has no unknown child',
    ).toEqual([]);
    expect(await f.observe(() => true)).toMatchObject({
      active: 0,
      queued: 0,
      deferred: 0,
    });
    expect(f.upstream).not.toHaveBeenCalled();
  });
  it('managed service receives qualified frozen ingress without an egress permit', async () => {
    const f = await setup();
    await f.freeze();
    expect(await f.request('/managed')).toMatchObject({ status: 200 });
    expect(f.managedCalls).toBe(1);
    expect(f.permits).toEqual([]);
    expect(await f.observe(() => true)).toMatchObject({
      queued: 0,
      active: 0,
      deferred: 0,
    });
  });
  it('qualifies managed HTTP ingress while a model transaction shares the physical VM row', async () => {
    const f = await setup();
    await f.vm.assertAdmissionBinding(f.rc, f.binding, caller.signal);
    const pinned = latch();
    const release = latch();
    const db = open();
    const pin = db.begin(async (tx) => {
      await tx`select person_id from person_virtual_machines
        where person_id=${f.binding.personId} for share`;
      pinned.resolve();
      await release.promise;
    });
    try {
      await Promise.race([pinned.promise, pin]);
      await expect(
        f.request('/managed', AbortSignal.timeout(3_000)),
      ).resolves.toMatchObject({ status: 200, body: 'managed' });
      expect(f.permits).toEqual([]);
    } finally {
      release.resolve();
      await pin;
    }
  });
  it('rechecks a revocation already being written before managed HTTP dispatch', async () => {
    const f = await setup();
    await f.vm.assertAdmissionBinding(f.rc, f.binding, caller.signal);
    const written = latch<number>();
    const release = latch();
    const db = open();
    const writer = db.begin(async (tx) => {
      const [owner] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      await tx`update person_virtual_machines
        set admission_state=jsonb_set(admission_state,'{revoked}',to_jsonb('test-revocation'::text))
        where person_id=${f.binding.personId}`;
      written.resolve(owner!.pid);
      await release.promise;
    });
    let pending: ReturnType<typeof f.request> | undefined;
    try {
      const pid = await Promise.race([written.promise, writer]);
      if (pid === undefined) throw Error('Missing revocation writer');
      pending = f.request('/managed');
      const observer = open();
      await Promise.race([
        expect
          .poll(async () => {
            const [row] = await observer<{ waiting: boolean }[]>`select exists(
            select 1 from pg_stat_activity where ${pid}::int=any(pg_blocking_pids(pid))
          ) as waiting`;
            return row?.waiting;
          })
          .toBe(true),
        pending.then(() => {
          throw Error('Managed HTTP returned before the revocation committed');
        }),
      ]);
      release.resolve();
      await writer;
      expect(await pending).toMatchObject({ status: 502 });
      expect(f.managedCalls).toBe(0);
    } finally {
      release.resolve();
      await writer;
      await pending?.catch(() => {});
    }
  });
  it('honors the managed read deadline while real VM admission is locked', async () => {
    const deadline = new AbortController();
    const f = await setup(deadline.signal);
    const locked = latch<number>();
    const release = latch();
    const writer = open().begin(async (tx) => {
      await tx`select person_id from person_virtual_machines
        where person_id=${f.binding.personId} for no key update`;
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      locked.resolve(row!.pid);
      await release.promise;
    });
    try {
      const pid = await Promise.race([locked.promise, writer]);
      if (pid === undefined) throw Error('Missing VM lock owner');
      const pending = f.request('/managed');
      const observer = open();
      await vi.waitFor(
        async () => {
          const [blocked] = await observer<
            { waiting: boolean }[]
          >`select exists(
          select 1 from pg_stat_activity where ${pid}::int=any(pg_blocking_pids(pid))
        ) as waiting`;
          expect(blocked?.waiting).toBe(true);
        },
        { timeout: 1_000, interval: 10 },
      );
      deadline.abort(new DOMException('Read deadline', 'TimeoutError'));
      let response: Awaited<typeof pending> | undefined;
      void pending.then(
        (value) => {
          response = value;
        },
        () => {},
      );
      await vi.waitFor(
        () => {
          expect(response).toMatchObject({
            status: 502,
            body: '{"code":"UNAVAILABLE"}',
          });
        },
        { timeout: 1_000 },
      );
      expect(f.managedCalls).toBe(0);
      expect(f.permits).toEqual([]);
    } finally {
      deadline.abort();
      release.resolve();
      await writer;
    }
  });
});
