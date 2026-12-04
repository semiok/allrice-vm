import { randomUUID } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import * as database from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import {
  accountPresentationMutationArgs,
  renameAccountSession,
} from './account-presentation-rpc.js';
import { projectAccountCatalog } from './production-account-carrier.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  writeDEntryAccountSessionMetadata: vi.fn(),
}));

it('permits only one native appearance preference change', () => {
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
  }
});

it('permits only a single native performance usage choice in the chat namespace', () => {
  const set = { op: 'set', path: ['performanceUsage'], value: 'compact' };
  const detailed = { ...set, value: 'detailed' };
  const args = { ns: 'ui-chat', ops: [set], expectedRevision: 2 };
  for (const change of [args, { ...args, ops: [detailed] }])
    expect(accountPresentationMutationArgs.parse(change)).toEqual(change);
  for (const change of [
    { ...args, ns: 'agent-default-model' },
    { ...args, ops: [{ ...set, path: ['transcriptView'] }] },
    { ...args, ops: [{ ...set, path: ['performanceUsage', 'other'] }] },
    { ...args, ops: [{ ...set, value: 'verbose' }] },
    { ...args, ops: [{ op: 'unset', path: set.path }] },
    { ...args, ops: [set, detailed] },
  ]) {
    expect(accountPresentationMutationArgs.safeParse(change).success).toBe(
      false,
    );
  }
});

it('routes only allowed native presentation revision hints to the account event stream', () => {
  const frame = {
    type: 'emit',
    event: 'settings/document-updated',
    args: ['ui-theme', 7],
  };
  expect(projectAccountCatalog('$events', frame, { roots: [] })).toEqual(frame);
  const usage = { ...frame, args: ['ui-chat', 2] };
  expect(projectAccountCatalog('$events', usage, { roots: [] })).toEqual(usage);
  for (const args of [
    ['ui-theme', 7, { settings: 'private' }],
    ['ui-chat', 2, { usage: 'private' }],
    ['configured-provider', 7],
    ['ui-theme', '7'],
  ]) {
    expect(
      projectAccountCatalog('$events', { ...frame, args }, { roots: [] }),
    ).toBeUndefined();
  }
});

function fixture() {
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
  const invokePage = vi.fn<DEntryPrincipalControlScope['invokePage']>();
  const scope = { invokePage } as unknown as DEntryPrincipalControlScope;
  const signal = new AbortController().signal;
  const title = 'New' + ' '.repeat(175) + 'title';
  const rename = (sessionId = root.rootNativeSessionId) =>
    renameAccountSession(
      context,
      host,
      root,
      { request: { sessionId, title } },
      scope,
      'scope',
      signal,
    );
  return { rename, invokePage, signal, title };
}

it('joins native rename and commits its accepted title before acknowledging the native sequence', async () => {
  const f = fixture();
  const receipt = { title: 'New title', seq: 17 };
  const nativeFinished = deferred<void>();
  const commit = deferred<void>();
  f.invokePage.mockResolvedValueOnce({
    kind: 'page',
    endpoint: 'session/rename',
    value: receipt,
    attachments: [],
  });
  const fence = vi.fn(async () => {});
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, change, signal, write) => {
      expect(change).toEqual({ title: f.title });
      expect(await write('native-root', signal, fence)).toEqual({
        title: receipt.title,
      });
      nativeFinished.resolve();
      await commit.promise;
      return null;
    },
  );
  const acknowledge = vi.fn();
  const result = f.rename();
  void result.then(acknowledge, nativeFinished.reject);
  await nativeFinished.promise;
  expect(fence).toHaveBeenCalledBefore(f.invokePage);
  expect(f.invokePage).toHaveBeenCalledWith(
    {
      kind: 'page',
      endpoint: 'session/rename',
      scopeId: 'scope',
      args: { request: { sessionId: 'native-root', title: f.title } },
    },
    f.signal,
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
  expect(f.invokePage).not.toHaveBeenCalled();
  f.invokePage.mockResolvedValueOnce({
    kind: 'page',
    endpoint: 'session/rename',
    value: { title: 'New title', seq: 17 },
    attachments: [],
  });
  vi.mocked(database.writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, _change, signal, write) => {
      await write('native-root', signal, async () => {});
      throw Error('SQL commit lost');
    },
  );
  await expect(f.rename()).rejects.toThrow('SQL commit lost');
  expect(f.invokePage).toHaveBeenCalledTimes(1);
});
