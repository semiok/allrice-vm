import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionId } from '@deepseek-ai/dsh-session';
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import * as PrincipalHost from '@allrice/d-entry-principal/host';
import { TYPERT_REMOTE } from '@allrice/d-entry-principal/remote';
import type {
  DEntryModelDisclosure,
  DEntryModelFollowCursor,
} from '@allrice/contracts';
import type { DEntryScopeIssue } from '../src/types.js';
import {
  hostFixture,
  deferred,
  issue,
  observeNativeFollow,
  summary,
} from './host-fixture.js';

type Fixture = Awaited<ReturnType<typeof hostFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});
async function setup(selected = issue(), install = true) {
  const value = await hostFixture(selected, install);
  fixtures.push(value);
  return value;
}
async function installFollowWorkspace(fixture: Fixture, roots: SessionId[]) {
  const worker = createRequire(
    new URL('../../../apps/worker/package.json', import.meta.url),
  );
  const { WorkspaceRegistry } = await import(
    pathToFileURL(worker.resolve('@deepseek-ai/dsh-workspace')).href
  );
  let state = {
    initialized: true,
    workspaceIds: [],
    archivedSessionIds: [] as SessionId[],
    pinnedSessionIds: [],
  };
  const store = vi.fn(async (next: typeof state) => {
    state = next;
  });
  fixture.host.provide('storageDomain', {
    open: async () => ({
      table: () => new Map(),
      global: { get: () => state, set: store },
      close: async () => {},
    }),
  });
  fixture.host.provide('sessionPersistence', {
    list: async () =>
      roots.map((id) => ({ header: { id, cwd: '/tmp', createdAt: 1 } })),
  });
  await fixture.host.plugin(WorkspaceRegistry);
  return store;
}
async function opened(fixture: Fixture) {
  const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
    fixture.node.remote,
    { issue: fixture.selected },
    new AbortController().signal,
  );
  const iterator = handle[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done || first.value.type !== 'opened')
    throw Error('missing actual opened frame');
  return { handle, iterator, first: first.value };
}
async function close(
  stream: { send(value: 'close'): void; end(): void },
  iterator: AsyncIterator<{ type: string }>,
) {
  stream.send('close');
  stream.end();
  expect(await iterator.next()).toMatchObject({
    done: false,
    value: { type: 'closed' },
  });
  expect(await iterator.next()).toMatchObject({ done: true });
}

it('shares account page and follow catalog reads by employee authority and generation', async () => {
  const fixture = await setup(issue(), false);
  const root = SessionId('root');
  const otherRoot = SessionId('other-root');
  fixture.catalog.items = [summary(root), summary(otherRoot)];
  await installFollowWorkspace(fixture, [root, otherRoot]);
  const otherEmployee = randomUUID();
  const permits = vi.fn(
    async ({
      employeeInstanceId,
    }: Pick<DEntryScopeIssue['identity'], 'employeeInstanceId'>) =>
      employeeInstanceId === fixture.selected.identity.employeeInstanceId ||
      employeeInstanceId === otherEmployee,
  );
  fixture.host.provide('allriceAccountWorkspaceScope', { permits });
  await fixture.host.plugin(PrincipalHost, {
    ...fixture.config,
    profile: [fixture.config.profile],
  });
  const observer = fixture.host.allricePrincipal.observeProfileGraph({
    graph: () => ({ rev: 'shared-account-catalog' }),
    onGraphChanged: () => () => {},
  });
  fixture.host.effect(() => observer.close);
  await observer.ready;
  const release = deferred();
  const read = vi.fn(async (signal: AbortSignal) => {
    await release.promise;
    signal.throwIfAborted();
  });
  fixture.catalog.beforeList = read;
  const streams: { dispose(): void }[] = [];

  function pageFor(employeeInstanceId: string, nativeSessionId: string) {
    const selected = {
      ...fixture.selected,
      access: 'page' as const,
      scopeId: randomUUID(),
      identity: {
        ...fixture.selected.identity,
        employeeInstanceId,
        threadId: randomUUID(),
      },
      root: { ...fixture.selected.root, nativeSessionId },
    };
    const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      { issue: selected },
    );
    streams.push(handle);
    const frames = handle[Symbol.asyncIterator]();
    const first = frames.next();
    void first.catch(() => {});
    return { selected, handle, frames, first };
  }
  function follow(page: ReturnType<typeof pageFor>, target: SessionId) {
    const handle = TYPERT_REMOTE.methods[
      'allricePrincipal/streamScoped'
    ].invoke(fixture.node.remote, {
      call: {
        kind: 'page',
        scopeId: page.selected.scopeId,
        endpoint: 'session/follow',
        followId: randomUUID(),
        args: {
          allriceFollowPublication: true,
          request: { address: { kind: 'session', sessionId: target } },
        },
      },
    });
    streams.push(handle);
    return { handle, frames: handle[Symbol.asyncIterator]() };
  }

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const employee = fixture.selected.identity.employeeInstanceId;
    const cancelled = pageFor(employee, root);
    const pages = Array.from({ length: 13 }, () => pageFor(employee, root));
    const neighbor = pageFor(otherEmployee, otherRoot);
    const refused = pageFor(randomUUID(), otherRoot);
    await expect(refused.first).rejects.toThrow('PRINCIPAL_ISSUE_INVALID');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(permits).toHaveBeenCalledTimes(16);

    // Cancellation retires this page without discarding the raw read that
    // its sibling pages still require.
    cancelled.handle.send('close');
    cancelled.handle.end();
    expect(await cancelled.first).toMatchObject({ value: { type: 'closed' } });
    expect(await cancelled.frames.next()).toMatchObject({ done: true });
    expect(read.mock.calls.every(([signal]) => !signal.aborted)).toBe(true);
    release.resolve();
    for (const page of [...pages, neighbor])
      expect(await page.first).toMatchObject({ value: { type: 'opened' } });

    const wrong = follow(pages[0]!, otherRoot);
    expect(await wrong.frames.next()).toMatchObject({
      value: { type: 'page-error', error: { code: 'remote-access/denied' } },
    });
    expect(await wrong.frames.next()).toMatchObject({
      value: { type: 'closed', scopeId: pages[0]!.selected.scopeId },
    });
    expect(await wrong.frames.next()).toMatchObject({ done: true });
    const watched = pages.map((page) => follow(page, root));
    for (const stream of watched)
      expect(await stream.frames.next()).toMatchObject({
        value: {
          type: 'page-item',
          value: { allriceFollowFrame: expect.any(String) },
        },
      });
    expect(read).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(950);
    expect(read).toHaveBeenCalledTimes(3);
    fixture.host.emit('api-session/added', summary('new-root'));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(5);
    await Promise.all(
      watched.map(({ handle, frames }) => close(handle, frames)),
    );
    await Promise.all(
      [...pages, neighbor].map(({ handle, frames }) => close(handle, frames)),
    );
  } finally {
    release.resolve();
    for (const stream of streams) stream.dispose();
    vi.useRealTimers();
  }
});

it('holds an ordinary native follow frame across a queued archive writer', async () => {
  const fixture = await setup(issue(), false);
  const root = SessionId('root');
  const child = SessionId('direct-child');
  fixture.catalog.items = [
    summary(root),
    summary(child, root),
    summary('nested', child),
  ];
  const store = await installFollowWorkspace(fixture, [root]);
  fixture.host.provide('allriceAccountWorkspaceScope', {
    permits: async () => true,
  });
  await fixture.host.plugin(PrincipalHost, {
    ...fixture.config,
    profile: [fixture.config.profile],
  });
  const observer = fixture.host.allricePrincipal.observeProfileGraph({
    graph: () => ({ rev: 'fixture-frame-publication' }),
    onGraphChanged: () => () => {},
  });
  fixture.host.effect(() => observer.close);
  await observer.ready;

  const control = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
    fixture.node.remote,
    { issue: { ...fixture.selected, access: 'page' } },
  );
  const controlFrames = control[Symbol.asyncIterator]();
  expect(await controlFrames.next()).toMatchObject({
    value: { type: 'opened' },
  });
  const activity = (
    targets: string[][],
    edge: {
      terminal?: true;
      terminalSeq?: number;
      removal?: true;
      restoreCatalog?: true;
    } = {},
  ) =>
    TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'page',
          scopeId: fixture.selected.scopeId,
          endpoint: 'allrice/subagent-publication',
          args: { targets, ...edge },
        },
      },
    );
  expect(
    await activity([
      [child, root],
      ['nested', root],
      ['nested', child],
      [child, 'wrong-parent'],
    ]),
  ).toMatchObject({
    ok: true,
    value: {
      value: {
        validForMs: expect.any(Number),
        list: { items: [summary(child, root)] },
      },
    },
  });
  expect(await activity([['nested', root]])).toMatchObject({
    ok: true,
    value: { value: null },
  });

  const finalCut = {
    kind: 'sequenced' as const,
    asOfSeq: 51,
    values: {
      tokenUsage: {
        uncachedInputTokens: 113,
        outputTokens: 47,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      subagentTiming: { settledMs: 2141, lastTurnCompleted: true },
    },
  };
  const cold = {
    ...summary(child, root),
    projections: {
      ...finalCut,
      kind: 'cached' as const,
      asOfSeq: 48,
      values: {
        subagentTiming: {
          settledMs: 0,
          active: { since: 10, through: 40 },
        },
      },
    },
  };
  const setChild = (row: ReturnType<typeof summary>) => {
    fixture.catalog.items = [
      summary(root),
      summary('other-parent'),
      row,
      summary('nested', child),
    ];
  };
  setChild(cold);
  const projections = vi
    .spyOn(fixture.host.sessionController, 'projections')
    .mockResolvedValue(finalCut);
  expect(await activity([[child, root]])).toMatchObject({
    ok: true,
    value: { value: { list: { items: [cold] } } },
  });
  for (const target of [
    ['nested', child],
    ['nested', root],
    [child, 'other-parent'],
  ]) {
    expect(await activity([target], { terminal: true })).toMatchObject({
      ok: true,
      value: { value: null },
    });
  }
  expect(projections).not.toHaveBeenCalled();
  expect(
    await activity([[child, root]], { terminalSeq: finalCut.asOfSeq }),
  ).toMatchObject({
    ok: true,
    value: {
      value: {
        list: { items: [{ ...cold, projections: finalCut }] },
        validForMs: expect.any(Number),
      },
    },
  });
  expect(projections).toHaveBeenCalledExactlyOnceWith(
    { sessionId: child },
    expect.any(AbortSignal),
  );

  const pending = deferred<typeof finalCut>();
  projections.mockImplementationOnce(() => pending.promise);
  const reparented = activity([[child, root]], { terminal: true });
  try {
    await vi.waitFor(() => expect(projections).toHaveBeenCalledTimes(2));
    setChild(summary(child, 'other-parent'));
  } finally {
    pending.resolve(finalCut);
  }
  expect(await reparented).toMatchObject({
    ok: true,
    value: { value: null },
  });

  const next = deferred<typeof finalCut>();
  projections.mockImplementationOnce(() => next.promise);
  setChild(cold);
  const resumed = activity([[child, root]], { removal: true });
  const runningAgain = {
    ...cold,
    agentAvailable: true,
    running: true,
    projections: {
      kind: 'sequenced' as const,
      asOfSeq: 57,
      values: {
        subagentTiming: {
          settledMs: finalCut.values.subagentTiming.settledMs,
          active: { since: 2222, through: 2233 },
        },
      },
    },
  };
  try {
    await vi.waitFor(() => expect(projections).toHaveBeenCalledTimes(3));
    setChild(runningAgain);
  } finally {
    next.resolve(finalCut);
  }
  expect(await resumed).toMatchObject({
    ok: true,
    value: { value: { list: { items: [runningAgain] }, removed: [] } },
  });

  setChild(cold);
  const staleRead = deferred<typeof finalCut>();
  projections.mockImplementationOnce(() => staleRead.promise);
  const detachedTwice = activity([[child, root]], { terminal: true });
  const cancelled = {
    ...cold,
    projections: {
      kind: 'cached' as const,
      asOfSeq: 71,
      values: { subagentTiming: { settledMs: 3193, lastTurnCompleted: false } },
    },
  };
  try {
    await vi.waitFor(() => expect(projections).toHaveBeenCalledTimes(4));
    fixture.host.emit('api-session/added', runningAgain);
    setChild(cancelled);
    fixture.host.emit('api-session/removed', child);
  } finally {
    staleRead.resolve(finalCut);
  }
  expect(await detachedTwice).toMatchObject({
    ok: true,
    value: { value: null },
  });

  setChild(cold);
  projections.mockImplementationOnce(async () => {
    fixture.catalog.beforeList = async () => {
      fixture.catalog.beforeList = undefined;
      throw Error('temporary native directory read failure');
    };
    return finalCut;
  });
  expect(await activity([[child, root]], { terminal: true })).toMatchObject({
    ok: true,
    value: { value: null },
  });
  fixture.catalog.beforeList = async () => {
    fixture.catalog.beforeList = undefined;
    throw Error('temporary native directory read failure on reconnect');
  };
  expect(
    await activity([[child, root]], { restoreCatalog: true }),
  ).toMatchObject({
    ok: true,
    value: { value: null },
  });
  expect(
    await activity(
      [
        [child, root],
        ['nested', child],
      ],
      { restoreCatalog: true },
    ),
  ).toMatchObject({
    ok: true,
    value: { value: { list: { items: [{ ...cold, projections: finalCut }] } } },
  });
  expect(projections).toHaveBeenCalledTimes(6);

  const followId = randomUUID();
  const scopeId = fixture.selected.scopeId;
  const disclosure: DEntryModelDisclosure = {
    sourceNativeSessionId: root,
    proofs: [
      { teamGrantEpoch: randomUUID(), teamHistorySubjects: [randomUUID()] },
    ],
    records: [[1, 0]],
  };
  const readModelDisclosure = vi.fn(
    async (
      _id: string,
      _value: unknown,
      _signal: AbortSignal,
      cursor?: DEntryModelFollowCursor,
    ): Promise<DEntryModelDisclosure | undefined> => {
      if (cursor) {
        expect(cursor.attempt).toBeUndefined();
        cursor.attempt = {
          attemptId: 'fixture',
          startedAfterSeq: 1,
          turn: 1,
          step: 1,
        };
      }
      return disclosure;
    },
  );
  fixture.host.provide('allriceAccountGuestReady', { readModelDisclosure });
  expect(
    await TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'session/events',
          args: {
            request: {
              address: { kind: 'session', sessionId: root },
              throughSeq: -1,
            },
          },
        },
      },
    ),
  ).toMatchObject({ ok: true, value: { modelDisclosure: disclosure } });
  expect(readModelDisclosure).toHaveBeenCalledWith(
    root,
    expect.objectContaining({ records: expect.any(Array) }),
    expect.any(AbortSignal),
    undefined,
  );
  readModelDisclosure
    .mockResolvedValueOnce({
      sourceNativeSessionId: root,
      proofs: [{ unconfirmed: true }],
      projections: [[['title'], 0]],
    })
    .mockResolvedValueOnce(undefined);
  projections
    .mockResolvedValueOnce({
      kind: 'sequenced',
      asOfSeq: 71,
      values: { title: 'Protected fallback' },
    })
    .mockResolvedValueOnce({
      kind: 'sequenced',
      asOfSeq: 72,
      values: { title: 'User title' },
    });
  const readTitle = () =>
    TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'session/projections',
          args: { request: { sessionId: root } },
        },
      },
    );
  expect(await readTitle()).toMatchObject({
    ok: true,
    value: { value: { values: { title: null } } },
  });
  expect(await readTitle()).toMatchObject({
    ok: true,
    value: { value: { values: { title: 'User title' } } },
  });
  const handle = TYPERT_REMOTE.methods['allricePrincipal/streamScoped'].invoke(
    fixture.node.remote,
    {
      call: {
        kind: 'page',
        scopeId,
        endpoint: 'session/follow',
        followId,
        args: {
          allriceFollowPublication: true,
          request: { address: { kind: 'session', sessionId: root } },
        },
      },
    },
  );
  const frames = handle[Symbol.asyncIterator]();
  const first = await frames.next();
  if (first.done || first.value.type !== 'page-item')
    throw Error('missing exact native follow item');
  const proposal = first.value.value;
  if (
    !proposal ||
    typeof proposal !== 'object' ||
    !('allriceFollowFrame' in proposal) ||
    typeof proposal.allriceFollowFrame !== 'string'
  )
    throw Error('missing Guest publication offer');
  expect(Object.keys(proposal)).toEqual(['allriceFollowFrame']);

  const claim = (frameId: string) =>
    TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'allrice/follow-publication',
          args: { followId, frameId },
        },
      },
    );
  expect(await claim(randomUUID())).toMatchObject({ ok: false });
  vi.spyOn(
    fixture.host.allricePrincipal,
    'holdFollowPublication',
  ).mockImplementationOnce(() => {
    throw Error('Interrupted publication claim');
  });
  expect(await claim(proposal.allriceFollowFrame)).toMatchObject({ ok: false });
  const receipt = await claim(proposal.allriceFollowFrame);
  expect(receipt).toMatchObject({
    ok: true,
    value: {
      kind: 'page',
      value: {
        validForMs: expect.any(Number),
        value: { type: 'snapshot' },
        history: disclosure,
      },
    },
  });
  expect(readModelDisclosure).toHaveBeenLastCalledWith(
    root,
    expect.objectContaining({ type: 'snapshot' }),
    expect.any(AbortSignal),
    { attempt: { attemptId: 'fixture', startedAfterSeq: 1, turn: 1, step: 1 } },
  );
  const writer = fixture.host.workspaceRegistry.archiveSession(root, {
    stopActivity: true,
  });
  await nextTurn();
  expect(store).not.toHaveBeenCalled();
  expect(await claim(proposal.allriceFollowFrame)).toMatchObject({ ok: false });
  // Disposing the native follower cannot release a frame already in Web.
  await close(handle, frames);
  expect(store).not.toHaveBeenCalled();
  await writer;
  expect(store).toHaveBeenCalledOnce();
  expect(fixture.host.workspaceRegistry.archivedSessionIds).toEqual([root]);
  expect(await activity([[child, root]], { terminal: true })).toMatchObject({
    ok: true,
    value: { value: null },
  });
  expect(projections).toHaveBeenCalledTimes(8);
  await close(control, controlFrames);
});

it('keeps the native terminal reservation while a create or login cleanup is still in flight', async () => {
  const fixture = await setup();
  const web = createRequire(
    new URL('../../../apps/web/package.json', import.meta.url),
  );
  const { TYPERT } = await import(
    pathToFileURL(
      web.resolve('@deepseek-ai/dsh-api-terminal-controller/typert'),
    ).href
  );
  fixture.host.typert.register(TYPERT);
  const terminal = {
    id: 'fixture-pty',
    title: 'Shell',
    cwd: '/work',
    shell: { path: '/bin/sh', name: 'sh', args: [] },
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'user',
    control: 'user',
  };
  const beforeCreate = deferred(),
    finishCreate = deferred();
  const beforeCleanupProof = deferred(),
    finishCleanupProof = deferred();
  let createCount = 0;
  let agentLoaded = false;
  let allocated = false;
  let blockCleanup = false;
  const gateway = fixture.host.typertGateway;
  const original = gateway.invoke.bind(gateway);
  const invokeSpy = vi
    .spyOn(gateway, 'invoke')
    .mockImplementation(async (request) => {
      if (request.namespace !== 'terminal') return original(request);
      if (request.method === 'create') {
        if (!agentLoaded)
          throw new RemoteError(
            'gateway/lookup-not-found',
            'Agent not loaded',
            {
              endpoint: 'terminal/create',
              field: 'agentId',
            },
          );
        if (++createCount === 1) {
          beforeCreate.resolve();
          await finishCreate.promise;
        }
        allocated = true;
        return terminal;
      }
      if (request.method === 'close') {
        if (blockCleanup) {
          blockCleanup = false;
          throw Error('temporary native stop failure');
        }
        allocated = false;
        return;
      }
      if (request.method === 'list') {
        beforeCleanupProof.resolve();
        await finishCleanupProof.promise;
        return allocated ? [terminal] : [];
      }
      throw Error('Unexpected native terminal method');
    });
  const signal = AbortSignal.timeout(7500);
  async function login() {
    const scopeId = randomUUID();
    const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      {
        issue: {
          access: 'page',
          scopeId,
          terminalOwner: true,
          identity: { ...fixture.selected.identity, threadId: null },
        },
      },
      signal,
    );
    const iterator = handle[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ value: { type: 'opened' } });
    let joined: Promise<void> | undefined;
    const run = (endpoint: 'terminal/create' | 'terminal/close') =>
      TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
        fixture.node.remote,
        {
          call: {
            kind: 'page',
            scopeId,
            endpoint,
            args:
              endpoint === 'terminal/create'
                ? {
                    agentId: 'root',
                    request: { id: 'fixture-pty', cols: 80, rows: 24 },
                  }
                : { agentId: 'root', id: 'fixture-pty' },
          },
        },
        signal,
      );
    return { run, join: () => (joined ??= close(handle, iterator)) };
  }
  const first = await login();
  const other = await login();
  try {
    expect(await other.run('terminal/create')).toMatchObject({
      ok: false,
      error: { code: 'gateway/lookup-not-found' },
    });
    agentLoaded = true;
    const creating = first.run('terminal/create');
    await Promise.race([
      beforeCreate.promise,
      creating.then((result) => {
        throw Error('Native terminal creation did not reach the fixture', {
          cause: result,
        });
      }),
    ]);
    expect(await other.run('terminal/close')).toMatchObject({ ok: true });
    expect(await other.run('terminal/create')).toMatchObject({
      ok: false,
      error: { code: 'gateway/arguments-invalid' },
    });
    finishCreate.resolve();
    expect(await creating).toMatchObject({ ok: true });
    expect(allocated).toBe(true);

    blockCleanup = true;
    const joining = first.join();
    void joining.catch(() => {});
    await beforeCleanupProof.promise;
    expect(await other.run('terminal/close')).toMatchObject({ ok: true });
    expect(await other.run('terminal/create')).toMatchObject({
      ok: false,
      error: { code: 'gateway/arguments-invalid' },
    });
    finishCleanupProof.resolve();
    await joining;
    expect(allocated).toBe(false);
    expect(await other.run('terminal/create')).toMatchObject({ ok: true });
    await other.join();
    expect(allocated).toBe(false);
    expect(createCount).toBe(2);
  } finally {
    finishCreate.resolve();
    finishCleanupProof.resolve();
    await Promise.allSettled([first.join(), other.join()]);
    invokeSpy.mockRestore();
  }
}, 10_000);
function page(fixture: Fixture, scopeId = fixture.selected.scopeId) {
  return TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
    fixture.node.remote,
    {
      call: {
        scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
            throughSeq: -1,
          },
        },
      },
    },
  );
}
function follow(
  fixture: Fixture,
  endpoint: 'remoteAccess/follow' | 'session/follow',
) {
  return TYPERT_REMOTE.methods['allricePrincipal/streamScoped'].invoke(
    fixture.node.remote,
    {
      call:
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
    },
  );
}

describe('Host issuer, generated faces and real in-process Node carrier', () => {
  it('registers the generated three descriptors and issues non-owner snapshot/follow on the exact same child Peer', async () => {
    const fixture = await setup();
    for (const name of ['openScope', 'invokeScoped', 'streamScoped']) {
      const descriptor = fixture.host.typert.local.get(
        `allricePrincipal/${name}`,
      );
      expect(
        descriptor?.parameters.every(
          (parameter) => parameter.codec.mode === 'strict',
        ),
      ).toBe(true);
      expect(!!descriptor?.uplink).toBe(name !== 'invokeScoped');
    }
    const scope = await opened(fixture);
    expect(scope.first.baseline.owner).toBe(false);
    expect(scope.first.principal.kind).toBe('allrice-d-entry');
    expect(scope.first.baseline.grants.map((grant) => grant.resource)).toEqual(
      expect.arrayContaining([
        { kind: 'session', id: 'root' },
        { kind: 'session', id: 'child' },
      ]),
    );
    expect(JSON.stringify(scope.first.baseline)).not.toContain('other');
    expect(JSON.stringify(scope.first.baseline)).not.toContain('event:');
    const openedNative = vi.spyOn(
      fixture.host.typertGateway.wireStream,
      'open',
    );
    const handle = TYPERT_REMOTE.methods[
      'allricePrincipal/streamScoped'
    ].invoke(
      fixture.node.remote,
      {
        call: {
          scopeId: fixture.selected.scopeId,
          endpoint: 'remoteAccess/follow',
          args: {},
        },
      },
      new AbortController().signal,
    );
    const iterator = handle[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({
      value: { type: 'item', value: scope.first.baseline },
    });
    const page = await TYPERT_REMOTE.methods[
      'allricePrincipal/invokeScoped'
    ].invoke(
      fixture.node.remote,
      {
        call: {
          scopeId: fixture.selected.scopeId,
          endpoint: 'session/events',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
              throughSeq: -1,
            },
          },
        },
      },
      new AbortController().signal,
    );
    expect(page).toEqual({
      ok: true,
      value: {
        endpoint: 'session/events',
        value: { cursor: -1, records: [], hasMore: false },
      },
    });
    const peer = fixture.catalog.pages[0];
    expect(peer).toBeDefined();
    expect(peer).not.toBe(fixture.parent);
    expect(peer?.interactions).toBe('answer');
    expect(peer?.principal).toEqual(scope.first.principal);
    if (!peer) throw Error('native page was not dispatched');
    expect(
      openedNative.mock.calls.find(
        (call) => call[0] === 'remoteAccess/follow',
      )?.[3],
    ).toBe(peer);
    expect(fixture.host.remoteAccess.snapshotFor(peer.principal)).toEqual(
      scope.first.baseline,
    );
    await close(handle, iterator);
    await close(scope.handle, scope.iterator);
    expect(peer.signal.aborted).toBe(true);
  });

  it('uses the native special $events entry and first actual ready without granting waterfall/result or business event actions', async () => {
    const fixture = await setup();
    const scope = await opened(fixture);
    const openedNative = vi.spyOn(
      fixture.host.typertGateway.wireStream,
      'open',
    );
    const handle = TYPERT_REMOTE.methods[
      'allricePrincipal/streamScoped'
    ].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'events',
          scopeId: fixture.selected.scopeId,
          payload: { args: {} },
        },
      },
      new AbortController().signal,
    );
    const iterator = handle[Symbol.asyncIterator]();
    const ready = await iterator.next();
    expect(ready).toMatchObject({
      value: {
        type: 'item',
        value: {
          type: 'ready',
          clientId: expect.any(String),
          host: { home: '/home/native-fixture' },
        },
      },
    });
    expect(fixture.host.typertGateway.hasLiveClient()).toBe(false);
    const peer = openedNative.mock.calls.find(
      (call) => call[0] === '$events',
    )?.[3];
    if (!peer) throw Error('actual issued Peer was not used for events');
    expect(peer.principal).toEqual(scope.first.principal);
    expect(peer.interactions).toBe('answer');
    const response = await fixture.host.connection
      .createSharedFetchHandler('/api')
      .fetch(
        new Request('http://127.0.0.1/api/$events/result', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: '$events/result',
            payload: { args: {} },
          }),
        }),
        peer,
      );
    expect(await response.json()).toMatchObject({
      result: { ok: false, error: { code: 'gateway/invocation-unavailable' } },
    });
    // No session event grant is approved. Both native session-resource and
    // global notifications are filtered by the actual Gateway before delivery.
    fixture.emit({
      event: 'api-session/status',
      args: [SessionId('root'), true],
      resources: { session: (sessionId) => sessionId },
    });
    fixture.emit({ event: 'global-not-approved', args: [] });
    await close(handle, iterator);
    await close(scope.handle, scope.iterator);
  });

  it('uses the real native Gateway JSON guard before broadcast and removes its event registration on an invalid source value', async () => {
    const fixture = await setup();
    // An isolated native owner exercises the Gateway source contract. The
    // issued AllRice non-owner policy above remains unchanged and denies emits.
    const peer = fixture.host.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'answer',
    });
    const source = await fixture.host.typertGateway.wireStream.open(
      '$events',
      { args: {} },
      { async *[Symbol.asyncIterator]() {} },
      peer,
      new AbortController().signal,
    );
    const iterator = source[Symbol.asyncIterator]();
    try {
      expect(await iterator.next()).toMatchObject({
        value: {
          type: 'ready',
          clientId: expect.any(String),
          host: { home: '/home/native-fixture' },
        },
      });
      const args = [null, false, 'native', -2, [1, { nested: true }]];
      fixture.emit({ event: 'native-json-domain-only', args });
      expect(await iterator.next()).toEqual({
        done: false,
        value: { type: 'emit', event: 'native-json-domain-only', args },
      });
      const pending = iterator.next();
      fixture.emit({ event: 'invalid-before-broadcast', args: [undefined] });
      // The official registration fails and ends its queue. It does not
      // promise the same TypeError to every connected consumer.
      expect(await pending).toMatchObject({ done: true });
      expect(fixture.host.typertGateway.hasLiveClient()).toBe(false);
      const unavailable = await fixture.host.typertGateway.wireStream.open(
        '$events',
        { args: {} },
        { async *[Symbol.asyncIterator]() {} },
        peer,
        new AbortController().signal,
      );
      await expect(
        unavailable[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject({ code: 'gateway/service-unavailable' });
    } finally {
      await iterator.return?.();
      await peer.dispose();
    }
  });

  it.each([
    { name: 'undefined', args: () => [undefined] },
    { name: 'negative zero', args: () => [-0] },
    { name: 'non-finite number', args: () => [Infinity] },
    { name: 'function', args: () => [() => undefined] },
    { name: 'symbol', args: () => [Symbol('not-json')] },
    { name: 'bigint', args: () => [1n] },
    { name: 'sparse array', args: () => Array<unknown>(1) },
    {
      name: 'extra array own key',
      args: () => Object.assign([1], { extra: true }),
    },
    {
      name: 'cycle',
      args: () => {
        const values: unknown[] = [];
        values.push(values);
        return values;
      },
    },
  ])(
    'rejects $name in original emit args at the owned boundary, joins the real event iterator and leaves a sibling activity live',
    async ({ args }) => {
      const fixture = await setup();
      const scope = await opened(fixture);
      const entered = deferred(),
        release = deferred();
      let joined = false;
      const open = fixture.host.typertGateway.wireStream.open.bind(
        fixture.host.typertGateway.wireStream,
      );
      const fault = vi
        .spyOn(fixture.host.typertGateway.wireStream, 'open')
        .mockImplementation(async (...input) => {
          const source = await open(...input);
          if (input[0] !== '$events') return source;
          return {
            [Symbol.asyncIterator]() {
              const iterator = source[Symbol.asyncIterator]();
              let reads = 0;
              return {
                async next(): Promise<IteratorResult<unknown>> {
                  if (++reads === 1) return iterator.next();
                  // Negative output corruption occurs after the actual native
                  // ready. No synthetic positive emit or permission is used.
                  return {
                    done: false,
                    value: {
                      type: 'emit',
                      event: 'corrupted-after-gateway',
                      args: args(),
                    },
                  };
                },
                async return(): Promise<IteratorResult<unknown>> {
                  entered.resolve();
                  await release.promise;
                  const result = await iterator.return?.();
                  joined = true;
                  return result ?? { done: true, value: undefined };
                },
              };
            },
          };
        });
      const handle = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, {
        call: {
          kind: 'events',
          scopeId: fixture.selected.scopeId,
          payload: { args: {} },
        },
      });
      const iterator = handle[Symbol.asyncIterator]();
      expect(await iterator.next()).toMatchObject({
        value: { type: 'item', value: { type: 'ready' } },
      });
      const pending = iterator.next();
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await entered.promise;
      try {
        expect(settled).toBe(false);
        expect(joined).toBe(false);
      } finally {
        release.resolve();
      }
      await expect(pending).rejects.toBeDefined();
      expect(joined).toBe(true);
      expect(await iterator.next()).toMatchObject({ done: true });
      fault.mockRestore();
      const sibling = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, {
        call: {
          kind: 'events',
          scopeId: fixture.selected.scopeId,
          payload: { args: {} },
        },
      });
      const siblingIterator = sibling[Symbol.asyncIterator]();
      expect(await siblingIterator.next()).toMatchObject({
        value: { type: 'item', value: { type: 'ready' } },
      });
      await close(sibling, siblingIterator);
      await close(scope.handle, scope.iterator);
    },
  );

  it.each(['remoteAccess/follow', 'session/follow'] as const)(
    'typed close joins the real pending second next/return of %s before exact closed/end',
    async (endpoint) => {
      const fixture = await setup(),
        scope = await opened(fixture);
      const observed = observeNativeFollow(fixture.host, endpoint);
      const exiting = deferred(),
        release = deferred();
      if (endpoint === 'session/follow')
        fixture.catalog.afterFollow = async () => {
          exiting.resolve();
          await release.promise;
        };
      const call =
        endpoint === 'remoteAccess/follow'
          ? { scopeId: fixture.selected.scopeId, endpoint, args: {} }
          : {
              scopeId: fixture.selected.scopeId,
              endpoint,
              args: {
                request: {
                  address: {
                    kind: 'session' as const,
                    sessionId: SessionId('root'),
                  },
                },
              },
            };
      const handle = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, { call }, new AbortController().signal);
      const iterator = handle[Symbol.asyncIterator]();
      expect(await iterator.next()).toMatchObject({
        value: {
          type: 'item',
          value: {
            type: endpoint === 'remoteAccess/follow' ? 'baseline' : 'snapshot',
          },
        },
      });
      const pending = iterator.next();
      void pending.catch(() => {});
      await observed.pending.promise;
      expect(observed.pendingSettled).toBe(false);
      handle.send('close');
      handle.end();
      if (endpoint === 'session/follow') {
        await exiting.promise;
        expect(observed.pendingSettled).toBe(false);
        expect(observed.returnJoined).toBe(false);
        release.resolve();
      }
      expect(await pending).toEqual({
        done: false,
        value: { type: 'closed', scopeId: fixture.selected.scopeId },
      });
      expect(observed.pendingSettled).toBe(true);
      expect(observed.returnJoined).toBe(true);
      expect(
        observed.errors.map((error) => remoteErrorOf(error)?.code),
      ).toEqual(['gateway/cancelled']);
      expect(await iterator.next()).toMatchObject({ done: true });
      await close(scope.handle, scope.iterator);
    },
  );

  it.each(['child', 'page'] as const)(
    '%s close joins a held session/follow setup read before exact closed/end, without late follow or sibling loss',
    async (mode) => {
      const fixture = await setup(),
        scope = await opened(fixture);
      const otherIssue = { ...fixture.selected, scopeId: randomUUID() };
      const other = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
        fixture.node.remote,
        { issue: otherIssue },
      );
      const otherIterator = other[Symbol.asyncIterator]();
      expect(await otherIterator.next()).toMatchObject({
        value: { type: 'opened' },
      });
      const entered = deferred(),
        release = deferred();
      let readSettled = false;
      fixture.catalog.beforeList = async () => {
        entered.resolve();
        await release.promise;
        readSettled = true;
      };
      const native = vi.spyOn(fixture.host.typertGateway.wireStream, 'open');
      const handle = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, {
        call: {
          scopeId: fixture.selected.scopeId,
          endpoint: 'session/follow',
          args: {
            request: {
              address: { kind: 'session', sessionId: SessionId('root') },
            },
          },
        },
      });
      const iterator = handle[Symbol.asyncIterator]();
      const pending = iterator.next();
      let finished = false;
      void pending.then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
      await entered.promise;
      const pageClosing =
        mode === 'page' ? close(scope.handle, scope.iterator) : undefined;
      if (mode === 'child') {
        handle.send('close');
        handle.end();
      }
      let pageFinished = false;
      void pageClosing?.then(() => {
        pageFinished = true;
      });
      await Promise.resolve();
      try {
        expect(readSettled).toBe(false);
        expect(finished).toBe(false);
        expect(pageFinished).toBe(false);
        expect(fixture.catalog.follows).toHaveLength(0);
      } finally {
        release.resolve();
      }
      expect(await pending).toEqual({
        done: false,
        value: { type: 'closed', scopeId: fixture.selected.scopeId },
      });
      expect(readSettled).toBe(true);
      expect(await iterator.next()).toMatchObject({ done: true });
      expect(fixture.catalog.follows).toHaveLength(0);
      expect(
        native.mock.calls.some((call) => call[0] === 'session/follow'),
      ).toBe(false);
      if (pageClosing) await pageClosing;
      else await close(scope.handle, scope.iterator);
      fixture.catalog.beforeList = undefined;
      expect(
        await TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
          fixture.node.remote,
          {
            call: {
              scopeId: otherIssue.scopeId,
              endpoint: 'session/events',
              args: {
                request: {
                  address: { kind: 'session', sessionId: SessionId('root') },
                  throughSeq: -1,
                },
              },
            },
          },
        ),
      ).toMatchObject({ ok: true });
      await close(other, otherIterator);
    },
  );

  it.each(['remoteAccess/follow', 'session/follow'] as const)(
    'page close fences overlapping page/%s before awaiting the real refresh and delivers no late native work',
    async (endpoint) => {
      const fixture = await setup(),
        scope = await opened(fixture);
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
      const unary = page(fixture);
      let unarySettled = false;
      void unary.then(
        () => {
          unarySettled = true;
        },
        () => {
          unarySettled = true;
        },
      );
      await entered.promise;
      const native = vi.spyOn(fixture.host.typertGateway.wireStream, 'open');
      const handle = follow(fixture, endpoint);
      const iterator = handle[Symbol.asyncIterator]();
      const first = iterator.next();
      let streamSettled = false;
      void first.then(
        () => {
          streamSettled = true;
        },
        () => {
          streamSettled = true;
        },
      );
      const closing = (async () => {
        await vi.waitFor(() =>
          expect(
            fixture.host.allricePrincipal.scopes.get(fixture.selected.scopeId)
              ?.children.size,
          ).toBe(1),
        );
        await close(scope.handle, scope.iterator);
      })();
      let closed = false;
      void closing.then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );
      try {
        await vi.waitFor(() => expect(readSignal?.aborted).toBe(true));
        expect(readSettled).toBe(false);
        expect(unarySettled).toBe(false);
        expect(streamSettled).toBe(false);
        expect(closed).toBe(false);
        const baseline = fixture.host.remoteAccess.snapshotFor(
          scope.first.principal,
        );
        expect(baseline.owner).toBe(false);
        if (baseline.owner) throw Error('issued Peer received owner baseline');
        expect(baseline.grants).toEqual([]);
      } finally {
        release.resolve();
      }
      expect(await unary).toMatchObject({ ok: false });
      expect(await first).toEqual({
        done: false,
        value: { type: 'closed', scopeId: fixture.selected.scopeId },
      });
      expect(await iterator.next()).toMatchObject({ done: true });
      await closing;
      expect(readSettled).toBe(true);
      expect(native.mock.calls.some((call) => call[0] === endpoint)).toBe(
        false,
      );
      expect(fixture.catalog.pages).toHaveLength(0);
      expect(fixture.catalog.follows).toHaveLength(0);
      expect(await page(fixture)).toMatchObject({ ok: false });
      fixture.catalog.beforeList = undefined;
      const otherIssue = { ...fixture.selected, scopeId: randomUUID() };
      const other = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
        fixture.node.remote,
        { issue: otherIssue },
      );
      const otherIterator = other[Symbol.asyncIterator]();
      expect(await otherIterator.next()).toMatchObject({
        value: { type: 'opened' },
      });
      expect(await page(fixture, otherIssue.scopeId)).toMatchObject({
        ok: true,
      });
      await close(other, otherIterator);
    },
  );

  it('keeps native root removal fenced while overlapping page/self-follow await a real read, preserves its failure and joins without late delivery', async () => {
    const fixture = await setup(),
      scope = await opened(fixture);
    const entered = deferred(),
      release = deferred();
    let readSettled = false;
    fixture.catalog.beforeList = async () => {
      entered.resolve();
      await release.promise;
      readSettled = true;
    };
    const unary = page(fixture);
    void unary.catch(() => {});
    await entered.promise;
    const native = vi.spyOn(fixture.host.typertGateway.wireStream, 'open');
    const handle = follow(fixture, 'remoteAccess/follow');
    const iterator = handle[Symbol.asyncIterator]();
    const first = iterator.next();
    void first.catch(() => {});
    const terminal = scope.iterator.next();
    void terminal.catch(() => {});
    try {
      await vi.waitFor(() =>
        expect(
          fixture.host.allricePrincipal.scopes.get(fixture.selected.scopeId)
            ?.children.size,
        ).toBe(1),
      );
      fixture.catalog.items = fixture.catalog.items.filter(
        (row) => String(row.sessionId) !== 'root',
      );
      fixture.host.emit('api-session/removed', SessionId('root'));
      const baseline = fixture.host.remoteAccess.snapshotFor(
        scope.first.principal,
      );
      expect(baseline.owner).toBe(false);
      if (baseline.owner) throw Error('issued Peer received owner baseline');
      expect(baseline.grants).toEqual([]);
      expect(readSettled).toBe(false);
      expect(fixture.catalog.pages).toHaveLength(0);
      expect(fixture.catalog.follows).toHaveLength(0);
    } finally {
      release.resolve();
    }
    expect(await unary).toMatchObject({ ok: false });
    await expect(first).rejects.toThrow('PRINCIPAL_ROOT_INVALID');
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(await terminal).toMatchObject({
      value: { type: 'revoked', scopeId: fixture.selected.scopeId },
    });
    expect(await scope.iterator.next()).toMatchObject({
      value: { type: 'closed', scopeId: fixture.selected.scopeId },
    });
    expect(await scope.iterator.next()).toMatchObject({ done: true });
    expect(readSettled).toBe(true);
    expect(
      native.mock.calls.some((call) => call[0] === 'remoteAccess/follow'),
    ).toBe(false);
    expect(await page(fixture)).toMatchObject({ ok: false });
    expect(fixture.catalog.pages).toHaveLength(0);
    expect(fixture.parent.signal.aborted).toBe(false);
  });

  it.each([
    'cold',
    'account-queued',
    'account-aged',
    'account-transient',
    'deleted',
    'archived',
    'reparented',
    'scoped-deleted',
  ] as const)(
    'gates a followed child on catalog refresh (%s)',
    async (transition) => {
      const fixture = await setup();
      const parent = SessionId('root');
      const child = SessionId('child');
      const live = { ...summary(child, parent), cwd: '/work', running: true };
      const other = summary('other');
      fixture.catalog.items = [summary(parent), live, other];
      const archivedSessionIds: SessionId[] = [];
      fixture.host.provide('workspaceRegistry', { archivedSessionIds });
      const account = transition.startsWith('account-');
      if (account)
        fixture.host.provide('allriceAccountWorkspaceScope', {
          async permits() {
            return true;
          },
        });

      const control = TYPERT_REMOTE.methods[
        'allricePrincipal/openScope'
      ].invoke(fixture.node.remote, {
        issue: { ...fixture.selected, access: 'page' },
      });
      const controlFrames = control[Symbol.asyncIterator]();
      expect(await controlFrames.next()).toMatchObject({
        value: { type: 'opened' },
      });

      const refreshEntered = deferred();
      const allowRefresh = deferred();
      const sendFirst = deferred();
      const sendSecond = deferred();
      const frameProduced = deferred();
      const event = (seq: number) => ({
        type: 'event' as const,
        event: {
          type: 'fixture.event',
          seq,
          time: 1,
          data: {},
          ignorable: true as const,
        },
      });
      fixture.catalog.followFrames = async function* () {
        await sendFirst.promise;
        frameProduced.resolve();
        yield event(1);
        await sendSecond.promise;
        yield event(2);
      };

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      try {
        const followId = randomUUID();
        const handle = TYPERT_REMOTE.methods[
          'allricePrincipal/streamScoped'
        ].invoke(fixture.node.remote, {
          call: {
            kind: 'page',
            scopeId: fixture.selected.scopeId,
            endpoint: 'session/follow',
            followId,
            args: {
              request: {
                address: {
                  kind: 'subagent',
                  childSessionId: child,
                  parentSessionId: parent,
                  mode: 'one-shot',
                },
              },
            },
          },
        });
        const frames = handle[Symbol.asyncIterator]();
        expect(await frames.next()).toMatchObject({
          value: { type: 'page-item', value: { type: 'snapshot' } },
        });
        const pending = frames.next();
        let settled = false;
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        fixture.catalog.beforeList = vi
          .fn()
          .mockImplementationOnce(async () => {
            refreshEntered.resolve();
            await allowRefresh.promise;
            if (transition === 'account-transient')
              throw new RemoteError(
                'gateway/service-unavailable',
                'catalog busy',
              );
          });
        // rc.2 keeps cwd-bearing cold records, including their parent and
        // origin; its catalog also retains archived records.
        const cold = {
          ...live,
          running: false,
          ...(transition === 'reparented' && {
            parentSessionId: other.sessionId,
          }),
        };
        fixture.catalog.items = [summary(parent), other];
        if (transition !== 'deleted' && transition !== 'scoped-deleted')
          fixture.catalog.items.push(cold);
        if (transition === 'archived') archivedSessionIds.push(child);

        const otherFollow =
          transition === 'scoped-deleted'
            ? TYPERT_REMOTE.methods['allricePrincipal/streamScoped'].invoke(
                fixture.node.remote,
                {
                  call: {
                    kind: 'page',
                    scopeId: fixture.selected.scopeId,
                    endpoint: 'session/follow',
                    args: {
                      request: {
                        address: {
                          kind: 'session',
                          sessionId: other.sessionId,
                        },
                      },
                    },
                  },
                },
              )
            : undefined;
        const otherFrames = otherFollow?.[Symbol.asyncIterator]();
        const otherBaseline = otherFrames?.next();
        if (transition === 'account-aged' || transition === 'account-transient')
          await vi.advanceTimersByTimeAsync(950);
        else if (!otherFollow) fixture.host.emit('api-session/removed', child);
        await refreshEntered.promise;
        if (account)
          // The periodic account follow queues behind the already-held
          // catalog read for longer than a proof can remain fresh.
          await vi.advanceTimersByTimeAsync(3_700);
        sendFirst.resolve();
        await frameProduced.promise;
        await nextTurn();
        expect(settled).toBe(false);
        allowRefresh.resolve();

        if (transition === 'cold' || account) {
          expect(await pending).toMatchObject({
            value: { type: 'page-item', value: event(1) },
          });
          const periodic = vi.fn(async () => {});
          fixture.catalog.beforeList = periodic;
          await vi.advanceTimersByTimeAsync(account ? 950 : 5_000);
          expect(periodic).toHaveBeenCalledTimes(1);
          const next = frames.next();
          sendSecond.resolve();
          expect(await next).toMatchObject({
            value: { type: 'page-item', value: event(2) },
          });
        } else {
          sendSecond.resolve();
          expect(await pending).toMatchObject({
            value: {
              type: 'page-error',
              error: {
                code: 'remote-access/denied',
                details: {
                  action: 'session/follow',
                  reason: 'session-changed',
                },
              },
            },
          });
          expect(await controlFrames.next()).toMatchObject({
            value: { type: 'follow-revoked', followId },
          });
        }
        if (otherFollow && otherFrames) {
          expect(await otherBaseline).toMatchObject({
            value: { type: 'page-item', value: { type: 'snapshot' } },
          });
          await close(otherFollow, otherFrames);
        }
        await close(handle, frames);
        await close(control, controlFrames);
      } finally {
        allowRefresh.resolve();
        sendFirst.resolve();
        sendSecond.resolve();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    'unchanged',
    'archived',
    'ancestor archived',
    'deleted',
    'reparented',
    'cancelled',
  ] as const)(
    'rechecks a new page refresh after reading follow disclosure (%s)',
    async (transition) => {
      const fixture = await setup(issue(), false);
      const root = SessionId('root');
      const child = SessionId('child');
      const other = SessionId('other');
      const target = transition === 'unchanged' ? root : child;
      const scopeId = fixture.selected.scopeId;
      await installFollowWorkspace(fixture, [root, child, other]);
      fixture.host.provide('allriceAccountWorkspaceScope', {
        permits: async () => true,
      });
      await fixture.host.plugin(PrincipalHost, {
        ...fixture.config,
        profile: [fixture.config.profile],
      });
      const observer = fixture.host.allricePrincipal.observeProfileGraph({
        graph: () => ({ rev: 'fixture-refresh-during-disclosure' }),
        onGraphChanged: () => () => {},
      });
      fixture.host.effect(() => observer.close);
      await observer.ready;
      const control = TYPERT_REMOTE.methods[
        'allricePrincipal/openScope'
      ].invoke(fixture.node.remote, {
        issue: { ...fixture.selected, access: 'page' },
      });
      const controlFrames = control[Symbol.asyncIterator]();
      expect(await controlFrames.next()).toMatchObject({
        value: { type: 'opened' },
      });

      const disclosureEntered = deferred();
      const allowDisclosure = deferred();
      const refreshEntered = deferred();
      const allowRefresh = deferred();
      const history: DEntryModelDisclosure = {
        sourceNativeSessionId: target,
        proofs: [{ unconfirmed: true }],
        records: [[1, 0]],
      };
      const readModelDisclosure = vi.fn(
        async (source: string, frame: unknown) => {
          expect(source).toBe(target);
          expect(frame).toMatchObject({
            type: 'snapshot',
            header: { id: target },
          });
          disclosureEntered.resolve();
          await allowDisclosure.promise;
          return history;
        },
      );
      fixture.host.provide('allriceAccountGuestReady', { readModelDisclosure });
      const followId = randomUUID();
      const follow = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'session/follow',
          followId,
          args: {
            allriceFollowPublication: true,
            request: {
              address:
                target === root
                  ? { kind: 'session', sessionId: root }
                  : {
                      kind: 'subagent',
                      childSessionId: child,
                      parentSessionId: root,
                      mode: 'one-shot',
                    },
            },
          },
        },
      });
      const frames = follow[Symbol.asyncIterator]();
      const hold = vi.spyOn(
        fixture.host.allricePrincipal,
        'holdFollowPublication',
      );
      try {
        const offer = await frames.next();
        expect(offer).toMatchObject({
          value: {
            type: 'page-item',
            value: { allriceFollowFrame: expect.any(String) },
          },
        });
        const { allriceFollowFrame: frameId } = (
          offer.value as { value: { allriceFollowFrame: string } }
        ).value;
        const claim = (signal?: AbortSignal) =>
          TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
            fixture.node.remote,
            {
              call: {
                kind: 'page',
                scopeId,
                endpoint: 'allrice/follow-publication',
                args: { followId, frameId },
              },
            },
            signal,
          );
        const cancel = new AbortController();
        let settled = false;
        const result = claim(cancel.signal).then(
          (value) => {
            settled = true;
            return value;
          },
          (error: unknown) => {
            settled = true;
            return { ok: false as const, error };
          },
        );
        await disclosureEntered.promise;
        fixture.catalog.beforeList = async () => {
          refreshEntered.resolve();
          await allowRefresh.promise;
        };
        const activated = summary('another-session');
        fixture.catalog.items.push(activated);
        fixture.host.emit('api-session/added', activated);
        await refreshEntered.promise;

        allowDisclosure.resolve();
        await nextTurn();
        expect(settled).toBe(false);
        expect(hold).not.toHaveBeenCalled();

        switch (transition) {
          case 'archived':
            await fixture.host.workspaceRegistry.archiveSession(child);
            break;
          case 'ancestor archived':
            await fixture.host.workspaceRegistry.archiveSession(root);
            break;
          case 'deleted':
            fixture.catalog.items = fixture.catalog.items.filter(
              ({ sessionId }) => sessionId !== child,
            );
            break;
          case 'reparented':
            fixture.catalog.items = fixture.catalog.items.map((row) =>
              row.sessionId === child ? summary(child, other) : row,
            );
            break;
          case 'cancelled':
            cancel.abort();
            break;
        }
        allowRefresh.resolve();
        const delivered = await result;
        expect(readModelDisclosure).toHaveBeenCalledTimes(1);
        if (transition === 'unchanged') {
          expect(delivered).toMatchObject({
            ok: true,
            value: {
              value: { value: readModelDisclosure.mock.calls[0]![1], history },
            },
          });
          expect(hold).toHaveBeenCalledTimes(1);
          expect(await claim()).toMatchObject({ ok: false });
          expect(readModelDisclosure).toHaveBeenCalledTimes(1);
        } else {
          expect(delivered).toMatchObject({ ok: false });
          expect(delivered).not.toHaveProperty('value');
          expect(hold).not.toHaveBeenCalled();
          if (transition !== 'cancelled') {
            expect(delivered).toMatchObject({
              error: {
                code: 'remote-access/denied',
                details: { reason: 'session-changed' },
              },
            });
            expect(await controlFrames.next()).toMatchObject({
              value: { type: 'follow-revoked', followId },
            });
          }
        }
      } finally {
        allowDisclosure.resolve();
        allowRefresh.resolve();
        follow.dispose();
        control.dispose();
        hold.mockRestore();
      }
    },
  );

  it('retains a transient catalog read error and performs a fresh lookup for the next page request', async () => {
    const fixture = await setup();
    const scope = await opened(fixture);
    const list = vi
      .fn()
      .mockRejectedValueOnce(Error('temporary native list failure'));
    fixture.catalog.beforeList = list;
    expect(await page(fixture)).toMatchObject({
      ok: false,
      error: { message: 'temporary native list failure' },
    });
    expect(fixture.catalog.pages).toHaveLength(0);
    expect(await page(fixture)).toMatchObject({ ok: true });
    expect(list).toHaveBeenCalledTimes(3);
    expect(fixture.catalog.pages).toHaveLength(1);
    await close(scope.handle, scope.iterator);
  });

  it.each(['mechanical cancellation', 'independent failure'] as const)(
    'keeps an initial catalog %s distinct when the guest withdraws during its read',
    async (outcome) => {
      const fixture = await setup();
      const entered = deferred(),
        release = deferred();
      fixture.catalog.beforeList = async (signal) => {
        entered.resolve();
        await release.promise;
        if (outcome === 'independent failure')
          throw new RemoteError(
            'gateway/service-unavailable',
            'original catalog fault',
            { source: 'initial list' },
          );
        signal.throwIfAborted();
      };
      const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
        fixture.node.remote,
        { issue: fixture.selected },
      );
      const iterator = handle[Symbol.asyncIterator]();
      const first = iterator.next();
      void first.catch(() => {});
      await entered.promise;
      const scope = fixture.host.allricePrincipal.scopes.get(
        fixture.selected.scopeId,
      );
      if (!scope) throw Error('actual scope missing');
      const joined = scope.close();
      release.resolve();
      await joined;
      if (outcome === 'independent failure')
        await expect(first).rejects.toMatchObject({
          code: 'gateway/service-unavailable',
          message: 'original catalog fault',
          details: { source: 'initial list' },
        });
      else
        expect(await first).toMatchObject({
          value: { type: 'closed', scopeId: fixture.selected.scopeId },
        });
      expect(await iterator.next()).toMatchObject({ done: true });
      expect(fixture.parent.signal.aborted).toBe(false);
    },
  );

  it('rejects a different parent, undeclared global/control/list actions and raw nested extras before normal decode can erase them', async () => {
    const fixture = await setup();
    const scope = await opened(fixture);
    const other = fixture.host.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'none',
    });
    const call = {
      scopeId: fixture.selected.scopeId,
      endpoint: 'session/events',
      args: {
        request: {
          address: { kind: 'session', sessionId: 'root' },
          throughSeq: -1,
        },
      },
    };
    await expect(
      fixture.host.typertGateway.invoke({
        namespace: 'allricePrincipal',
        method: 'invokeScoped',
        args: { call },
        peer: other,
      }),
    ).rejects.toThrow('PRINCIPAL_SCOPE_CLOSED');
    for (const endpoint of [
      'session/list',
      'session/control',
      'models/catalog',
      'settings/read',
      'workspace/list',
      '$events/result',
    ]) {
      await expect(
        fixture.host.typertGateway.invoke({
          namespace: 'allricePrincipal',
          method: 'invokeScoped',
          args: { call: { ...call, endpoint } },
          peer: fixture.parent,
        }),
      ).rejects.toBeDefined();
    }
    await expect(
      fixture.host.typertGateway.invoke({
        namespace: 'allricePrincipal',
        method: 'invokeScoped',
        args: {
          call: {
            ...call,
            args: {
              request: {
                ...call.args.request,
                address: { ...call.args.request.address, owner: true },
              },
            },
          },
        },
        peer: fixture.parent,
      }),
    ).rejects.toBeDefined();
    expect(fixture.catalog.pages).toHaveLength(0);
    await close(scope.handle, scope.iterator);
    await other.dispose();
  });

  it('denies a sibling session and history writes through native resource policy, without affecting another page', async () => {
    const fixture = await setup();
    const first = await opened(fixture);
    const secondIssue = { ...fixture.selected, scopeId: randomUUID() };
    const second = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      { issue: secondIssue },
      new AbortController().signal,
    );
    const secondIterator = second[Symbol.asyncIterator]();
    expect(await secondIterator.next()).toMatchObject({
      value: { type: 'opened' },
    });
    const denied = await TYPERT_REMOTE.methods[
      'allricePrincipal/invokeScoped'
    ].invoke(fixture.node.remote, {
      call: {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('other') },
            throughSeq: -1,
          },
        },
      },
    });
    expect(denied.ok).toBe(false);
    expect(JSON.stringify(first.first.baseline)).not.toContain(
      'session/prompt',
    );
    await close(first.handle, first.iterator);
    const page = await TYPERT_REMOTE.methods[
      'allricePrincipal/invokeScoped'
    ].invoke(fixture.node.remote, {
      call: {
        scopeId: secondIssue.scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: {
              kind: 'subagent',
              parentSessionId: SessionId('root'),
              childSessionId: SessionId('child'),
              mode: 'unknown',
            },
            throughSeq: -1,
          },
        },
      },
    });
    expect(page.ok).toBe(true);
    await close(second, secondIterator);
  });

  it('joins a setup read before pre-ACK close, publishes no late opened, and completes exact closed/end without self waiting', async () => {
    const fixture = await setup();
    const entered = deferred(),
      release = deferred();
    fixture.catalog.beforeList = async () => {
      entered.resolve();
      await release.promise;
    };
    const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      { issue: fixture.selected },
    );
    const iterator = handle[Symbol.asyncIterator]();
    const first = iterator.next();
    await entered.promise;
    handle.send('close');
    handle.end();
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    expect(await first).toMatchObject({ value: { type: 'closed' } });
    expect(await iterator.next()).toMatchObject({ done: true });
  });

  it('opens on the generated call before any user read, then carries close on that same native uplink and reaches closed/end', async () => {
    const fixture = await setup();
    const read = vi.spyOn(fixture.catalog, 'list');
    const handle = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      { issue: fixture.selected },
    );
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });
    handle.send('close');
    handle.end();
    const frames = [];
    for await (const frame of handle) frames.push(frame);
    expect(frames.at(-1)).toEqual({
      type: 'closed',
      scopeId: fixture.selected.scopeId,
    });
    expect(
      frames.filter((frame) => frame.type === 'opened').length,
    ).toBeLessThanOrEqual(1);
  });

  it('fails closed on invalid identity/UUID and rolls metadata back after partial service initialization', async () => {
    const fixture = await setup(issue(), false);
    const duplicate = fixture.host.remoteAccess.registerPolicy(
      'allrice-d-entry',
      { bindings: () => [] },
    );
    await expect(
      Promise.resolve(fixture.host.plugin(PrincipalHost, fixture.config)),
    ).rejects.toBeDefined();
    for (const name of ['openScope', 'invokeScoped', 'streamScoped'])
      expect(
        fixture.host.typert.local.get(`allricePrincipal/${name}`),
      ).toBeUndefined();
    duplicate();
    const good = await setup();
    for (const change of [
      { scopeId: 'not-uuid' },
      { identity: { ...good.selected.identity, personId: randomUUID() } },
      { identity: { ...good.selected.identity, threadId: null } },
    ]) {
      const handle = good.wire.open?.(
        '/api',
        'allricePrincipal/openScope',
        { args: { issue: { ...good.selected, ...change } } },
        new AbortController().signal,
      );
      if (!handle) throw Error('missing actual carrier');
      await expect(handle[Symbol.asyncIterator]().next()).rejects.toBeDefined();
    }
    expect(good.catalog.pages).toHaveLength(0);
  });

  it('fences every scope on actual parent Peer loss and rejects later dispatch', async () => {
    const fixture = await setup();
    const scope = await opened(fixture);
    await fixture.parent.dispose();
    await expect(scope.iterator.next()).rejects.toBeDefined();
    const value = await TYPERT_REMOTE.methods[
      'allricePrincipal/invokeScoped'
    ].invoke(fixture.node.remote, {
      call: {
        scopeId: fixture.selected.scopeId,
        endpoint: 'session/events',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
            throughSeq: -1,
          },
        },
      },
    });
    expect(value.ok).toBe(false);
    expect(fixture.catalog.pages).toHaveLength(0);
  });

  it('withdraws both generated metadata and the actual policy when post-install verification fails', async () => {
    const fixture = await setup(issue(), false);
    const local = fixture.host.typert.local;
    const get = vi
      .fn(local.get)
      .mockImplementation((endpoint) =>
        endpoint === 'allricePrincipal/streamScoped'
          ? undefined
          : local.get(endpoint),
      );
    // The public accessor creates a new Context-bound view on every read.
    const fault = vi
      .spyOn(fixture.host.typert, 'local', 'get')
      .mockReturnValue({ ...local, get });
    try {
      await expect(
        Promise.resolve(
          fixture.host.plugin(PrincipalHost, fixture.config),
        ).then(() => undefined),
      ).rejects.toThrow('PRINCIPAL_METADATA_INVALID');
      expect(get).toHaveBeenCalledWith('allricePrincipal/streamScoped');
    } finally {
      fault.mockRestore();
    }
    expect(
      fixture.host.typert.local.get('allricePrincipal/openScope'),
    ).toBeUndefined();
    const dispose = fixture.host.remoteAccess.registerPolicy(
      'allrice-d-entry',
      { bindings: () => [] },
    );
    dispose();
  });

  it('publishes pinned child and multi-hop subagent follows under allriceFollowPublication and pins the full chain', async () => {
    const fixture = await setup(issue(), false);
    const root = SessionId('root');
    const child = SessionId('child');
    const grandchild = SessionId('grandchild');
    const other = SessionId('other');
    const otherChild = SessionId('other-child');
    fixture.catalog.items = [
      summary(root),
      summary(child, root),
      summary(grandchild, child),
      summary(other),
      summary(otherChild, other),
    ];
    const worker = createRequire(
      new URL('../../../apps/worker/package.json', import.meta.url),
    );
    const { WorkspaceRegistry } = await import(
      pathToFileURL(worker.resolve('@deepseek-ai/dsh-workspace')).href
    );
    let state = {
      initialized: true,
      workspaceIds: [],
      archivedSessionIds: [] as SessionId[],
      pinnedSessionIds: [],
    };
    const store = vi.fn(async (next: typeof state) => {
      state = next;
    });
    const workspaceGlobal = { get: () => state, set: store };
    fixture.host.provide('storageDomain', {
      get: (name: string) =>
        name === 'workspace' ? { global: workspaceGlobal } : undefined,
      open: async () => ({
        table: () => new Map(),
        global: workspaceGlobal,
        close: async () => {},
      }),
    });
    fixture.host.provide('sessionPersistence', {
      list: async () => [
        { header: { id: root, cwd: '/tmp', createdAt: 1 } },
        {
          header: { id: child, cwd: '/tmp', createdAt: 2, parentSession: root },
        },
        {
          header: {
            id: grandchild,
            cwd: '/tmp',
            createdAt: 3,
            parentSession: child,
          },
        },
        { header: { id: other, cwd: '/tmp', createdAt: 4 } },
      ],
    });
    await fixture.host.plugin(WorkspaceRegistry);
    fixture.host.provide('allriceAccountWorkspaceScope', {
      permits: async () => true,
    });
    await fixture.host.plugin(PrincipalHost, {
      ...fixture.config,
      profile: [fixture.config.profile],
    });
    const observer = fixture.host.allricePrincipal.observeProfileGraph({
      graph: () => ({ rev: 'fixture-subagent-follow-publication' }),
      onGraphChanged: () => () => {},
    });
    fixture.host.effect(() => observer.close);
    await observer.ready;

    const scopeId = fixture.selected.scopeId;
    const control = TYPERT_REMOTE.methods['allricePrincipal/openScope'].invoke(
      fixture.node.remote,
      { issue: { ...fixture.selected, access: 'page' } },
    );
    const controlFrames = control[Symbol.asyncIterator]();
    expect(await controlFrames.next()).toMatchObject({
      value: { type: 'opened' },
    });

    const claim = (followId: string, frameId: string) =>
      TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'].invoke(
        fixture.node.remote,
        {
          call: {
            kind: 'page',
            scopeId,
            endpoint: 'allrice/follow-publication',
            args: { followId, frameId },
          },
        },
      );

    const emitLiveItem = deferred();
    fixture.catalog.followFrames = async function* () {
      await emitLiveItem.promise;
      yield {
        type: 'event',
        event: {
          type: 'fixture.event',
          seq: 1,
          time: 1,
          data: {},
          ignorable: true,
        },
      };
    };
    // 1. Direct child subagent succeeds under allriceFollowPublication: true,
    //    and holds archive on BOTH child and root during the pin window.
    const directFollowId = randomUUID();
    const direct = TYPERT_REMOTE.methods[
      'allricePrincipal/streamScoped'
    ].invoke(fixture.node.remote, {
      call: {
        kind: 'page',
        scopeId,
        endpoint: 'session/follow',
        followId: directFollowId,
        args: {
          allriceFollowPublication: true,
          request: {
            address: {
              kind: 'subagent',
              childSessionId: child,
              parentSessionId: root,
              mode: 'one-shot',
            },
          },
        },
      },
    });
    const directFrames = direct[Symbol.asyncIterator]();
    const firstOffer = await directFrames.next();
    expect(firstOffer).toMatchObject({
      done: false,
      value: {
        type: 'page-item',
        value: { allriceFollowFrame: expect.any(String) },
      },
    });
    const frameId = (
      firstOffer.value as { value: { allriceFollowFrame: string } }
    ).value.allriceFollowFrame;
    // The exact attached chain stays usable even while the account's full
    // catalog is busy. Claiming must not wait for that unrelated disk read.
    fixture.host.provide('sessions', {
      get(id: SessionId) {
        if (id === root) return { header: { id } };
        if (id === child)
          return { header: { id, origin: 'subagent', parentSession: root } };
      },
    } as never);
    const readingCatalog = deferred();
    const releaseCatalog = deferred();
    fixture.catalog.beforeList = async () => {
      readingCatalog.resolve();
      await releaseCatalog.promise;
    };
    let claimed;
    try {
      await readingCatalog.promise;
      const claimSignal = AbortSignal.timeout(500);
      claimed = await TYPERT_REMOTE.methods[
        'allricePrincipal/invokeScoped'
      ].invoke(
        fixture.node.remote,
        {
          call: {
            kind: 'page',
            scopeId,
            endpoint: 'allrice/follow-publication',
            args: { followId: directFollowId, frameId },
          },
        },
        claimSignal,
      );
      // The native generator emits while the broad cache read is pending.
      // Both offer and claim must take the attached chain's live path.
      emitLiveItem.resolve();
      const liveItem = await Promise.race([
        directFrames.next(),
        new Promise<never>((_, reject) => {
          const limit = AbortSignal.timeout(500);
          limit.addEventListener('abort', () => reject(limit.reason));
        }),
      ]);
      expect(liveItem).toMatchObject({
        value: {
          type: 'page-item',
          value: { allriceFollowFrame: expect.any(String) },
        },
      });
      const liveFrameId = (
        liveItem.value as { value: { allriceFollowFrame: string } }
      ).value.allriceFollowFrame;
      expect(await claim(directFollowId, liveFrameId)).toMatchObject({
        ok: true,
        value: { value: { value: { type: 'event' } } },
      });
    } finally {
      emitLiveItem.resolve();
      fixture.catalog.followFrames = undefined;
      releaseCatalog.resolve();
      fixture.catalog.beforeList = undefined;
    }
    expect(claimed).toMatchObject({
      ok: true,
      value: {
        kind: 'page',
        value: { validForMs: expect.any(Number), value: { type: 'snapshot' } },
      },
    });
    if (!claimed.ok || claimed.value.kind !== 'page')
      throw Error('Missing follow pin');
    expect(
      Number((claimed.value.value as { validForMs: number }).validForMs),
    ).toBeLessThanOrEqual(750);
    const revoked = new AbortController();
    const superseded = fixture.host.allricePrincipal.withArchiveAuthority(
      child,
      revoked.signal,
      undefined,
      () =>
        fixture.host.workspaceRegistry.archiveSession(child, {
          stopActivity: true,
        }),
    );
    await nextTurn();
    expect(store).not.toHaveBeenCalled();
    revoked.abort(Error('Archive login withdrawn while holding publication'));
    await expect(superseded).rejects.toThrow(/aborted|login withdrawn/i);
    expect(store).not.toHaveBeenCalled();
    const stillConnected = new AbortController();
    const expired = fixture.host.allricePrincipal.withArchiveAuthority(
      child,
      stillConnected.signal,
      Date.now() + 30,
      () =>
        fixture.host.workspaceRegistry.archiveSession(child, {
          stopActivity: true,
        }),
    );
    const expiry = expect(expired).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    // Archiving the child while pinned must wait for the hold window to expire.
    const childArchive = fixture.host.workspaceRegistry.archiveSession(child, {
      stopActivity: true,
    });
    await nextTurn();
    expect(store).not.toHaveBeenCalled();
    await close(direct, directFrames);
    await expiry;
    expect(stillConnected.signal.aborted).toBe(false);
    await childArchive;
    expect(store).toHaveBeenCalledOnce();
    await fixture.host.workspaceRegistry.unarchiveSession(child);
    store.mockClear();

    const checkingActivity = deferred();
    const permitActivity = deferred();
    const removeActivity = fixture.host.on(
      'workspace/session-activity',
      async (
        { sessionId }: { sessionId: SessionId },
        next: () => Promise<[]>,
      ) => {
        if (sessionId === other) {
          checkingActivity.resolve();
          await permitActivity.promise;
        }
        return next();
      },
      { global: true, prepend: true },
    );
    const lost = new AbortController();
    const interrupted = fixture.host.allricePrincipal.withArchiveAuthority(
      other,
      lost.signal,
      undefined,
      () => fixture.host.workspaceRegistry.archiveSession(other),
    );
    try {
      await Promise.race([checkingActivity.promise, interrupted]);
      lost.abort(Error('Authority withdrawn during the native activity check'));
      permitActivity.resolve();
      await expect(interrupted).rejects.toThrow('Authority withdrawn');
      expect(store).not.toHaveBeenCalled();
      expect(fixture.host.workspaceRegistry.archivedSessionIds).not.toContain(
        other,
      );
    } finally {
      permitActivity.resolve();
      await interrupted.catch(() => {});
      removeActivity();
    }

    // 2. Multi-hop grandchild subagent succeeds and denies claim if an ancestor is archived.
    const deepFollowId = randomUUID();
    const deep = TYPERT_REMOTE.methods['allricePrincipal/streamScoped'].invoke(
      fixture.node.remote,
      {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'session/follow',
          followId: deepFollowId,
          args: {
            allriceFollowPublication: true,
            request: {
              address: {
                kind: 'subagent',
                childSessionId: grandchild,
                parentSessionId: child,
                mode: 'one-shot',
              },
            },
          },
        },
      },
    );
    const deepFrames = deep[Symbol.asyncIterator]();
    const deepOffer = await deepFrames.next();
    expect(deepOffer).toMatchObject({
      done: false,
      value: {
        type: 'page-item',
        value: { allriceFollowFrame: expect.any(String) },
      },
    });
    const deepFrameId = (
      deepOffer.value as { value: { allriceFollowFrame: string } }
    ).value.allriceFollowFrame;
    await fixture.host.workspaceRegistry.archiveSession(child, {
      stopActivity: true,
    });
    expect(await claim(deepFollowId, deepFrameId)).toMatchObject({ ok: false });
    await close(deep, deepFrames);

    // 3. Fail-closed negative cases: wrong parent, cross-root, unbound, or
    //    address.kind === 'session' targeting child.
    await fixture.host.workspaceRegistry.unarchiveSession(child);
    const rejectedAddresses = [
      {
        kind: 'subagent' as const,
        childSessionId: child,
        parentSessionId: other,
        mode: 'one-shot' as const,
      },
      {
        kind: 'subagent' as const,
        childSessionId: otherChild,
        parentSessionId: other,
        mode: 'one-shot' as const,
      },
      {
        kind: 'subagent' as const,
        childSessionId: SessionId('unbound-child'),
        parentSessionId: root,
        mode: 'one-shot' as const,
      },
      {
        kind: 'session' as const,
        sessionId: child,
      },
    ];
    for (const address of rejectedAddresses) {
      const denied = TYPERT_REMOTE.methods[
        'allricePrincipal/streamScoped'
      ].invoke(fixture.node.remote, {
        call: {
          kind: 'page',
          scopeId,
          endpoint: 'session/follow',
          followId: randomUUID(),
          args: { allriceFollowPublication: true, request: { address } },
        },
      });
      const deniedFrames = denied[Symbol.asyncIterator]();
      const outcome = await deniedFrames.next();
      expect(outcome).toMatchObject({
        done: false,
        value: { type: 'page-error' },
      });
      expect(await deniedFrames.next()).toMatchObject({
        done: false,
        value: { type: 'closed' },
      });
      expect(await deniedFrames.next()).toMatchObject({ done: true });
    }
    await close(control, controlFrames);
  });
});
