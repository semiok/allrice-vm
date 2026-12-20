import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionId } from '@deepseek-ai/dsh-session';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import {
  hostFixture,
  deferred,
  summary,
  observeNativeFollow,
} from '../../../../packages/d-entry-principal/test/host-fixture.js';
import { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  createDEntryPrincipalControl,
  isCertainNativePromptRejection,
} from './principal-control.js';
import { openFollowAuthority } from './follow-authority.js';

type Fixture = Awaited<ReturnType<typeof hostFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});
async function setup(timeout = 1000) {
  const fixture = await hostFixture();
  fixtures.push(fixture);
  const carrier = new AbortController();
  const control = createDEntryPrincipalControl(fixture.node, {
    carrier: carrier.signal,
    cleanupTimeoutMs: timeout,
  });
  return { ...fixture, carrier, control };
}

it(
  'protects pending terminal work and releases confirmed closes and preallocation rejections',
  { timeout: 15_000 },
  async () => {
    const f = await setup();
    const signal = AbortSignal.timeout(15_000);
    const open = async () => {
      const scopeId = randomUUID();
      const owner = f.control.acquire(
        {
          access: 'page',
          scopeId,
          terminalOwner: true,
          identity: { ...f.selected.identity, threadId: null },
        },
        signal,
      );
      return { scopeId, scope: await owner.run(signal) };
    };
    const [creator, closer] = await Promise.all([open(), open()]);
    const pending = deferred<void>();
    const publish = deferred<void>();
    const reentering = deferred<void>();
    const refuse = deferred<void>();
    const nativeReply = <Endpoint extends string>(call: {
      endpoint: Endpoint;
    }) => ({
      kind: 'page' as const,
      endpoint: call.endpoint,
      attachments: [],
    });
    const invoke = vi.spyOn(f.host.allricePrincipal, 'invokeScoped');
    invoke.mockImplementation(async (call) => nativeReply(call));
    invoke.mockImplementationOnce(async (call) => {
      pending.resolve();
      await publish.promise;
      return nativeReply(call);
    });
    const create = (id: string) =>
      creator.scope.invokePage(
        {
          kind: 'page',
          scopeId: creator.scopeId,
          endpoint: 'terminal/create',
          args: { agentId: 'root', request: { id, cols: 80, rows: 24 } },
        },
        signal,
      );
    const close = (id: string, active = signal) =>
      closer.scope.invokePage(
        {
          kind: 'page',
          scopeId: closer.scopeId,
          endpoint: 'terminal/close',
          args: { agentId: 'root', id },
        },
        active,
      );
    const creating = create('matching-key');
    try {
      await pending.promise;
      const cancelled = new AbortController();
      const cancelledClose = close('matching-key', cancelled.signal);
      const closing = close('matching-key');
      void cancelledClose.catch(() => {});
      void closing.catch(() => {});
      await create('other-key');
      cancelled.abort();
      await expect(cancelledClose).rejects.toHaveProperty('name', 'AbortError');
      expect(invoke.mock.calls.map(([call]) => call.endpoint)).toEqual([
        'terminal/create',
        'terminal/create',
      ]);
      expect(f.control.holdsTerminal()).toBe(true);
      publish.resolve();
      await creating;
      await closing;
      expect(f.control.holdsTerminal()).toBe(true);
      await close('other-key');
      expect(f.control.holdsTerminal()).toBe(false);
      const rejected = new RemoteError(
        'gateway/arguments-invalid',
        'Invalid fixture input',
        {
          endpoint: 'terminal/create',
        },
      );
      invoke.mockRejectedValueOnce(rejected);
      await expect(create('rejected-key')).rejects.toHaveProperty(
        'code',
        'gateway/arguments-invalid',
      );
      expect(f.control.holdsTerminal()).toBe(false);

      invoke.mockRejectedValueOnce(
        new RemoteError('remote-access/denied', 'Terminal is disabled', {
          action: 'terminal/create',
          reason: 'method-unavailable',
        }),
      );
      await expect(create('disabled-terminal')).rejects.toHaveProperty(
        'code',
        'remote-access/denied',
      );
      expect(f.control.holdsTerminal()).toBe(false);

      invoke.mockRejectedValueOnce(
        new RemoteError('gateway/lookup-not-found', 'Agent not loaded', {
          endpoint: 'terminal/create',
          field: 'agentId',
        }),
      );
      await expect(create('cold-session')).rejects.toHaveProperty(
        'code',
        'gateway/lookup-not-found',
      );
      expect(f.control.holdsTerminal()).toBe(false);

      await create('same-key');
      invoke.mockImplementationOnce(async () => {
        reentering.resolve();
        await refuse.promise;
        throw rejected;
      });
      const reattempt = create('same-key');
      void reattempt.catch(() => {});
      await reentering.promise;
      const closingAfterRefusal = close('same-key');
      void closingAfterRefusal.catch(() => {});
      expect(f.control.holdsTerminal()).toBe(true);
      refuse.resolve();
      await expect(reattempt).rejects.toHaveProperty(
        'code',
        'gateway/arguments-invalid',
      );
      await closingAfterRefusal;
      expect(f.control.holdsTerminal()).toBe(false);

      const keys = Array.from({ length: 129 }, (_, index) => `held-${index}`);
      await Promise.all(keys.map(create));
      invoke.mockRejectedValueOnce(rejected);
      await expect(create('over-limit')).rejects.toHaveProperty(
        'code',
        'gateway/arguments-invalid',
      );
      await Promise.all(keys.map((id) => close(id)));
      expect(f.control.holdsTerminal()).toBe(false);

      await create('reaped');
      await create('running');
      await f.control.reconcileTerminals(
        async () => new Set(['running']),
        signal,
      );
      await close('running');
      expect(f.control.holdsTerminal()).toBe(false);

      const reading = deferred<void>();
      const finishRead = deferred<void>();
      await create('changed-during-read');
      const reconciliation = f.control.reconcileTerminals(async () => {
        reading.resolve();
        await finishRead.promise;
        return new Set<string>();
      }, signal);
      void reconciliation.catch(() => {});
      try {
        await reading.promise;
        await create('changed-during-read');
      } finally {
        finishRead.resolve();
        await reconciliation;
      }
      expect(f.control.holdsTerminal()).toBe(true);
      await close('changed-during-read');
      expect(f.control.holdsTerminal()).toBe(false);

      await create('reply-lost');
      invoke.mockRejectedValueOnce(new Error('Terminal create reply lost'));
      await expect(create('reply-lost')).rejects.toBeDefined();
      await f.control.reconcileTerminals(async () => new Set(), signal);
      expect(f.control.holdsTerminal()).toBe(true);
      await close('reply-lost');
      expect(f.control.holdsTerminal()).toBe(true);
      await creator.scope.close();
      expect(f.control.holdsTerminal()).toBe(false);
    } finally {
      publish.resolve();
      refuse.resolve();
      await creating.catch(() => {});
      await f.control.close();
    }
  },
);

it('releases a certain rc.2 blank prompt rejection without using a generic gateway code as proof', () => {
  const call = (text: string) => ({
    endpoint: 'session/prompt' as const,
    scopeId: randomUUID(),
    args: Native.methods['session/prompt']
      .input({ strict: true })
      .create()
      .parse({
        request: {
          sessionId: 'root',
          requestId: randomUUID(),
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
      }),
  });
  expect(
    isCertainNativePromptRejection(call(' \n\t '), 'gateway/bad-request'),
  ).toBe(true);
  expect(
    isCertainNativePromptRejection(call('送出消息'), 'gateway/bad-request'),
  ).toBe(false);
  expect(
    isCertainNativePromptRejection(call('送出消息'), 'session/not-found'),
  ).toBe(true);
  expect(
    isCertainNativePromptRejection(call('送出消息'), 'session/writer-held'),
  ).toBe(true);
  expect(
    isCertainNativePromptRejection(call('送出消息'), 'session/agent-busy'),
  ).toBe(false);
  expect(
    isCertainNativePromptRejection(call(' \n\t '), 'gateway/cancelled'),
  ).toBe(false);
});

describe('Node control uses the real generated issuer over the same native Peer carrier', () => {
  it('reads a bounded Guest delivery proof after a slow account catalog read', async () => {
    const f = await setup();
    f.host.provide('allriceAccountWorkspaceScope', {
      permits: async () => true,
    });
    const issue = { ...f.selected, access: 'page' as const };
    const signal = AbortSignal.timeout(5_000);
    const activity = f.control.acquire(issue, signal);
    try {
      const scope = await activity.run(signal);
      const follow = scope.streamPage(
        {
          kind: 'page',
          scopeId: issue.scopeId,
          endpoint: 'session/follow',
          followId: randomUUID(),
          args: {
            request: { address: { kind: 'session', sessionId: 'root' } },
          },
        },
        signal,
      );
      const frames = follow[Symbol.asyncIterator]();
      expect(await frames.next()).toMatchObject({
        value: { value: { type: 'snapshot' } },
      });
      const reading = deferred();
      f.catalog.beforeList = async () => {
        reading.resolve();
        await delay(700);
      };
      f.host.emit(
        'api-session/removed',
        SessionId('unrelated-fixture-session'),
      );
      await reading.promise;
      const requested = performance.now();
      const validUntil = await follow.confirmDelivery?.(true);
      expect(performance.now() - requested).toBeGreaterThan(650);
      expect(validUntil).toBeGreaterThan(performance.now());
      expect(validUntil).toBeLessThanOrEqual(requested + 951);
      await frames.return?.();
    } finally {
      await activity.close();
      await f.control.close();
    }
  });

  it.each(['job/list', 'terminal/attach'] as const)(
    'cancels a pending %s write on a child failure while the parent remains live',
    async (endpoint) => {
      const f = await setup();
      const bound = { ...f.selected, access: 'page' as const };
      const signal = AbortSignal.timeout(5_000);
      const activity = f.control.acquire(bound, signal);
      const scope = await activity.run(signal);
      const fail = deferred<void>();
      const held = deferred<void>();
      const proving = deferred<void>();
      const failure = {
        code: 'gateway/internal',
        message: 'Native child stream failed',
        details: {},
      };
      const spy = vi
        .spyOn(f.host.allricePrincipal, 'streamScoped')
        .mockImplementationOnce(async function* () {
          yield {
            type: 'page-item',
            scopeId: bound.scopeId,
            value: { type: 'rows', jobs: [] },
          };
          await fail.promise;
          yield { type: 'page-error', scopeId: bound.scopeId, error: failure };
          yield { type: 'closed', scopeId: bound.scopeId };
        });
      let changed!: () => void;
      const verify = vi
        .fn(async () => {})
        .mockImplementationOnce(async () => {})
        .mockImplementationOnce(async () => {
          proving.resolve();
          await held.promise;
        });
      const authority = await openFollowAuthority(
        {
          subscribe(listener) {
            changed = listener;
            return () => {};
          },
          async observeThroughCommit() {},
        },
        signal,
        verify,
        {
          refreshMs: 650,
          expiresMs: 950,
          allowPendingRenewal: true,
          retryAgedProof: true,
          lost: vi.fn(),
        },
      );
      try {
        const source = scope.streamPage(
          {
            kind: 'page',
            scopeId: bound.scopeId,
            endpoint,
            args: { request: { sessionId: 'root' } },
          },
          signal,
        );
        const rows = source[Symbol.asyncIterator]();
        expect(await rows.next()).toMatchObject({
          value: { value: { type: 'rows', jobs: [] } },
        });
        changed();
        await proving.promise;
        expect(source.failed).toBeInstanceOf(AbortSignal);
        const write = vi.fn(async () => {});
        const waiting = expect(
          authority.deliver(write, AbortSignal.any([signal, source.failed!])),
        ).rejects.toMatchObject(failure);
        fail.resolve();
        await waiting;
        expect(write).not.toHaveBeenCalled();
        expect(scope.revoked.aborted).toBe(false);
        expect(authority.signal.aborted).toBe(false);
        await expect(rows.next()).rejects.toMatchObject(failure);
        await activity.close();
      } finally {
        fail.resolve();
        held.resolve();
        spy.mockRestore();
        await authority.close();
        await f.control.close();
      }
    },
  );

  it('acquires inertly, then opens a real non-owner baseline, dispatches and closes its real child streams', async () => {
    const fixture = await setup();
    const read = vi.spyOn(fixture.catalog, 'list');
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    expect(read).not.toHaveBeenCalled();
    const scope = await activity.run(new AbortController().signal);
    expect(scope.opened.baseline.owner).toBe(false);
    const eventsSource = scope.stream(
      {
        kind: 'events',
        scopeId: fixture.selected.scopeId,
        payload: { args: {} },
      },
      new AbortController().signal,
    );
    const events = eventsSource[Symbol.asyncIterator]();
    expect(await events.next()).toMatchObject({
      value: {
        type: 'item',
        value: { type: 'ready', clientId: expect.any(String) },
      },
    });
    const page = await scope.invoke(
      {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
            throughSeq: -1,
          },
        },
      },
      new AbortController().signal,
    );
    expect(page).toEqual({
      endpoint: 'session/events',
      value: { cursor: -1, records: [], hasMore: false },
    });
    await expect(
      scope.invoke(
        {
          scopeId: fixture.selected.scopeId,
          endpoint: 'session/events',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('other') },
              throughSeq: -1,
            },
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toHaveProperty('code', 'gateway/internal');
    const peer = fixture.catalog.pages[0];
    expect(peer?.principal).toEqual(scope.opened.principal);
    await events.return?.();
    await activity.close();
    expect(peer?.signal.aborted).toBe(true);
    expect(fixture.carrier.signal.aborted).toBe(false);
    await fixture.control.close();
  });

  it.each(['remoteAccess/follow', 'session/follow'] as const)(
    'overlapping pages and %s join every extension of the actual refresh queue and close without unknown',
    async (endpoint) => {
      const fixture = await setup();
      const activity = fixture.control.acquire(
        fixture.selected,
        new AbortController().signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const observed = observeNativeFollow(fixture.host, endpoint);
      const reads: ReturnType<typeof deferred<void>>[] = [];
      let holding = true;
      fixture.catalog.beforeList = async () => {
        if (!holding) return;
        const read = deferred();
        reads.push(read);
        await read.promise;
      };
      const invoke = () =>
        scope.invoke(
          {
            scopeId: fixture.selected.scopeId,
            endpoint: 'session/events',
            args: {
              request: {
                address: { kind: 'session', sessionId: SessionId('root') },
                throughSeq: -1,
              },
            },
          },
          new AbortController().signal,
        );
      const first = invoke();
      void first.catch(() => {});
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const second = invoke();
      void second.catch(() => {});
      const source = scope.stream(
        endpoint === 'remoteAccess/follow'
          ? { endpoint, scopeId: fixture.selected.scopeId, args: {} }
          : {
              endpoint,
              scopeId: fixture.selected.scopeId,
              args: {
                request: {
                  address: { kind: 'session', sessionId: SessionId('root') },
                },
              },
            },
        new AbortController().signal,
      );
      const iterator = source[Symbol.asyncIterator]();
      const followed = iterator.next();
      let completed = 0;
      for (const pending of [first, second, followed])
        void pending.then(
          () => completed++,
          () => completed++,
        );
      try {
        await vi.waitFor(() =>
          expect(
            fixture.host.allricePrincipal.scopes.get(fixture.selected.scopeId)
              ?.children.size,
          ).toBe(1),
        );
        for (let extension = 0; extension < 3; extension++) {
          // A genuine native hint extends the same queue while its current
          // list is held. No hint payload supplies a grant or a baseline.
          fixture.host.emit('api-session/added', summary('child', 'root'));
          const baseline = fixture.host.remoteAccess.snapshotFor(
            scope.opened.principal,
          );
          expect(baseline.owner).toBe(false);
          if (baseline.owner)
            throw Error('issued Peer received owner baseline');
          expect(baseline.grants).toEqual([]);
          expect(completed).toBe(0);
          expect(fixture.catalog.pages).toHaveLength(0);
          expect(fixture.catalog.follows).toHaveLength(0);
          const count = reads.length;
          for (const read of reads) read.resolve();
          await vi.waitFor(() => expect(reads.length).toBeGreaterThan(count));
        }
      } finally {
        holding = false;
        for (const read of reads) read.resolve();
      }
      expect(await first).toMatchObject({ endpoint: 'session/events' });
      expect(await second).toMatchObject({ endpoint: 'session/events' });
      expect(await followed).toMatchObject({
        value: {
          type: 'item',
          value: {
            type: endpoint === 'remoteAccess/follow' ? 'baseline' : 'snapshot',
          },
        },
      });
      const peer = fixture.catalog.pages[0];
      expect(peer?.principal).toEqual(scope.opened.principal);
      expect(fixture.catalog.pages[1]).toBe(peer);
      if (endpoint === 'session/follow')
        expect(fixture.catalog.follows[0]).toBe(peer);
      await observed.pending.promise;
      await activity.close();
      expect(observed.pendingSettled).toBe(true);
      expect(observed.returnJoined).toBe(true);
      expect(peer?.signal.aborted).toBe(true);
      expect(fixture.carrier.signal.aborted).toBe(false);
      await iterator.return?.();
      await fixture.control.close();
    },
  );

  it.each(['page close', 'business revoke'])(
    '%s synchronously fences overlapping work and joins the held refresh without closing another activity',
    async (mode) => {
      const fixture = await setup();
      const business = new AbortController();
      const activity = fixture.control.acquire(
        fixture.selected,
        business.signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const otherIssue = { ...fixture.selected, scopeId: randomUUID() };
      const other = fixture.control.acquire(
        otherIssue,
        new AbortController().signal,
      );
      const otherScope = await other.run(new AbortController().signal);
      const entered = deferred(),
        release = deferred();
      let readSignal: AbortSignal | undefined,
        readSettled = false;
      fixture.catalog.beforeList = async (signal) => {
        readSignal = signal;
        entered.resolve();
        await release.promise;
        readSettled = true;
      };
      const call = {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/events' as const,
        args: {
          request: {
            address: { kind: 'session' as const, sessionId: SessionId('root') },
            throughSeq: -1,
          },
        },
      };
      const unary = scope.invoke(call, new AbortController().signal);
      void unary.catch(() => {});
      await entered.promise;
      const source = scope.stream(
        {
          endpoint: 'remoteAccess/follow',
          scopeId: fixture.selected.scopeId,
          args: {},
        },
        new AbortController().signal,
      );
      const iterator = source[Symbol.asyncIterator]();
      const pending = iterator.next();
      void pending.catch(() => {});
      let closing: Promise<void> | undefined,
        closed = false;
      try {
        await vi.waitFor(() =>
          expect(
            fixture.host.allricePrincipal.scopes.get(fixture.selected.scopeId)
              ?.children.size,
          ).toBe(1),
        );
        if (mode === 'business revoke') business.abort();
        closing = activity.close();
        expect(scope.revoked.aborted).toBe(true);
        void closing.then(
          () => {
            closed = true;
          },
          () => {
            closed = true;
          },
        );
        await vi.waitFor(() => expect(readSignal?.aborted).toBe(true));
        expect(readSettled).toBe(false);
        expect(closed).toBe(false);
        expect(fixture.catalog.pages).toHaveLength(0);
        expect(fixture.catalog.follows).toHaveLength(0);
      } finally {
        release.resolve();
      }
      await expect(unary).rejects.toBeDefined();
      await expect(pending).rejects.toBeDefined();
      await closing;
      expect(readSettled).toBe(true);
      expect(fixture.carrier.signal.aborted).toBe(false);
      expect(otherScope.revoked.aborted).toBe(false);
      fixture.catalog.beforeList = undefined;
      expect(
        await otherScope.invoke(
          { ...call, scopeId: otherIssue.scopeId },
          new AbortController().signal,
        ),
      ).toMatchObject({ endpoint: 'session/events' });
      await other.close();
      await fixture.control.close();
    },
  );

  it('acquire → close → late run sends zero Remote requests', async () => {
    const fixture = await setup();
    const reads = vi.spyOn(fixture.catalog, 'list');
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    await activity.close();
    await expect(
      activity.run(new AbortController().signal),
    ).rejects.toBeDefined();
    expect(reads).not.toHaveBeenCalled();
    await fixture.control.close();
  });

  it('publishes the close memo before abort callbacks and joins actual setup before a pre-ACK business cancellation finishes', async () => {
    const fixture = await setup();
    const entered = deferred(),
      release = deferred();
    fixture.catalog.beforeList = async () => {
      entered.resolve();
      await release.promise;
    };
    const business = new AbortController();
    const activity = fixture.control.acquire(fixture.selected, business.signal);
    const running = activity.run(new AbortController().signal);
    void running.catch(() => {});
    await entered.promise;
    let reentrant: Promise<void> | undefined;
    business.signal.addEventListener(
      'abort',
      () => {
        reentrant = activity.close();
      },
      { once: true },
    );
    business.abort();
    const closing = activity.close();
    let finished = false;
    void closing.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(reentrant).toBe(closing);
    release.resolve();
    await closing;
    await expect(running).rejects.toBeDefined();
    expect(fixture.carrier.signal.aborted).toBe(false);
    await fixture.control.close();
  });

  it('business abort keeps cleanup transport alive until true closed/end and does not close another page', async () => {
    const fixture = await setup();
    const business = new AbortController();
    const first = fixture.control.acquire(fixture.selected, business.signal);
    const firstScope = await first.run(new AbortController().signal);
    const nextIssue = { ...fixture.selected, scopeId: randomUUID() };
    const second = fixture.control.acquire(
      nextIssue,
      new AbortController().signal,
    );
    const secondScope = await second.run(new AbortController().signal);
    business.abort();
    expect(firstScope.revoked.aborted).toBe(true);
    await first.close();
    expect(secondScope.revoked.aborted).toBe(false);
    expect(
      await secondScope.invoke(
        {
          scopeId: nextIssue.scopeId,
          endpoint: 'session/events',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
              throughSeq: -1,
            },
          },
        },
        new AbortController().signal,
      ),
    ).toMatchObject({ endpoint: 'session/events' });
    await second.close();
    await fixture.control.close();
  });

  it.each(['guest withdrawal', 'truncated control', 'failed control'] as const)(
    '%s revokes an opened scope and withholds its buffered child while the other page stays authorized',
    async (terminal) => {
      const fixture = await setup();
      const buffered = deferred(),
        endControl = deferred(),
        cleanupEntered = deferred(),
        cleanupRelease = deferred();
      if (terminal === 'guest withdrawal') {
        fixture.catalog.afterFollow = async () => {
          cleanupEntered.resolve();
          await cleanupRelease.promise;
        };
      }
      const original = fixture.wire.open;
      if (!original) throw Error('actual carrier missing');
      vi.spyOn(fixture.wire, 'open').mockImplementation(
        (channel, endpoint, payload, signal, uplink) => {
          const source = original(channel, endpoint, payload, signal, uplink);
          return {
            async *[Symbol.asyncIterator]() {
              for await (const frame of source) {
                const value =
                  typeof frame === 'object' && frame
                    ? Reflect.get(frame, 'value')
                    : undefined;
                if (
                  endpoint === 'allricePrincipal/streamScoped' &&
                  typeof value === 'object' &&
                  value &&
                  Reflect.get(value, 'type') ===
                    (terminal === 'guest withdrawal' ? 'snapshot' : 'baseline')
                )
                  buffered.resolve();
                yield frame;
                if (
                  terminal !== 'guest withdrawal' &&
                  endpoint === 'allricePrincipal/openScope' &&
                  typeof frame === 'object' &&
                  frame &&
                  Reflect.get(frame, 'type') === 'opened' &&
                  Reflect.get(frame, 'scopeId') === fixture.selected.scopeId
                ) {
                  await endControl.promise;
                  if (terminal === 'failed control')
                    throw Error('actual control carrier fault');
                  return;
                }
              }
            },
          };
        },
      );
      const first = fixture.control.acquire(
        fixture.selected,
        new AbortController().signal,
      );
      const scope = await first.run(new AbortController().signal);
      const otherIssue = {
        ...fixture.selected,
        scopeId: randomUUID(),
        root: { ...fixture.selected.root, nativeSessionId: 'other' },
      };
      const other = fixture.control.acquire(
        otherIssue,
        new AbortController().signal,
      );
      const second = await other.run(new AbortController().signal);
      const stream = scope.stream(
        terminal === 'guest withdrawal'
          ? {
              endpoint: 'session/follow',
              scopeId: scope.opened.scopeId,
              args: {
                request: {
                  address: { kind: 'session', sessionId: SessionId('root') },
                },
              },
            }
          : {
              endpoint: 'remoteAccess/follow',
              scopeId: scope.opened.scopeId,
              args: {},
            },
        new AbortController().signal,
      );
      const revoked = deferred();
      scope.revoked.addEventListener('abort', () => revoked.resolve(), {
        once: true,
      });
      await buffered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (terminal === 'guest withdrawal') {
        fixture.catalog.items = [summary('other')];
        fixture.host.emit('api-session/removed', SessionId('root'));
      } else {
        endControl.resolve();
      }
      if (terminal === 'guest withdrawal') {
        let reading: Promise<IteratorResult<unknown>> | undefined;
        try {
          await Promise.all([revoked.promise, cleanupEntered.promise]);
          const closing = first.close();
          const done = vi.fn();
          const delivered = vi.fn();
          void closing.then(done, done);
          reading = stream[Symbol.asyncIterator]().next();
          void reading.then(delivered, () => {});
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(done).not.toHaveBeenCalled();
          expect(delivered).not.toHaveBeenCalled();
          expect(second.revoked.aborted).toBe(false);
        } finally {
          cleanupRelease.resolve();
        }
        await expect(reading).rejects.toThrow('PRINCIPAL_SCOPE_REVOKED');
        await expect(first.close()).resolves.toBeUndefined();
      } else {
        await revoked.promise;
        await expect(
          stream[Symbol.asyncIterator]().next(),
        ).rejects.toBeDefined();
        await expect(first.close()).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
      }
      expect(fixture.carrier.signal.aborted).toBe(false);
      expect(fixture.parent.signal.aborted).toBe(false);
      expect(second.revoked.aborted).toBe(false);
      expect(
        await second.invoke(
          {
            scopeId: otherIssue.scopeId,
            endpoint: 'session/events',
            args: {
              request: {
                address: { kind: 'session', sessionId: SessionId('other') },
                throughSeq: -1,
              },
            },
          },
          new AbortController().signal,
        ),
      ).toMatchObject({ endpoint: 'session/events' });
      await other.close();
      if (terminal === 'guest withdrawal') await fixture.control.close();
      else await fixture.control.drainLocal();
    },
  );

  it.each(['child', 'page', 'business'] as const)(
    '%s close joins an actual pending RemoteAccess next without poisoning another activity',
    async (mode) => {
      const fixture = await setup(),
        business = new AbortController(),
        childSignal = new AbortController();
      const activity = fixture.control.acquire(
        fixture.selected,
        business.signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const otherIssue = { ...fixture.selected, scopeId: randomUUID() };
      const other = fixture.control.acquire(
        otherIssue,
        new AbortController().signal,
      );
      const otherScope = await other.run(new AbortController().signal);
      const observed = observeNativeFollow(fixture.host, 'remoteAccess/follow');
      const streamSource = scope.stream(
        {
          endpoint: 'remoteAccess/follow',
          scopeId: fixture.selected.scopeId,
          args: {},
        },
        childSignal.signal,
      );
      const stream = streamSource[Symbol.asyncIterator]();
      expect(await stream.next()).toMatchObject({
        value: { type: 'item', value: { type: 'baseline', owner: false } },
      });
      const pending = stream.next();
      void pending.catch(() => {});
      await observed.pending.promise;
      expect(observed.pendingSettled).toBe(false);
      if (mode === 'child') childSignal.abort();
      else if (mode === 'business') business.abort();
      else void activity.close().catch(() => {});
      await expect(pending).rejects.toBeDefined();
      if (mode === 'child') {
        expect(scope.revoked.aborted).toBe(false);
        expect(
          await scope.invoke(
            {
              scopeId: fixture.selected.scopeId,
              endpoint: 'session/events',
              args: {
                request: {
                  address: { kind: 'session', sessionId: SessionId('root') },
                  throughSeq: -1,
                },
              },
            },
            new AbortController().signal,
          ),
        ).toMatchObject({ endpoint: 'session/events' });
      }
      await activity.close();
      await observed.returned.promise;
      expect(observed.pendingSettled).toBe(true);
      expect(observed.returnJoined).toBe(true);
      expect(otherScope.revoked.aborted).toBe(false);
      expect(fixture.carrier.signal.aborted).toBe(false);
      expect(
        await otherScope.invoke(
          {
            scopeId: otherIssue.scopeId,
            endpoint: 'session/events',
            args: {
              request: {
                address: { kind: 'session', sessionId: SessionId('root') },
                throughSeq: -1,
              },
            },
          },
          new AbortController().signal,
        ),
      ).toMatchObject({ endpoint: 'session/events' });
      await other.close();
      await fixture.control.close();
    },
  );

  it('page close joins the real pending session/follow and its held native finally before resolving', async () => {
    const fixture = await setup();
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const observed = observeNativeFollow(fixture.host, 'session/follow');
    const entered = deferred(),
      release = deferred();
    fixture.catalog.afterFollow = async () => {
      entered.resolve();
      await release.promise;
    };
    const streamSource = scope.stream(
      {
        endpoint: 'session/follow',
        scopeId: fixture.selected.scopeId,
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
          },
        },
      },
      new AbortController().signal,
    );
    const stream = streamSource[Symbol.asyncIterator]();
    expect(await stream.next()).toMatchObject({
      value: { type: 'item', value: { type: 'snapshot' } },
    });
    const pending = stream.next();
    void pending.catch(() => {});
    await observed.pending.promise;
    expect(observed.pendingSettled).toBe(false);
    const closing = activity.close();
    let finished = false;
    void closing.then(() => {
      finished = true;
    });
    await entered.promise;
    expect(finished).toBe(false);
    expect(observed.pendingSettled).toBe(false);
    release.resolve();
    await closing;
    await expect(pending).rejects.toBeDefined();
    expect(observed.returnJoined).toBe(true);
    await fixture.control.close();
  });

  it.each(['child', 'page'] as const)(
    '%s close waits for an actual session/follow setup read and consumes exact closed/end without poisoning another activity',
    async (mode) => {
      const fixture = await setup();
      const activity = fixture.control.acquire(
        fixture.selected,
        new AbortController().signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const otherIssue = { ...fixture.selected, scopeId: randomUUID() };
      const other = fixture.control.acquire(
        otherIssue,
        new AbortController().signal,
      );
      const otherScope = await other.run(new AbortController().signal);
      const original = fixture.wire.open;
      if (!original) throw Error('actual carrier missing');
      const frames: unknown[] = [];
      let ended = false;
      vi.spyOn(fixture.wire, 'open').mockImplementation(
        (channel, endpoint, payload, signal, uplink) => {
          const source = original(channel, endpoint, payload, signal, uplink);
          if (endpoint !== 'allricePrincipal/streamScoped') return source;
          return {
            async *[Symbol.asyncIterator]() {
              for await (const row of source) {
                frames.push(row);
                yield row;
              }
              ended = true;
            },
          };
        },
      );
      const entered = deferred(),
        release = deferred(),
        child = new AbortController();
      let readSettled = false;
      fixture.catalog.beforeList = async () => {
        entered.resolve();
        await release.promise;
        readSettled = true;
      };
      const streamSource = scope.stream(
        {
          scopeId: fixture.selected.scopeId,
          endpoint: 'session/follow',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
            },
          },
        },
        child.signal,
      );
      const stream = streamSource[Symbol.asyncIterator]();
      const pending = stream.next();
      void pending.catch(() => {});
      await entered.promise;
      if (mode === 'child') child.abort();
      const closing =
        mode === 'page'
          ? activity.close()
          : pending.then(
              () => {},
              () => {},
            );
      let finished = false;
      void closing.then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
      await Promise.resolve();
      try {
        expect(readSettled).toBe(false);
        expect(finished).toBe(false);
        expect(frames).toEqual([]);
        expect(ended).toBe(false);
        expect(fixture.catalog.follows).toHaveLength(0);
      } finally {
        release.resolve();
      }
      await closing;
      await expect(pending).rejects.toBeDefined();
      expect(readSettled).toBe(true);
      expect(frames).toEqual([
        { type: 'closed', scopeId: fixture.selected.scopeId },
      ]);
      expect(ended).toBe(true);
      expect(fixture.catalog.follows).toHaveLength(0);
      if (mode === 'child') expect(scope.revoked.aborted).toBe(false);
      await activity.close();
      expect(otherScope.revoked.aborted).toBe(false);
      expect(fixture.carrier.signal.aborted).toBe(false);
      fixture.catalog.beforeList = undefined;
      expect(
        await otherScope.invoke(
          {
            scopeId: otherIssue.scopeId,
            endpoint: 'session/events',
            args: {
              request: {
                address: { kind: 'session', sessionId: SessionId('root') },
                throughSeq: -1,
              },
            },
          },
          new AbortController().signal,
        ),
      ).toMatchObject({ endpoint: 'session/events' });
      await other.close();
      await fixture.control.close();
    },
  );

  it.each(['active', 'child-close'] as const)(
    'preserves a real setup business failure with details during %s, without synthesizing a closed ACK',
    async (mode) => {
      const fixture = await setup();
      const activity = fixture.control.acquire(
        fixture.selected,
        new AbortController().signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const entered = deferred(),
        release = deferred(),
        child = new AbortController();
      const failure = new RemoteError(
        'subagent/catalog-diagnostic',
        'actual setup catalog diagnostic',
        {
          parentSessionId: SessionId('root'),
          childSessionId: SessionId('child'),
          reason: 'unavailable',
        },
      );
      fixture.catalog.beforeList = async () => {
        entered.resolve();
        await release.promise;
        throw failure;
      };
      const streamSource = scope.stream(
        {
          scopeId: fixture.selected.scopeId,
          endpoint: 'session/follow',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
            },
          },
        },
        child.signal,
      );
      const stream = streamSource[Symbol.asyncIterator]();
      const pending = stream.next();
      void pending.catch(() => {});
      await entered.promise;
      if (mode === 'child-close') child.abort();
      release.resolve();
      await expect(pending).rejects.toMatchObject({
        code: failure.code,
        message: failure.message,
        details: failure.details,
      });
      expect(fixture.catalog.follows).toHaveLength(0);
      const closing = activity.close();
      expect(activity.close()).toBe(closing);
      await expect(closing).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
      await expect(closing).rejects.toMatchObject({
        cause: {
          errors: [
            expect.objectContaining({
              message: 'PRINCIPAL_JOIN_UNKNOWN',
              cause: expect.objectContaining({
                code: failure.code,
                message: failure.message,
                details: failure.details,
              }),
            }),
          ],
        },
      });
      await fixture.control.drainLocal();
      await expect(fixture.control.close()).rejects.toThrow(
        'PRINCIPAL_JOIN_UNKNOWN',
      );
    },
  );

  it('keeps carrier loss during a held setup remote unknown and never dispatches a late follow', async () => {
    const fixture = await setup();
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const entered = deferred(),
      release = deferred();
    fixture.catalog.beforeList = async () => {
      entered.resolve();
      await release.promise;
    };
    const streamSource = scope.stream(
      {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/follow',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
          },
        },
      },
      new AbortController().signal,
    );
    const stream = streamSource[Symbol.asyncIterator]();
    const pending = stream.next();
    void pending.catch(() => {});
    await entered.promise;
    fixture.carrier.abort(Error('actual carrier lost'));
    const drained = fixture.control.drainLocal();
    let finished = false;
    void drained.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    await Promise.resolve();
    try {
      expect(finished).toBe(false);
    } finally {
      release.resolve();
    }
    await drained;
    await expect(pending).rejects.toBeDefined();
    expect(fixture.catalog.follows).toHaveLength(0);
    await expect(activity.close()).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
    await expect(fixture.control.close()).rejects.toThrow(
      'PRINCIPAL_JOIN_UNKNOWN',
    );
  });

  it.each(['before', 'after'] as const)(
    'preserves native code/message/details on a %s-first-frame failure while close remains sticky unknown',
    async (position) => {
      const fixture = await setup();
      const activity = fixture.control.acquire(
        fixture.selected,
        new AbortController().signal,
      );
      const scope = await activity.run(new AbortController().signal);
      const failure = new RemoteError(
        'subagent/catalog-diagnostic',
        `native follow ${position} snapshot diagnostic`,
        {
          parentSessionId: SessionId('root'),
          childSessionId: SessionId('child'),
          reason: 'unavailable',
        },
      );
      const fail = async () => {
        throw failure;
      };
      if (position === 'before') fixture.catalog.beforeFollow = fail;
      else fixture.catalog.afterFollowSnapshot = fail;
      const streamSource = scope.stream(
        {
          endpoint: 'session/follow',
          scopeId: fixture.selected.scopeId,
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
            },
          },
        },
        new AbortController().signal,
      );
      const stream = streamSource[Symbol.asyncIterator]();
      if (position === 'after')
        expect(await stream.next()).toMatchObject({
          value: { type: 'item', value: { type: 'snapshot' } },
        });
      await expect(stream.next()).rejects.toMatchObject({
        code: failure.code,
        message: failure.message,
        details: failure.details,
      });
      const closing = activity.close();
      expect(activity.close()).toBe(closing);
      await expect(closing).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
      await expect(closing).rejects.toMatchObject({
        cause: {
          errors: [
            expect.objectContaining({
              message: 'PRINCIPAL_JOIN_UNKNOWN',
              cause: expect.objectContaining({
                code: failure.code,
                message: failure.message,
                details: failure.details,
              }),
            }),
          ],
        },
      });
      await fixture.control.drainLocal();
      await expect(activity.close()).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
      await expect(fixture.control.close()).rejects.toThrow(
        'PRINCIPAL_JOIN_UNKNOWN',
      );
    },
  );

  it('joins an actual in-flight native catalog read and never dispatches its late business call after close', async () => {
    const fixture = await setup();
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const entered = deferred(),
      release = deferred();
    fixture.catalog.beforeList = async () => {
      entered.resolve();
      await release.promise;
    };
    const request = scope.invoke(
      {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
            throughSeq: -1,
          },
        },
      },
      new AbortController().signal,
    );
    void request.catch(() => {});
    await entered.promise;
    let finished = false;
    const closing = activity.close().then(() => {
      finished = true;
    });
    expect(scope.revoked.aborted).toBe(true);
    await Promise.resolve();
    expect(finished).toBe(false);
    release.resolve();
    await closing;
    await expect(request).rejects.toBeDefined();
    expect(fixture.catalog.pages).toHaveLength(0);
    await fixture.control.close();
  });

  it('withholds late business items after synchronous fence and joins real children even if nobody starts reading', async () => {
    const fixture = await setup();
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const stream = scope.stream(
      {
        endpoint: 'remoteAccess/follow',
        scopeId: fixture.selected.scopeId,
        args: {},
      },
      new AbortController().signal,
    );
    fixture.control.fence(Error('original authority revoked'));
    expect(scope.revoked.aborted).toBe(true);
    await activity.close();
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toBeDefined();
    await fixture.control.close();
  });

  it('carrier loss joins local pumps but remains remote unknown; confirmed-stop retirement never needs a dead Host ACK', async () => {
    const fixture = await setup();
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    fixture.control.fence(Error('binding lost'));
    fixture.carrier.abort();
    await fixture.control.drainLocal();
    expect(scope.revoked.aborted).toBe(true);
    await expect(activity.close()).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
    await fixture.control.retireAfterNativeStop();
    expect(() =>
      fixture.control.acquire(
        { ...fixture.selected, scopeId: randomUUID() },
        new AbortController().signal,
      ),
    ).toThrow('PRINCIPAL_CONTROL_CLOSED');
  });

  it('withholds an actual ready delayed in transport after revocation and waits that stream terminal before closing the page', async () => {
    const fixture = await setup();
    const entered = deferred(),
      release = deferred();
    const original = fixture.wire.open;
    if (!original) throw Error('actual carrier missing');
    vi.spyOn(fixture.wire, 'open').mockImplementation(
      (channel, endpoint, payload, signal, uplink) => {
        const source = original(channel, endpoint, payload, signal, uplink);
        return {
          async *[Symbol.asyncIterator]() {
            for await (const row of source) {
              const value: unknown =
                typeof row === 'object' && row
                  ? Reflect.get(row, 'value')
                  : undefined;
              if (
                endpoint === 'allricePrincipal/streamScoped' &&
                typeof value === 'object' &&
                value &&
                Reflect.get(value, 'type') === 'ready'
              ) {
                entered.resolve();
                await release.promise;
              }
              yield row;
            }
          },
        };
      },
    );
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const stream = scope.stream(
      {
        kind: 'events',
        scopeId: fixture.selected.scopeId,
        payload: { args: {} },
      },
      new AbortController().signal,
    );
    await entered.promise;
    fixture.control.fence(Error('membership revoked'));
    const closing = activity.close();
    let finished = false;
    void closing.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    release.resolve();
    await closing;
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toBeDefined();
    await fixture.control.close();
  });

  it('does not replace missing exact closed with terminal/end or a successful local dispose', async () => {
    const fixture = await setup(25);
    const original = fixture.wire.open;
    if (!original) throw Error('actual fixture carrier missing');
    vi.spyOn(fixture.wire, 'open').mockImplementation(
      (channel, endpoint, payload, signal, uplink) => {
        const source = original(channel, endpoint, payload, signal, uplink);
        // Fault injection only: retain actual opened/native source, drop only
        // the exact ACK to model a truncated downlink. No fabricated baseline.
        return {
          async *[Symbol.asyncIterator]() {
            for await (const row of source)
              if (!(
                typeof row === 'object' &&
                row &&
                Reflect.get(row, 'type') === 'closed'
              ))
                yield row;
          },
        };
      },
    );
    const activity = fixture.control.acquire(
      fixture.selected,
      new AbortController().signal,
    );
    await activity.run(new AbortController().signal);
    await expect(activity.close()).rejects.toThrow('PRINCIPAL_JOIN_UNKNOWN');
    await fixture.control.drainLocal();
    await expect(fixture.control.close()).rejects.toThrow(
      'PRINCIPAL_JOIN_UNKNOWN',
    );
  });
});
