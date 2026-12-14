import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  accountBrowserPresencePing,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { WebSocket } from 'ws';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as workbenchHttp from '../d-entry/account-workbench-http.js';
import type { OpenAccountNativeCarrier } from '../d-entry/account-workbench-owner.js';
import { deferred } from '../d-entry/native-entry.fixture.js';
import type { DEntryAccountHostProcessPort } from '../native-web/account-host-supervisor.js';
import { AccountAuthorityLeaseBusy } from './model-authorization/authority-read.js';
import { createProductionAccountWorkbench } from './production-account-workbench.js';

const runtimeFixture = vi.hoisted(() => ({
  resolve: vi.fn(),
  assertCurrentBinding: vi.fn(),
  runningControl: vi.fn(),
  openWorkbenchRoot: vi.fn(),
  withIdleFence: undefined as
    DEntryAccountHostProcessPort['withIdleFence'] | undefined,
}));

vi.mock('../native-web/account-runtime.js', () => ({
  createStageAAccountPersonVm: (
    _vmInput: unknown,
    runtimeInput: {
      withIdleFence?: DEntryAccountHostProcessPort['withIdleFence'];
    },
  ) => {
    runtimeFixture.withIdleFence = runtimeInput.withIdleFence;
    return {
      runtime: {},
      close: async () => {},
      runningControl: runtimeFixture.runningControl,
      openWorkbenchRoot: runtimeFixture.openWorkbenchRoot,
      service: {
        resolve: runtimeFixture.resolve,
        assertCurrentBinding: runtimeFixture.assertCurrentBinding,
      },
    };
  },
}));

vi.mock('../d-entry/business-schedule-retirement.js', () => ({
  createAccountScheduleRetirementOwner: () => ({ close: async () => {} }),
}));

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  assertDEntryAccountBrowserRelease: vi.fn(async () => {}),
  createDEntryTaskQueue: vi.fn(() => ({
    readHostActivitySnapshot: vi.fn(async () => ({ active: 0, queued: 0 })),
  })),
  hasUnfinishedDEntryA2Writes: vi.fn(async () => false),
  hasUnfinishedDEntryHostToolOperations: vi.fn(async () => false),
  prepareDEntryAccountThread: vi.fn(),
  readDEntryAccountDirectory: vi.fn(),
  requireDEntryAccountStartupIdentity: vi.fn(),
  subscribeDEntryEmployeeArchive: vi.fn(async () => async () => {}),
}));

async function waitUntil(check: () => Promise<void> | void) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      await check();
      return;
    } catch (error) {
      if (attempt === 199) throw error;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

type HttpResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

function postJson(
  port: number,
  path: string,
  body: Record<string, unknown>,
  token: string,
) {
  const payload = JSON.stringify(body);
  return new Promise<HttpResponse>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function createReconnectHarness(idleMs: number) {
  const root: DEntryAccountWorkbenchRoot = {
    threadId: randomUUID(),
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    nativeWorkspaceId: 'native-workspace',
    nativeSessionId: 'native-root',
  };
  const identity: DEntryIdentity = {
    organizationId: root.organizationId,
    personId: root.personId,
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const host: DEntryAccountHostKey = {
    organizationId: root.organizationId,
    personId: root.personId,
    vmId: root.vmId,
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const jobId = randomUUID();
  const context: RequestContext = {
    requestId: randomUUID(),
    organizationId: root.organizationId,
    workspaceId: root.workspaceId,
    actor: { type: 'user', id: root.personId },
    sessionId: randomUUID(),
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
  const directory = {
    roots: [root],
    workspace: {
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      viewerId: root.personId,
      employees: [],
      employeeOrderRevision: 0,
      sessions: [],
    },
  };
  const token = 'fixture-session-token-123456';
  let authenticated = true;
  let cutoverOpen = true;
  let upgradeInProgress = false;

  const selection = {
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
  };
  vi.mocked(database.prepareDEntryAccountThread).mockResolvedValue({
    chosen: selection,
    identity,
  });
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    identity,
  );
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValue(directory);
  runtimeFixture.resolve.mockResolvedValue(host);
  runtimeFixture.assertCurrentBinding.mockResolvedValue(undefined);
  runtimeFixture.runningControl.mockResolvedValue({ host, jobId });
  runtimeFixture.openWorkbenchRoot.mockResolvedValue(root);

  const carrierRevocations: AbortController[] = [];
  const carrierCloses = vi.fn(async () => {});
  const carrierRpc = vi.fn(async () => Response.json({ ok: true }));
  const readIdleSample = vi.fn(async () => ({ quiet: true, revision: 1 }));
  const lifetime = new AbortController();

  let installedOwner: workbenchHttp.DEntryAccountWorkbenchOwner | undefined;
  const installSpy = vi
    .spyOn(workbenchHttp, 'installDEntryAccountWorkbench')
    .mockImplementation((owner) => {
      installedOwner = owner;
      return () => {
        if (installedOwner === owner) installedOwner = undefined;
      };
    });

  const openCarrier: OpenAccountNativeCarrier = async () => {
    const revoked = new AbortController();
    carrierRevocations.push(revoked);
    return {
      host,
      jobId,
      profile: {
        manifestSha256: 'a'.repeat(64),
        graph: {
          rev: 'fixture',
          release: { version: '0.2.1-rc.2' },
          entries: [
            {
              id: 'fixture-entry',
              url: 'plugins/??fixture-entry',
              rev: 'fixture',
            },
          ],
          batches: [
            {
              phase: 'bootstrap',
              url: 'plugins/??fixture-entry',
              rev: 'fixture',
              entries: ['fixture-entry'],
            },
          ],
        },
        injections: [
          {
            kind: 'script',
            placement: 'head',
            text: 'window.__DSH_FIXTURE__=1;',
          },
        ],
      },
      revoked: revoked.signal,
      assertCurrent: async () => {},
      rpc: carrierRpc,
      bundle: async () => new Uint8Array(),
      mux: async ({ incoming }) => {
        for await (const frame of incoming) expect(frame).toBeDefined();
      },
      task: {
        prompt: async () => Response.json({ ok: true }),
      },
      close: carrierCloses,
    };
  };

  const mounted = createProductionAccountWorkbench({
    providers: {
      native: { requireAccountLaunchProfile: vi.fn() },
      disk: {},
    },
    vm: {
      store: {
        read: vi.fn(async () => ({
          personId: host.personId,
          organizationId: host.organizationId,
          vmId: host.vmId,
          instanceId: host.instanceId,
          leaseEpoch: host.leaseEpoch,
          phase: 'running',
          leaseOwner: null,
          holds: [],
          lastActivityAt: new Date(0).toISOString(),
        })),
      },
      leaseTtlMs: 30_000,
    },
    upgradeVmReader: { read: vi.fn() },
    control: {
      readIdleSample,
      idleSampleCurrent: () => true,
    },
    idle: {
      idleMs,
      sampleIntervalMs: 60_000,
      enabled: () => true,
    },
    store: {
      read: vi.fn(async () => ({
        key: host,
        phase: 'running',
        lastActivityAt: new Date(0),
      })),
    },
    openCarrier,
    authority: {
      withCurrentSelection: async (
        _ctx: unknown,
        _id: unknown,
        _sig: unknown,
        work: () => Promise<unknown>,
      ) => work(),
    },
    lifetime: lifetime.signal,
    upgradeInProgress: () => upgradeInProgress,
  } as unknown as Parameters<typeof createProductionAccountWorkbench>[0]);

  mounted.publish();

  const handlers = workbenchHttp.createDEntryAccountWorkbenchHandlers(
    lifetime.signal,
    {
      owner: () => installedOwner,
      authenticate: vi.fn(async (supplied) =>
        authenticated && supplied === token ? context : null,
      ),
      assertOpen: vi.fn(async () => {
        if (!cutoverOpen)
          throw new database.DataAccessError('authorization_denied');
      }),
    },
  );

  const server = createServer((req, res) => {
    void handlers.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  let mux: Promise<void> | undefined;
  server.on('upgrade', (req, socket, head) => {
    mux = handlers.upgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const openAccount = (operation: 'prepare' | 'bootstrap') =>
    postJson(
      port,
      '/internal/d-entry/account/' + operation,
      {
        organizationId: root.organizationId,
        selection: {
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          threadId: root.threadId,
        },
      },
      token,
    );
  const bootstrap = async () => {
    const res = await openAccount('bootstrap');
    expect(res.status).toBe(200);
    return (JSON.parse(res.body) as { accountId: string }).accountId;
  };

  const status = (accountId: string) =>
    postJson(
      port,
      '/internal/d-entry/account/status',
      {
        organizationId: root.organizationId,
        accountId,
        workspaceId: root.workspaceId,
      },
      token,
    );

  const writePresentation = (
    accountId: string,
    endpoint: 'settings/mutate' | 'session/rename',
  ) =>
    postJson(
      port,
      '/internal/d-entry/account/rpc',
      {
        organizationId: root.organizationId,
        workspaceId: root.workspaceId,
        accountId,
        endpoint,
        envelope: JSON.stringify({
          type: 'client-request',
          method: endpoint,
          rpcId: randomUUID(),
          payload: {
            args:
              endpoint === 'session/rename'
                ? {
                    request: {
                      sessionId: root.nativeSessionId,
                      title: 'Renamed',
                    },
                  }
                : {
                    ns: 'ui-theme',
                    ops: [{ op: 'set', path: ['preference'], value: 'dark' }],
                  },
          },
        }),
      },
      token,
    );

  const retire = (accountId: string) =>
    postJson(
      port,
      '/internal/d-entry/account/retire',
      {
        organizationId: root.organizationId,
        accountId,
        workspaceId: root.workspaceId,
      },
      token,
    );

  const connectMux = async (accountId: string) => {
    const query = new URLSearchParams({
      accountId,
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
    });
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/internal/d-entry/account/mux?${query.toString()}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const [firstMessage] = await once(ws, 'message');
    expect(firstMessage.toString()).toContain(
      'allrice-account-v1 {"type":"directory"',
    );
    return ws;
  };

  let closing: Promise<void> | undefined;
  return {
    root,
    host,
    mounted,
    lifetime,
    carrierRevocations,
    carrierCloses,
    carrierRpc,
    directory,
    readIdleSample,
    bootstrap,
    prepare: () => openAccount('prepare'),
    status,
    writePresentation,
    retire,
    connectMux,
    joinMux: () => mux,
    setUpgradeInProgress(value: boolean) {
      upgradeInProgress = value;
    },
    setAuthenticated(value: boolean) {
      authenticated = value;
    },
    setCutoverOpen(value: boolean) {
      cutoverOpen = value;
    },
    close() {
      return (closing ??= (async () => {
        lifetime.abort();
        await handlers.close();
        await mounted.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        installSpy.mockRestore();
      })());
    },
  };
}

describe('production account workbench reconnect grace alignment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps a disconnected tab resumable across configured idleMs without 409 renew while marking it inactive for VM idle accounting', async () => {
    const configuredIdleMs = 15 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await createReconnectHarness(configuredIdleMs);
    try {
      const accountId = await h.bootstrap();
      const firstSocket = await h.connectMux(accountId);

      // Active browser presence blocks ordinary idle sampling.
      firstSocket.ping(accountBrowserPresencePing);
      await waitUntil(() => {
        expect(
          database.assertDEntryAccountBrowserRelease,
        ).toHaveBeenCalledOnce();
      });
      await runtimeFixture.withIdleFence!(
        h.host,
        h.lifetime.signal,
        async () => 'blocked-by-presence',
      );
      expect(h.readIdleSample).not.toHaveBeenCalled();

      // Simulate silent mobile background disconnect (socket closes without retire()).
      const closed = once(firstSocket, 'close');
      firstSocket.close();
      await closed;

      // Once mux cleanup finishes, the idle clock can run during reconnect grace.
      await h.joinMux();
      await runtimeFixture.withIdleFence!(
        h.host,
        h.lifetime.signal,
        async () => 'sampled',
      );
      expect(h.readIdleSample).toHaveBeenCalledTimes(1);

      // Well past legacy 60s (and up to idleMs - 1), revalidate status succeeds with
      // 200 (no 409 renew) and WS re-attaches seamlessly to the same document.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(vi.getTimerCount()).toBe(1);
      const midStatus = await h.status(accountId);
      expect(midStatus).toMatchObject({ status: 200 });
      expect(midStatus.headers['x-allrice-account-renew']).toBeUndefined();

      await vi.advanceTimersByTimeAsync(configuredIdleMs - 60_002);
      expect(vi.getTimerCount()).toBe(1);
      const lateStatus = await h.status(accountId);
      expect(lateStatus).toMatchObject({ status: 200 });
      expect(lateStatus.headers['x-allrice-account-renew']).toBeUndefined();

      const reconnected = await h.connectMux(accountId);
      // Holding the reconnected socket past idleMs keeps the document alive.
      await vi.advanceTimersByTimeAsync(configuredIdleMs + 60_000);
      const connectedStatus = await h.status(accountId);
      expect(connectedStatus.status).toBe(200);

      // A second silent disconnect retires the document cleanly once configured idleMs elapses.
      const closedAgain = once(reconnected, 'close');
      reconnected.close();
      await closedAgain;
      await h.joinMux();

      await vi.advanceTimersByTimeAsync(configuredIdleMs - 1);
      expect((await h.status(accountId)).status).toBe(200);

      await vi.advanceTimersByTimeAsync(1);
      const retiredStatus = await h.status(accountId);
      expect(retiredStatus.status).toBe(404);
      expect(h.carrierCloses).toHaveBeenCalledOnce();
    } finally {
      await h.close();
      vi.useRealTimers();
    }
  });

  it('blocks new and already authenticated handshakes from the start of upgrade until admission reopens', async () => {
    const h = await createReconnectHarness(1_200_000);
    const checking = deferred<void>();
    const resumeCheck = deferred<void>();
    try {
      const accountId = await h.bootstrap();
      runtimeFixture.assertCurrentBinding.mockImplementationOnce(async () => {
        checking.resolve();
        await resumeCheck.promise;
      });
      const pending = h.connectMux(accountId);
      void pending.catch(() => {});
      await checking.promise;
      // No physical startup or per-VM fence has been acquired yet.
      h.setUpgradeInProgress(true);
      expect((await h.prepare()).status).toBe(503);
      await expect(h.connectMux(accountId)).rejects.toThrow(
        'Unexpected server response: 503',
      );
      resumeCheck.resolve();
      await expect(pending).rejects.toThrow('Unexpected server response: 503');
      h.setUpgradeInProgress(false);
      const prepared = await h.prepare();
      expect(prepared.status).toBe(200);
      expect(JSON.parse(prepared.body)).toEqual({ state: 'ready' });
      expect((await h.connectMux(accountId)).readyState).toBe(WebSocket.OPEN);
    } finally {
      resumeCheck.resolve();
      await h.close();
    }
  });

  it.each(['settings/mutate', 'session/rename'] as const)(
    'joins an admitted %s write before physical stop dispatch',
    async (endpoint) => {
      const h = await createReconnectHarness(1_200_000);
      const admitted = deferred<void>();
      const dispatch = deferred<void>();
      const guestWrite = vi.fn();
      let writing: ReturnType<typeof h.writePresentation> | undefined;
      try {
        const accountId = await h.bootstrap();
        const socket = await h.connectMux(accountId);
        h.carrierRpc.mockImplementationOnce(async () => {
          admitted.resolve();
          await dispatch.promise;
          guestWrite();
          return Response.json({ ok: true });
        });
        writing = h.writePresentation(accountId, endpoint);
        await admitted.promise;
        h.setUpgradeInProgress(true);
        const stop = vi.fn(async () => {});
        await expect(
          h.mounted.withUpgradeBrowserFence(h.host, stop),
        ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
        expect(stop).not.toHaveBeenCalled();
        expect(guestWrite).not.toHaveBeenCalled();
        expect(socket.readyState).toBe(WebSocket.OPEN);
        expect((await h.writePresentation(accountId, endpoint)).status).toBe(
          503,
        );

        dispatch.resolve();
        expect((await writing).status).toBe(200);
        expect(guestWrite).toHaveBeenCalledOnce();
        h.setUpgradeInProgress(false);
        const closed = once(socket, 'close');
        await h.mounted.withUpgradeBrowserFence(
          h.host,
          async (closeBrowsers) => {
            closeBrowsers();
            expect((await closed)[0]).toBe(1012);
            expect(
              (await h.writePresentation(accountId, endpoint)).status,
            ).toBe(503);
          },
        );
        expect(h.carrierRpc).toHaveBeenCalledOnce();
      } finally {
        dispatch.resolve();
        await writing?.catch(() => {});
        await h.close();
      }
    },
  );

  it('retries both the first mux directory and its refresh after temporary VM lease conflicts', async () => {
    const h = await createReconnectHarness(1_200_000);
    try {
      const accountId = await h.bootstrap();
      const read = vi
        .mocked(database.readDEntryAccountDirectory)
        .mockClear()
        .mockRejectedValueOnce(new AccountAuthorityLeaseBusy())
        .mockResolvedValueOnce(h.directory)
        .mockRejectedValueOnce(new AccountAuthorityLeaseBusy());
      const browser = await h.connectMux(accountId);
      const [refresh] = await once(browser, 'message', {
        signal: AbortSignal.timeout(5000),
      });
      expect(refresh.toString()).toContain(
        'allrice-account-v1 {"type":"directory"',
      );
      expect(browser.readyState).toBe(WebSocket.OPEN);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      await h.close();
    }
  });

  it('enforces immediate sign-out/cutover revocation during reconnectGraceMs and keeps expired renewal TTL aligned to idleMs', async () => {
    const configuredIdleMs = 12 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await createReconnectHarness(configuredIdleMs);
    try {
      const accountId = await h.bootstrap();
      await vi.advanceTimersByTimeAsync(60_001);

      // Sign-out immediately blocks status even while document is inside reconnectGraceMs.
      h.setAuthenticated(false);
      const signedOut = await h.status(accountId);
      expect(signedOut.status).toBe(401);
      expect(signedOut.headers['x-allrice-account-renew']).toBeUndefined();

      // Cutover close immediately blocks status during reconnectGraceMs
      // (Worker maps pre-admission authorization_denied to 404 without renewal).
      h.setAuthenticated(true);
      h.setCutoverOpen(false);
      const cutoverClosed = await h.status(accountId);
      expect(cutoverClosed.status).toBe(404);
      expect(cutoverClosed.headers['x-allrice-account-renew']).toBeUndefined();
      h.setCutoverOpen(true);

      // Simulate VM idle stop (carrier loss) while tab is disconnected.
      h.carrierRevocations[0]!.abort(new PersonVmError('LEASE_LOST'));
      await vi.advanceTimersByTimeAsync(60_001);
      const renewStatus = await h.status(accountId);
      expect(renewStatus.status).toBe(409);
      expect(renewStatus.headers['x-allrice-account-renew']).toBe('1');

      // Even in the expired renewal window, sign-out revokes immediately with 401.
      h.setAuthenticated(false);
      const expiredSignedOut = await h.status(accountId);
      expect(expiredSignedOut.status).toBe(401);
      expect(
        expiredSignedOut.headers['x-allrice-account-renew'],
      ).toBeUndefined();
      h.setAuthenticated(true);

      // After configuredIdleMs elapses from carrier loss, expired entry is evicted.
      await vi.advanceTimersByTimeAsync(configuredIdleMs - 60_001);
      const evicted = await h.status(accountId);
      expect(evicted.status).toBe(404);
    } finally {
      await h.close();
      vi.useRealTimers();
    }
  });

  it('retires immediately on explicit /retire and clears all timers on workbench shutdown', async () => {
    const configuredIdleMs = 25 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await createReconnectHarness(configuredIdleMs);
    try {
      const firstId = await h.bootstrap();
      const retireRes = await h.retire(firstId);
      expect(retireRes.status).toBe(204);
      expect((await h.status(firstId)).status).toBe(404);
      expect(vi.getTimerCount()).toBe(0);

      // Leave one document silently disconnected (detachTimer) and one carrier-lost (expired timer).
      await h.bootstrap();
      await h.bootstrap();
      h.carrierRevocations[2]!.abort(new PersonVmError('LEASE_LOST'));
      expect(vi.getTimerCount()).toBe(2);

      await h.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await h.close();
      vi.useRealTimers();
    }
  });
});
