import { randomUUID } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { getPropertyDescriptor, type Context } from '@deepseek-ai/cordis';
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import { expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import {
  accountPresentationMutationArgs,
  joinsAccountPresentationWrite,
  renameAccountSession,
} from './account-presentation-rpc.js';
import { projectAccountCatalog } from './production-account-carrier.js';
import { accountGuestHistory } from './account-guest-runtime.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  writeDEntryAccountSessionMetadata: vi.fn(),
}));

it('permits one native appearance preference change at a time', () => {
  const set = { op: 'set', path: ['preference'], value: 'light' };
  const args = { ns: 'ui-theme', ops: [set], expectedRevision: 2 };
  for (const value of ['light', 'dark', 'system']) {
    const change = { ...args, ops: [{ ...set, value }] };
    expect(accountPresentationMutationArgs.parse(change)).toEqual(change);
  }
  for (const change of [
    { ...args, ns: 'provider' },
    { ...args, ops: [set, { ...set, path: ['fontSize'], value: 24 }] },
    { ...args, ops: [{ ...set, path: ['preference', 'child'] }] },
    { ...args, ops: [{ ...set, value: 'custom' }] },
    { ...args, ops: [{ op: 'unset', path: ['preference'] }] },
    { ...args, owner: 'another' },
  ]) {
    expect(accountPresentationMutationArgs.safeParse(change).success).toBe(
      false,
    );
    expect(
      joinsAccountPresentationWrite({
        endpoint: 'settings/mutate',
        envelope: JSON.stringify({
          type: 'client-request',
          method: 'settings/mutate',
          rpcId: 'presentation-write-rejected',
          payload: { args: change },
        }),
      }),
    ).toBe(false);
  }
});

it('validates native typography roles, ranges and the shortcut batch', () => {
  const set = (field: string, value: unknown) => ({
    op: 'set',
    path: [field],
    value,
  });
  const args = (ops: unknown[]) => ({
    ns: 'ui-theme',
    expectedRevision: 2,
    ops,
  });
  for (const [field, max] of [
    ['fontSize', 22],
    ['codeFontSize', 16],
    ['terminalFontSize', 20],
  ] as const) {
    for (const value of [10, max])
      expect(
        accountPresentationMutationArgs.parse(args([set(field, value)])),
      ).toEqual(args([set(field, value)]));
    for (const value of [9, max + 1, 14.5, '14', Infinity, NaN])
      expect(
        accountPresentationMutationArgs.safeParse(args([set(field, value)]))
          .success,
      ).toBe(false);
  }
  const shortcut = [
    set('fontSize', 18),
    set('codeFontSize', 13),
    set('terminalFontSize', 16),
  ];
  const request = (ops: unknown[]) => ({
    endpoint: 'settings/mutate',
    envelope: JSON.stringify({
      type: 'client-request',
      method: 'settings/mutate',
      rpcId: 'font-size-fixture',
      payload: { args: args(ops) },
    }),
  });
  expect(joinsAccountPresentationWrite(request(shortcut))).toBe(true);
  expect(joinsAccountPresentationWrite(request(shortcut.slice(1)))).toBe(true);
  for (const ops of [
    [],
    [shortcut[0], shortcut[0]],
    [...shortcut, set('fontSize', 17)],
    [shortcut[0], set('preference', 'light')],
    [set('unknownFontSize', 18)],
    [{ ...shortcut[0], path: ['fontSize', 'text'] }],
    [{ ...shortcut[0], op: 'unset' }],
  ])
    expect(joinsAccountPresentationWrite(request(ops))).toBe(false);
  for (const field of [
    'textFontFamily',
    'codeFontFamily',
    'terminalFontFamily',
  ]) {
    expect(
      joinsAccountPresentationWrite(
        request([set(field, '"思源黑体", sans-serif')]),
      ),
    ).toBe(true);
    expect(joinsAccountPresentationWrite(request([set(field, '')]))).toBe(true);
    for (const value of [
      'url(https://example.test/font)',
      '"</script>"',
      '"font\nname"',
      '"font\\name"',
      'a'.repeat(513),
    ])
      expect(joinsAccountPresentationWrite(request([set(field, value)]))).toBe(
        false,
      );
  }
});

it('permits only one supported presentation change at a time outside the theme namespace', () => {
  const set = { op: 'set', path: ['performanceUsage'], value: 'compact' };
  const detailed = { ...set, value: 'detailed' };
  const args = { ns: 'ui-chat', ops: [set], expectedRevision: 2 };
  for (const change of [
    args,
    { ...args, ops: [detailed] },
    ...[
      ['ui-chat', 'transcriptView', 'compact'],
      ['ui-chat', 'transcriptView', 'standard'],
      ['ui-chat', 'transcriptView', 'detailed'],
      ['ui-chat', 'transcriptView', 'verbose'],
      ['ui-chat', 'collapseTiming', 'completion'],
      ['ui-chat', 'collapseTiming', 'next-input'],
      ['ui-conversation', 'busyEnter', 'queue'],
      ['ui-settings', 'enabled', true],
      ['ui-settings', 'enabled', false],
    ].map(([ns, path, value]) => ({
      ...args,
      ns,
      ops: [{ ...set, path: [path], value }],
    })),
  ]) {
    expect(accountPresentationMutationArgs.parse(change)).toEqual(change);
    expect(
      joinsAccountPresentationWrite({
        endpoint: 'settings/mutate',
        envelope: JSON.stringify({
          type: 'client-request',
          method: 'settings/mutate',
          rpcId: 'presentation-write',
          payload: { args: change },
        }),
      }),
    ).toBe(true);
  }
  for (const change of [
    { ...args, ns: 'agent-default-model' },
    { ...args, ops: [{ ...set, path: ['transcriptView'], value: 'grid' }] },
    { ...args, ops: [{ ...set, path: ['performanceUsage', 'other'] }] },
    { ...args, ops: [{ ...set, value: 'verbose' }] },
    { ...args, ops: [{ op: 'unset', path: set.path }] },
    { ...args, ops: [set, detailed] },
    ...[
      ['ui-chat', 'transcriptView', 'normal'],
      ['ui-chat', 'transcriptView', 'expanded'],
      ['ui-chat', 'collapseTiming', 'immediate'],
      ['ui-conversation', 'busyEnter', 'steer'],
      ['ui-conversation', 'busyEnter', 'send'],
      ['ui-conversation', 'enabled', true],
      ['ui-settings', 'enabled', 'true'],
      ['ui-settings', 'developerToken', 'secret'],
    ].map(([ns, path, value]) => ({
      ...args,
      ns,
      ops: [{ ...set, path: [path], value }],
    })),
  ]) {
    expect(accountPresentationMutationArgs.safeParse(change).success).toBe(
      false,
    );
    expect(
      joinsAccountPresentationWrite({
        endpoint: 'settings/mutate',
        envelope: JSON.stringify({
          type: 'client-request',
          method: 'settings/mutate',
          rpcId: 'presentation-write-rejected',
          payload: { args: change },
        }),
      }),
    ).toBe(false);
  }
});

it('routes only allowed native presentation revision hints to the account event stream', () => {
  const frame = {
    type: 'emit',
    event: 'settings/document-updated',
    args: ['ui-theme', 7],
  };
  expect(projectAccountCatalog('$events', frame, { roots: [] })).toEqual(frame);
  for (const ns of ['ui-chat', 'ui-conversation', 'ui-settings']) {
    const updated = { ...frame, args: [ns, 2] };
    expect(projectAccountCatalog('$events', updated, { roots: [] })).toEqual(
      updated,
    );
  }
  for (const args of [
    ['ui-theme', 7, { settings: 'private' }],
    ['ui-chat', 2, { usage: 'private' }],
    ['ui-conversation', 2.5],
    ['ui-settings', -1],
    ['configured-provider', 7],
    ['ui-theme', '7'],
  ]) {
    expect(
      projectAccountCatalog('$events', { ...frame, args }, { roots: [] }),
    ).toBeUndefined();
  }
});

function fixture(withHistory = true) {
  const organizationId = randomUUID();
  const personId = randomUUID();
  const root = {
    rootNativeSessionId: 'native-root',
    identity: {
      organizationId,
      personId,
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      threadId: randomUUID(),
    } satisfies DEntryIdentity,
  };
  const host = {
    organizationId,
    personId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  } satisfies DEntryAccountHostKey;
  const context = {
    organizationId,
    actor: { type: 'user', id: personId },
    workspaceId: root.identity.workspaceId,
    sessionId: randomUUID(),
  } as RequestContext;
  const nativeRename =
    vi.fn<
      (id: string, title: string) => Promise<{ title: string; seq: number }>
    >();
  const history = {
    async rename(
      id: string,
      title: string,
      active: AbortSignal,
      beforeWrite: () => Promise<void>,
    ) {
      await beforeWrite();
      active.throwIfAborted();
      return nativeRename(id, title);
    },
    archive: vi.fn(),
    readTitle: vi.fn(),
    readArchived: vi.fn(),
  };
  const signal = new AbortController().signal;
  const scopeId = randomUUID();
  const invokePage = vi.fn<DEntryPrincipalControlScope['invokePage']>();
  const scope = { invokePage, revoked: signal } as DEntryPrincipalControlScope;
  const title = 'New' + ' '.repeat(175) + 'title';
  const rename = (sessionId = root.rootNativeSessionId) =>
    renameAccountSession(
      context,
      host,
      root,
      { request: { sessionId, title } },
      scope,
      scopeId,
      signal,
      'fixture-job',
      withHistory ? history : undefined,
    );
  return { rename, nativeRename, invokePage, scopeId, signal, title };
}

it('commits the exact native rename receipt before acknowledging its sequence', async () => {
  const f = fixture();
  const receipt = { title: 'New title', seq: 17 };
  const nativeFinished = deferred<void>();
  const commit = deferred<void>();
  f.nativeRename.mockResolvedValueOnce(receipt);
  const fence = vi.fn(async () => {});
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, change, signal, write) => {
      expect(change).toEqual({ title: f.title });
      expect(await write('native-root', signal, fence)).toEqual(receipt);
      nativeFinished.resolve();
      await commit.promise;
      return null;
    },
  );
  const acknowledge = vi.fn();
  const result = f.rename();
  void result.then(acknowledge, nativeFinished.reject);
  await nativeFinished.promise;
  expect(fence).toHaveBeenCalledBefore(f.nativeRename);
  expect(f.nativeRename).toHaveBeenCalledExactlyOnceWith(
    'native-root',
    f.title,
  );
  expect(acknowledge).not.toHaveBeenCalled();
  commit.resolve();
  await expect(result).resolves.toEqual(receipt);
});

it('refuses a different native session before dispatch and refuses an uncommitted rename', async () => {
  const f = fixture();
  await expect(f.rename('native-child')).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  expect(f.nativeRename).not.toHaveBeenCalled();
  f.nativeRename.mockResolvedValueOnce({ title: 'New title', seq: 17 });
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, _change, signal, write) => {
      await write('native-root', signal, async () => {});
      throw Error('SQL commit lost');
    },
  );
  await expect(f.rename()).rejects.toThrow('SQL commit lost');
  expect(f.nativeRename).toHaveBeenCalledOnce();
});

it('propagates an unknown rename outcome without projecting a title', async () => {
  const f = fixture();
  const lost = new RemoteError(
    'gateway/service-unavailable',
    'native receipt unavailable',
    {
      endpoint: 'session/rename',
    },
  );
  const projected = vi.fn();
  f.nativeRename.mockRejectedValueOnce(lost);
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_context, _target, _host, _change, active, invoke) => {
      projected(await invoke('native-root', active, async () => {}));
      return null;
    },
  );
  await expect(f.rename()).rejects.toBe(lost);
  expect(f.nativeRename).toHaveBeenCalledOnce();
  expect(f.invokePage).not.toHaveBeenCalled();
  expect(projected).not.toHaveBeenCalled();
});

it('uses the scoped native rename for a carrier without a history port', async () => {
  const f = fixture(false);
  const receipt = { title: 'New title', seq: 17 };
  const fence = vi.fn(async () => {});
  f.invokePage.mockResolvedValueOnce({ value: receipt, attachments: [] });
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, _change, signal, invoke) => {
      expect(await invoke('native-root', signal, fence)).toEqual({
        title: receipt.title,
      });
      return null;
    },
  );
  await expect(f.rename()).resolves.toEqual(receipt);
  expect(fence).toHaveBeenCalledBefore(f.invokePage);
  expect(f.invokePage).toHaveBeenCalledExactlyOnceWith(
    {
      kind: 'page',
      endpoint: 'session/rename',
      scopeId: f.scopeId,
      args: { request: { sessionId: 'native-root', title: f.title } },
    },
    f.signal,
  );
});

it.each([false, true])(
  'holds the original Guest metadata slot through completion and projection (aborted = %s)',
  async (aborted) => {
    const reached = deferred<void>();
    const resume = deferred<void>();
    const applied = vi.fn(() => ({ title: 'New title', seq: 17 }));
    const titles = { rename: applied };
    const context = {
      workspaceController: {},
      get: () => titles,
      effect: vi.fn(),
      sessionController: {
        async rename({
          sessionId,
          title,
        }: {
          sessionId: string;
          title: string;
        }) {
          reached.resolve();
          await resume.promise;
          return (
            titles.rename as (session: { id: string }, value: string) => unknown
          )({ id: sessionId }, title);
        },
      },
    } as unknown as Context;
    const history = accountGuestHistory(context, {
      getPropertyDescriptor,
      remoteErrorOf,
    });
    const original = new AbortController();
    const operationId = randomUUID();
    const id = 'native-root';
    const write = history.writeMetadata(
      { id, operationId, title: 'New title' },
      original.signal,
    );
    await reached.promise;
    if (aborted) original.abort();
    expect(history.metadataPending()).toBe(true);
    await expect(
      history.writeMetadata(
        {
          id,
          operationId: randomUUID(),
          archived: false,
          stopActivity: false,
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ state: 'busy' });
    await expect(
      history.metadataReceipt('other-root', operationId),
    ).resolves.toEqual({ state: 'missing' });
    expect(applied).not.toHaveBeenCalled();
    resume.resolve();
    const exact = await write;
    expect(exact).toMatchObject({ state: aborted ? 'rejected' : 'written' });
    await expect(history.metadataReceipt(id, operationId)).resolves.toEqual(
      exact,
    );
    expect(history.metadataPending()).toBe(!aborted);
    if (aborted) {
      expect(applied).not.toHaveBeenCalled();
      return;
    }
    expect(applied).toHaveBeenCalledOnce();
    const inverse = () =>
      history.writeMetadata(
        {
          id,
          operationId: randomUUID(),
          archived: false,
          stopActivity: false,
        },
        new AbortController().signal,
      );
    history.acknowledgeMetadata(id, randomUUID());
    await expect(inverse()).resolves.toEqual({
      state: 'unprojected',
      operationId,
    });
    history.acknowledgeMetadata(id, operationId);
    expect(history.metadataPending()).toBe(false);
    await expect(
      history.writeMetadata(
        {
          id,
          operationId: randomUUID(),
          title: 'New title',
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ state: 'written' });
    expect(applied).toHaveBeenCalledTimes(2);
  },
);
