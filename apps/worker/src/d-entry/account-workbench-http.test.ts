import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from 'node:timers/promises';
import type {
  BrandMediaWorkspaceBootstrapResult,
  RequestContext,
} from '@allrice/contracts';
import {
  accountNavigationClaimPrefix,
  accountNavigationReceiptPrefix,
  accountNavigationReleasePrefix,
  accountPublicationPeerHeader,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryAccountBrowserRevoked,
  DEntryAccountDirectoryDenied,
  IdentityError,
  type authenticateSession,
} from '@allrice/database';
import * as database from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.js';
import { WebSocket } from 'ws';
import { accountRpcFailures } from '../native-web/account-presentation-rpc.js';
import { accountResponseGuard } from '../native-web/account-response-guard.js';
import { AccountWorkbenchCarrierLoginDenied } from '../native-web/account-authority-cache.js';
import { AccountAttachmentFailure } from '../native-web/attachment-diagnostics.js';
import { AccountSteerUnconfirmedError } from '../native-web/account-host/tasks.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  accountBrowserPresencePing,
  accountFramePrefix,
  accountPortalDeadlineHeader,
} from '@allrice/contracts';
import { AccountAuthorityLeaseBusy } from './account-stream-authority.js';
import {
  captureDEntryAccountDelegationPublication,
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
  createDEntryAccountWorkbenchHandlers,
  hasDEntryAccountPublicationCapture,
  type DEntryAccountDocument,
  type DEntryAccountWorkbenchOwner,
} from './account-workbench-http.js';
import {
  DEntryNativeHostReplaced,
  DEntryNativeUnavailable,
} from './native-owner.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  publishDEntryBrandMediaLoginReceipt: vi.fn<
    typeof database.publishDEntryBrandMediaLoginReceipt
  >(async (_login, signal, deliver) => deliver(() => signal.throwIfAborted())),
}));

async function fixture(
  t: { onTestFinished(callback: () => Promise<void>): void },
  publishAccount?: typeof database.publishDEntryAccountOutput,
) {
  const scope = {
    accountId: randomUUID(),
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
  };
  const original: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actor: { type: 'user', id: randomUUID() },
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const bearer = 'Bearer fixture-original-web-session';
  const revoke = new AbortController();
  let cutover = true;
  const assertOpen = vi.fn<(signal?: AbortSignal) => Promise<void>>(
    async () => {
      if (!cutover) throw new DataAccessError('authorization_denied');
    },
  );
  let mux: DEntryAccountDocument['mux'] = async ({ incoming }) => {
    for await (const message of incoming) expect(message).toBeDefined();
  };
  const authenticate = vi.fn<typeof authenticateSession>(async (token) =>
    token === bearer.slice(7)
      ? original
      : { ...original, sessionId: randomUUID() },
  );
  const directory = {
    revision: 2,
    workspace: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      viewerId: original.actor.id,
      employees: [],
      sessions: [],
    },
    roots: [],
  };
  const rpc = vi.fn<DEntryAccountDocument['rpc']>(async () =>
    Response.json({ native: true }),
  );
  const uploadAttachment = vi.fn<
    NonNullable<DEntryAccountDocument['uploadAttachment']>
  >(async (_context, request, body) => {
    const chunks: Uint8Array[] = [];
    for await (const bytes of body(new AbortController().signal))
      chunks.push(bytes);
    return {
      ok: true,
      sessionId: request.sessionId,
      bytes: [...Buffer.concat(chunks)],
    };
  });
  const setConnected = vi.fn<(connected: boolean) => void>();
  const observeBrowserPresence = vi.fn<(connection: AbortSignal) => void>();
  const assertBrowserEligible = vi.fn(async () => {});
  const retire = vi.fn(async () =>
    revoke.abort(new DataAccessError('authorization_denied')),
  );
  const assertCurrent = vi.fn<DEntryAccountDocument['assertCurrent']>(
    async () => {},
  );
  const readDirectory = vi.fn<DEntryAccountDocument['directory']>(
    async () => directory,
  );
  const document: DEntryAccountDocument = {
    scope,
    personId: original.actor.id,
    loginSessionId: original.sessionId,
    vmId: randomUUID(),
    revoked: revoke.signal,
    setConnected,
    browserPresence: {
      assertEligible: assertBrowserEligible,
      async track(connection, checking, proof) {
        await proof;
        checking.throwIfAborted();
        observeBrowserPresence(connection);
      },
    },
    retire,
    assertCurrent,
    directory: readDirectory,
    select: async () => {
      throw Error('unexpected select');
    },
    rpc,
    uploadAttachment,
    bundle: async () => {
      throw Error('unexpected bundle');
    },
    mux: (input) => mux(input),
  };
  const owner: DEntryAccountWorkbenchOwner = {
    bootstrap: async () => {
      throw Error('unexpected bootstrap');
    },
    lookup: (id) => (id === scope.accountId ? document : undefined),
  };
  const explainBrowserDenial = vi.fn<
    typeof database.explainDEntryAccountBrowserDenial
  >(async () => {
    throw new DataAccessError('authentication_required');
  });
  const route = createDEntryAccountWorkbenchHandlers(
    new AbortController().signal,
    {
      owner: () => owner,
      authenticate,
      assertOpen,
      explainBrowserDenial,
      publishAccount,
    },
  );
  const responseClosed = vi.fn();
  const server = createServer(async (request, response) => {
    response.once('close', responseClosed);
    if (!(await route.handle(request, response))) response.writeHead(404).end();
  });
  server.on('upgrade', (request, socket, head) => {
    void route.upgrade(request, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port;
  t.onTestFinished(async () => {
    await route.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  function post(
    op: string,
    body: object,
    authorization = bearer,
    signal?: AbortSignal,
  ) {
    return fetch('http://' + host + '/internal/d-entry/account/' + op, {
      method: 'POST',
      signal: signal ?? null,
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        organizationId: scope.organizationId,
        ...(op !== 'bootstrap' &&
          op !== 'prepare' &&
          op !== 'first-entry' && { accountId: scope.accountId }),
        ...body,
      }),
    });
  }
  function attachmentUrl(sessionId: string) {
    const query = new URLSearchParams({
      organizationId: scope.organizationId,
      accountId: scope.accountId,
      sessionId,
      name: 'fixture.bin',
    });
    return 'http://' + host + '/internal/d-entry/account/attachment?' + query;
  }
  function upload(sessionId: string, authorization = bearer) {
    return fetch(attachmentUrl(sessionId), {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/octet-stream' },
      body: Uint8Array.from([0, 255, 1, 2]),
    });
  }

  function connect(brandMedia = false, portalDeadline?: number) {
    const peer = new WebSocket(
      'ws://' +
        host +
        '/internal/d-entry/account/mux?' +
        new URLSearchParams({
          ...scope,
          ...(brandMedia && { brandMedia: '1' }),
        }),
      {
        headers: {
          authorization: bearer,
          ...(portalDeadline !== undefined && {
            [accountPortalDeadlineHeader]: String(portalDeadline),
          }),
        },
      },
    );
    return peer;
  }
  return {
    owner,
    document,
    original,
    scope,
    directory,
    readDirectory,
    vmId: document.vmId,
    revoke,
    rpc,
    authenticate,
    explainBrowserDenial,
    assertOpen,
    assertCurrent,
    shutdown: () => route.close(),
    setMux: (next: DEntryAccountDocument['mux']) => {
      mux = next;
    },
    uploadAttachment,
    upload,
    attachmentUrl,
    bearer,
    post,
    responseClosed,
    connect,
    setConnected,
    observeBrowserPresence,
    assertBrowserEligible,
    retire,
    freeze: () => {
      cutover = false;
    },
  };
}

it.each(['catalog_changed', 'feed_lost'] as const)(
  'withholds the native skill page if %s arrives at final publication',
  async (cause) => {
    const atPublication = deferred();
    const resume = deferred();
    const skillFence = 'sha256:' + 'b'.repeat(64);
    const publish = vi.fn<typeof database.publishDEntryAccountOutput>(
      async (proof, _token, signal, write) => {
        expect(proof.sources).toEqual([
          expect.objectContaining({ skillFence }),
        ]);
        atPublication.resolve();
        await resume.promise;
        signal.throwIfAborted();
        write();
      },
    );
    const f = await fixture({ onTestFinished }, publish);
    const root = {
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: 'fixture-root',
    };
    f.assertCurrent.mockImplementation(async () => {
      captureDEntryAccountPublicationOwner(
        {
          host: {
            organizationId: f.scope.organizationId,
            personId: f.original.actor.id,
            vmId: f.vmId,
            instanceId: randomUUID(),
            leaseEpoch: 1,
            generation: randomUUID(),
          },
          jobId: 'skill-page-job',
        },
        root,
      );
    });
    const release = vi.fn();
    const verify = vi.fn(async () => {});
    let revoked = false;
    f.rpc.mockImplementationOnce(async () => {
      const reply = Response.json({
        result: { ok: true, value: { skills: ['protected-skill-name'] } },
      });
      captureDEntryAccountPublicationSource(() => ({ ...root, skillFence }));
      accountResponseGuard.set(reply, {
        skillFence,
        verify,
        release,
        assertCurrent() {
          if (revoked) throw new database.SkillAuthorityError(cause);
        },
      });
      return reply;
    });
    try {
      const response = f.post('rpc', {
        endpoint: 'skills/list',
        envelope: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method: 'skills/list',
          payload: { args: { sessionId: root.nativeSessionId } },
        }),
      });
      await atPublication.promise;
      expect(verify).toHaveBeenCalledOnce();
      revoked = true;
      resume.resolve();
      const rejected = await response;
      expect(rejected.ok).toBe(false);
      expect(await rejected.text()).not.toContain('protected-skill-name');
      expect(
        rejected.headers.get(database.accountPublicationHeader),
      ).toBeNull();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      resume.resolve();
    }
  },
);

async function brandMediaFixture(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  const selection = {
    workspaceId: f.scope.workspaceId,
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const view: BrandMediaWorkspaceBootstrapResult = {
    identity: {
      ...selection,
      personId: f.original.actor.id,
      organizationId: f.scope.organizationId,
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
    },
    bindingRevision: 3,
    context: {
      brands: [],
      truncated: false,
      publicationPlatforms: ['wechat', 'xiaohongshu'],
    },
    calendar: { view: 'calendar', items: [], complete: true },
    root: {
      ...selection,
      personId: f.original.actor.id,
      organizationId: f.scope.organizationId,
      vmId: f.vmId,
      nativeWorkspaceId: 'native-workspace',
      nativeSessionId: 'native-session',
    },
  };
  const assertLive = vi.fn();
  const bootstrap = vi.fn<
    NonNullable<DEntryAccountDocument['brandMediaBootstrap']>
  >(async (_context, _input, _active, publish) => publish(view, assertLive));
  f.document.brandMediaBootstrap = bootstrap;
  const peer = f.connect(true);
  const directory = once(peer, 'message');
  await once(peer, 'open');
  const [encoded] = await directory;
  const { brandMediaConnectionId } = JSON.parse(
    String(encoded).slice(accountFramePrefix.length),
  );
  expect(brandMediaConnectionId).toMatch(/^[a-f0-9-]{36}$/);
  const input = {
    selection,
    navigation: { connectionId: brandMediaConnectionId, sequence: 1 },
    calendar: { month: '2026-11', timezone: 'UTC' },
  };
  t.onTestFinished(async () => {
    peer.terminate();
  });
  return { ...f, selection, view, assertLive, bootstrap, peer, input };
}

it('delivers BrandMedia only under the original account login and only for the requested employee and thread', async (t) => {
  const f = await brandMediaFixture(t);
  const { selection, view, assertLive, bootstrap, peer, input } = f;
  expect(
    (
      await f.post(
        'brand-media-bootstrap',
        input,
        'Bearer fixture-another-web-session',
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await f.post('brand-media-bootstrap', {
        ...input,
        selection: { ...selection, workspaceId: randomUUID() },
      })
    ).status,
  ).toBe(404);
  expect(bootstrap).not.toHaveBeenCalled();

  const accepted = await f.post('brand-media-bootstrap', input);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual(view);
  expect(assertLive).toHaveBeenCalledOnce();

  const stale = await f.post('brand-media-bootstrap', {
    ...input,
    navigation: { ...input.navigation, sequence: 2 },
    selection: { ...selection, threadId: randomUUID() },
  });
  expect(stale.status).toBe(404);
  expect(await stale.json()).not.toHaveProperty('calendar');
  expect(assertLive).toHaveBeenCalledOnce();

  const authBegan = deferred<void>();
  const authRelease = deferred<void>();
  f.authenticate.mockImplementationOnce(async () => {
    authBegan.resolve();
    await authRelease.promise;
    return f.original;
  });
  const older = f.post('brand-media-bootstrap', {
    ...input,
    navigation: { ...input.navigation, sequence: 3 },
  });
  try {
    await authBegan.promise;
    expect(
      (
        await f.post('brand-media-bootstrap', {
          ...input,
          navigation: { ...input.navigation, sequence: 4 },
        })
      ).status,
    ).toBe(200);
  } finally {
    authRelease.resolve();
  }
  expect((await older).status).toBe(404);
  expect(assertLive).toHaveBeenCalledTimes(2);

  const pendingRead = deferred<void>();
  const releaseRead = deferred<void>();
  bootstrap.mockImplementationOnce(async (_ctx, _input, _signal, publish) => {
    pendingRead.resolve();
    await releaseRead.promise;
    publish(view, assertLive);
  });
  const pending = f.post('brand-media-bootstrap', {
    ...input,
    navigation: { ...input.navigation, sequence: 5 },
  });
  try {
    await pendingRead.promise;
    const closed = once(peer, 'close');
    peer.terminate();
    await closed;
    await vi.waitFor(() =>
      expect(bootstrap.mock.lastCall?.[2].aborted).toBe(true),
    );
    releaseRead.resolve();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty('calendar');
    expect(assertLive).toHaveBeenCalledTimes(2);
    const reconnect = f.connect(true);
    const [frame] = await once(reconnect, 'message');
    const nextId = JSON.parse(
      String(frame).slice(accountFramePrefix.length),
    ).brandMediaConnectionId;
    expect(nextId).not.toBe(input.navigation.connectionId);
    expect(
      (
        await f.post('brand-media-bootstrap', {
          ...input,
          navigation: { ...input.navigation, sequence: 6 },
        })
      ).status,
    ).toBe(404);
    expect(assertLive).toHaveBeenCalledTimes(2);
    reconnect.terminate();
  } finally {
    releaseRead.resolve();
    await Promise.allSettled([pending]);
  }
});

it('withholds BrandMedia if the signed portal login expires before the response', async (t) => {
  const f = await brandMediaFixture(t);
  const portalExpiresAt = Date.now() + 60_000;
  f.bootstrap.mockImplementationOnce(
    async (_context, _input, _signal, publish) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(portalExpiresAt);
      try {
        publish(f.view, f.assertLive);
      } finally {
        clock.mockRestore();
      }
    },
  );
  const result = await f.post('brand-media-bootstrap', {
    ...f.input,
    portalExpiresAt,
  });
  expect(result.status).toBe(401);
  expect(await result.json()).not.toHaveProperty('calendar');
  expect(f.assertLive).not.toHaveBeenCalled();
});

it.for([
  {
    failure: new database.EmployeeInstanceError('instance_archived'),
    status: 409,
    code: 'EMPLOYEE_INSTANCE_ARCHIVED',
  },
  {
    failure: new database.EmployeeModuleError('module_version_conflict'),
    status: 409,
    code: 'VERSION_CONFLICT',
  },
  {
    failure: new database.EmployeeModuleError('module_unavailable'),
    status: 403,
    code: 'AUTHORIZATION_DENIED',
  },
  {
    failure: new database.DEntryAccountHostLeaseBusy(),
    status: 503,
    code: 'DEPENDENCY_UNAVAILABLE',
  },
])(
  'preserves the BrandMedia rejection $code',
  async ({ failure, status, code }, t) => {
    const f = await brandMediaFixture(t);
    f.bootstrap.mockRejectedValueOnce(failure);
    const result = await f.post('brand-media-bootstrap', f.input);
    expect(result.status).toBe(status);
    expect(result.headers.has('x-allrice-account-renew')).toBe(false);
    expect(await result.json()).toMatchObject({ error: { code } });
    expect(f.assertLive).not.toHaveBeenCalled();
  },
);

it('requests a new account carrier if the exact Host changes before BrandMedia publication', async (t) => {
  const f = await brandMediaFixture(t);
  f.bootstrap.mockRejectedValueOnce(new database.DEntryAccountHostFenceError());
  const result = await f.post('brand-media-bootstrap', f.input);
  expect(result.status).toBe(409);
  expect(result.headers.get('x-allrice-account-renew')).toBe('1');
  expect(await result.json()).toEqual({ state: 'renew' });
  expect(f.assertLive).not.toHaveBeenCalled();
});

it('withholds an employee rejection when the original login is lost at publication', async (t) => {
  const f = await brandMediaFixture(t);
  f.bootstrap.mockRejectedValueOnce(
    new database.EmployeeInstanceError('instance_archived'),
  );
  vi.mocked(
    database.publishDEntryBrandMediaLoginReceipt,
  ).mockImplementationOnce(async (_ctx, _active, publish) => {
    publish(() => {
      throw new DataAccessError('authentication_required');
    });
  });
  const response = await f.post('brand-media-bootstrap', f.input);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    error: { code: 'AUTHENTICATION_REQUIRED' },
  });
});

it('allows only the latest BrandMedia intent to renew after the shared Host stops', async (t) => {
  const f = await brandMediaFixture(t);
  const first = deferred<void>();
  const second = deferred<void>();
  const released = deferred<void>();
  f.bootstrap
    .mockImplementationOnce(async () => {
      first.resolve();
      await released.promise;
      f.revoke.signal.throwIfAborted();
    })
    .mockImplementationOnce(async () => {
      second.resolve();
      await released.promise;
      f.revoke.signal.throwIfAborted();
    });
  const old = f.post('brand-media-bootstrap', f.input);
  try {
    await first.promise;
    const latest = f.post('brand-media-bootstrap', {
      ...f.input,
      navigation: { ...f.input.navigation, sequence: 2 },
    });
    await second.promise;
    f.revoke.abort(new DEntryNativeUnavailable());
    released.resolve();
    const [displaced, current] = await Promise.all([old, latest]);
    expect(displaced.status).toBe(404);
    expect(displaced.headers.has('x-allrice-account-renew')).toBe(false);
    expect(current.status).toBe(409);
    expect(current.headers.get('x-allrice-account-renew')).toBe('1');
  } finally {
    released.resolve();
    await Promise.allSettled([old]);
  }
});

it('stops observing a pending BrandMedia authentication when its physical mux disconnects', async (t) => {
  const f = await brandMediaFixture(t);
  const began = deferred<void>();
  const finish = deferred<void>();
  f.authenticate.mockImplementationOnce(async () => {
    began.resolve();
    await finish.promise;
    return f.original;
  });
  const opening = f.post('brand-media-bootstrap', f.input);
  try {
    await began.promise;
    f.peer.terminate();
    const response = await opening;
    expect(response.status).toBe(503);
    expect(f.bootstrap).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await Promise.allSettled([opening]);
  }
});

it('renews a current BrandMedia login when its exact Host is lost during the initial authority read', async (t) => {
  const f = await brandMediaFixture(t);
  const began = deferred<void>();
  const finish = deferred<void>();
  f.authenticate.mockImplementationOnce(async () => {
    began.resolve();
    await finish.promise;
    return f.original;
  });
  const opening = f.post('brand-media-bootstrap', f.input);
  try {
    await began.promise;
    f.revoke.abort(new DEntryNativeUnavailable());
    const response = await opening;
    expect(response.status).toBe(409);
    expect(response.headers.get('x-allrice-account-renew')).toBe('1');
    expect(f.bootstrap).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await Promise.allSettled([opening]);
  }
});

it('joins the renewal cutover check before closing the owner after a BrandMedia client leaves', async (t) => {
  const f = await brandMediaFixture(t);
  const started = deferred<void>();
  const login = deferred<void>();
  const holdingCutover = deferred<void>();
  const releaseCutover = deferred<void>();
  const stop = new AbortController();
  f.authenticate.mockImplementationOnce(async () => {
    started.resolve();
    await login.promise;
    return f.original;
  });
  f.assertOpen.mockImplementationOnce(async (signal) => {
    holdingCutover.resolve();
    await releaseCutover.promise;
    signal!.throwIfAborted();
  });
  const opening = f.post(
    'brand-media-bootstrap',
    f.input,
    f.bearer,
    stop.signal,
  );
  void opening.catch(() => {});
  let closed = false;
  try {
    await started.promise;
    f.revoke.abort(new DEntryNativeUnavailable());
    await holdingCutover.promise;
    stop.abort();
    const closing = f.shutdown().then(() => {
      closed = true;
    });
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    await nextTurn();
    expect(closed).toBe(false);
    releaseCutover.resolve();
    await closing;
    expect(closed).toBe(true);
  } finally {
    login.resolve();
    releaseCutover.resolve();
    await Promise.allSettled([opening]);
  }
});

it('withholds a retired account renewal from an unrecognized BrandMedia ticket', async (t) => {
  const f = await brandMediaFixture(t);
  f.owner.lookup = () => undefined;
  f.owner.expired = () => f.document;
  const displaced = { connectionId: randomUUID(), sequence: 1 };
  const bootstrap = await f.post('brand-media-bootstrap', {
    ...f.input,
    navigation: displaced,
  });
  const select = await f.post('select', {
    selection: f.selection,
    navigation: displaced,
  });
  for (const reply of [bootstrap, select]) {
    expect(reply.status).toBe(404);
    expect(reply.headers.has('x-allrice-account-renew')).toBe(false);
  }
});

it('stops observing a pending opt-in select when Worker closes its mux', async (t) => {
  const f = await fixture(t);
  const closeMux = deferred<void>();
  const began = deferred<void>();
  const finish = deferred<void>();
  f.setMux(async () => {
    await closeMux.promise;
    throw new DEntryNativeUnavailable();
  });
  const peer = f.connect(true);
  const [frame] = await once(peer, 'message');
  const { brandMediaConnectionId } = JSON.parse(
    String(frame).slice(accountFramePrefix.length),
  );
  f.authenticate.mockImplementationOnce(async () => {
    began.resolve();
    await finish.promise;
    return f.original;
  });
  const selecting = f.post('select', {
    selection: {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
    },
    navigation: { connectionId: brandMediaConnectionId, sequence: 1 },
  });
  try {
    await began.promise;
    closeMux.resolve();
    expect((await selecting).status).toBe(503);
  } finally {
    closeMux.resolve();
    finish.resolve();
    peer.terminate();
    await Promise.allSettled([selecting]);
  }
});

it('discards an earlier navigation while the latest eligible intent is still checking the employee', async (t) => {
  const f = await brandMediaFixture(t);
  const started = deferred<void>();
  const release = deferred<void>();
  const latestAuthentication = deferred<void>();
  const validateLatest = deferred<void>();
  f.bootstrap.mockImplementationOnce(
    async (_context, _input, _signal, publish) => {
      started.resolve();
      await release.promise;
      publish(f.view, f.assertLive);
    },
  );
  const earlier = f.post('brand-media-bootstrap', f.input);
  try {
    await started.promise;
    f.authenticate.mockImplementationOnce(async () => {
      latestAuthentication.resolve();
      await validateLatest.promise;
      return f.original;
    });
    f.bootstrap.mockRejectedValueOnce(
      new database.EmployeeModuleError('module_unavailable'),
    );
    const latest = f.post('brand-media-bootstrap', {
      ...f.input,
      navigation: { ...f.input.navigation, sequence: 2 },
      selection: {
        ...f.selection,
        employeeInstanceId: randomUUID(),
        threadId: randomUUID(),
      },
    });
    await latestAuthentication.promise;
    release.resolve();
    expect((await earlier).status).toBe(404);
    expect(f.assertLive).not.toHaveBeenCalled();
    validateLatest.resolve();
    expect((await latest).status).toBe(403);
  } finally {
    release.resolve();
    validateLatest.resolve();
    await Promise.allSettled([earlier]);
  }
});

it('withholds the first directory frame when the signed portal expires during assembly', async (t) => {
  const f = await fixture(t);
  const expiresAt = Date.now() + 60_000;
  const clock = vi.spyOn(Date, 'now');
  f.readDirectory.mockImplementationOnce(async () => {
    clock.mockReturnValue(expiresAt);
    return f.directory;
  });
  const peer = f.connect(true, expiresAt);
  const receive = vi.fn();
  peer.on('message', receive);
  try {
    expect((await once(peer, 'close'))[0]).toBe(4401);
    expect(receive).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    peer.terminate();
  }
});

it('keeps the original cutover check for a legacy select without a navigation ticket', async (t) => {
  const f = await fixture(t);
  const selection = {
    workspaceId: f.scope.workspaceId,
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const committed = vi.fn();
  const receipt = {
    threadId: selection.threadId,
    directory: {
      ...f.directory,
      roots: [
        {
          ...selection,
          personId: f.original.actor.id,
          organizationId: f.scope.organizationId,
          vmId: f.vmId,
          nativeWorkspaceId: 'workspace',
          nativeSessionId: 'root',
        },
      ],
    },
  };
  f.document.select = async (_context, _input, _signal, publish) => {
    await publish!(receipt, committed);
    return receipt;
  };

  const response = await f.post('select', {
    selection: {
      workspaceId: selection.workspaceId.toUpperCase(),
      employeeInstanceId: selection.employeeInstanceId.toUpperCase(),
      threadId: selection.threadId.toUpperCase(),
    },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(receipt);
  expect(f.assertOpen.mock.calls).toEqual([[undefined], [undefined]]);
  expect(committed).toHaveBeenCalledOnce();

  const retry = await f.post('select', {
    selection: {
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
    },
    operationId: receipt.threadId.toUpperCase(),
  });
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(receipt);
});

it('rejects a select from the previous legacy peer at focus commit after the new carrier attaches', async (t) => {
  const f = await fixture(t);
  const legacy = f.connect();
  await once(legacy, 'message');
  const started = deferred<void>();
  const release = deferred<void>();
  const committed = vi.fn();
  f.document.select = async (_context, { selection }, _signal, publish) => {
    started.resolve();
    await release.promise;
    const { threadId } = selection;
    const receipt = {
      threadId: threadId!,
      directory: {
        ...f.directory,
        roots: [
          {
            ...selection,
            threadId: threadId!,
            personId: f.original.actor.id,
            organizationId: f.scope.organizationId,
            vmId: f.vmId,
            nativeWorkspaceId: 'workspace',
            nativeSessionId: 'root',
          },
        ],
      },
    };
    await publish!(receipt, committed);
    return receipt;
  };
  const pending = f.post('select', {
    selection: {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
    },
  });
  try {
    await started.promise;
    const closed = once(legacy, 'close');
    legacy.terminate();
    await closed;
    await vi.waitFor(() =>
      expect(f.setConnected).toHaveBeenLastCalledWith(false),
    );
    const next = f.connect(true);
    t.onTestFinished(async () => next.terminate());
    await once(next, 'message');
    release.resolve();
    expect((await pending).status).toBe(404);
    expect(committed).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    legacy.terminate();
    await Promise.allSettled([pending]);
  }
});

it('rejects legacy selection when the opt-in peer attaches during its original login check', async (t) => {
  const f = await fixture(t);
  const legacy = f.connect();
  await once(legacy, 'message');
  const started = deferred<void>();
  const resume = deferred<void>();
  const select = vi.spyOn(f.document, 'select');
  f.authenticate.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return f.original;
  });
  const pending = f.post('select', {
    selection: {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
    },
  });
  try {
    await started.promise;
    const closed = once(legacy, 'close');
    legacy.terminate();
    await closed;
    await vi.waitFor(() =>
      expect(f.setConnected).toHaveBeenLastCalledWith(false),
    );
    const latest = f.connect(true);
    t.onTestFinished(async () => latest.terminate());
    await once(latest, 'message');
    resume.resolve();
    expect((await pending).status).toBe(404);
    expect(select).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    legacy.terminate();
    await Promise.allSettled([pending]);
  }
});

it('answers cold document and status requests without publishing the native document', async (t) => {
  const f = await fixture(t);
  const prepare = vi.fn<NonNullable<DEntryAccountWorkbenchOwner['prepare']>>(
    async () => ({ state: 'preparing' }),
  );
  const bootstrap = vi.spyOn(f.owner, 'bootstrap');
  f.owner.prepare = prepare;
  const selection = {
    workspaceId: f.scope.workspaceId,
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };

  const document = await f.post('bootstrap', { selection });
  expect(document.status).toBe(202);
  expect(await document.json()).toEqual({ state: 'preparing' });
  const poll = await f.post('prepare', { selection });
  expect(poll.status).toBe(200);
  expect(await poll.json()).toEqual({ state: 'preparing' });
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(bootstrap).not.toHaveBeenCalled();

  f.freeze();
  const revoked = await f.post('prepare', { selection });
  expect(revoked.status).toBe(404);
  expect(prepare).toHaveBeenCalledTimes(2);
});

it('retries document admission after the ready Host changes generations', async (t) => {
  const f = await fixture(t);
  f.owner.prepare = vi.fn(async () => ({ state: 'ready' as const }));
  vi.spyOn(f.owner, 'bootstrap').mockRejectedValueOnce(
    new PersonVmError('LEASE_LOST'),
  );
  const response = await f.post('bootstrap', {
    selection: {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
    },
  });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ state: 'preparing' });
  expect(f.owner.prepare).toHaveBeenCalledTimes(2);
});

it('uses the same account ID and exact original login for directory and native RPC', async (t) => {
  const f = await fixture(t);
  expect(
    await (await f.post('status', { workspaceId: f.scope.workspaceId })).json(),
  ).toEqual(f.directory);
  expect(
    (
      await f.post(
        'status',
        { workspaceId: f.scope.workspaceId },
        'Bearer fixture-another-web-session',
      )
    ).status,
  ).toBe(404);
  expect((await f.post('status', { workspaceId: randomUUID() })).status).toBe(
    404,
  );
  expect(
    (
      await f.post('rpc', {
        endpoint: 'session/events',
        envelope: JSON.stringify({
          type: 'client-request',
          method: 'session/prompt',
          rpcId: 'fixture-rpc',
          payload: {},
        }),
      })
    ).status,
  ).toBe(404);
  expect(f.rpc).not.toHaveBeenCalled();
  f.freeze();
  expect(
    (await f.post('status', { workspaceId: f.scope.workspaceId })).status,
  ).toBe(404);
});

it.for(['select', 'rpc'] as const)(
  'classifies carrier refusal after the document is bound (%s)',
  async (operation, t) => {
    const f = await fixture(t);
    const read = vi.fn(async () => {
      throw new AccountWorkbenchCarrierLoginDenied();
    });
    f.document.select = read;
    f.document.rpc = read;
    const fields =
      operation === 'select'
        ? {
            selection: {
              workspaceId: f.scope.workspaceId,
              employeeInstanceId: randomUUID(),
            },
          }
        : {
            endpoint: 'session/list',
            envelope: JSON.stringify({
              type: 'client-request',
              method: 'session/list',
              rpcId: 'bound-document-read',
              payload: {},
            }),
          };
    f.explainBrowserDenial.mockRejectedValueOnce(
      new DEntryAccountBrowserRevoked(),
    );
    const denied = await f.post(operation, fields);
    expect(denied.status).toBe(410);
    const expired = await f.post(operation, fields);
    expect(expired.status).toBe(401);
    expect(read).toHaveBeenCalledTimes(2);
    expect(f.explainBrowserDenial).toHaveBeenCalledTimes(2);
  },
);

it('reports an exact bound workspace withdrawal and hides a mismatched selector', async (t) => {
  const f = await fixture(t);
  f.authenticate.mockImplementation(async (_token, tenant) => {
    if (tenant?.workspaceId === f.scope.workspaceId)
      throw new IdentityError('tenant_context_invalid');
    return f.original;
  });
  const fields = {
    endpoint: 'session/list',
    envelope: JSON.stringify({
      type: 'client-request',
      method: 'session/list',
      rpcId: 'bound-workspace',
      payload: {},
    }),
  };
  expect(
    (await f.post('rpc', { ...fields, workspaceId: f.scope.workspaceId }))
      .status,
  ).toBe(410);
  expect(
    (await f.post('rpc', { ...fields, workspaceId: randomUUID() })).status,
  ).toBe(404);
  expect(f.rpc).not.toHaveBeenCalled();
});

it.for([
  {
    endpoint: 'session/rename',
    args: { request: { sessionId: 'native-root', title: 'Title' } },
  },
  {
    endpoint: 'settings/mutate',
    args: {
      ns: 'ui-theme',
      ops: [{ op: 'set', path: ['preference'], value: 'light' }],
    },
  },
  {
    endpoint: 'settings/mutate',
    args: {
      ns: 'ui-chat',
      ops: [{ op: 'set', path: ['performanceUsage'], value: 'detailed' }],
    },
  },
])(
  'joins an admitted $endpoint after the client disconnects while retaining the document fence',
  async ({ endpoint, args }, t) => {
    const f = await fixture(t);
    const admitted = deferred<AbortSignal>();
    const finish = deferred<void>();
    const client = new AbortController();
    f.rpc.mockImplementationOnce(async (_context, _request, signal) => {
      admitted.resolve(signal);
      await finish.promise;
      signal.throwIfAborted();
      return Response.json({ native: true });
    });
    const reply = f.post(
      'rpc',
      {
        endpoint,
        envelope: JSON.stringify({
          type: 'client-request',
          method: endpoint,
          rpcId: 'fixture-write',
          payload: { args },
        }),
      },
      undefined,
      client.signal,
    );
    const disconnected = expect(reply).rejects.toMatchObject({
      name: 'AbortError',
    });
    try {
      const write = await admitted.promise;
      client.abort();
      await disconnected;
      await vi.waitFor(() => expect(f.responseClosed).toHaveBeenCalledOnce());
      expect(write.aborted).toBe(false);
      f.revoke.abort();
      expect(write.aborted).toBe(true);
    } finally {
      finish.resolve();
    }
  },
);

it.for(['document', 'guest-control', 'delivery'] as const)(
  'cancels a disconnected Team status read in %s without revoking the document',
  async (phase, t) => {
    const f = await fixture(t);
    const admitted = deferred();
    const cancelled = deferred<unknown>();
    const log = vi.spyOn(console, 'info');
    t.onTestFinished(() => {
      log.mockRestore();
    });
    const waitForDisconnect = async (signal: AbortSignal) => {
      admitted.resolve();
      await once(signal, 'abort');
      cancelled.resolve(signal.reason);
      signal.throwIfAborted();
    };
    if (phase === 'document')
      f.assertCurrent.mockImplementationOnce(async (_context, signal) =>
        waitForDisconnect(signal),
      );
    else
      f.rpc.mockImplementationOnce(async (_context, _request, signal) => {
        if (phase === 'guest-control') await waitForDisconnect(signal);
        else
          f.assertCurrent.mockImplementationOnce(async (_context, checking) =>
            waitForDisconnect(checking),
          );
        return Response.json({ native: true });
      });
    const client = new AbortController();
    const endpoint = 'allrice-delegation/access';
    const read = f.post(
      'rpc',
      {
        endpoint,
        envelope: JSON.stringify({
          type: 'client-request',
          method: endpoint,
          rpcId: 'fixture-team-status',
          payload: { args: { sessionId: 'fixture-session' } },
        }),
      },
      undefined,
      client.signal,
    );
    const stopped = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await admitted.promise;
    client.abort();
    await stopped;
    await expect(cancelled.promise).resolves.toMatchObject({
      name: 'AbortError',
      message: 'Account workbench client disconnected',
    });
    if (phase !== 'guest-control')
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[person-vm] account Team read cancelled',
        { phase, reason: 'CLIENT_DISCONNECTED', elapsedMs: expect.any(Number) },
      );
    expect(f.revoke.signal.aborted).toBe(false);
  },
);

it('classifies a frozen Team status read as temporarily unavailable', async (t) => {
  const f = await fixture(t);
  f.rpc.mockRejectedValueOnce(new DEntryA2WriteFrozenError());
  const endpoint = 'allrice-delegation/access';
  const response = await f.post('rpc', {
    endpoint,
    envelope: JSON.stringify({
      type: 'client-request',
      method: endpoint,
      rpcId: 'fixture-team-freeze',
      payload: { args: { sessionId: 'fixture-session' } },
    }),
  });
  expect(response.status).toBe(503);
  await response.text();
  expect(f.revoke.signal.aborted).toBe(false);
});

it('renews an exact retired document during a transient RPC receipt read', async (t) => {
  const f = await fixture(t);
  const reading = deferred();
  f.rpc.mockImplementationOnce(async () => {
    f.assertCurrent.mockImplementationOnce(async () => {
      reading.resolve();
      throw new AccountAuthorityLeaseBusy();
    });
    return Response.json({ native: true });
  });
  const running = f.post('rpc', {
    endpoint: 'settings/describe',
    envelope: JSON.stringify({
      type: 'client-request',
      method: 'settings/describe',
      rpcId: 'test',
      payload: { args: {} },
    }),
  });
  await reading.promise;
  await nextTurn();
  f.revoke.abort(new PersonVmError('PROVIDER_FAILED'));
  const response = await running;
  expect(response.status).toBe(409);
  expect(response.headers.get('x-allrice-account-renew')).toBe('1');
  expect(f.rpc).toHaveBeenCalledOnce();
});

it('publishes one directory on the account socket, rejects the second physical peer, and revokes the original', async (t) => {
  const f = await fixture(t);
  const first = f.connect();
  const [data] = await once(first, 'message');
  expect(data.toString()).toContain('allrice-account-v1 {"type":"directory"');
  expect(f.authenticate.mock.calls.at(-1)?.[3]).toEqual({
    recordActivity: false,
    reportAccountDisabled: true,
  });
  const second = f.connect();
  await expect(once(second, 'open')).rejects.toThrow('404');
  expect(f.setConnected.mock.calls).toEqual([[true]]);
  const closed = once(first, 'close');
  f.revoke.abort(new DataAccessError('authorization_denied'));
  const [code] = await closed;
  expect(code).toBe(4403);
  await vi.waitFor(() =>
    expect(f.setConnected.mock.calls).toEqual([[true], [false]]),
  );
});

it.each(['disconnect', 'logout', 'revoke'] as const)(
  'only holds browser presence while the socket is authenticated (%s)',
  async (end) => {
    const f = await fixture({ onTestFinished });
    const peer = f.connect();
    await once(peer, 'message');
    const pong = once(peer, 'pong');
    peer.ping('different keepalive');
    await pong;
    expect(f.observeBrowserPresence).not.toHaveBeenCalled();
    const marked = deferred<AbortSignal>();
    f.observeBrowserPresence.mockImplementationOnce(marked.resolve);
    peer.ping(accountBrowserPresencePing);
    const presence = await marked.promise;
    expect(presence.aborted).toBe(false);
    expect(f.authenticate.mock.calls.at(-1)?.[3]).toEqual({
      recordActivity: false,
      reportAccountDisabled: true,
    });

    // A transient authority failure issues no proof and leaves the carrier
    // open for its normal recovery and the next authenticated heartbeat.
    const checked = deferred();
    f.assertBrowserEligible.mockImplementationOnce(async () => {
      checked.resolve();
      throw Error('fixture authority read unavailable');
    });
    peer.ping(accountBrowserPresencePing);
    await checked.promise;
    await nextTurn();
    expect(peer.readyState).toBe(WebSocket.OPEN);
    expect(f.observeBrowserPresence).toHaveBeenCalledOnce();

    const closed = once(peer, 'close');
    if (end === 'disconnect') peer.close();
    else if (end === 'revoke')
      f.revoke.abort(new DataAccessError('authorization_denied'));
    else {
      f.assertBrowserEligible.mockRejectedValueOnce(
        new DataAccessError('authentication_required'),
      );
      peer.ping(accountBrowserPresencePing);
    }
    const [code] = await closed;
    if (end === 'logout') expect(code).toBe(4401);
    if (end === 'revoke') expect(code).toBe(4403);
    await vi.waitFor(() => expect(presence.aborted).toBe(true));
    expect(f.observeBrowserPresence).toHaveBeenCalledOnce();
  },
);

it('retires only the admitted document under its original login', async (t) => {
  const f = await fixture(t);
  const body = { workspaceId: f.scope.workspaceId };
  expect(
    (await f.post('retire', body, 'Bearer fixture-another-web-session')).status,
  ).toBe(404);
  expect((await f.post('retire', { workspaceId: randomUUID() })).status).toBe(
    404,
  );
  expect(f.retire).not.toHaveBeenCalled();
  const open = f.connect();
  await once(open, 'message');
  const closed = once(open, 'close');
  expect((await f.post('retire', body)).status).toBe(204);
  expect(f.retire).toHaveBeenCalledOnce();
  expect((await closed)[0]).toBe(4403);
});

it.each([
  ['transient carrier failure', new PersonVmError('PROVIDER_FAILED'), 1011],
  ['withdrawn lease', new PersonVmError('LEASE_LOST'), 1011],
  ['verified Host replacement', new DEntryNativeHostReplaced(), 1012],
] as const)(
  'reauthorizes the fenced document after %s',
  async (_case, cause, code) => {
    const f = await fixture({ onTestFinished });
    const peer = f.connect();
    await once(peer, 'message');
    const frames = vi.fn();
    peer.on('message', frames);
    const closed = once(peer, 'close');
    f.revoke.abort(cause);
    expect((await closed)[0]).toBe(code);
    expect(frames).not.toHaveBeenCalled();
    const refresh = await f.post('status', {
      workspaceId: f.scope.workspaceId,
    });
    expect(refresh.status).toBe(409);
    expect(refresh.headers.get('x-allrice-account-renew')).toBe('1');
  },
);

it('only renews recently lost documents for the original authenticated login', async (t) => {
  const f = await fixture(t);
  f.owner.lookup = () => undefined;
  f.owner.expired = (id) =>
    id === f.scope.accountId
      ? {
          scope: f.scope,
          loginSessionId: f.original.sessionId,
          personId: f.original.actor.id,
        }
      : undefined;
  const request = { workspaceId: f.scope.workspaceId };
  const status = await f.post('status', request);
  expect(status.status).toBe(409);
  expect(await status.json()).toEqual({ state: 'renew' });
  const settings = await f.post('rpc', {
    workspaceId: f.scope.workspaceId.toUpperCase(),
    endpoint: 'settings/describe',
    envelope: JSON.stringify({
      type: 'client-request',
      method: 'settings/describe',
      rpcId: 'test',
      payload: { args: {} },
    }),
  });
  expect(settings.status).toBe(409);
  expect(settings.headers.get('x-allrice-account-renew')).toBe('1');
  expect(
    (
      await f.post('rpc', {
        workspaceId: randomUUID(),
        endpoint: 'settings/describe',
        envelope: JSON.stringify({
          type: 'client-request',
          method: 'settings/describe',
          rpcId: 'test',
          payload: { args: {} },
        }),
      })
    ).status,
  ).toBe(404);
  expect(
    (await f.post('rpc', { endpoint: 'settings/describe', envelope: '{' }))
      .status,
  ).toBe(400);
  expect(f.rpc).not.toHaveBeenCalled();
  expect(
    (await f.post('status', request, 'Bearer another-web-session')).status,
  ).toBe(404);
  expect(
    (await f.post('status', { ...request, accountId: randomUUID() })).status,
  ).toBe(404);
  expect((await f.post('status', { workspaceId: randomUUID() })).status).toBe(
    404,
  );
  f.authenticate.mockImplementation(async (_token, tenant) => {
    if (tenant?.workspaceId === f.scope.workspaceId)
      throw new IdentityError('tenant_context_invalid');
    return f.original;
  });
  const revokedStatus = await f.post('status', request);
  expect(revokedStatus.status).toBe(403);
  expect(revokedStatus.headers.has('x-allrice-account-renew')).toBe(false);
  const revokedSelection = await f.post('select', {
    selection: {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
    },
  });
  expect(revokedSelection.status).toBe(410);
  expect(revokedSelection.headers.has('x-allrice-account-renew')).toBe(false);
  expect(
    (await f.post('status', { ...request, accountId: randomUUID() })).status,
  ).toBe(404);
  f.freeze();
  expect((await f.post('status', request)).status).toBe(404);
});

it.for([
  { frozen: false, failure: 'none', status: 409 },
  { frozen: true, failure: 'none', status: 404 },
  { frozen: false, failure: 'thrown', status: 503 },
  { frozen: false, failure: 'retained-reply', status: 409 },
  { frozen: true, failure: 'retained-reply', status: 404 },
])(
  'rechecks cutover and the exact $failure failure on an in-flight settings write (HTTP $status)',
  async ({ frozen, failure, status }, t) => {
    const f = await fixture(t);
    const admitted = deferred();
    f.rpc.mockImplementationOnce(async (_context, _request, signal) => {
      admitted.resolve();
      await once(signal, 'abort');
      if (failure === 'thrown') throw new PersonVmError('CLEANUP_INCOMPLETE');
      if (failure === 'retained-reply') {
        const reply = Response.json({ ok: false });
        accountRpcFailures.set(reply, new PersonVmError('CLEANUP_INCOMPLETE'));
        return reply;
      }
      signal.throwIfAborted();
      return Response.json({ ok: true });
    });
    const writing = f.post('rpc', {
      endpoint: 'settings/mutate',
      envelope: JSON.stringify({
        type: 'client-request',
        method: 'settings/mutate',
        rpcId: 'test',
        payload: {
          args: {
            ns: 'ui-theme',
            ops: [{ op: 'set', path: ['preference'], value: 'dark' }],
          },
        },
      }),
    });
    await admitted.promise;
    if (frozen) f.freeze();
    f.revoke.abort(new PersonVmError('PROVIDER_FAILED'));
    const response = await writing;
    expect(response.status).toBe(status);
    expect(response.headers.get('x-allrice-account-renew')).toBe(
      status === 409 ? '1' : null,
    );
    expect(f.rpc).toHaveBeenCalledOnce();
  },
);

it.for(['account', 'organization', 'workspace'] as const)(
  'refuses %s access through Worker status and RPC admission',
  async (kind, t) => {
    const f = await fixture(t);
    f.authenticate.mockImplementation(async (_token, target) => {
      if (
        kind === 'account' ||
        (kind === 'organization' &&
          target?.organizationId === f.scope.organizationId) ||
        target?.workspaceId === f.scope.workspaceId
      )
        throw new IdentityError(
          'tenant_context_invalid',
          f.original.sessionId!,
        );
      return f.original;
    });
    const reply = await f.post('status', { workspaceId: f.scope.workspaceId });
    expect(reply.status).toBe(403);
    expect(reply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
    expect(f.authenticate.mock.calls.map(([, target]) => target)).toEqual([
      undefined,
      { organizationId: f.scope.organizationId },
      ...(kind === 'workspace'
        ? [
            {
              organizationId: f.scope.organizationId,
              workspaceId: f.scope.workspaceId,
            },
          ]
        : []),
    ]);
    if (kind !== 'workspace') {
      f.owner.lookup = () => undefined;
      f.owner.expired = (id) =>
        id === f.scope.accountId ? f.document : undefined;
    }
    const rpc = await f.post('rpc', {
      endpoint: 'settings/describe',
      envelope: JSON.stringify({
        type: 'client-request',
        method: 'settings/describe',
        rpcId: 'withdrawn-before-admission',
        payload: { args: {} },
      }),
    });
    expect(rpc.status).toBe(410);
    expect(rpc.headers.has('x-allrice-entry-draft-scope')).toBe(false);
    expect(f.rpc).not.toHaveBeenCalled();
    const wrongAddress = await f.post('status', {
      workspaceId: randomUUID(),
    });
    expect(wrongAddress.status).toBe(404);
    expect(wrongAddress.headers.has('x-allrice-account-selection-denied')).toBe(
      false,
    );
    expect(wrongAddress.headers.has('x-allrice-entry-draft-scope')).toBe(false);
  },
);

it('cannot use one login’s first-hop withdrawal to disclose another owner', async (t) => {
  const f = await fixture(t);
  f.authenticate.mockRejectedValue(
    new IdentityError('tenant_context_invalid', randomUUID()),
  );
  const reply = await f.post('status', { workspaceId: f.scope.workspaceId });
  expect(reply.status).toBe(404);
  expect(reply.headers.has('x-allrice-account-selection-denied')).toBe(false);
  expect(reply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
});

it('delivers the same employee withdrawal on the initial mux and on /status', async (t) => {
  const f = await fixture(t);
  f.readDirectory.mockRejectedValue(new DEntryAccountDirectoryDenied());
  const peer = f.connect();
  const closed = once(peer, 'close');
  const frame = once(peer, 'message');
  await expect(frame.then(([message]) => String(message))).resolves.toBe(
    accountFramePrefix + JSON.stringify({ type: 'revoked' }),
  );
  expect((await closed)[0]).toBe(4403);
  const reply = await f.post('status', { workspaceId: f.scope.workspaceId });
  expect(reply.status).toBe(403);
  expect(reply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
});

it('rechecks a heartbeat denial before closing the document', async (t) => {
  const f = await fixture(t);
  const peer = f.connect();
  await once(peer, 'message');
  f.assertBrowserEligible.mockRejectedValueOnce(
    new DataAccessError('authorization_denied'),
  );
  f.explainBrowserDenial.mockRejectedValueOnce(
    new DEntryAccountBrowserRevoked(),
  );
  const frame = once(peer, 'message');
  const closed = once(peer, 'close');
  peer.ping(accountBrowserPresencePing);
  expect(String((await frame)[0])).toBe(
    accountFramePrefix + JSON.stringify({ type: 'revoked' }),
  );
  expect((await closed)[0]).toBe(4403);
  expect(f.explainBrowserDenial).toHaveBeenCalledOnce();
});

it('reads terminal uplink in order without a login activity write per key', async (t) => {
  const f = await fixture(t);
  const received = deferred();
  const inputs: unknown[] = [];
  f.setMux(async (bridge) => {
    for await (const frame of bridge.incoming) {
      if (frame.type !== 'cancel')
        await bridge.current(bridge.signal, { observe: true });
      inputs.push(frame);
      if (inputs.length === 3) received.resolve();
    }
  });
  const peer = f.connect();
  await once(peer, 'message');
  expect(f.authenticate.mock.calls.map((call) => call[3])).toEqual([
    { recordActivity: false, reportAccountDisabled: true },
    { recordActivity: false, reportAccountDisabled: true },
    { recordActivity: false, reportAccountDisabled: true },
  ]);
  const reads = f.authenticate.mock.calls.length;
  const frames = [
    {
      type: 'item',
      streamId: 'terminal',
      value: { type: 'write', data: 'a', sequence: 1 },
    },
    {
      type: 'item',
      streamId: 'terminal',
      value: { type: 'write', data: 'b', sequence: 2 },
    },
    { type: 'cancel', streamId: 'terminal' },
  ];
  frames.forEach((frame) => peer.send(JSON.stringify(frame)));
  await received.promise;
  expect(inputs).toEqual(frames);
  expect(f.authenticate.mock.calls.slice(reads).map((call) => call[3])).toEqual(
    [
      { recordActivity: false, reportAccountDisabled: true },
      { recordActivity: false, reportAccountDisabled: true },
    ],
  );

  f.authenticate.mockResolvedValue(null);
  const closed = once(peer, 'close');
  peer.send(JSON.stringify(frames[0]));
  expect((await closed)[0]).toBe(4401);
  expect(inputs).toEqual(frames);
});

it('writes observed follow frames on the real socket with no new login reads', async (t) => {
  const f = await fixture(t);
  let socket!: Parameters<DEntryAccountDocument['mux']>[0];
  f.setMux(async (bridge) => {
    socket = bridge;
    for await (const message of bridge.incoming) expect(message).toBeDefined();
  });
  const peer = f.connect();
  await once(peer, 'message');
  await vi.waitFor(() => expect(socket).toBeDefined());
  const reads = f.authenticate.mock.calls.length;
  const observed = vi.fn();
  const frame = JSON.stringify({ type: 'item', streamId: 'follow', value: 1 });
  const received = once(peer, 'message');
  await socket.send(frame, observed);
  expect(String((await received)[0])).toBe(frame);
  expect(observed).toHaveBeenCalledTimes(1);
  expect(f.authenticate.mock.calls.length).toBe(reads);

  const receivedAfterRevoke = vi.fn();
  peer.on('message', receivedAfterRevoke);
  observed.mockImplementation(() => {
    throw Error('follow revoked');
  });
  await expect(socket.send(frame, observed)).rejects.toThrow('follow revoked');
  const closed = once(peer, 'close');
  peer.close();
  await closed;
  expect(receivedAfterRevoke).not.toHaveBeenCalled();
});

it('lets one cancelled stream drop its end frame while another sends on the same socket', async (t) => {
  const f = await fixture(t);
  const joined = deferred();
  let socket!: Parameters<DEntryAccountDocument['mux']>[0];
  f.setMux(async (bridge) => {
    socket = bridge;
    joined.resolve();
    for await (const frame of bridge.incoming) expect(frame).toBeDefined();
  });
  const peer = f.connect();
  await once(peer, 'message');
  await joined.promise;
  const reading = deferred();
  f.assertCurrent.mockImplementationOnce(async () => {
    reading.resolve();
    throw new AccountAuthorityLeaseBusy();
  });
  const received = vi.fn();
  peer.on('message', received);
  const cancelled = new AbortController();
  const ending = socket.send(
    JSON.stringify({ type: 'end', streamId: 'cancelled' }),
    undefined,
    cancelled.signal,
  );
  const dropped = expect(ending).rejects.toHaveProperty('name', 'AbortError');
  await reading.promise;
  cancelled.abort();
  await dropped;
  const neighbor = JSON.stringify({ type: 'end', streamId: 'neighbor' });
  const next = once(peer, 'message');
  await socket.send(neighbor);
  expect(String((await next)[0])).toBe(neighbor);
  expect(received).toHaveBeenCalledOnce();
  expect(peer.readyState).toBe(WebSocket.OPEN);
});

it('keeps the socket authority read in its admitted context when an old VM operation notifies it', async (t) => {
  const f = await fixture(t);
  const operation = new AsyncLocalStorage<'finished-start'>();
  f.assertCurrent.mockImplementation(async () => {
    if (operation.getStore()) throw new PersonVmError('AUTHORIZATION_DENIED');
  });
  const joined = deferred();
  let socket!: Parameters<DEntryAccountDocument['mux']>[0];
  f.setMux(async (bridge) => {
    socket = bridge;
    joined.resolve();
    for await (const message of bridge.incoming) expect(message).toBeDefined();
  });
  const peer = f.connect();
  await once(peer, 'message');
  await joined.promise;
  await expect(
    operation.run('finished-start', () =>
      socket.current(socket.signal, { observe: true }),
    ),
  ).resolves.toMatchObject({ sessionId: expect.any(String) });
  const next = once(peer, 'message');
  await socket.send(JSON.stringify({ type: 'end', streamId: 'follow' }));
  expect(String((await next)[0])).toContain('"streamId":"follow"');
});

it('closes an idle carrier as signed out after its observed login is withdrawn', async (t) => {
  const f = await fixture(t);
  let socket!: Parameters<DEntryAccountDocument['mux']>[0];
  f.setMux(async (bridge) => {
    socket = bridge;
    for await (const message of bridge.incoming) expect(message).toBeDefined();
  });
  const peer = f.connect();
  await once(peer, 'message');
  await vi.waitFor(() => expect(socket).toBeDefined());
  f.authenticate.mockResolvedValue(null);
  const closed = once(peer, 'close');
  await expect(
    socket.current(socket.signal, { observe: true }),
  ).rejects.toMatchObject({
    code: 'authentication_required',
  });
  expect(f.authenticate.mock.calls.at(-1)?.[3]).toEqual({
    recordActivity: false,
    reportAccountDisabled: true,
  });
  expect((await closed)[0]).toBe(4401);
});

it('joins transport shutdown even if a signed-out peer has paused its close handshake', async (t) => {
  const f = await fixture(t);
  let socket!: Parameters<DEntryAccountDocument['mux']>[0];
  f.setMux(async (bridge) => {
    socket = bridge;
    for await (const message of bridge.incoming) expect(message).toBeDefined();
  });
  const peer = f.connect();
  await once(peer, 'message');
  await vi.waitFor(() => expect(socket).toBeDefined());
  peer.pause();
  try {
    f.authenticate.mockResolvedValue(null);
    await expect(
      socket.current(socket.signal, { observe: true }),
    ).rejects.toMatchObject({
      code: 'authentication_required',
    });
    await vi.waitFor(() =>
      expect(f.setConnected.mock.calls).toEqual([[true], [false]]),
    );
    const startedAt = performance.now();
    await f.shutdown();
    expect(performance.now() - startedAt).toBeLessThan(1000);
  } finally {
    peer.terminate();
  }
});

it('relays exact native upload bytes only for the admitted login and cutover', async (t) => {
  const f = await fixture(t);
  const sessionId = randomUUID();
  expect(await (await f.upload(sessionId)).json()).toEqual({
    ok: true,
    sessionId,
    bytes: [0, 255, 1, 2],
  });
  expect(
    (await f.upload(sessionId, 'Bearer fixture-another-web-session')).status,
  ).toBe(404);
  f.freeze();
  expect((await f.upload(sessionId)).status).toBe(404);
  expect(f.uploadAttachment).toHaveBeenCalledOnce();
});

it('reuses the server-minted attachment request ID in the response and Worker context', async (t) => {
  const f = await fixture(t);
  const sessionId = randomUUID();
  const callerId = randomUUID();
  const response = await fetch(f.attachmentUrl(sessionId), {
    method: 'POST',
    headers: {
      authorization: f.bearer,
      'content-type': 'application/octet-stream',
      'x-allrice-attachment-request-id': callerId,
    },
    body: Uint8Array.from([0, 255, 1, 2]),
  });
  const requestId = response.headers.get('x-allrice-attachment-request-id');
  expect(response.status).toBe(200);
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(requestId).not.toBe(callerId);
  expect(f.uploadAttachment.mock.calls[0]?.[0].requestId).toBe(requestId);
  const refused = await f.upload(
    sessionId,
    'Bearer fixture-another-web-session',
  );
  expect(refused.status).toBe(404);
  expect(await refused.json()).toMatchObject({
    error: {
      requestId: refused.headers.get('x-allrice-attachment-request-id'),
    },
  });
});

it('sends a definitive upload rejection while the browser still has to send bytes', async (t) => {
  const f = await fixture(t);
  f.uploadAttachment.mockImplementationOnce(
    async (_context, _request, body) => {
      const cutoff = new AbortController();
      const source = body(cutoff.signal)[Symbol.asyncIterator]();
      expect(await source.next()).toMatchObject({
        value: Buffer.from('first'),
      });
      const waiting = source.next();
      cutoff.abort();
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      throw new AccountAttachmentFailure('guest-http', 404);
    },
  );
  const sending = request(f.attachmentUrl(randomUUID()), {
    method: 'POST',
    headers: {
      authorization: f.bearer,
      'content-type': 'application/octet-stream',
    },
  });
  t.onTestFinished(async () => {
    sending.destroy();
  });
  const response = once(sending, 'response', {
    signal: AbortSignal.timeout(2000),
  });
  sending.write('first');
  const [reply] = await response;
  expect(reply.statusCode).toBe(404);
  expect(reply.headers['connection']).toBe('close');
  reply.resume();
  await once(reply, 'end');
});

it('joins a stalled upload when access to its document is withdrawn', async (t) => {
  const f = await fixture(t);
  const read = deferred<void>();
  const joined = deferred<void>();
  f.uploadAttachment.mockImplementationOnce(
    async (_context, _request, body) => {
      try {
        for await (const chunk of body(new AbortController().signal)) {
          expect(chunk).toEqual(Buffer.from('first'));
          read.resolve();
        }
      } finally {
        joined.resolve();
      }
    },
  );
  const interrupted = deferred<Error>();
  const sending = request(f.attachmentUrl(randomUUID()), {
    method: 'POST',
    headers: {
      authorization: f.bearer,
      'content-type': 'application/octet-stream',
    },
  });
  t.onTestFinished(async () => {
    sending.destroy();
  });
  sending.on('error', interrupted.resolve);
  sending.write('first');
  await read.promise;
  f.revoke.abort();
  expect(await interrupted.promise).toMatchObject({ code: 'ECONNRESET' });
  await joined.promise;
});

it('admits large prompt envelopes while keeping the ordinary RPC budget', async (t) => {
  const f = await fixture(t);
  function post(endpoint: 'session/prompt' | 'session/events') {
    const request = {
      sessionId: randomUUID(),
      requestId: randomUUID(),
      content: [
        {
          type: 'image',
          mediaType: 'image/png',
          data: 'A'.repeat(2 * 1024 * 1024),
        },
      ],
    };
    return f.post('rpc', {
      endpoint,
      envelope: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: endpoint,
        payload: { args: { request } },
      }),
    });
  }
  expect((await post('session/prompt')).status).toBe(200);
  expect((await post('session/events')).status).toBe(400);
  expect(f.rpc).toHaveBeenCalledOnce();
});

it.each([
  'workspaceFiles/readBytes',
  'session/list',
  'session/events',
  'session/attachment',
])(
  'drops buffered %s bytes when authority is lost before publication',
  async (endpoint) => {
    const f = await fixture({ onTestFinished });
    const started = deferred<void>();
    const permit = deferred<void>();
    let authorized = true;
    const release = vi.fn();
    const reply = new Response(
      new ReadableStream({
        async start(controller) {
          started.resolve();
          await permit.promise;
          controller.enqueue(Buffer.from('synthetic private resource bytes'));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'multipart/form-data; boundary=fixture' } },
    );
    accountResponseGuard.set(reply, {
      async verify() {
        if (!authorized) throw new DataAccessError('authorization_denied');
      },
      release,
    });
    f.rpc.mockResolvedValueOnce(reply);
    const result = f.post('rpc', {
      endpoint,
      envelope: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: endpoint,
        payload: { args: {} },
      }),
    });
    await started.promise;
    await vi.waitFor(() => expect(f.rpc).toHaveBeenCalledOnce());
    authorized = false;
    permit.resolve();
    const withheld = await result;
    expect(withheld.status).toBe(404);
    expect(await withheld.text()).not.toContain(
      'synthetic private resource bytes',
    );
    expect(release).toHaveBeenCalledOnce();
  },
);

it('writes the final team catalog published by the account response guard', async () => {
  const f = await fixture({ onTestFinished });
  const rpcId = randomUUID();
  const frame = (sessionIds: string[]) => ({
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: { items: sessionIds.map((sessionId) => ({ sessionId })) },
    },
  });
  const reply = Response.json(frame(['ordinary-root']));
  const final = frame(['ordinary-root', 'authorized-teammate']);
  const release = vi.fn();
  accountResponseGuard.set(reply, {
    async publish(write, signal) {
      signal.throwIfAborted();
      write(JSON.stringify(final));
    },
    release,
  });
  f.rpc.mockResolvedValueOnce(reply);
  const response = await f.post('rpc', {
    endpoint: 'session/list',
    envelope: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: 'session/list',
      payload: { args: {} },
    }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(final);
  expect(f.readDirectory).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it.for(['recovered', 'still unavailable', 'withdrawn'] as const)(
  'rechecks authority before one fresh session catalog read (%s)',
  async (outcome, t) => {
    const f = await fixture(t);
    const rpcId = randomUUID();
    const failed = {
      type: 'server-response',
      rpcId,
      result: {
        ok: false,
        error: {
          code: 'gateway/internal',
          message: 'PRINCIPAL_JOIN_UNKNOWN',
          details: {},
        },
      },
    };
    const ready = {
      type: 'server-response',
      rpcId,
      result: { ok: true, value: { items: [] } },
    };
    const checks = vi.fn(f.document.assertCurrent);
    f.document.assertCurrent = checks;
    let beforeRetry = 0;
    f.rpc.mockImplementationOnce(async () => {
      beforeRetry = checks.mock.calls.length;
      if (outcome === 'withdrawn')
        checks.mockRejectedValue(new DataAccessError('authorization_denied'));
      return Response.json(failed);
    });
    f.rpc.mockImplementationOnce(async () => {
      expect(checks.mock.calls.length).toBeGreaterThan(beforeRetry);
      return Response.json(outcome === 'recovered' ? ready : failed);
    });

    const response = await f.post('rpc', {
      endpoint: 'session/list',
      envelope: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: 'session/list',
        payload: { args: { _request: {} } },
      }),
    });
    if (outcome === 'withdrawn') {
      expect(response.ok).toBe(false);
      expect(f.rpc).toHaveBeenCalledOnce();
      return;
    }
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      outcome === 'recovered' ? ready : failed,
    );
    expect(f.rpc).toHaveBeenCalledTimes(2);
    expect(f.rpc.mock.calls[1]?.[1]).toBe(f.rpc.mock.calls[0]?.[1]);
  },
);

it('rechecks an independent catalog guard at the observed write', async () => {
  const f = await fixture({ onTestFinished });
  const root = {
    organizationId: f.scope.organizationId,
    workspaceId: f.scope.workspaceId,
    personId: f.original.actor.id,
    vmId: f.vmId,
    threadId: randomUUID(),
    employeeInstanceId: randomUUID(),
    nativeSessionId: 'retained-parent',
    nativeWorkspaceId: 'retained-workspace',
  };
  f.readDirectory.mockResolvedValue({ ...f.directory, roots: [root] });
  let authorized = true;
  const throughCommit = vi.fn(async () => {
    authorized = false;
  });
  const close = vi.fn(() => true);
  const subscription = vi
    .spyOn(database, 'subscribeDEntryScopedChanges')
    .mockResolvedValue({ throughCommit, close });
  onTestFinished(() => subscription.mockRestore());
  const rpcId = randomUUID();
  const reply = Response.json({
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: {
        items: [
          {
            sessionId: 'private-child',
            parentSessionId: root.nativeSessionId,
            origin: 'subagent',
            running: true,
            agentAvailable: true,
            blank: false,
            updatedAt: 1,
          },
        ],
      },
    },
  });
  const release = vi.fn();
  accountResponseGuard.set(reply, {
    async verify() {
      if (!authorized) throw new DataAccessError('authorization_denied');
    },
    release,
  });
  f.rpc.mockResolvedValueOnce(reply);
  const response = await f.post('rpc', {
    endpoint: 'session/list',
    envelope: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: 'session/list',
      payload: { args: {} },
    }),
  });
  expect(throughCommit).toHaveBeenCalled();
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain('private-child');
  expect(close).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it.each([
  ['with plain parent rows', true, false],
  ['with child rows and parent projections', true, true],
  ['with parent projections only', false, true],
] as const)(
  'withholds a withdrawn root and child metadata %s',
  async (_shape, includeChildren, includeProjection) => {
    const f = await fixture({ onTestFinished });
    const makeRoot = (nativeSessionId: string) => ({
      organizationId: f.scope.organizationId,
      workspaceId: f.scope.workspaceId,
      personId: f.original.actor.id,
      vmId: f.vmId,
      threadId: randomUUID(),
      employeeInstanceId: randomUUID(),
      nativeSessionId,
      nativeWorkspaceId: 'native-workspace-' + nativeSessionId,
    });
    const a = makeRoot('employee-a');
    const b = makeRoot('employee-b');
    let visible = [a, b];
    f.readDirectory
      .mockRejectedValueOnce(
        new DOMException('Temporary read timeout', 'TimeoutError'),
      )
      .mockImplementation(async () => ({
        ...f.directory,
        roots: visible,
      }));
    const observations = new Map<string, () => void>();
    const throughCommit = vi.fn(async () => {
      if (visible.includes(b)) {
        visible = [a];
        observations.get(b.threadId)?.();
      }
    });
    const subscription = vi.spyOn(database, 'subscribeDEntryScopedChanges');
    onTestFinished(() => subscription.mockRestore());
    subscription.mockImplementation(
      async (_identity, _login, _signal, changed, _lost, thread) => {
        if (!thread) throw Error('A scoped root is required');
        observations.set(thread, changed);
        return { throughCommit, close: () => observations.delete(thread) };
      },
    );
    const row = {
      sessionId: a.nativeSessionId,
      running: false,
      agentAvailable: true,
      blank: false,
      updatedAt: 1,
    };
    const child = (parentSessionId: string) => ({
      ...row,
      origin: 'subagent',
      sessionId: parentSessionId + '-child',
      parentSessionId,
      running: true,
    });
    const parent = (nativeSessionId: string) => ({
      ...row,
      sessionId: nativeSessionId,
      ...(includeProjection && {
        projections: {
          kind: 'cached',
          asOfSeq: 1,
          values: {
            subagentCatalog: [
              {
                id: child(nativeSessionId).sessionId,
                createdAt: 1,
                mode: 'one-shot',
              },
            ],
          },
        },
      }),
    });
    const aItems = [
      parent(a.nativeSessionId),
      ...(includeChildren ? [child(a.nativeSessionId)] : []),
    ];
    const bItems = [
      parent(b.nativeSessionId),
      ...(includeChildren ? [child(b.nativeSessionId)] : []),
    ];
    const rpcId = randomUUID();
    const reply = {
      type: 'server-response',
      rpcId,
      result: {
        ok: true,
        value: {
          items: [...aItems, ...bItems],
        },
      },
    };
    f.rpc.mockResolvedValueOnce(Response.json(reply));
    const response = await f.post('rpc', {
      endpoint: 'session/list',
      envelope: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: 'session/list',
        payload: { args: {} },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...reply,
      result: { ok: true, value: { items: aItems } },
    });
    expect(throughCommit).toHaveBeenCalledTimes(2);
    expect(observations.size).toBe(0);
  },
);

it.each([
  'workspaceFiles/stat',
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
] as const)(
  'verifies and publishes %s preview guard under captured account publication owner',
  async (endpoint) => {
    const f = await fixture({ onTestFinished });
    const events: string[] = [];
    const owner = {
      host: {
        organizationId: f.scope.organizationId,
        personId: f.original.actor.id,
        vmId: f.vmId,
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      },
      jobId: 'preview-job',
    };
    const rootSource = {
      employeeInstanceId: randomUUID(),
      employeeVersionId: randomUUID(),
      employeeRevision: 1,
      threadId: randomUUID(),
      nativeSessionId: 'root-session',
      a2WriteOpen: true as const,
    };
    f.assertCurrent.mockImplementation(async () => {
      captureDEntryAccountPublicationOwner(owner, rootSource);
    });
    const publishSpy = vi.fn(
      async (
        _proof: unknown,
        _token: string,
        signal: AbortSignal,
        write: () => void,
      ): Promise<undefined> => {
        events.push('publish');
        signal.throwIfAborted();
        write();
        return undefined;
      },
    );
    const server = createServer((req, res) => {
      void handlers.handle(req, res);
    });
    const doc: DEntryAccountDocument = {
      scope: f.scope,
      personId: f.original.actor.id,
      loginSessionId: f.original.sessionId,
      vmId: f.vmId,
      revoked: f.revoke.signal,
      assertCurrent: f.assertCurrent,
      directory: f.readDirectory,
      select: async () => {
        throw Error('Unexpected select');
      },
      rpc: f.rpc,
      bundle: async () => {
        throw Error('Unexpected bundle');
      },
      mux: async () => {},
    };
    const installed: DEntryAccountWorkbenchOwner = {
      lookup: (id: string) => (id === f.scope.accountId ? doc : undefined),
      bootstrap: async () => {
        throw Error('Unexpected bootstrap');
      },
    };
    const handlers = createDEntryAccountWorkbenchHandlers(
      new AbortController().signal,
      {
        owner: () => installed,
        authenticate: f.authenticate,
        assertOpen: f.assertOpen,
        publishAccount: publishSpy,
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(async () => {
      await handlers.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const postPreview = (rpcEndpoint: string) =>
      fetch(origin + '/internal/d-entry/account/rpc', {
        method: 'POST',
        headers: {
          authorization: f.bearer,
          'content-type': 'application/json',
          [database.accountPublicationHeader]: '1',
        },
        body: JSON.stringify({
          organizationId: f.scope.organizationId,
          accountId: f.scope.accountId,
          endpoint: rpcEndpoint,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: rpcEndpoint,
            payload: { args: {} },
          }),
        }),
      });

    const release = vi.fn(() => {
      events.push('release');
    });
    const reply = Response.json({
      type: 'server-response',
      rpcId: 'ok',
      result: { ok: true, value: { bytes: 4 } },
    });
    accountResponseGuard.set(reply, {
      async verify() {
        events.push('verify');
      },
      release,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountPublicationSource(() => rootSource);
      return reply;
    });
    const ok = await postPreview(endpoint);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(ok.headers.get(database.accountPublicationHeader)).toBeTruthy();
    expect(await ok.json()).toMatchObject({ result: { ok: true } });
    // Under capture.owner, publishAccount extends the exact preview proof to
    // Web's final send without re-running local-only guard.verify auth SQL.
    expect(events).toEqual(['publish', 'release']);
    expect(publishSpy).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();

    // When publication fails (e.g., revoked before send), release still runs
    // and no preview bytes leak.
    events.length = 0;
    const revokedRelease = vi.fn(() => {
      events.push('release');
    });
    const revokedReply = Response.json({
      type: 'server-response',
      rpcId: 'revoked',
      result: { ok: true, value: { text: 'protected-preview-secret' } },
    });
    accountResponseGuard.set(revokedReply, {
      async verify() {
        events.push('verify');
      },
      release: revokedRelease,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountPublicationSource(() => rootSource);
      return revokedReply;
    });
    publishSpy.mockRejectedValueOnce(
      new database.DataAccessError('authorization_denied'),
    );
    const revoked = await postPreview(endpoint);
    expect(revoked.status).toBe(404);
    expect(await revoked.text()).not.toContain('protected-preview-secret');
    expect(revokedRelease).toHaveBeenCalledOnce();
    expect(events).toEqual(['release']);

    // A preview guard whose captured source omits a2WriteOpen must be denied.
    const unverifiedRelease = vi.fn();
    const unverifiedReply = Response.json({
      type: 'server-response',
      rpcId: 'no-a2',
      result: { ok: true, value: { text: 'should-not-publish' } },
    });
    accountResponseGuard.set(unverifiedReply, {
      async verify() {},
      release: unverifiedRelease,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountPublicationSource(() => ({
        employeeInstanceId: rootSource.employeeInstanceId,
        employeeVersionId: rootSource.employeeVersionId,
        employeeRevision: rootSource.employeeRevision,
        threadId: rootSource.threadId,
        nativeSessionId: rootSource.nativeSessionId,
      }));
      return unverifiedReply;
    });
    const missingA2 = await postPreview(endpoint);
    expect(missingA2.status).toBe(404);
    expect(await missingA2.text()).not.toContain('should-not-publish');
    expect(unverifiedRelease).toHaveBeenCalledOnce();

    // A non-preview guard under captured publication owner must still be denied.
    const teamRelease = vi.fn();
    const teamReply = Response.json({
      type: 'server-response',
      rpcId: 'team',
      result: { ok: true, value: {} },
    });
    accountResponseGuard.set(teamReply, {
      async publish(write) {
        write();
      },
      release: teamRelease,
    });
    f.rpc.mockResolvedValueOnce(teamReply);
    const blocked = await postPreview('session/events');
    expect(blocked.status).toBe(404);
    expect(teamRelease).toHaveBeenCalledOnce();
  },
);

it('publishes batched mux frames through one publishAccount transaction and rejects invalid batches', async () => {
  const f = await fixture({ onTestFinished });
  const owner = {
    host: {
      organizationId: f.scope.organizationId,
      personId: f.original.actor.id,
      vmId: f.vmId,
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    },
    jobId: 'batch-job',
  };
  const source = {
    employeeInstanceId: randomUUID(),
    employeeVersionId: randomUUID(),
    employeeRevision: 1,
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
  };
  f.assertCurrent.mockImplementation(async () => {
    captureDEntryAccountPublicationOwner(owner, source);
  });
  const publishSpy = vi.fn(
    async (
      _proof: unknown,
      _token: string,
      signal: AbortSignal,
      write: () => void,
    ): Promise<undefined> => {
      signal.throwIfAborted();
      write();
      return undefined;
    },
  );
  let capturedSocket: Parameters<DEntryAccountDocument['mux']>[0] | undefined;
  const didPublishDirectory = vi.fn();
  const setConnected = vi.fn();
  const doc: DEntryAccountDocument = {
    scope: f.scope,
    personId: f.original.actor.id,
    loginSessionId: f.original.sessionId,
    vmId: f.vmId,
    revoked: f.revoke.signal,
    assertCurrent: f.assertCurrent,
    directory: f.readDirectory,
    projectDirectory: f.readDirectory,
    didPublishDirectory,
    setConnected,
    select: async () => {
      throw Error('Unexpected select');
    },
    rpc: f.rpc,
    bundle: async () => {
      throw Error('Unexpected bundle');
    },
    mux: async (socket) => {
      capturedSocket = socket;
      await new Promise<void>((resolve) => {
        socket.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    },
  };
  const installed: DEntryAccountWorkbenchOwner = {
    lookup: (id: string) => (id === f.scope.accountId ? doc : undefined),
    bootstrap: async () => {
      throw Error('Unexpected bootstrap');
    },
  };
  const handlers = createDEntryAccountWorkbenchHandlers(
    new AbortController().signal,
    {
      owner: () => installed,
      authenticate: f.authenticate,
      assertOpen: f.assertOpen,
      publishAccount: publishSpy,
    },
  );
  const server = createServer((req, res) => {
    void handlers.handle(req, res);
  });
  server.on('upgrade', (request, socket, head) => {
    void handlers.upgrade(request, socket, head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    await handlers.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const peer = randomUUID();
  const port = (server.address() as AddressInfo).port;
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/internal/d-entry/account/mux?` +
      new URLSearchParams(f.scope),
    {
      headers: {
        authorization: f.bearer,
        [database.accountPublicationPeerHeader]: peer,
      },
    },
  );
  onTestFinished(() => ws.terminate());
  const received: string[] = [];
  ws.on('message', (data) => {
    const raw = String(data);
    const parsed = JSON.parse(raw) as { type?: string; id?: string };
    if (parsed.type === 'follow-publication-offer' && parsed.id) {
      ws.ping(database.accountPublicationClaimPrefix + parsed.id);
      return;
    }
    received.push(raw);
  });
  await once(ws, 'open');
  await vi.waitFor(() => expect(capturedSocket?.sendBatch).toBeDefined());
  // The Worker can enter mux before the client receives its directory.
  // Account for that frame before measuring the transaction and batch.
  await vi.waitFor(() => expect(received).toHaveLength(1));
  expect(JSON.parse(received[0]!).frame.startsWith(accountFramePrefix)).toBe(
    true,
  );
  publishSpy.mockClear();
  const initialCount = received.length;

  await capturedSocket!.sendBatch!(
    [
      '{"type":"item","streamId":"s1","value":1}',
      '{"type":"item","streamId":"s1","value":2}',
    ],
    undefined,
    [source],
    's1',
  );
  await vi.waitFor(() => expect(received).toHaveLength(initialCount + 1));
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(JSON.parse(received.at(-1)!)).toMatchObject({
    peer,
    streamId: 's1',
    frames: [
      '{"type":"item","streamId":"s1","value":1}',
      '{"type":"item","streamId":"s1","value":2}',
    ],
  });

  // Single-stream source denial or A2 freeze on an isolated stream batch rejects
  // only that stream without closing the shared account mux WebSocket.
  publishSpy.mockRejectedValueOnce(
    new database.DEntryAccountPublicationSourceDenied(),
  );
  await expect(
    capturedSocket!.sendBatch!(
      ['{"type":"item","streamId":"s1","value":3}'],
      undefined,
      [source],
      's1',
    ),
  ).rejects.toBeInstanceOf(database.DEntryAccountPublicationSourceDenied);
  expect(ws.readyState).toBe(WebSocket.OPEN);
  await capturedSocket!.sendBatch!(
    ['{"type":"item","streamId":"s2","value":"still-open"}'],
    undefined,
    [source],
    's2',
  );
  await vi.waitFor(() => expect(received).toHaveLength(initialCount + 2));
  expect(JSON.parse(received.at(-1)!)).toMatchObject({
    peer,
    streamId: 's2',
    frames: ['{"type":"item","streamId":"s2","value":"still-open"}'],
  });

  const removals = Array.from({ length: 70 }, (_, index) =>
    JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: {
        type: 'remove',
        resource: { kind: 'session', id: 'root-' + index },
      },
    }),
  );
  publishSpy.mockClear();
  await capturedSocket!.sendBatch!(removals, undefined, [], 'access');
  await vi.waitFor(() => expect(received).toHaveLength(initialCount + 3));
  expect(publishSpy).toHaveBeenCalledTimes(1);
  expect(JSON.parse(received.at(-1)!)).toEqual({
    peer,
    streamId: 'access',
    frames: removals,
    proof: expect.objectContaining({ sources: [] }),
  });
  await expect(
    capturedSocket!.sendBatch!(removals, undefined, [source], 'access'),
  ).rejects.toThrow();
  expect(publishSpy).toHaveBeenCalledTimes(1);

  const restored = Array.from({ length: 70 }, (_, index) => ({
    ...source,
    nativeSessionId: 'root-' + index,
    threadId: randomUUID(),
  }));
  const upserts = restored.map(({ nativeSessionId }) =>
    JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: {
        type: 'upsert',
        grant: {
          resource: { kind: 'session', id: nativeSessionId },
          actions: ['schedule/list'],
        },
      },
    }),
  );
  await capturedSocket!.sendBatch!(upserts, undefined, restored, 'access');
  await vi.waitFor(() => expect(received).toHaveLength(initialCount + 4));
  expect(publishSpy).toHaveBeenCalledTimes(2);
  expect(JSON.parse(received.at(-1)!)).toEqual({
    peer,
    streamId: 'access',
    frames: upserts,
    proof: expect.objectContaining({ sources: restored }),
  });
  await expect(
    capturedSocket!.sendBatch!(upserts, undefined, restored.slice(1), 'access'),
  ).rejects.toThrow();
  expect(publishSpy).toHaveBeenCalledTimes(2);

  const lockTimeout = Object.assign(Error('fixture row lock budget'), {
    code: '55P03',
  });
  publishSpy.mockRejectedValueOnce(lockTimeout);
  await expect(
    capturedSocket!.sendBatch!(
      ['{"type":"item","streamId":"s1","value":"unsent-protected-item"}'],
      undefined,
      [source],
      's1',
    ),
  ).rejects.toMatchObject({ reason: 'pg-contention', cause: lockTimeout });
  expect(received.join()).not.toContain('unsent-protected-item');
  expect(ws.readyState).toBe(WebSocket.OPEN);

  const fresh = { ...f.directory, revision: f.directory.revision + 3 };
  const read = deferred<typeof fresh>();
  f.readDirectory.mockReturnValueOnce(read.promise);
  f.readDirectory.mockResolvedValue(fresh);
  f.readDirectory.mockClear();
  didPublishDirectory.mockClear();
  publishSpy.mockRejectedValueOnce(lockTimeout);
  const repairing = capturedSocket!.publish(f.directory);
  await vi.waitFor(() => expect(f.readDirectory).toHaveBeenCalledOnce());
  expect(didPublishDirectory).not.toHaveBeenCalled();
  const peerRepair = capturedSocket!.publish({
    ...f.directory,
    revision: f.directory.revision + 1,
  });
  await Promise.resolve();
  read.resolve(fresh);
  await expect(repairing).resolves.toEqual(fresh);
  await expect(peerRepair).resolves.toEqual(fresh);
  expect(f.readDirectory).toHaveBeenCalledTimes(2);
  expect(didPublishDirectory).toHaveBeenCalledExactlyOnceWith(fresh);
  await vi.waitFor(() => {
    const directories = received
      .map((value) => JSON.parse(value).frame)
      .filter(
        (frame) =>
          typeof frame === 'string' && frame.startsWith(accountFramePrefix),
      );
    expect(directories).toHaveLength(2);
    expect(
      JSON.parse(directories[1].slice(accountFramePrefix.length)).directory
        .revision,
    ).toBe(fresh.revision);
  });
  expect(ws.readyState).toBe(WebSocket.OPEN);

  // Account-frame-prefixed or empty batches are rejected without calling publishAccount.
  const publishCallsBeforeInvalid = publishSpy.mock.calls.length;
  await expect(
    capturedSocket!.sendBatch!([], undefined, [source]),
  ).rejects.toThrow();
  await expect(
    capturedSocket!.sendBatch!(
      ['allrice-account-v1 {"type":"revoked"}'],
      undefined,
      [source],
    ),
  ).rejects.toThrow();
  expect(publishSpy).toHaveBeenCalledTimes(publishCallsBeforeInvalid);
  const failureAfterEnqueue = once(ws, 'close');
  publishSpy.mockImplementationOnce(async (_proof, _token, _active, write) => {
    write();
    throw lockTimeout;
  });
  await expect(
    capturedSocket!.sendBatch!(
      [
        '{"type":"item","streamId":"s2","value":"in-flight-when-transaction-failed"}',
      ],
      undefined,
      [source],
      's2',
    ),
  ).rejects.toBe(lockTimeout);
  expect((await failureAfterEnqueue)[0]).toBe(1011);

  // A bounded opening failure has no directory or navigation ticket. It
  // asks the browser to reconnect before admitting any logical stream.
  await vi.waitFor(() => expect(setConnected).toHaveBeenLastCalledWith(false));
  capturedSocket = undefined;
  didPublishDirectory.mockClear();
  publishSpy.mockRejectedValue(lockTimeout);
  const unopened = new WebSocket(ws.url, {
    headers: {
      authorization: f.bearer,
      [database.accountPublicationPeerHeader]: randomUUID(),
    },
  });
  onTestFinished(() => unopened.terminate());
  const frameBeforeAdmission = vi.fn();
  unopened.on('message', frameBeforeAdmission);
  expect((await once(unopened, 'close'))[0]).toBe(1012);
  expect(capturedSocket).toBeUndefined();
  expect(frameBeforeAdmission).not.toHaveBeenCalled();
  expect(didPublishDirectory).not.toHaveBeenCalled();
}, 15_000);

it.each(['session/events', 'session/attachment'] as const)(
  'publishes %s Team read-only downstream history under captured delegation receipt and fails closed without a2WriteOpen',
  async (endpoint) => {
    const f = await fixture({ onTestFinished });
    const owner = {
      host: {
        organizationId: f.scope.organizationId,
        personId: f.original.actor.id,
        vmId: f.vmId,
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      },
      jobId: 'team-read-job',
    };
    const leadSource = {
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: 'lead-session',
      a2WriteOpen: true as const,
    };
    const colleagueThreadId = randomUUID();
    const delegationTeam = {
      firstTaskId: randomUUID(),
      leadNativeSessionId: leadSource.nativeSessionId,
      targetThreadId: colleagueThreadId,
      digest: 'a'.repeat(64),
    };
    f.assertCurrent.mockImplementation(async () => {
      captureDEntryAccountPublicationOwner(owner, leadSource);
    });
    const publishedProofs: unknown[] = [];
    const publishSpy = vi.fn(
      async (
        proof: unknown,
        _token: string,
        signal: AbortSignal,
        write: () => void,
      ): Promise<undefined> => {
        publishedProofs.push(proof);
        signal.throwIfAborted();
        write();
        return undefined;
      },
    );
    const server = createServer((req, res) => {
      void handlers.handle(req, res);
    });
    const doc: DEntryAccountDocument = {
      scope: f.scope,
      personId: f.original.actor.id,
      loginSessionId: f.original.sessionId,
      vmId: f.vmId,
      revoked: f.revoke.signal,
      assertCurrent: f.assertCurrent,
      directory: f.readDirectory,
      select: async () => {
        throw Error('Unexpected select');
      },
      rpc: f.rpc,
      bundle: async () => {
        throw Error('Unexpected bundle');
      },
      mux: async () => {},
    };
    const installed: DEntryAccountWorkbenchOwner = {
      lookup: (id: string) => (id === f.scope.accountId ? doc : undefined),
      bootstrap: async () => {
        throw Error('Unexpected bootstrap');
      },
    };
    const handlers = createDEntryAccountWorkbenchHandlers(
      new AbortController().signal,
      {
        owner: () => installed,
        authenticate: f.authenticate,
        assertOpen: f.assertOpen,
        publishAccount: publishSpy,
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(async () => {
      await handlers.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const post = (rpcEndpoint: string) =>
      fetch(origin + '/internal/d-entry/account/rpc', {
        method: 'POST',
        headers: {
          authorization: f.bearer,
          'content-type': 'application/json',
          [database.accountPublicationHeader]: '1',
        },
        body: JSON.stringify({
          organizationId: f.scope.organizationId,
          accountId: f.scope.accountId,
          endpoint: rpcEndpoint,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: rpcEndpoint,
            payload: { args: {} },
          }),
        }),
      });

    // 1. Valid compact Team delegation receipt publishes 200 with header.
    const okRelease = vi.fn();
    const okReply = Response.json({
      type: 'server-response',
      rpcId: 'team-ok',
      result: { ok: true, value: { events: ['colleague-history'] } },
    });
    accountResponseGuard.set(okReply, {
      async publish(write) {
        write();
      },
      release: okRelease,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountDelegationPublication({
        delegation: 'team-with-grant',
        sources: [leadSource],
        bodySources: [],
        delegationTeam,
        peerNativeSessionIds: new Set(['colleague-session']),
      });
      return okReply;
    });
    const ok = await post(endpoint);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(ok.headers.get(database.accountPublicationHeader)).toBeTruthy();
    expect(await ok.json()).toMatchObject({
      result: { ok: true, value: { events: ['colleague-history'] } },
    });
    expect(publishedProofs.at(-1)).toMatchObject({
      delegation: 'team-with-grant',
      delegationTeam,
      sources: [leadSource],
    });
    expect(okRelease).toHaveBeenCalledOnce();

    // 2. Missing a2WriteOpen on Team guard source fails closed (404, 0 leak).
    const noA2Release = vi.fn();
    const noA2Reply = Response.json({
      type: 'server-response',
      rpcId: 'team-no-a2',
      result: { ok: true, value: { secret: 'must-not-leak' } },
    });
    accountResponseGuard.set(noA2Reply, {
      async publish(write) {
        write();
      },
      release: noA2Release,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountDelegationPublication({
        delegation: 'team-with-grant',
        sources: [
          {
            employeeInstanceId: leadSource.employeeInstanceId,
            threadId: leadSource.threadId,
            nativeSessionId: leadSource.nativeSessionId,
          },
        ],
        bodySources: [],
        delegationTeam,
        peerNativeSessionIds: new Set(['colleague-session']),
      });
      return noA2Reply;
    });
    const deniedNoA2 = await post(endpoint);
    expect(deniedNoA2.status).toBe(404);
    expect(await deniedNoA2.text()).not.toContain('must-not-leak');
    expect(noA2Release).toHaveBeenCalledOnce();

    // 3. Revocation in publishAccount fails closed (404, 0 leak).
    const revRelease = vi.fn();
    const revReply = Response.json({
      type: 'server-response',
      rpcId: 'team-revoked',
      result: { ok: true, value: { secret: 'revoked-secret' } },
    });
    accountResponseGuard.set(revReply, {
      async publish(write) {
        write();
      },
      release: revRelease,
    });
    f.rpc.mockImplementationOnce(async () => {
      captureDEntryAccountDelegationPublication({
        delegation: 'team-with-grant',
        sources: [leadSource],
        bodySources: [],
        delegationTeam,
        peerNativeSessionIds: new Set(['colleague-session']),
      });
      return revReply;
    });
    publishSpy.mockRejectedValueOnce(
      new database.DEntryAccountPublicationSourceDenied(),
    );
    const revoked = await post(endpoint);
    expect(revoked.status).toBe(404);
    expect(await revoked.text()).not.toContain('revoked-secret');
    expect(revRelease).toHaveBeenCalledOnce();
  },
);

it('binds follow pins to their streams and isolates source denial, failed claims and expired holds', async () => {
  const secret = randomBytes(32).toString('hex');
  vi.stubEnv('ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET', secret);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const f = await fixture({ onTestFinished });
  const owner = {
    host: {
      organizationId: f.scope.organizationId,
      personId: f.original.actor.id,
      vmId: f.vmId,
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    },
    jobId: 'team-mux-job',
  };
  const leadSource = {
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    a2WriteOpen: true as const,
  };
  const root = {
    employeeInstanceId: leadSource.employeeInstanceId,
    threadId: leadSource.threadId,
    nativeSessionId: leadSource.nativeSessionId,
    employeeVersionId: randomUUID(),
    employeeRevision: 1,
  };
  const delegationTeam = {
    firstTaskId: randomUUID(),
    leadNativeSessionId: leadSource.nativeSessionId,
    targetThreadId: randomUUID(),
    digest: 'b'.repeat(64),
  };
  f.assertCurrent.mockImplementation(async () => {
    captureDEntryAccountPublicationOwner(owner, leadSource);
  });
  const publishSpy = vi.fn(
    async (
      _proof: unknown,
      _token: string,
      signal: AbortSignal,
      write: () => void,
    ): Promise<undefined> => {
      signal.throwIfAborted();
      write();
      return undefined;
    },
  );
  let capturedSocket: Parameters<DEntryAccountDocument['mux']>[0] | undefined;
  const doc: DEntryAccountDocument = {
    scope: f.scope,
    personId: f.original.actor.id,
    loginSessionId: f.original.sessionId,
    vmId: f.vmId,
    revoked: f.revoke.signal,
    assertCurrent: f.assertCurrent,
    directory: f.readDirectory,
    select: async () => {
      throw Error('Unexpected select');
    },
    rpc: f.rpc,
    bundle: async () => {
      throw Error('Unexpected bundle');
    },
    mux: async (socket) => {
      capturedSocket = socket;
      await new Promise<void>((resolve) => {
        socket.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    },
  };
  const installed: DEntryAccountWorkbenchOwner = {
    lookup: (id: string) => (id === f.scope.accountId ? doc : undefined),
    bootstrap: async () => {
      throw Error('Unexpected bootstrap');
    },
  };
  const handlers = createDEntryAccountWorkbenchHandlers(
    new AbortController().signal,
    {
      owner: () => installed,
      authenticate: f.authenticate,
      assertOpen: f.assertOpen,
      publishAccount: publishSpy,
    },
  );
  const server = createServer((req, res) => {
    void handlers.handle(req, res);
  });
  server.on('upgrade', (request, socket, head) => {
    void handlers.upgrade(request, socket, head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    await handlers.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const peer = randomUUID();
  const port = (server.address() as AddressInfo).port;
  const path = '/internal/d-entry/account/mux?' + new URLSearchParams(f.scope);
  const header = 'x-allrice-account-web-publication-v1';
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([header, path, peer, f.bearer.slice(7), null, null]))
    .digest('hex');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers: {
      authorization: f.bearer,
      [database.accountPublicationPeerHeader]: peer,
      [header]: signature,
    },
  });
  onTestFinished(() => ws.terminate());
  const received: string[] = [];
  const offers: string[] = [];
  const released: string[] = [];
  let suppressNextAck = false;
  ws.on('message', (data) => {
    const raw = String(data);
    const parsed = JSON.parse(raw) as { type?: string; id?: string };
    if (parsed.type === 'follow-publication-offer' && parsed.id) {
      offers.push(parsed.id);
      if (suppressNextAck) suppressNextAck = false;
      else ws.ping(database.accountPublicationClaimPrefix + parsed.id);
      return;
    }
    if (parsed.type === 'follow-publication-release' && parsed.id) {
      released.push(parsed.id);
      return;
    }
    received.push(raw);
  });
  await once(ws, 'open');
  await vi.waitFor(() =>
    expect(capturedSocket?.sendPinnedDelegation).toBeDefined(),
  );
  await vi.waitFor(() =>
    expect(
      received.some((raw) =>
        JSON.parse(raw).frame?.startsWith(
          'allrice-account-v1 {"type":"directory"',
        ),
      ),
    ).toBe(true),
  );
  expect(received).toHaveLength(1);
  publishSpy.mockClear();
  const baseCount = received.length;

  await capturedSocket!.sendPinnedDelegation!(
    [leadSource],
    new AbortController().signal,
    async () => ({
      frame:
        '{"type":"item","streamId":"team-follow","value":{"type":"snapshot"}}',
      deadline: performance.now() + 750,
      observedMs: 420,
      validForMs: 750,
    }),
    { delegation: 'team-with-grant', delegationTeam },
    'team-follow',
  );
  await vi.waitFor(() => expect(received).toHaveLength(baseCount + 1));
  const delivered = JSON.parse(received.at(-1)!);
  expect(delivered).toMatchObject({
    peer,
    proof: {
      delegation: 'team-with-grant',
      delegationTeam,
      sources: [leadSource],
    },
    frame:
      '{"type":"item","streamId":"team-follow","value":{"type":"snapshot"}}',
    pin: {
      id: expect.any(String),
      streamId: 'team-follow',
      observedMs: 420,
      remainingMs: 750,
    },
  });
  // Single-frame publication envelope must NOT include streamId (Web edge rejects it).
  expect(delivered.streamId).toBeUndefined();

  // Source denial on an isolated Team follow stream does NOT close the shared mux.
  publishSpy.mockRejectedValueOnce(new DEntryA2WriteFrozenError());
  await expect(
    capturedSocket!.sendPinnedDelegation!(
      [leadSource],
      new AbortController().signal,
      async () => ({
        frame:
          '{"type":"item","streamId":"team-follow","value":{"type":"event"}}',
        deadline: performance.now() + 750,
        observedMs: 0,
        validForMs: 750,
      }),
      { delegation: 'team-with-grant', delegationTeam },
      'team-follow',
    ),
  ).rejects.toBeInstanceOf(DEntryA2WriteFrozenError);
  const guestDenied = new RemoteError('remote-access/denied', 'Guest denied', {
    action: 'session/follow',
    reason: 'method-unavailable',
  });
  await expect(
    capturedSocket!.sendPinned!(
      [leadSource],
      new AbortController().signal,
      async () => {
        throw guestDenied;
      },
      'failed-claim',
    ),
  ).rejects.toBe(guestDenied);
  await expect(
    capturedSocket!.sendPinned!(
      [root],
      new AbortController().signal,
      async () => ({
        frame: '{"type":"item","streamId":"expired-claim","value":"private"}',
        deadline: performance.now() - 1,
        observedMs: 0,
        validForMs: 750,
      }),
      'expired-claim',
      'root-follow',
    ),
  ).rejects.toMatchObject({ stage: 'follow-pin-expired' });
  await capturedSocket!.sendPinned!(
    [leadSource],
    new AbortController().signal,
    async () => ({
      frame: '{"type":"item","streamId":"unrelated","value":"available"}',
      deadline: performance.now() + 750,
      observedMs: 0,
      validForMs: 750,
    }),
    'unrelated',
  );
  await vi.waitFor(() => expect(received).toHaveLength(baseCount + 2));
  expect(JSON.parse(received.at(-1)!)).toMatchObject({
    pin: { streamId: 'unrelated' },
  });
  expect(received.join()).not.toContain('expired-claim');
  expect(offers).toHaveLength(5);
  expect(released).toEqual(offers.slice(1, 4));
  expect(ws.readyState).toBe(WebSocket.OPEN);

  const neverClaimed = vi.fn(async () => undefined);
  suppressNextAck = true;
  const noWebAck = capturedSocket!.sendPinned!(
    [leadSource],
    new AbortController().signal,
    neverClaimed,
    'web-claim-timeout',
  );
  const webTimeout = expect(noWebAck).rejects.toMatchObject({
    stage: 'follow-claim-timeout',
    claimTiming: {
      offerSendMs: expect.any(Number),
      webWaitMs: expect.any(Number),
    },
  });
  await vi.waitFor(() => expect(offers).toHaveLength(6));
  const guestTimeout = expect(
    capturedSocket!.sendPinned!(
      [leadSource],
      new AbortController().signal,
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
      'guest-claim-timeout',
    ),
  ).rejects.toMatchObject({
    stage: 'follow-claim-timeout',
    claimTiming: {
      webWaitMs: expect.any(Number),
      guestWaitMs: expect.any(Number),
    },
  });
  await Promise.all([webTimeout, guestTimeout]);
  expect(neverClaimed).not.toHaveBeenCalled();
  expect(ws.readyState).toBe(WebSocket.OPEN);

  expect(publishSpy).toHaveBeenCalledTimes(3);
  publishSpy.mockClear();
  const rootFrame =
    '{"type":"item","streamId":"root-follow","value":"ordinary"}';
  await capturedSocket!.sendPinned!(
    [root],
    new AbortController().signal,
    async () => ({
      frame: rootFrame,
      deadline: performance.now() + 750,
      observedMs: 0,
      validForMs: 750,
    }),
    'root-follow',
    'root-follow',
  );
  await vi.waitFor(() => expect(received).toHaveLength(baseCount + 3));
  expect(JSON.parse(received.at(-1)!)).toMatchObject({
    peer,
    frame: rootFrame,
    proof: { sources: [root] },
    pin: {
      id: offers.at(-1),
      streamId: 'root-follow',
      remainingMs: 750,
      webOnly: true,
    },
  });
  expect(publishSpy).not.toHaveBeenCalled();

  const unknown = Error('Unexpected Guest claim failure');
  const closed = once(ws, 'close');
  await expect(
    capturedSocket!.sendPinned!(
      [leadSource],
      new AbortController().signal,
      async () => {
        throw unknown;
      },
      'unknown-claim',
    ),
  ).rejects.toBe(unknown);
  expect((await closed)[0]).toBe(1011);
});

it('reports hasDEntryAccountPublicationCapture false when capture.owner is unset and true only after owner capture', async () => {
  const f = await fixture({ onTestFinished });
  const publishSpy = vi.fn(
    async (
      _proof: unknown,
      _token: string,
      signal: AbortSignal,
      write: () => void,
    ): Promise<undefined> => {
      signal.throwIfAborted();
      write();
      return undefined;
    },
  );
  const doc: DEntryAccountDocument = {
    scope: f.scope,
    personId: f.original.actor.id,
    loginSessionId: f.original.sessionId,
    vmId: f.vmId,
    revoked: f.revoke.signal,
    assertCurrent: f.assertCurrent,
    directory: f.readDirectory,
    select: async () => {
      throw Error('Unexpected select');
    },
    rpc: f.rpc,
    bundle: async () => {
      throw Error('Unexpected bundle');
    },
    mux: async () => {},
  };
  const installed: DEntryAccountWorkbenchOwner = {
    lookup: (id: string) => (id === f.scope.accountId ? doc : undefined),
    bootstrap: async () => {
      throw Error('Unexpected bootstrap');
    },
  };
  const handlers = createDEntryAccountWorkbenchHandlers(
    new AbortController().signal,
    {
      owner: () => installed,
      authenticate: f.authenticate,
      assertOpen: f.assertOpen,
      publishAccount: publishSpy,
    },
  );
  const server = createServer((req, res) => {
    void handlers.handle(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    await handlers.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const postRpc = (rpcId: string) =>
    fetch(origin + '/internal/d-entry/account/rpc', {
      method: 'POST',
      headers: {
        authorization: f.bearer,
        'content-type': 'application/json',
        [database.accountPublicationHeader]: '1',
      },
      body: JSON.stringify({
        organizationId: f.scope.organizationId,
        accountId: f.scope.accountId,
        endpoint: 'session/list',
        envelope: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: 'session/list',
          payload: { args: {} },
        }),
      }),
    });

  let capturedWithoutOwner: boolean | undefined;
  f.rpc.mockImplementationOnce(async () => {
    capturedWithoutOwner = hasDEntryAccountPublicationCapture();
    return Response.json({
      type: 'server-response',
      rpcId: 'no-owner',
      result: { ok: true, value: { items: [] } },
    });
  });
  const withoutOwner = await postRpc('no-owner');
  expect(withoutOwner.status).toBe(200);
  expect(capturedWithoutOwner).toBe(false);
  expect(publishSpy).not.toHaveBeenCalled();

  let capturedWithOwner: boolean | undefined;
  const owner = {
    host: {
      organizationId: f.scope.organizationId,
      personId: f.original.actor.id,
      vmId: f.vmId,
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    },
    jobId: 'owner-job',
  };
  f.assertCurrent.mockImplementationOnce(async () => {
    captureDEntryAccountPublicationOwner(owner, {
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: 'owner-root',
    });
  });
  f.rpc.mockImplementationOnce(async () => {
    capturedWithOwner = hasDEntryAccountPublicationCapture();
    return Response.json({
      type: 'server-response',
      rpcId: 'with-owner',
      result: { ok: true, value: { items: [] } },
    });
  });
  const withOwner = await postRpc('with-owner');
  expect(withOwner.status).toBe(200);
  expect(capturedWithOwner).toBe(true);
  expect(publishSpy).toHaveBeenCalledTimes(1);
});

async function claimNavigationOnPeer(
  peer: WebSocket,
  connectionId: string,
  sequence: number,
  claimId: string = randomUUID(),
  timeoutMs = 300,
) {
  return new Promise<{ claimId: string; ttlMs: number } | null>((resolve) => {
    const onPong = (payload: Buffer) => {
      const text = payload.toString();
      if (!text.startsWith(accountNavigationReceiptPrefix)) return;
      const [id, ttl, extra] = text
        .slice(accountNavigationReceiptPrefix.length)
        .split(' ');
      if (id !== claimId || extra !== undefined) return;
      clearTimeout(timer);
      peer.off('pong', onPong);
      resolve({ claimId, ttlMs: Number(ttl) });
    };
    const timer = setTimeout(() => {
      peer.off('pong', onPong);
      resolve(null);
    }, timeoutMs);
    peer.on('pong', onPong);
    peer.ping(
      accountNavigationClaimPrefix +
        claimId +
        ' ' +
        connectionId +
        ' ' +
        sequence,
    );
  });
}

async function publishedBrandMediaFixture(
  t: Parameters<typeof fixture>[0],
  options: { mutableOwner?: boolean } = {},
) {
  const scope = {
    accountId: randomUUID(),
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
  };
  const original: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actor: { type: 'user', id: randomUUID() },
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const bearer = 'Bearer fixture-published-nav-session';
  const revoke = new AbortController();
  const selection = {
    workspaceId: scope.workspaceId,
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const vmId = randomUUID();
  const view: BrandMediaWorkspaceBootstrapResult = {
    identity: {
      ...selection,
      personId: original.actor.id,
      organizationId: scope.organizationId,
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
    },
    bindingRevision: 1,
    context: {
      brands: [],
      truncated: false,
      publicationPlatforms: ['wechat'],
    },
    calendar: { view: 'calendar', items: [], complete: true },
    root: {
      ...selection,
      personId: original.actor.id,
      organizationId: scope.organizationId,
      vmId,
      nativeWorkspaceId: 'nw',
      nativeSessionId: 'ns',
    },
  };
  const pubOwner = {
    host: {
      organizationId: scope.organizationId,
      personId: original.actor.id,
      vmId,
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    },
    jobId: 'published-nav-job',
  };
  const rootSource = {
    employeeInstanceId: selection.employeeInstanceId,
    threadId: selection.threadId,
    nativeWorkspaceId: 'nw',
    nativeSessionId: 'ns',
  };
  const directory = {
    revision: 1,
    workspace: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      viewerId: original.actor.id,
      employees: [],
      sessions: [],
    },
    roots: [],
  };
  const bootstrap = vi.fn<
    NonNullable<DEntryAccountDocument['brandMediaBootstrap']>
  >(async (_ctx, _input, _sig, publish) => publish(view, () => {}));
  const document: DEntryAccountDocument = {
    scope,
    personId: original.actor.id,
    loginSessionId: original.sessionId!,
    vmId,
    revoked: revoke.signal,
    assertCurrent: async () => {
      captureDEntryAccountPublicationOwner(pubOwner, rootSource);
    },
    directory: async () => directory,
    bundle: async () => new Uint8Array(),
    select: async () => ({ threadId: selection.threadId, directory }),
    rpc: async () => Response.json({ ok: true }),
    brandMediaBootstrap: bootstrap,
    mux: async ({ incoming }) => {
      for await (const message of incoming) expect(message).toBeDefined();
    },
  };
  const initialOwner: DEntryAccountWorkbenchOwner = {
    bootstrap: async () => {
      throw Error('unexpected');
    },
    lookup: (id) => (id === scope.accountId ? document : undefined),
  };
  let currentOwner = initialOwner;
  const route = createDEntryAccountWorkbenchHandlers(
    new AbortController().signal,
    {
      owner: () => (options.mutableOwner ? currentOwner : initialOwner),
      authenticate: async (token) =>
        token === bearer.slice(7)
          ? original
          : { ...original, sessionId: randomUUID() },
      assertOpen: async () => {},
      publishAccount: async (_proof, _token, _signal, write) => {
        write();
      },
    },
  );
  const server = createServer(async (req, res) => {
    if (!(await route.handle(req, res))) res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    void route.upgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port;
  const connectPeer = (accountId = scope.accountId) =>
    new WebSocket(
      'ws://' +
        host +
        '/internal/d-entry/account/mux?' +
        new URLSearchParams({
          ...scope,
          accountId,
          brandMedia: '1',
        }),
      {
        headers: {
          authorization: bearer,
          [accountPublicationPeerHeader]: randomUUID(),
        },
      },
    );
  const peer = connectPeer();
  t.onTestFinished(async () => {
    peer.terminate();
    await route.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const initial = once(peer, 'message');
  await once(peer, 'open');
  const [encoded] = await initial;
  const { frame } = JSON.parse(String(encoded)) as { frame: string };
  const { brandMediaConnectionId } = JSON.parse(
    frame.slice(accountFramePrefix.length),
  );
  expect(brandMediaConnectionId).toMatch(/^[a-f0-9-]{36}$/);
  const input = {
    selection,
    navigation: { connectionId: brandMediaConnectionId as string, sequence: 1 },
    calendar: { month: '2026-11', timezone: 'UTC' },
  };
  const post = (
    op: string,
    body: object,
    authorization = bearer,
    accountId = scope.accountId,
  ) =>
    fetch('http://' + host + '/internal/d-entry/account/' + op, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        organizationId: scope.organizationId,
        accountId,
        ...body,
      }),
    });
  return {
    scope,
    original,
    bearer,
    selection,
    document,
    owner: initialOwner,
    setOwner: (next: DEntryAccountWorkbenchOwner) => {
      currentOwner = next;
    },
    bootstrap,
    peer,
    connectPeer,
    input,
    post,
  };
}

it('wakes waiting navigation immediately on claim release and enforces the 750ms ceiling when release is lost', async (t) => {
  const f = await publishedBrandMediaFixture(t);
  expect((await f.post('brand-media-bootstrap', f.input)).status).toBe(200);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);

  // Positive: active claim blocks N+1 until release arrives, then wakes immediately.
  const firstClaim = await claimNavigationOnPeer(
    f.peer,
    f.input.navigation.connectionId,
    1,
  );
  expect(firstClaim).toEqual({ claimId: expect.any(String), ttlMs: 750 });

  const switch2Start = performance.now();
  const switch2 = f.post('brand-media-bootstrap', {
    ...f.input,
    navigation: { ...f.input.navigation, sequence: 2 },
  });
  await delay(40);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);
  f.peer.ping(accountNavigationReleasePrefix + firstClaim!.claimId);
  const reply2 = await switch2;
  const switch2Ms = performance.now() - switch2Start;
  expect(reply2.status).toBe(200);
  expect(f.bootstrap).toHaveBeenCalledTimes(2);
  expect(switch2Ms).toBeLessThan(400);

  // Negative #1: lost release falls back to the 750ms ceiling (never releases early, never hangs).
  const lostClaim = await claimNavigationOnPeer(
    f.peer,
    f.input.navigation.connectionId,
    2,
  );
  expect(lostClaim).toEqual({ claimId: expect.any(String), ttlMs: 750 });
  const switch3Start = performance.now();
  const reply3 = await f.post('brand-media-bootstrap', {
    ...f.input,
    navigation: { ...f.input.navigation, sequence: 3 },
  });
  const switch3Ms = performance.now() - switch3Start;
  expect(reply3.status).toBe(200);
  expect(f.bootstrap).toHaveBeenCalledTimes(3);
  expect(switch3Ms).toBeGreaterThanOrEqual(700);
  expect(switch3Ms).toBeLessThan(2_500);
});

it('keeps waiting when only one of two in-flight navigation claims releases and rejects duplicate or stale claims', async (t) => {
  const f = await publishedBrandMediaFixture(t);
  expect((await f.post('brand-media-bootstrap', f.input)).status).toBe(200);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);

  const claimA = await claimNavigationOnPeer(
    f.peer,
    f.input.navigation.connectionId,
    1,
  );
  const claimB = await claimNavigationOnPeer(
    f.peer,
    f.input.navigation.connectionId,
    1,
  );
  expect(claimA?.ttlMs).toBe(750);
  expect(claimB?.ttlMs).toBe(750);

  // Duplicate live claimId must be ignored (no receipt pong).
  expect(
    await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      1,
      claimA!.claimId,
      120,
    ),
  ).toBeNull();

  // Start switching to N+1 (sequence = 2).
  const switch2 = f.post('brand-media-bootstrap', {
    ...f.input,
    navigation: { ...f.input.navigation, sequence: 2 },
  });
  await delay(30);

  // Negative #4 (during switch): stale N claim after requestedSequence moved to N+1 must be rejected.
  expect(
    await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      1,
      randomUUID(),
      120,
    ),
  ).toBeNull();

  // Negative #3: releasing only claimA must NOT wake sequence 2 while claimB is still in flight.
  f.peer.ping(accountNavigationReleasePrefix + claimA!.claimId);
  await delay(100);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);

  // Releasing claimB now drains the map and wakes sequence 2 immediately.
  const releaseBAt = performance.now();
  f.peer.ping(accountNavigationReleasePrefix + claimB!.claimId);
  expect((await switch2).status).toBe(200);
  expect(performance.now() - releaseBAt).toBeLessThan(350);
  expect(f.bootstrap).toHaveBeenCalledTimes(2);

  // Negative #4 (after switch): claiming for old sequence 1 after switching to 2 is strictly rejected.
  expect(
    await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      1,
      randomUUID(),
      120,
    ),
  ).toBeNull();
  expect(
    (
      await f.post('brand-media-bootstrap', {
        ...f.input,
        navigation: { ...f.input.navigation, sequence: 1 },
      })
    ).status,
  ).toBe(404);
});

it('ignores forged claimId releases and cross-websocket releases while protecting active navigation claims', async (t) => {
  const f = await publishedBrandMediaFixture(t);
  const otherAccountId = randomUUID();
  const otherScope = { ...f.scope, accountId: otherAccountId };
  const otherRevoke = new AbortController();
  const otherDoc: DEntryAccountDocument = {
    ...f.document,
    scope: otherScope,
    revoked: otherRevoke.signal,
  };
  const originalLookup = f.owner.lookup;
  f.owner.lookup = (id) =>
    id === otherAccountId ? otherDoc : originalLookup(id);

  // Open a second BrandMedia websocket for another account on the same handler instance.
  const otherPeer = f.connectPeer(otherAccountId);
  t.onTestFinished(async () => {
    otherPeer.terminate();
  });
  const otherInitial = once(otherPeer, 'message');
  await once(otherPeer, 'open');
  await otherInitial;

  expect((await f.post('brand-media-bootstrap', f.input)).status).toBe(200);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);

  const realClaim = await claimNavigationOnPeer(
    f.peer,
    f.input.navigation.connectionId,
    1,
  );
  expect(realClaim?.ttlMs).toBe(750);

  const switch2 = f.post('brand-media-bootstrap', {
    ...f.input,
    navigation: { ...f.input.navigation, sequence: 2 },
  });
  await delay(30);

  // Negative #5: forged claimId, malformed payload, and release from another ws MUST be ignored.
  f.peer.ping(accountNavigationReleasePrefix + randomUUID());
  f.peer.ping(accountNavigationReleasePrefix + realClaim!.claimId + ' extra');
  f.peer.ping(accountNavigationReleasePrefix + 'not-a-uuid');
  otherPeer.ping(accountNavigationReleasePrefix + realClaim!.claimId);
  await delay(100);
  expect(f.bootstrap).toHaveBeenCalledTimes(1);

  // Genuine release on the owning peer wakes sequence 2 promptly.
  const releaseAt = performance.now();
  f.peer.ping(accountNavigationReleasePrefix + realClaim!.claimId);
  expect((await switch2).status).toBe(200);
  expect(performance.now() - releaseAt).toBeLessThan(350);
  expect(f.bootstrap).toHaveBeenCalledTimes(2);
});

it('rejects waiting navigation when owner is replaced, peer closes, or account/login switches', async (t) => {
  // Subcase 6a + 6c: owner replaced during navigation lease wait & switched account/login/workspace.
  {
    const f = await publishedBrandMediaFixture(t, { mutableOwner: true });
    expect((await f.post('brand-media-bootstrap', f.input)).status).toBe(200);
    expect(f.bootstrap).toHaveBeenCalledTimes(1);

    // Subcase 6c (during active wait): while sequence 2 is waiting on an in-flight claim,
    // switched account/login/workspace requests are rejected without disturbing sequence 2.
    const heldDuringSwitch = await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      1,
    );
    expect(heldDuringSwitch?.ttlMs).toBe(750);
    const waitingDuringAccountSwitch = f.post('brand-media-bootstrap', {
      ...f.input,
      navigation: { ...f.input.navigation, sequence: 2 },
    });
    await delay(30);
    expect(
      (
        await f.post(
          'brand-media-bootstrap',
          {
            ...f.input,
            navigation: { ...f.input.navigation, sequence: 3 },
          },
          f.bearer,
          randomUUID(),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await f.post(
          'brand-media-bootstrap',
          {
            ...f.input,
            navigation: { ...f.input.navigation, sequence: 3 },
          },
          'Bearer another-login-session',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await f.post('brand-media-bootstrap', {
          ...f.input,
          selection: { ...f.selection, workspaceId: randomUUID() },
          navigation: { ...f.input.navigation, sequence: 3 },
        })
      ).status,
    ).toBe(404);
    expect(f.bootstrap).toHaveBeenCalledTimes(1);
    f.peer.ping(accountNavigationReleasePrefix + heldDuringSwitch!.claimId);
    expect((await waitingDuringAccountSwitch).status).toBe(200);
    expect(f.bootstrap).toHaveBeenCalledTimes(2);

    // Subcase 6a: hold a claim on sequence 2, start sequence 3, then replace owner before releasing.
    const heldClaim = await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      2,
    );
    expect(heldClaim?.ttlMs).toBe(750);
    const waiting = f.post('brand-media-bootstrap', {
      ...f.input,
      navigation: { ...f.input.navigation, sequence: 3 },
    });
    await delay(30);
    f.setOwner({
      bootstrap: async () => {
        throw Error('unexpected');
      },
      lookup: (id) => (id === f.scope.accountId ? f.document : undefined),
    });
    f.peer.ping(accountNavigationReleasePrefix + heldClaim!.claimId);
    expect((await waiting).status).toBe(404);
    expect(f.bootstrap).toHaveBeenCalledTimes(2);
    // Subsequent claim after owner replacement must also be ignored.
    expect(
      await claimNavigationOnPeer(
        f.peer,
        f.input.navigation.connectionId,
        2,
        randomUUID(),
        120,
      ),
    ).toBeNull();
  }

  // Subcase 6b: peer closes while sequence 2 is waiting on an unreleased claim.
  {
    const f = await publishedBrandMediaFixture(t);
    expect((await f.post('brand-media-bootstrap', f.input)).status).toBe(200);
    expect(f.bootstrap).toHaveBeenCalledTimes(1);
    const heldClaim = await claimNavigationOnPeer(
      f.peer,
      f.input.navigation.connectionId,
      1,
    );
    expect(heldClaim?.ttlMs).toBe(750);
    const switch2Start = performance.now();
    const waiting = f.post('brand-media-bootstrap', {
      ...f.input,
      navigation: { ...f.input.navigation, sequence: 2 },
    });
    await delay(30);
    f.peer.terminate();
    const reply = await waiting;
    expect(reply.status).toBe(404);
    expect(performance.now() - switch2Start).toBeLessThan(500);
    expect(f.bootstrap).toHaveBeenCalledTimes(1);
  }
});

it.for([
  { operation: 'first-entry' as const, replyState: 'ready' as const },
  { operation: 'first-entry' as const, replyState: 'preparing' as const },
  { operation: 'prepare' as const, replyState: 'ready' as const },
  { operation: 'prepare' as const, replyState: 'preparing' as const },
])(
  're-authenticates after $operation long poll ($replyState) and returns 401 when the session is revoked mid-wait',
  async ({ operation, replyState }, t) => {
    const f = await fixture(t);
    const selection = {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
    };
    const entered = deferred<void>();
    const release = deferred<void>();
    let revoked = false;
    f.authenticate.mockImplementation(async (token) => {
      if (revoked) return null;
      return token === 'fixture-original-web-session'
        ? f.original
        : { ...f.original, sessionId: randomUUID() };
    });
    if (operation === 'first-entry') {
      f.owner.firstEntry = vi.fn(async (_ctx, _fields, signal) => {
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
        return replyState === 'ready'
          ? { state: 'ready' as const, proofId: randomUUID() }
          : { state: 'preparing' as const };
      });
    } else {
      f.owner.prepare = vi.fn(async (_ctx, _fields, signal) => {
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
        return { state: replyState };
      });
    }
    const payload =
      operation === 'first-entry'
        ? { workspaceId: f.scope.workspaceId, phase: 'prepare' }
        : { selection };
    const responsePromise = f.post(operation, payload);
    await entered.promise;
    // Revoke session during the bounded 8s long poll before the owner returns.
    revoked = true;
    release.resolve();
    const response = await responsePromise;
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).not.toHaveProperty('state');
    expect(body).not.toHaveProperty('proofId');
    expect(f.authenticate.mock.calls.length).toBeGreaterThanOrEqual(3);
  },
);

it.for(['first-entry', 'prepare'] as const)(
  'aborts the owner signal when the HTTP client disconnects during a %s long poll',
  async (operation, t) => {
    const f = await fixture(t);
    const selection = {
      workspaceId: f.scope.workspaceId,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
    };
    const entered = deferred<AbortSignal>();
    if (operation === 'first-entry') {
      f.owner.firstEntry = vi.fn(async (_ctx, _fields, signal) => {
        entered.resolve(signal);
        await delay(30_000, undefined, { signal, ref: false });
        return { state: 'preparing' as const };
      });
    } else {
      f.owner.prepare = vi.fn(async (_ctx, _fields, signal) => {
        entered.resolve(signal);
        await delay(30_000, undefined, { signal, ref: false });
        return { state: 'preparing' as const };
      });
    }
    const client = new AbortController();
    const payload =
      operation === 'first-entry'
        ? { workspaceId: f.scope.workspaceId, phase: 'prepare' }
        : { selection };
    const pending = f.post(operation, payload, undefined, client.signal);
    const ownerSignal = await entered.promise;
    expect(ownerSignal.aborted).toBe(false);
    client.abort(Error('client-disconnected'));
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(ownerSignal.aborted).toBe(true), {
      timeout: 2_000,
    });
  },
);

it('admits an explicit draft startup but rejects an omitted or mixed thread selector', async (t) => {
  const f = await fixture(t);
  const employee = {
    workspaceId: f.scope.workspaceId,
    employeeInstanceId: randomUUID(),
  };
  const draft = { mode: 'draft', ...employee };
  const prepare = vi.fn<NonNullable<DEntryAccountWorkbenchOwner['prepare']>>(
    async () => ({ state: 'preparing' }),
  );
  f.owner.prepare = prepare;
  for (const operation of ['prepare', 'bootstrap']) {
    expect((await f.post(operation, { selection: employee })).status).toBe(400);
    expect(
      (
        await f.post(operation, {
          selection: { ...draft, threadId: randomUUID() },
        })
      ).status,
    ).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
    const response = await f.post(operation, { selection: draft });
    expect(response.status).toBe(operation === 'prepare' ? 200 : 202);
    expect(await response.json()).toEqual({ state: 'preparing' });
    expect(prepare.mock.calls[0]?.[1]).toEqual({ selection: draft });
    prepare.mockClear();
  }
});

it('calls owner.prepare with longPoll disabled on /bootstrap entry and LEASE_LOST recovery', async (t) => {
  const f = await fixture(t);
  const selection = {
    workspaceId: f.scope.workspaceId,
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const prepare = vi
    .fn<NonNullable<DEntryAccountWorkbenchOwner['prepare']>>()
    .mockResolvedValueOnce({ state: 'preparing' })
    .mockResolvedValueOnce({ state: 'ready' })
    .mockResolvedValueOnce({ state: 'preparing' });
  const bootstrap = vi
    .spyOn(f.owner, 'bootstrap')
    .mockRejectedValueOnce(new PersonVmError('LEASE_LOST'));
  f.owner.prepare = prepare;

  const cold = await f.post('bootstrap', { selection });
  expect(cold.status).toBe(202);
  expect(await cold.json()).toEqual({ state: 'preparing' });
  expect(bootstrap).not.toHaveBeenCalled();

  const lost = await f.post('bootstrap', { selection });
  expect(lost.status).toBe(202);
  expect(await lost.json()).toEqual({ state: 'preparing' });
  expect(bootstrap).toHaveBeenCalledTimes(1);

  expect(prepare).toHaveBeenCalledTimes(3);
  for (const call of prepare.mock.calls) {
    expect(call[3]).toEqual({ longPoll: false });
  }
});

it('handles /steer-queued outcomes, unconfirmed 503, and maps PG SQLSTATE errors to retryable 503 without leaking SQL (D4.8)', async (t) => {
  const f = await fixture(t);
  const taskId = randomUUID();
  const threadId = randomUUID();
  const steerQueued = vi.fn();
  f.document.steerQueued = steerQueued;

  steerQueued.mockResolvedValueOnce({ outcome: 'steered' });
  const ok = await f.post('steer-queued', {
    taskId,
    threadId: threadId.toUpperCase(),
  });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ outcome: 'steered' });
  expect(steerQueued.mock.calls[0]?.[1]).toMatchObject({ taskId, threadId });

  steerQueued.mockRejectedValueOnce(new DataAccessError('not_found'));
  const missing = await f.post('steer-queued', { taskId, threadId });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({
    error: { code: 'not_found' },
  });

  steerQueued.mockRejectedValueOnce(
    new DataAccessError('authorization_denied'),
  );
  const denied = await f.post('steer-queued', { taskId, threadId });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({
    error: { code: 'authorization_denied' },
  });

  steerQueued.mockRejectedValueOnce(new AccountSteerUnconfirmedError());
  const unconfirmed = await f.post('steer-queued', { taskId, threadId });
  expect(unconfirmed.status).toBe(503);
  expect(await unconfirmed.json()).toMatchObject({
    error: { code: 'steer_unconfirmed', retryable: true },
  });

  // PG deadlock/lock_timeout/unique errors wrapped in .cause must map to retryable 503 queue_busy
  // and never leak SQL constraint details or return 500.
  for (const sqlState of ['40P01', '55P03', '40001', '23505']) {
    const pgErr = Object.assign(new Error('secret_constraint_detail_xyz'), {
      code: sqlState,
    });
    steerQueued.mockRejectedValueOnce(new Error('wrapper', { cause: pgErr }));
    const busy = await f.post('steer-queued', { taskId, threadId });
    expect(busy.status).toBe(503);
    const body = await busy.json();
    expect(body).toMatchObject({
      error: { code: 'queue_busy', retryable: true },
    });
    expect(JSON.stringify(body)).not.toContain('secret_constraint_detail_xyz');
  }
});
