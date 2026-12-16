import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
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
import {
  createEgressGateway,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import {
  createModelGateway,
  createNativeModelCallReferences,
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
  GatewayLlmAdapter,
  ModelGatewayError,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import {
  PersonVmError,
  PersonVmService,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { createMcpFixtureDatabase as postgres } from '../../../../../packages/database/src/mcp-execution.fixture.ts';
import { assertRuntimeFixtureDatabase } from '../../../../../packages/database/src/runtime-fixture-database.ts';
import {
  deferred,
  modelBinding,
  nativeProviderFixture,
  upstreamFixture,
} from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  context,
  harness,
} from '../../../../../packages/person-vm/src/test-support.ts';
import {
  createManagedStream,
  createModelStreamService,
  proveManagedAttempt,
  sameManagedRecipient,
  type ManagedStreamSelection,
} from './managed-stream.js';

const unauthorized = () => new ModelGatewayError('AUTHORIZATION_DENIED');
const token = () => randomBytes(32).toString('base64url');
const header = 'x-allrice-managed-model-selection';
const selection = (offer: string): ManagedStreamSelection => ({
  offer,
  locator: {
    sessionId: 'root',
    scopeId: randomUUID(),
    requestId: randomUUID(),
    messageId: randomUUID(),
    turn: 1,
    sequence: 5,
  },
  recipient: token(),
  sessionId: 'root',
  adapterId: 'a'.repeat(64),
  provider: 'openai',
  model: 'fixture-model',
  modelChoice: null,
});
const encode = (value: ManagedStreamSelection) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function openCarrier(
  registry: ReturnType<typeof createManagedStream>,
  binding: ModelCallBinding['vm'],
  signal: AbortSignal,
) {
  return registry.openCarrier(
    {
      adapterId: 'a'.repeat(64),
      carrier: randomUUID(),
      host: { ...binding, generation: randomUUID() },
      jobId: randomUUID(),
    },
    signal,
  );
}

it('accepts only an exact v2 acknowledgement or a positive legacy acknowledgement', () => {
  const signal = new AbortController().signal;
  const registry = createManagedStream(signal);
  const vm = modelBinding().vm;
  const first = openCarrier(registry, vm, signal);
  const next = openCarrier(registry, vm, signal);
  expect(first.confirm(first.proof)).toBe(false);
  expect(next.confirm(false)).toBe(false);
  expect(next.confirm(next.proof)).toBe(false);
  const missing = openCarrier(registry, vm, signal);
  expect(missing.confirm(null)).toBe(false);
  expect(missing.confirm(missing.proof)).toBe(false);
  const foreign = openCarrier(registry, vm, signal);
  expect(foreign.confirm({ ...foreign.proof, worker: randomUUID() })).toBe(
    false,
  );
  const current = openCarrier(registry, vm, signal);
  expect(current.confirm(current.proof)).toBe(true);
  expect(current.confirm(current.proof)).toBe(false);
  const legacy = openCarrier(registry, vm, signal);
  expect(legacy.confirm(true)).toBe(true);
});

it('consumes a handle only for the exact request, service signal and incarnation', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    const owner = new AbortController();
    const service = new AbortController();
    const registry = createManagedStream(owner.signal);
    const other = createManagedStream(owner.signal);
    const call = modelBinding();
    const carrier = openCarrier(registry, call.vm, owner.signal);
    expect(carrier.confirm(carrier.proof)).toBe(true);
    const subagentGrantEpoch = randomUUID();
    const request = Object.assign(new IncomingMessage(new Socket()), {
      method: 'POST',
      url: '/v1/stream',
      headers: {
        'x-allrice-model-contract': '1',
        [header]: encode({
          ...selection(carrier.proof.offer),
          subagentGrantEpoch,
        }),
      },
    });
    const authorize = vi.fn(async () => ({
      call,
      lifetime: owner.signal,
      prepare: async () => {},
      close: () => {},
    }));
    await expect(
      other.resolve(request, call.vm, service.signal, authorize),
    ).rejects.toThrow('DENIED');
    const offered = await registry.resolve(
      request,
      call.vm,
      service.signal,
      authorize,
    );
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ subagentGrantEpoch }),
    );
    expect(() =>
      offered.consume(request, new AbortController().signal),
    ).toThrow();
    expect(() =>
      offered.consume(new IncomingMessage(new Socket()), service.signal),
    ).toThrow();
    expect(offered.consume(request, service.signal).prepare).toBeTypeOf(
      'function',
    );
    expect(() => offered.consume(request, service.signal)).toThrow();
    const expired = await registry.resolve(
      request,
      call.vm,
      service.signal,
      authorize,
    );
    vi.advanceTimersByTime(30_001);
    expect(() => expired.consume(request, service.signal)).toThrow();
    const stopped = await registry.resolve(
      request,
      call.vm,
      service.signal,
      authorize,
    );
    const replacement = openCarrier(registry, call.vm, owner.signal);
    expect(replacement.confirm(replacement.proof)).toBe(true);
    expect(() => stopped.consume(request, service.signal)).toThrow();
    await expect(
      registry.resolve(request, call.vm, service.signal, authorize),
    ).rejects.toThrow('DENIED');
    const replacementSelection = selection(replacement.proof.offer);
    request.headers[header] = encode(replacementSelection);
    const replaced = await registry.resolve(
      request,
      call.vm,
      service.signal,
      authorize,
    );
    expect(authorize).toHaveBeenLastCalledWith(replacementSelection);
    owner.abort();
    expect(() => replaced.consume(request, service.signal)).toThrow();
  } finally {
    vi.useRealTimers();
  }
});

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const signal = new AbortController().signal;
const messages = [
  {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: '请总结这次对话。' }],
  },
];

suite('managed stream with real HTTP, PG admission and model ledger', () => {
  let url: string;
  let admin: ReturnType<typeof postgres>;
  let schema: string;
  let lifetime: AbortController;
  const clients = new Set<ReturnType<typeof postgres>>();
  const cleanup: (() => Promise<unknown>)[] = [];

  function db(
    max = 1,
    options: NonNullable<Parameters<typeof postgres>[1]> = {},
  ) {
    const client = postgres(url, {
      max,
      onnotice: () => {},
      connection: { search_path: schema },
      ...options,
    });
    clients.add(client);
    return client;
  }
  beforeAll(() => {
    url = process.env.ALLRICE_TEST_DATABASE_URL!;
    assertRuntimeFixtureDatabase(new URL(url));
    admin = postgres(url, { max: 1, onnotice: () => {} });
  });
  beforeEach(async () => {
    schema = 'ast3_' + randomUUID().replaceAll('-', '');
    lifetime = new AbortController();
    await admin.unsafe('create schema "' + schema + '"');
    const sql = db();
    for (const name of [
      '0247_person_virtual_machines.sql',
      '0248_model_gateway_attempts.sql',
      '0250_person_vm_admission.sql',
      '0259_person_vm_verified_web_slot_capacity.sql',
    ])
      await sql.unsafe(
        await readFile(
          new URL(
            '../../../../../packages/database/migrations/' + name,
            import.meta.url,
          ),
          'utf8',
        ),
      );
  });
  afterEach(async () => {
    lifetime.abort();
    try {
      for (const close of cleanup.splice(0).reverse()) await close();
    } finally {
      await Promise.all(
        [...clients].map((client) => client.end({ timeout: 0 })),
      );
      clients.clear();
      await admin.unsafe('drop schema "' + schema + '" cascade');
    }
  });
  afterAll(async () => {
    await admin?.end({ timeout: 0 });
  });

  async function fixture(hold = false) {
    const rc = context();
    const ports = harness(new PostgresPersonVmStore(() => db()));
    const up = await upstreamFixture({ hold });
    cleanup.push(up.close);
    const native = await nativeProviderFixture(up.url);
    cleanup.push(native.close);
    const fixtureVm = new PersonVmService(ports.options);
    await fixtureVm.prewarm(rc, { trigger: 'page' }, lifetime.signal);
    const binding = await fixtureVm.resolve(rc, lifetime.signal);
    const query = db();
    const admittedCapacity = deferred();
    const claims: string[] = [];
    const preparations: string[] = [];
    const attempts = new Map<
      string,
      {
        recipient: string;
        id: string;
        locator: ManagedStreamSelection['locator'];
      }
    >();
    const ready = new Map<string, ReturnType<typeof deferred<void>>>();
    const resume = new Map<string, ReturnType<typeof deferred<void>>>();
    const proofCount = new Map<string, number>();
    const ownerAbort = new AbortController();
    cleanup.push(async () => ownerAbort.abort());

    async function worker() {
      let physicalOpens = 0;
      let owners = 0;
      let posts = 0;
      let reads = 0;
      let legacy = 0;
      let loseCommit = false;
      let failJoin: number | undefined;
      let failInitialObservation: number | undefined;
      let blockedListener:
        | {
            ordinal: number;
            entered: ReturnType<typeof deferred<void>>;
            resume: ReturnType<typeof deferred<void>>;
          }
        | undefined;
      let serviceSignal: AbortSignal | undefined;
      const wakeProof = new Set<string>();
      let listenerName = '';
      const workerId = randomUUID().slice(0, 8);
      const ownerPrefix = schema + '-' + workerId;
      let sequence = 0;
      const open = () => {
        const name = ownerPrefix + '-' + sequence++;
        const client = db(1, {
          connection: { search_path: schema, application_name: name },
          onparameter(key) {
            if (key === 'server_version') physicalOpens++;
          },
        });
        const listen = client.listen.bind(client);
        client.listen = (async (...args: Parameters<typeof client.listen>) => {
          listenerName = name;
          const ordinal = ++owners;
          const watcher = await listen(...args);
          if (blockedListener?.ordinal === ordinal) {
            blockedListener.entered.resolve();
            await blockedListener.resume.promise;
          }
          if (failInitialObservation === ordinal) loseCommit = true;
          return {
            ...watcher,
            async unlisten() {
              await watcher.unlisten();
              if (failJoin === ordinal) {
                failJoin = undefined;
                throw Error('synthetic unconfirmed listener join');
              }
            },
          };
        }) as typeof client.listen;
        const unsafe = client.unsafe.bind(client);
        client.unsafe = ((...args: Parameters<typeof client.unsafe>) => {
          const result = unsafe(...args);
          if (!loseCommit || args[0] !== 'commit') return result;
          loseCommit = false;
          return result.then(() => {
            throw Error('synthetic lost COMMIT reply');
          });
        }) as typeof client.unsafe;
        return client;
      };
      const vm = new PersonVmService({
        ...ports.options,
        store: new PostgresPersonVmStore(open),
        authority: {
          async authorize(context, action, active) {
            if (action === 'start' && !wakeProof.has(context.requestId))
              throw new PersonVmError('AUTHORIZATION_DENIED');
            return ports.options.authority.authorize(context, action, active);
          },
        },
      });
      const boundary = vm.createAdmissionHost({ openSql: open });
      await vm.assertAdmissionBinding(rc, binding, lifetime.signal);
      physicalOpens = 0;
      const actual = createPostgresModelGatewayStore(db(12));
      const store = {
        ...actual,
        async claimCall(...args: Parameters<typeof actual.claimCall>) {
          const claim = await actual.claimCall(...args);
          claims.push(claim);
          return claim;
        },
        async tryStartAttempt(
          ...args: Parameters<typeof actual.tryStartAttempt>
        ) {
          const started = await actual.tryStartAttempt(...args);
          if (!started) admittedCapacity.resolve();
          return started;
        },
      };
      const calls = new Map<
        string,
        { call: ModelCallBinding; selection: ManagedStreamSelection }
      >();
      function assertAttempt(selected: ManagedStreamSelection) {
        const attempt = attempts.get(selected.recipient);
        if (
          !attempt ||
          !sameManagedRecipient(attempt.recipient, selected.recipient) ||
          JSON.stringify(attempt.locator) !== JSON.stringify(selected.locator)
        )
          throw unauthorized();
      }
      const authority: Parameters<typeof createModelGateway>[0]['authority'] = {
        async assertCall(call, current) {
          current.throwIfAborted();
          const entry = calls.get(call.native.callId);
          if (!entry || JSON.stringify(call) !== JSON.stringify(entry.call))
            throw unauthorized();
          assertAttempt(entry.selection);
        },
        openDelivery(_call, active) {
          return { signal: active, async close() {} };
        },
        requiresCompleteModelRequest: () => true,
        async withAccountModelDispatch(
          call,
          current,
          _credential,
          _effort,
          send,
        ) {
          await authority.assertCall(call, current);
          await send(undefined, () => current.throwIfAborted(), current);
        },
        async withFirstWritePreparation(call, current, send) {
          await authority.assertCall(call, current);
          const selected = calls.get(call.native.callId)!.selection;
          proofCount.set(
            selected.recipient,
            (proofCount.get(selected.recipient) ?? 0) + 1,
          );
          await send();
        },
        async authorizeUsage(c) {
          return { personId: c.actor.id, organizationId: c.organizationId };
        },
        async confirmOwnerStopped() {
          throw unauthorized();
        },
      };
      const transport = createOwnedModelTransport(workerId);
      cleanup.push(() => transport.close());
      const model = createModelGateway({
        ownerId: randomUUID(),
        admission: {
          boundary,
          participant: boundary.participant('gateway'),
          recoverStoppedPermit: (permit, active) =>
            boundary.recoverStoppedGatewayPermit(permit, active),
        },
        provider: { ...native.provider, fetchOwned: transport.fetchOwned },
        authority,
        store,
        async confirmTransportStopped() {
          await transport.close();
          return 'fixture-confirmed-owned-dispatcher-stopped';
        },
      });
      const registry = createManagedStream(ownerAbort.signal);
      const carrier = openCarrier(registry, binding, ownerAbort.signal);
      expect(carrier.confirm(carrier.proof)).toBe(true);
      const references = createNativeModelCallReferences(
        authority,
        lifetime.signal,
      );
      function makeCall(selected: ManagedStreamSelection) {
        const base = modelBinding(binding.personId, binding.organizationId);
        const call: ModelCallBinding = {
          ...base,
          vm: binding,
          context: { ...rc, requestId: base.context.requestId },
          native: {
            ...base.native,
            sessionId: selected.sessionId,
            rootSessionId: selected.sessionId,
            instanceId: binding.instanceId,
            attemptKind: 'assistant',
            attemptId: attempts.get(selected.recipient)!.id,
            attemptTurn: 1,
            attemptCursor: 7,
          },
        };
        // The production descriptor has only the sealed route keys.
        const { provider, model: name } = native.route;
        const pinned = { ...call, provider, model: name };
        calls.set(pinned.native.callId, { call: pinned, selection: selected });
        return pinned;
      }
      const egressBindings = new WeakMap<
        ModelCallBinding['context'],
        AbortSignal
      >();
      const stream = createModelStreamService({
        model,
        admission: boundary,
        resolveLegacy: (request, vm, current) =>
          references.resolveCall(request.headers, vm, current),
        resolveManaged: (request, vm, current) =>
          registry.resolve(request, vm, current, async (selected) => {
            assertAttempt(selected);
            const call = makeCall(selected);
            return {
              call,
              lifetime: ownerAbort.signal,
              async wake(active, resume) {
                active.throwIfAborted();
                const context = { ...call.context, requestId: randomUUID() };
                wakeProof.add(context.requestId);
                try {
                  return await resume(context);
                } finally {
                  wakeProof.delete(context.requestId);
                }
              },
              async prepare(active) {
                preparations.push(selected.recipient);
                ready.get(selected.recipient)?.resolve();
                await proveManagedAttempt(async () => {
                  const barrier = resume.get(selected.recipient);
                  if (barrier) {
                    const aborted = () => barrier.reject(active.reason);
                    active.addEventListener('abort', aborted, { once: true });
                    try {
                      active.throwIfAborted();
                      await barrier.promise;
                    } finally {
                      active.removeEventListener('abort', aborted);
                    }
                  }
                  active.throwIfAborted();
                  assertAttempt(selected);
                });
                await store.reserveNativeCall!(call);
              },
              close: () => {
                calls.delete(call.native.callId);
              },
            };
          }),
        async redeemManaged(call, current) {
          await authority.assertCall(call, current);
        },
        checkRoute: (call) =>
          call.provider === native.route.provider &&
          call.model === native.route.model,
        bind: (call, current) => {
          egressBindings.set(call.context, current);
        },
      });
      let access!: GuestEgressAccess;
      const egress = createEgressGateway({
        vm,
        admission: boundary,
        authority: {
          async context() {
            throw unauthorized();
          },
          async allow(scope, _binding, route, current) {
            expect(route).toBe('model');
            expect(egressBindings.get(scope)).toBe(current);
            egressBindings.delete(scope);
          },
        },
        policy: { routes: [] },
        transport: {
          async read() {
            throw unauthorized();
          },
        },
        revokeModel: (vm) => model.revoke(vm),
        lifetime: lifetime.signal,
        provisioner: {
          endpoint: async () => ({
            host: '127.0.0.1',
            port: 0,
            guestOrigin: 'http://127.0.0.1:0',
          }),
          install: async (_vm, _mount, value) => {
            access = value;
          },
          remove: async () => {},
        },
        services: [
          {
            ...stream,
            async resolve(request, vm, current) {
              posts++;
              serviceSignal = current;
              const iterate = request.iterator.bind(request);
              request.iterator = (...args) => {
                reads++;
                return iterate(...args);
              };
              return stream.resolve(request, vm, current);
            },
          },
        ],
      });
      const receipt = await egress.prepare(
        binding,
        { gatewayPorts: [], mount: '/synthetic/' + binding.vmId },
        lifetime.signal,
      );
      cleanup.push(async () => {
        try {
          await egress.revoke(receipt, 'stop', signal);
        } finally {
          await model.close();
        }
      });
      async function post(
        selected: ManagedStreamSelection,
        mode = 'managed',
        caller = lifetime.signal,
      ) {
        const adapter = new GatewayLlmAdapter(
          access.origin + '/v1/stream',
          access.capability,
          {
            provider: selected.provider,
            model: selected.model,
            ...(mode === 'managed' && { managedStream: true as const }),
            async resolveCallReference(_wanted, _active, _purpose, invocation) {
              if (mode === 'managed') {
                expect(invocation).toBe(caller);
                return { managedSelection: encode(selected), release() {} };
              }
              legacy++;
              const call = makeCall(selected);
              await store.reserveNativeCall!(call);
              const reference = await references.issue(
                call,
                lifetime.signal,
                selected.recipient,
              );
              return { reference, recipient: selected.recipient, release() {} };
            },
          },
        );
        const chunks = [];
        for await (const chunk of adapter.stream({
          provider: selected.provider,
          model: selected.model,
          sessionId: selected.sessionId as Parameters<
            typeof adapter.stream
          >[0]['sessionId'],
          messages,
          signal: caller,
        }))
          chunks.push(chunk);
        return chunks;
      }
      function select(options?: {
        wait?: boolean;
        locator?: ManagedStreamSelection['locator'];
      }) {
        const selected = selection(carrier.proof.offer);
        if (options?.locator) selected.locator = options.locator;
        attempts.set(selected.recipient, {
          recipient: selected.recipient,
          id: randomUUID(),
          locator: selected.locator,
        });
        if (options?.wait) {
          ready.set(selected.recipient, deferred());
          resume.set(selected.recipient, deferred());
        }
        return selected;
      }
      return {
        boundary,
        post,
        select,
        loseNextCommitReply() {
          loseCommit = true;
        },
        failListenerJoin(ordinal = owners + 1) {
          failJoin = ordinal;
        },
        failWaiterSetupAndJoin(ordinal: number) {
          failInitialObservation = ordinal;
          failJoin = ordinal;
        },
        pauseListener(ordinal: number) {
          return (blockedListener = {
            ordinal,
            entered: deferred(),
            resume: deferred(),
          });
        },
        requestAborted: () => serviceSignal?.aborted,
        async reconcileClosed() {
          await expect(model.close()).rejects.toMatchObject({
            code: 'LEDGER_UNAVAILABLE',
          });
          await model.reconcileClosedOwner!(signal);
          await expect(model.close()).resolves.toBeUndefined();
        },
        access: () => access,
        stats: () => ({ physicalOpens, owners, posts, reads, legacy }),
        async loseOwner() {
          const rows = await query<{ pid: number }[]>`
            select pid from pg_stat_activity where application_name = ${listenerName}
              and query = 'select 1'`;
          expect(rows).toHaveLength(1); // actual owner, excluding the driver's LISTEN backend
          await query`select pg_terminate_backend(${rows[0]!.pid})`;
        },
      };
    }
    const permitRows = () => query`
      select disposition from person_vm_admission_permits
      where person_id = ${binding.personId} order by disposition`;
    return {
      worker,
      query,
      rc,
      binding,
      up,
      claims,
      preparations,
      attempts,
      ready,
      resume,
      proofCount,
      admittedCapacity,
      permitRows,
    };
  }

  it('uses one authenticated POST, one body iterator, one owner and one settled claim', async () => {
    const f = await fixture();
    const w = await f.worker();
    const first = w.select();
    const wrong = await fetch(w.access().origin + '/v1/stream', {
      method: 'POST',
      headers: { [header]: encode(first) },
    });
    expect(wrong.status).toBe(403);
    await wrong.body?.cancel();
    const chunks = await w.post(first);
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'stop' },
    });
    expect(w.stats()).toMatchObject({
      owners: 1,
      posts: 1,
      reads: 1,
      legacy: 0,
    });
    expect(f.claims).toHaveLength(1);
    expect(f.preparations).toEqual([first.recipient]);
    expect(f.proofCount.get(first.recipient)).toBe(1);
    expect(await f.permitRows()).toHaveLength(0);
    const ledger = createPostgresModelGatewayStore(f.query);
    expect(await ledger.attempts(f.claims[0]!)).toMatchObject([
      { dispatchObserved: true, outcome: 'closed', usage: { totalTokens: 15 } },
    ]);
    const { physicalOpens } = w.stats();
    console.info('[managed-stream fixture] admission opens', {
      physical: physicalOpens,
      attributed: physicalOpens - 1,
      mechanical: 9,
      target: 5,
    });
    expect(physicalOpens).toBeGreaterThanOrEqual(6);
    expect(physicalOpens - 1).toBeLessThan(9);
  });

  it('rechecks the exact recipient after durable preparation and on a fresh second leg', async () => {
    const f = await fixture();
    const w = await f.worker();
    const first = w.select();
    await w.post(first);
    const second = w.select({ wait: true, locator: first.locator });
    const pending = w.post(second);
    void pending.catch(() => {});
    await f.ready.get(second.recipient)!.promise;
    expect(await f.permitRows()).toMatchObject([{ disposition: 'queued' }]);
    f.attempts.get(second.recipient)!.recipient = token();
    f.resume.get(second.recipient)!.resolve();
    await pending.catch(() => {});
    expect(f.up.requests).toHaveLength(1);
    expect(f.claims).toHaveLength(1);
    expect(w.stats().legacy).toBe(0);
    const third = w.select({ locator: first.locator });
    expect((await w.post(third)).at(-1)).toMatchObject({
      reason: { kind: 'stop' },
    });
    expect(f.claims).toHaveLength(2);
  });

  it('uses eight global slots across two Workers and queues the ninth', async () => {
    const f = await fixture(true);
    const workers = [await f.worker(), await f.worker()];
    const calls = Array.from({ length: 8 }, (_, index) => {
      const w = workers[index % workers.length]!;
      return w.post(w.select());
    });
    for (const call of calls) void call.catch(() => {});
    await f.up.whenCount(8);
    const w = workers[1]!;
    const ninth = w.post(w.select());
    void ninth.catch(() => {});
    await f.admittedCapacity.promise;
    expect(await f.permitRows()).toMatchObject([
      ...Array.from({ length: 8 }, () => ({ disposition: 'active' })),
      { disposition: 'queued' },
    ]);
    expect(f.up.requests).toHaveLength(8);
    f.up.complete(0);
    await f.up.whenCount(9);
    for (let index = 1; index < 9; index++) f.up.complete(index);
    for (const result of await Promise.all([...calls, ninth]))
      expect(result.at(-1)).toMatchObject({ reason: { kind: 'stop' } });
    expect(f.claims).toHaveLength(9);
    expect(f.up.maxActive).toBe(8);
    expect(await f.permitRows()).toHaveLength(0);
  }, 25_000);

  it('waits for the exact dual release and never reuses the deferred envelope', async () => {
    const f = await fixture();
    const w = await f.worker();
    const gateway = w.boundary.participant('gateway');
    const entry = w.boundary.participant('entry');
    const lease = await w.boundary.issue(f.rc, f.binding, signal);
    await gateway.freeze(lease, signal);
    await entry.freeze(lease, signal);
    const pending = w.post(w.select());
    void pending.catch(() => {});
    await vi.waitFor(async () =>
      expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]),
    );
    expect(
      await gateway.thaw({ ...lease, version: randomUUID() }, signal),
    ).toBe('superseded');
    expect(await gateway.thaw(lease, signal)).toBe('released');
    expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]);
    expect(await entry.thaw(lease, signal)).toBe('released');
    expect((await pending).at(-1)).toMatchObject({
      reason: {
        kind: 'aborted',
        failure: { code: 'EXECUTION_REBIND_REQUIRED' },
      },
    });
    expect(f.preparations).toHaveLength(0);
    expect(f.claims).toHaveLength(0);
    expect(f.up.requests).toHaveLength(0);
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
    expect(await f.permitRows()).toHaveLength(0);
  });

  it('uses durable native uniqueness against the same attempt on two Workers', async () => {
    const f = await fixture();
    const one = await f.worker();
    const two = await f.worker();
    const first = one.select();
    const second = { ...first, offer: two.select().offer };
    await Promise.allSettled([one.post(first), two.post(second)]);
    expect(f.up.requests).toHaveLength(1);
    expect(f.claims).toHaveLength(1);
    expect(one.stats().legacy + two.stats().legacy).toBe(0);
    expect(await f.permitRows()).toHaveLength(0);
  });

  it('keeps a deferred permit when the exact release waiter fails to join', async () => {
    const f = await fixture();
    const w = await f.worker();
    const gateway = w.boundary.participant('gateway');
    const entry = w.boundary.participant('entry');
    const lease = await w.boundary.issue(f.rc, f.binding, signal);
    await gateway.freeze(lease, signal);
    await entry.freeze(lease, signal);
    const waiter = w.stats().owners + 2; // The request's initial owner and then its waiter.
    w.failListenerJoin(waiter);
    const pending = w.post(w.select());
    void pending.catch(() => {});
    await vi.waitFor(async () => {
      expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]);
      expect(w.stats().owners).toBe(waiter);
    });
    await gateway.thaw(lease, signal);
    await entry.thaw(lease, signal);
    await pending.catch(() => {});
    expect(f.up.requests).toHaveLength(0);
    expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]);
    await w.reconcileClosed();
    expect(await f.permitRows()).toHaveLength(0);
  });

  it('retains a deferred permit if its waiter fails both setup and join', async () => {
    const f = await fixture();
    const w = await f.worker();
    const lease = await w.boundary.issue(f.rc, f.binding, signal);
    await w.boundary.participant('gateway').freeze(lease, signal);
    await w.boundary.participant('entry').freeze(lease, signal);
    w.failWaiterSetupAndJoin(w.stats().owners + 2);
    await w.post(w.select()).catch(() => {});
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
    expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]);
    await w.reconcileClosed();
    expect(await f.permitRows()).toHaveLength(0);
  });

  it('releases deferred demand after cancellation and a confirmed LISTEN setup join', async () => {
    const f = await fixture();
    const w = await f.worker();
    const lease = await w.boundary.issue(f.rc, f.binding, signal);
    await w.boundary.participant('gateway').freeze(lease, signal);
    await w.boundary.participant('entry').freeze(lease, signal);
    const pause = w.pauseListener(w.stats().owners + 2);
    const client = new AbortController();
    const pending = w.post(w.select(), 'managed', client.signal);
    void pending.catch(() => {});
    try {
      await pause.entered.promise;
      expect(await f.permitRows()).toEqual([{ disposition: 'deferred' }]);
      client.abort(new Error('client canceled during the deferred LISTEN'));
      await vi.waitFor(() => expect(w.requestAborted()).toBe(true));
    } finally {
      pause.resume.resolve();
    }
    await pending.catch(() => {});
    await vi.waitFor(async () => expect(await f.permitRows()).toHaveLength(0));
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
  });

  it('rejects an adjacent occurrence before preparing or reading the body', async () => {
    const f = await fixture();
    const w = await f.worker();
    const selected = w.select();
    await expect(
      w.post({
        ...selected,
        locator: { ...selected.locator, messageId: randomUUID() },
      }),
    ).rejects.toThrow();
    expect(f.preparations).toHaveLength(0);
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
  });

  it('keeps the possibly committed permit and never submits another request', async () => {
    const f = await fixture();
    const w = await f.worker();
    w.loseNextCommitReply();
    await w.post(w.select()).catch(() => {});
    expect(await f.permitRows()).toMatchObject([{ disposition: 'queued' }]);
    expect(f.up.requests).toHaveLength(0);
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
    await w.reconcileClosed();
    expect(await f.permitRows()).toHaveLength(0);
  });

  it.for(['timeout', 'disconnect'] as const)(
    'releases the real queued permit after a read-only proof %s',
    async (fault) => {
      const f = await fixture();
      const w = await f.worker();
      const selected = w.select({ wait: true });
      const client = new AbortController();
      const pending = w.post(selected, 'managed', client.signal);
      void pending.catch(() => {});
      await f.ready.get(selected.recipient)!.promise;
      expect(await f.permitRows()).toEqual([{ disposition: 'queued' }]);
      if (fault === 'timeout') {
        f.resume
          .get(selected.recipient)!
          .reject(new DOMException('proof budget', 'TimeoutError'));
        expect(await pending).toMatchObject([
          {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'ADMISSION_CLOSED' } },
          },
        ]);
      } else {
        client.abort(Error('client disconnected while checking the attempt'));
        await expect(pending).rejects.toBeDefined();
      }
      await vi.waitFor(async () =>
        expect(await f.permitRows()).toHaveLength(0),
      );
      expect(f.claims).toHaveLength(0);
      expect(f.up.requests).toHaveLength(0);
      expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
    },
  );

  it('keeps a possibly activated permit when the activation COMMIT reply is lost', async () => {
    const f = await fixture();
    const w = await f.worker();
    const selected = w.select({ wait: true });
    const pending = w.post(selected);
    void pending.catch(() => {});
    await f.ready.get(selected.recipient)!.promise;
    w.loseNextCommitReply();
    f.resume.get(selected.recipient)!.resolve();
    await pending.catch(() => {});
    expect(await f.permitRows()).toEqual([{ disposition: 'active' }]);
    expect(f.up.requests).toHaveLength(0);
    expect(w.stats()).toMatchObject({ posts: 1, reads: 1, legacy: 0 });
    await w.reconcileClosed();
    expect(await f.permitRows()).toHaveLength(0);
    expect(f.up.requests).toHaveLength(0);
  });

  it('keeps a permit whose owner join was unconfirmed', async () => {
    const f = await fixture();
    const w = await f.worker();
    w.failListenerJoin();
    await w.post(w.select()).catch(() => {});
    expect(await f.permitRows()).toMatchObject([{ disposition: 'active' }]);
    expect(f.up.requests).toHaveLength(1);
    await w.reconcileClosed();
    expect(await f.permitRows()).toHaveLength(0);
    expect(f.up.requests).toHaveLength(1);
  });

  it('stops queued preparation when its real PG owner disappears', async () => {
    const f = await fixture();
    const w = await f.worker();
    const selected = w.select({ wait: true });
    const request = w.post(selected);
    void request.catch(() => {});
    await f.ready.get(selected.recipient)!.promise;
    await w.loseOwner();
    await request.catch(() => {});
    expect(f.up.requests).toHaveLength(0);
    expect(w.stats()).toMatchObject({ posts: 1, reads: 0, legacy: 0 });
  });

  it('a sealed Guest without the offer can still redeem an old one-shot reference', async () => {
    const f = await fixture();
    const w = await f.worker();
    const chunks = await w.post(w.select(), 'legacy');
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'stop' } });
    expect(w.stats()).toMatchObject({ posts: 1, reads: 1, legacy: 1 });
    expect(f.claims).toHaveLength(1);
  });
});
