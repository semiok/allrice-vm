import { randomUUID } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { writeDEntryAccountSessionMetadata } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { deferred } from '../d-entry/native-entry.fixture.js';
import {
  accountThemeUpdateArgs,
  renameAccountSession,
} from './account-presentation-rpc.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof import('@allrice/database')>()),
  writeDEntryAccountSessionMetadata: vi.fn(),
}));

it('permits only a native appearance preference patch', () => {
  for (const preference of ['light', 'dark', 'system']) {
    const args = { ns: 'ui-theme', patch: { preference }, expectedRevision: 2 };
    expect(accountThemeUpdateArgs.parse(args)).toEqual(args);
  }
  for (const args of [
    { ns: 'provider', patch: { preference: 'light' } },
    { ns: 'ui-theme', patch: { preference: 'light', fontSize: 24 } },
    { ns: 'ui-theme', patch: { preference: 'custom' } },
    { ns: 'ui-theme', patch: { preference: 'light' }, owner: 'another' },
  ]) {
    expect(accountThemeUpdateArgs.safeParse(args).success).toBe(false);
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
  const rename = (sessionId = root.rootNativeSessionId) =>
    renameAccountSession(
      context,
      host,
      root,
      { request: { sessionId, title: '  New title  ' } },
      scope,
      'scope',
      signal,
    );
  return { rename, invokePage, signal };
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
  vi.mocked(writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, change, signal, write) => {
      expect(change).toEqual({ title: receipt.title });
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
      args: { request: { sessionId: 'native-root', title: receipt.title } },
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
  vi.mocked(writeDEntryAccountSessionMetadata).mockImplementationOnce(
    async (_ctx, _target, _host, _change, signal, write) => {
      await write('native-root', signal, async () => {});
      throw Error('SQL commit lost');
    },
  );
  await expect(f.rename()).rejects.toThrow('SQL commit lost');
  expect(f.invokePage).toHaveBeenCalledTimes(1);
});
