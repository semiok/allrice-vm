import type { ManagedHostService } from './contract.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { admissionFixture } from './admission.fixture.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import type { RequestContext } from '@allrice/contracts';
import type { PersonVmBinding } from '@allrice/person-vm';
import { createEgressGateway, EgressPrepareRollbackError } from './gateway.js';
import { createOkxMarketRoutes, createPackageMirrorRoutes } from './routes.js';
import {
  EgressError,
  type EgressResponse,
  type GuestEgressAccess,
} from './contract.js';
import { createHash } from 'node:crypto';

const signal = () => new AbortController().signal;
const binding: PersonVmBinding = {
  vmId: 'vm-a',
  personId: 'person-a',
  organizationId: 'org-a',
  instanceId: 'instance-a',
  leaseEpoch: 1,
};
const asJson = (value: unknown): EgressResponse => ({
  status: 200,
  contentType: 'application/json',
  body: Buffer.from(JSON.stringify(value)),
});
const candles = {
  code: '0',
  data: [['1000', '1', '2', '1', '2', '10', '10', '10', '1']],
};
const budgets = { maxResponseBytes: 100000, timeoutMs: 5000 };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}
async function fixture(
  extra: Partial<Parameters<typeof createEgressGateway>[0]> = {},
  remove: (binding: PersonVmBinding) => Promise<void> = async () => {},
  allocate = false,
  runPrepare: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
) {
  const port = allocate ? 0 : await freePort();
  let access: GuestEgressAccess | undefined;
  let current = binding;
  const revoked: PersonVmBinding[] = [];
  const upstream = vi.fn(async () => asJson(candles));
  const authority = {
    context: vi.fn(
      async () =>
        ({
          actor: { id: 'person-a' },
          organizationId: 'org-a',
        }) as RequestContext,
    ),
    allow: vi.fn(async () => {}),
  };
  const mount = '/synthetic/mounted-vm-a';
  const provisioner = {
    endpoint: vi.fn(async (_vmId: string, gatewayPorts: readonly number[]) => {
      const selected = gatewayPorts[0] ?? port;
      return {
        host: '127.0.0.1',
        port: selected,
        guestOrigin: `http://127.0.0.1:${selected}`,
      };
    }),
    install: vi.fn(
      async (
        _binding: PersonVmBinding,
        _mount: string,
        value: GuestEgressAccess,
      ) => {
        access = value;
      },
    ),
    remove: vi.fn(remove),
  };
  const gateway = createEgressGateway({
    policy: {
      routes: createOkxMarketRoutes({
        ...budgets,
        symbols: ['ETH-USDT', 'BTC-USDT'],
        bars: ['4H', '1D'],
        maxCandles: 100,
      }),
    },
    admission: admissionFixture(),
    vm: {
      assertAdmissionBinding: vi.fn(async (_context, expected) => {
        if (JSON.stringify(expected) !== JSON.stringify(current))
          throw new EgressError('STALE_BINDING');
      }),
    },
    authority,
    transport: { read: upstream },
    revokeModel: async (b) => {
      revoked.push(b);
    },
    provisioner,
    ...extra,
  });
  let receipt = await runPrepare(() =>
    gateway.prepare(binding, { gatewayPorts: [], mount }, signal()),
  );
  cleanup.push(() => gateway.revoke(receipt, 'stop', signal()));
  return {
    gateway,
    mount,
    provisioner,
    upstream,
    authority,
    revoked,
    get access() {
      return access!;
    },
    get receipt() {
      return receipt;
    },
    async next() {
      current = { ...binding, instanceId: 'instance-b', leaseEpoch: 2 };
      receipt = await gateway.prepare(
        current,
        { gatewayPorts: receipt.gatewayPorts, mount },
        signal(),
      );
      return receipt;
    },
    async read(
      path = '/market/okx/candles?symbol=ETH-USDT&bar=4H&limit=10',
      init: RequestInit = {},
    ) {
      return fetch(access!.origin + path, {
        ...init,
        headers: {
          authorization: 'Bearer ' + access!.capability,
          ...init.headers,
        },
      });
    },
  };
}

describe('trusted VM HTTP egress (VM and identity owners are explicit fixtures)', () => {
  it('accepts real listener requests after the short prepare scope has ended', async () => {
    const prewarm = new AsyncLocalStorage<AbortSignal>();
    const stopped = new AbortController();
    const allow = vi.fn(async () => {
      expect(prewarm.getStore()).toBeUndefined();
    });
    const f = await fixture(
      {
        authority: {
          allow,
          context: async () =>
            ({ actor: { id: 'person-a' } }) as RequestContext,
        },
      },
      undefined,
      true,
      (work) => prewarm.run(stopped.signal, work),
    );
    stopped.abort();
    const response = await f.read();
    expect(response.status).toBe(200);
    await response.json();
    expect(allow).toHaveBeenCalledTimes(2);
  });
  it('reads market data via the authenticated real HTTP entry and checks present authority twice', async () => {
    const f = await fixture();
    const response = await f.read();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(candles);
    expect(f.upstream).toHaveBeenCalledTimes(1);
    expect(f.authority.allow).toHaveBeenCalledTimes(2);
    const [url] = f.upstream.mock.calls[0]! as unknown as [URL];
    expect(url.href).toBe(
      'https://www.okx.com/api/v5/market/candles?instId=ETH-USDT&bar=4H&limit=10',
    );
    expect(JSON.stringify(f.receipt)).not.toContain(f.access.capability);
  });
  it('first empty lease allocates the actual listener once and persists its exact port on the next epoch', async () => {
    const f = await fixture({}, async () => {}, true);
    const port = f.receipt.gatewayPorts[0];
    if (port === undefined) throw Error('missing actual listener');
    expect(port).toBeGreaterThan(0);
    expect(new URL(f.access.origin).port).toBe(String(port));
    expect(f.provisioner.endpoint).toHaveBeenNthCalledWith(
      1,
      binding.vmId,
      [],
      expect.any(AbortSignal),
    );
    const first = f.receipt;
    await expect(
      f.gateway.prepare(
        binding,
        { gatewayPorts: [], mount: f.mount },
        signal(),
      ),
    ).resolves.toBe(first);
    expect(f.provisioner.endpoint).toHaveBeenCalledTimes(1);
    expect(f.provisioner.install).toHaveBeenCalledTimes(1);
    const next = await f.next();
    expect(next.gatewayPorts).toEqual(first.gatewayPorts);
    expect(f.provisioner.endpoint).toHaveBeenNthCalledWith(
      2,
      binding.vmId,
      first.gatewayPorts,
      expect.any(AbortSignal),
    );
    expect(await (await f.read()).json()).toEqual(candles);
  });
  it('same empty or persisted lease ports and the installed mount reuse one actual receipt', async () => {
    const f = await fixture();
    const receipt = f.receipt,
      access = f.access;
    for (const gatewayPorts of [[], receipt.gatewayPorts]) {
      await expect(
        f.gateway.prepare(binding, { gatewayPorts, mount: f.mount }, signal()),
      ).resolves.toBe(receipt);
    }
    expect(f.provisioner.endpoint).toHaveBeenCalledTimes(1);
    expect(f.provisioner.install).toHaveBeenCalledTimes(1);
    expect(f.provisioner.install).toHaveBeenCalledWith(
      binding,
      f.mount,
      access,
      expect.any(AbortSignal),
    );
    expect(f.provisioner.remove).not.toHaveBeenCalled();
    await f.gateway.assertActive(receipt, signal());
    expect(f.access).toBe(access);
    expect(await (await f.read()).json()).toEqual(candles);
  });
  it('conflicting persisted ports reject only that preparation and preserve the installed owner', async () => {
    const f = await fixture();
    const port = f.receipt.gatewayPorts[0];
    if (port === undefined) throw Error('missing allocated port');
    const failed = f.gateway.prepare(
      binding,
      { gatewayPorts: [port === 65535 ? 65534 : port + 1], mount: f.mount },
      signal(),
    );
    await expect(failed).rejects.toBeInstanceOf(EgressError);
    await expect(failed).rejects.toMatchObject({ code: 'POLICY_INVALID' });
    expect(f.provisioner.endpoint).toHaveBeenCalledTimes(1);
    expect(f.provisioner.install).toHaveBeenCalledTimes(1);
    expect(f.provisioner.remove).not.toHaveBeenCalled();
    expect(f.revoked).toEqual([]);
    await f.gateway.assertActive(f.receipt, signal());
    expect(await (await f.read()).json()).toEqual(candles);
  });
  it('another mount rejects only that preparation without reinstalling or revoking valid access', async () => {
    const f = await fixture();
    const failed = f.gateway.prepare(
      binding,
      { gatewayPorts: f.receipt.gatewayPorts, mount: f.mount + '/another' },
      signal(),
    );
    await expect(failed).rejects.toBeInstanceOf(EgressError);
    await expect(failed).rejects.toMatchObject({ code: 'POLICY_INVALID' });
    expect(f.provisioner.endpoint).toHaveBeenCalledTimes(1);
    expect(f.provisioner.install).toHaveBeenCalledTimes(1);
    expect(f.provisioner.remove).not.toHaveBeenCalled();
    expect(f.revoked).toEqual([]);
    await f.gateway.assertActive(f.receipt, signal());
    expect(await (await f.read()).json()).toEqual(candles);
  });
  it('rejects unauthenticated host callers and forged identity before upstream', async () => {
    const f = await fixture();
    const requests: Record<string, string>[] = [
      {},
      {
        authorization: 'Bearer wrong',
        'x-person-id': 'person-a',
        'x-vm-id': binding.vmId,
      },
    ];
    for (const headers of requests) {
      const r = await fetch(f.access.origin + '/market/okx/instruments', {
        headers,
      });
      expect(r.status).toBe(403);
      await r.body?.cancel();
    }
    expect(f.upstream).not.toHaveBeenCalled();
  });
  it.each([
    [
      '/market/okx/candles?symbol=ETH-USDT&symbol=BTC-USDT&bar=4H&limit=10',
      'GET',
    ],
    ['/market/okx/candles?symbol=ETH-USDT&bar=4H&limit=101', 'GET'],
    ['/market/okx/instruments?target=https://127.0.0.1', 'GET'],
    ['/api/v5/trade/order', 'GET'],
    ['/market/okx/instruments', 'POST'],
    [
      '/market/okx/candles?symbol=ETH-USDT&bar=4H&limit=10&approved=true',
      'GET',
    ],
  ])(
    'denies unregistered request %s %s without upstream side effects',
    async (path, method) => {
      const f = await fixture();
      const r = await f.read(path, { method });
      expect(r.status).toBe(403);
      await r.body?.cancel();
      expect(f.upstream).not.toHaveBeenCalled();
    },
  );
  it('rechecks revocation after an upstream read and returns no data', async () => {
    const f = await fixture();
    f.authority.allow
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        throw new EgressError('DENIED');
      });
    const r = await f.read();
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('1000');
  });
  it('rotates epoch capability on the same port; delayed revoke cannot kill the new epoch', async () => {
    const f = await fixture();
    const old = f.receipt,
      oldAccess = f.access;
    const next = await f.next();
    expect(next.gatewayPorts).toEqual(old.gatewayPorts);
    await f.gateway.revoke(old, 'takeover', signal());
    await f.gateway.assertActive(next, signal());
    const denied = await fetch(oldAccess.origin + '/market/okx/instruments', {
      headers: { authorization: 'Bearer ' + oldAccess.capability },
    });
    expect(denied.status).toBe(403);
    await denied.body?.cancel();
    expect((await f.read()).status).toBe(200);
    expect(f.revoked).toEqual([binding]);
    await expect(
      f.gateway.prepare(
        binding,
        { gatewayPorts: f.receipt.gatewayPorts, mount: f.mount },
        signal(),
      ),
    ).rejects.toThrow('STALE_BINDING');
  });
  it('aborts and drains in-flight upstream reads when revoking, including model drain', async () => {
    let began!: () => void;
    const started = new Promise<void>((r) => {
      began = r;
    });
    let ended = false;
    let modelDrained = false;
    const f = await fixture({
      transport: {
        read: async (_url, { signal }) => {
          began();
          await new Promise<void>((resolve) =>
            signal.addEventListener(
              'abort',
              () => {
                ended = true;
                resolve();
              },
              { once: true },
            ),
          );
          signal.throwIfAborted();
          return asJson(candles);
        },
      },
      revokeModel: async () => {
        modelDrained = true;
      },
    });
    const request = f.read().catch(() => null);
    await started;
    await f.gateway.revoke(f.receipt, 'stop', signal());
    await request;
    expect(ended).toBe(true);
    expect(modelDrained).toBe(true);
    await expect(f.gateway.assertActive(f.receipt, signal())).rejects.toThrow(
      'STALE_BINDING',
    );
  });
  it('retains cleanup failure as unknown and keeps admission closed', async () => {
    let fail = true;
    const f = await fixture({
      revokeModel: async () => {
        if (fail) throw Error('drain failed');
      },
    });
    await expect(f.gateway.revoke(f.receipt, 'stop', signal())).rejects.toThrow(
      'EGRESS_CLEANUP_INCOMPLETE',
    );
    await expect(f.gateway.assertActive(f.receipt, signal())).rejects.toThrow(
      'STALE_BINDING',
    );
    fail = false;
  });
  it('retires only the original unpublished binding after its rollback failed', async () => {
    const f = await fixture();
    const next = { ...binding, instanceId: 'instance-b', leaseEpoch: 2 };
    const install = Error('installation failed');
    const drain = Error('rollback failed');
    await expect(
      f.gateway.retireFailedPrepare(binding, signal()),
    ).rejects.toMatchObject({
      code: 'STALE_BINDING',
    });
    await expect(
      f.gateway.assertActive(f.receipt, signal()),
    ).resolves.toBeUndefined();
    f.provisioner.install.mockRejectedValueOnce(install);
    f.provisioner.remove.mockImplementation(
      async (removed?: PersonVmBinding) => {
        if (removed?.leaseEpoch === next.leaseEpoch) throw drain;
      },
    );
    await expect(
      f.gateway.prepare(next, { mount: f.mount, gatewayPorts: [] }, signal()),
    ).rejects.toMatchObject({
      name: 'EgressPrepareRollbackError',
      errors: [install, expect.objectContaining({ errors: [drain] })],
    });
    f.provisioner.remove.mockClear();
    await expect(
      f.gateway.retireFailedPrepare(binding, signal()),
    ).rejects.toMatchObject({
      code: 'STALE_BINDING',
    });
    const later = { ...next, instanceId: 'instance-c', leaseEpoch: 3 };
    await expect(
      f.gateway.prepare(later, { mount: f.mount, gatewayPorts: [] }, signal()),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(f.provisioner.remove).not.toHaveBeenCalled();
    await expect(f.gateway.retireFailedPrepare(next, signal())).rejects.toThrow(
      'EGRESS_CLEANUP_INCOMPLETE',
    );
    f.provisioner.remove.mockResolvedValue(undefined);
    await f.gateway.retireFailedPrepare(next, signal());
    expect(f.provisioner.remove).toHaveBeenLastCalledWith(
      next,
      expect.any(AbortSignal),
    );
    await expect(
      f.gateway.retireFailedPrepare(next, signal()),
    ).rejects.toMatchObject({
      code: 'STALE_BINDING',
    });
  });

  it('returns the original installation AggregateError when rollback has joined', async () => {
    const f = await fixture();
    const next = { ...binding, instanceId: 'instance-b', leaseEpoch: 2 };
    const install = new AggregateError(
      [Error('write failure')],
      'EGRESS_INSTALL_FAILED',
    );
    f.provisioner.install.mockRejectedValueOnce(install);
    const failure = await f.gateway
      .prepare(next, { mount: f.mount, gatewayPorts: [] }, signal())
      .catch((error: unknown) => error);
    expect(failure).toBe(install);
    expect(failure).not.toBeInstanceOf(EgressPrepareRollbackError);
    await expect(
      f.gateway.retireFailedPrepare(next, signal()),
    ).rejects.toMatchObject({
      code: 'STALE_BINDING',
    });
  });

  it('answers the exact stateless MCP path with Allow POST after authenticating the VM', async () => {
    const handle = vi.fn<NonNullable<ManagedHostService['handle']>>(
      async (_request, response) => {
        response.writeHead(202).end();
      },
    );
    const f = await fixture({
      services: [
        {
          id: 'account-control',
          path: '/v1/account-mcp',
          method: 'POST',
          methodNotAllowed: true,
          admissionOwner: 'service',
          handle,
        },
      ],
    });
    for (const method of ['GET', 'DELETE']) {
      const response = await f.read('/v1/account-mcp', { method });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
    expect(handle).not.toHaveBeenCalled();
    expect((await f.read('/v1/account-mcp', { method: 'POST' })).status).toBe(
      202,
    );
    expect(handle).toHaveBeenCalledOnce();
    expect((await f.read('/v1/account-mcp?extra=true')).status).not.toBe(405);
  });

  it('expires a managed request while it is still resolving authorization', async () => {
    const expired = vi.fn();
    const f = await fixture({
      services: [
        {
          id: 'timed-search',
          path: '/timed-search',
          method: 'POST',
          admissionOwner: 'service',
          timeoutMs: 25,
          async resolve(_request, _binding, active) {
            await new Promise<void>((done) => {
              if (active.aborted) done();
              else
                active.addEventListener('abort', () => done(), { once: true });
            });
            expired(active.reason);
            throw new EgressError('UNAVAILABLE');
          },
        },
      ],
    });
    const response = await f.read('/timed-search', { method: 'POST' });
    expect(response.status).toBe(502);
    expect(expired).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'TimeoutError' }),
    );
    expect(f.authority.allow).not.toHaveBeenCalled();
  });

  it('treats a valid retained credential as temporarily unavailable until the listener is claimed', async () => {
    const restored = { ...binding, vmId: 'vm-retained' };
    const port = await freePort();
    const access = {
      origin: `http://127.0.0.1:${port}`,
      capability: 'retained-credential-fixture',
    };
    let entered!: () => void;
    const listening = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseClaim!: () => void;
    const claim = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const f = await fixture({
      vm: { async assertAdmissionBinding() {} },
      provisioner: {
        async endpoint(_vm, gatewayPorts) {
          const chosen = gatewayPorts[0] ?? 0;
          return {
            host: '127.0.0.1',
            port: chosen,
            guestOrigin: `http://127.0.0.1:${chosen}`,
          };
        },
        async install() {},
        async readRetained() {
          return { access, claim: () => claim, abandon() {} };
        },
        async remove() {},
      },
    });
    const restoring = f.gateway.restore(
      {
        binding: restored,
        gatewayPorts: [port],
        bindingId: 'retained-binding',
      },
      f.mount,
      signal(),
      async () => entered(),
    );
    const read = (capability = access.capability) =>
      fetch(
        access.origin + '/market/okx/candles?symbol=ETH-USDT&bar=4H&limit=10',
        {
          headers: { authorization: 'Bearer ' + capability },
        },
      );
    try {
      await listening;
      expect((await read()).status).toBe(502);
      expect((await read('wrong-credential')).status).toBe(403);
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      releaseClaim();
      const receipt = await restoring;
      cleanup.push(() => f.gateway.revoke(receipt, 'stop', signal()));
    }
    expect((await read()).status).toBe(200);
  });

  it.each([false, true])(
    'keeps an explicit managed admission denial and joins the resolution (service classified %s)',
    async (translate) => {
      const failure = translate
        ? Error('Explicit binding denial')
        : new EgressError('STALE_BINDING');
      const report = vi.fn(() => (translate ? ('DENIED' as const) : undefined));
      const dispatch = vi.fn();
      const close = vi.fn(async () => {});
      let resolvedSignal: AbortSignal | undefined;
      const f = await fixture({
        vm: {
          async assertAdmissionBinding() {
            throw failure;
          },
        },
        services: [
          {
            id: 'managed-search',
            path: '/managed-search',
            method: 'POST',
            admissionOwner: 'service',
            async resolve(_request, _binding, active) {
              resolvedSignal = active;
              return {
                context: {} as RequestContext,
                onAuthorizationFailure: report,
                close,
                dispatch,
              };
            },
          },
        ],
      });
      const response = await f.read('/managed-search', { method: 'POST' });
      expect(response.status).toBe(403);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        failure,
        expect.any(AbortSignal),
      );
      expect(dispatch).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(resolvedSignal?.aborted).toBe(true));
    },
  );

  it('retires the resolution signal after a successful managed response closes', async () => {
    let resolvedSignal: AbortSignal | undefined;
    const f = await fixture({
      services: [
        {
          id: 'native-model',
          path: '/model',
          method: 'POST',
          admissionOwner: 'service',
          async resolve(_request, _binding, active) {
            resolvedSignal = active;
            return {
              context: {} as RequestContext,
              async dispatch(response) {
                setImmediate(() => response.writeHead(200).end('done'));
              },
            };
          },
        },
      ],
    });
    const response = await f.read('/model', { method: 'POST' });
    expect(await response.text()).toBe('done');
    await vi.waitFor(() => expect(resolvedSignal?.aborted).toBe(true));
  });

  it('terminates a failed native stream without writing a second response or hanging drain', async () => {
    let cancelled!: () => void;
    const cancellation = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    let fail!: () => void;
    const failing = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const f = await fixture({
      services: [
        {
          id: 'native-model',
          path: '/model',
          method: 'POST',
          admissionOwner: 'service',
          handle: async (_req, res, _trusted, signal) => {
            signal.addEventListener('abort', cancelled, { once: true });
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: started\n\n');
            await failing;
            throw Error('upstream lost');
          },
        },
      ],
    });
    const response = await f.read('/model', { method: 'POST' });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'started',
    );
    fail();
    await expect(reader.read()).rejects.toThrow();
    await cancellation;
    await f.gateway.revoke(f.receipt, 'stop', signal());
    await expect(f.gateway.assertActive(f.receipt, signal())).rejects.toThrow(
      'STALE_BINDING',
    );
  });
  it.each(['model', 'remove'])(
    'still closes transport and drains reads when %s cleanup throws synchronously',
    async (adapter) => {
      let began!: () => void;
      const started = new Promise<void>((resolve) => {
        began = resolve;
      });
      let aborted = false,
        fail = true;
      const remove = vi.fn(() => {
        if (fail && adapter === 'remove') throw Error('sync remove failure');
        return Promise.resolve();
      });
      const f = await fixture(
        {
          revokeModel: () => {
            if (fail && adapter === 'model')
              throw Error('sync cleanup failure');
            return Promise.resolve();
          },
          transport: {
            read: async (_url, { signal }) => {
              began();
              await new Promise<void>((resolve) =>
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted = true;
                    resolve();
                  },
                  { once: true },
                ),
              );
              signal.throwIfAborted();
              return asJson(candles);
            },
          },
        },
        remove,
      );
      const request = f.read().catch(() => null);
      await started;
      await expect(
        f.gateway.revoke(f.receipt, 'stop', signal()),
      ).rejects.toThrow('EGRESS_CLEANUP_INCOMPLETE');
      expect(aborted).toBe(true);
      expect(remove).toHaveBeenCalledTimes(1);
      await request;
      await expect(fetch(f.access.origin)).rejects.toThrow();
      fail = false;
    },
  );
});

describe('standard package metadata and byte integrity', () => {
  const body = Buffer.from('fixture package bytes');
  const integrity =
    'sha512-' + createHash('sha512').update(body).digest('base64');
  const options = {
    ...budgets,
    npmOrigin: 'https://registry.npmjs.org',
    pypiOrigin: 'https://pypi.org',
    pythonFilesOrigin: 'https://files.pythonhosted.org',
    maxArtifacts: 20,
  };
  it.each([
    ['npm', 'invalid-tail'],
    ['python', 'invalid-tail'],
    ['npm', 'output-size'],
    ['python', 'output-size'],
  ])(
    'rolls back %s index additions after %s transformation failure',
    (kind, failure) => {
      const routes = createPackageMirrorRoutes({
        ...options,
        maxArtifacts: 1,
        maxResponseBytes: 1000,
      });
      const route = routes.find((r) => r.id === `packages.${kind}.read`)!;
      const metadata = (name: string, invalidTail: boolean) =>
        kind === 'npm'
          ? {
              name,
              versions: {
                '1': {
                  name,
                  version: '1',
                  dist: {
                    tarball: `https://registry.npmjs.org/${name}/-/${name}.tgz`,
                    integrity,
                  },
                },
                ...(invalidTail ? { '2': {} } : {}),
              },
            }
          : {
              info: { name },
              releases: {
                '1': [
                  {
                    filename: `${name}.whl`,
                    url: `https://files.pythonhosted.org/packages/${name}.whl`,
                    digests: {
                      sha256: createHash('sha256').update(body).digest('hex'),
                    },
                  },
                  ...(invalidTail ? [{}] : []),
                ],
              },
            };
      const path = (name: string) =>
        kind === 'npm' ? `/npm/${name}` : `/python/simple/${name}/`;
      expect(() =>
        route.transform!(
          asJson(metadata('bad', failure === 'invalid-tail')),
          path('bad'),
          failure === 'output-size'
            ? 'http://' + 'x'.repeat(2000)
            : 'http://host',
        ),
      ).toThrow(
        failure === 'invalid-tail' ? 'INVALID_RESPONSE' : 'LIMIT_EXCEEDED',
      );
      expect(
        route.transform!(
          asJson(metadata('good', false)),
          path('good'),
          'http://host',
        ).status,
      ).toBe(200);
    },
  );
  it.each(['npm', 'python'])(
    'does not consume artifact capacity for failed %s metadata',
    async (kind) => {
      const sha = createHash('sha256').update(body).digest('hex');
      const metadata = (name: string, count: number) =>
        kind === 'npm'
          ? {
              name,
              versions: Object.fromEntries(
                Array.from({ length: count }, (_, i) => [
                  String(i),
                  {
                    name,
                    version: String(i),
                    dist: {
                      tarball: `https://registry.npmjs.org/${name}/-/${i}.tgz`,
                      integrity,
                    },
                  },
                ]),
              ),
            }
          : {
              info: { name },
              releases: {
                '1': Array.from({ length: count }, (_, i) => ({
                  filename: `${name}-${i}.whl`,
                  url: `https://files.pythonhosted.org/packages/${name}-${i}.whl`,
                  digests: { sha256: sha },
                })),
              },
            };
      const f = await fixture({
        policy: {
          routes: createPackageMirrorRoutes({ ...options, maxArtifacts: 2 }),
        },
        transport: {
          read: async (url) =>
            asJson(
              url.pathname.includes('large')
                ? metadata('large', 3)
                : metadata('small', 1),
            ),
        },
      });
      const path = (name: string) =>
        kind === 'npm' ? `/npm/${name}` : `/python/simple/${name}/`;
      const failed = await f.read(path('large'));
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ code: 'LIMIT_EXCEEDED' });
      const next = await f.read(path('small'));
      expect(next.status).toBe(200);
      expect(await next.text()).toContain('/packages/');
    },
  );
  it('rewrites npm metadata to same gateway and only serves checksum-matching artifacts', async () => {
    const routes = createPackageMirrorRoutes(options);
    const f = await fixture({
      policy: { routes },
      transport: {
        read: async (url) =>
          url.pathname.includes('/-/')
            ? { status: 200, contentType: 'application/octet-stream', body }
            : asJson({
                name: '@test/lib',
                versions: {
                  '1.0.0': {
                    name: '@test/lib',
                    version: '1.0.0',
                    dist: {
                      tarball:
                        'https://registry.npmjs.org/@test/lib/-/lib-1.0.0.tgz',
                      integrity,
                    },
                  },
                },
              }),
      },
    });
    const r = await f.read('/npm/%40test%2Flib');
    expect(r.status).toBe(200);
    const metadata = await r.json();
    const target = new URL(metadata.versions['1.0.0'].dist.tarball);
    expect(target.origin).toBe(f.access.origin);
    const artifact = await f.read(target.pathname);
    expect(Buffer.from(await artifact.arrayBuffer())).toEqual(body);
    expect(
      (await f.read('/packages/' + 'a'.repeat(64) + '/fake.tgz')).status,
    ).toBe(403);
  });
  it('does not admit an artifact URL from a malicious metadata origin', async () => {
    const f = await fixture({
      policy: { routes: createPackageMirrorRoutes(options) },
      transport: {
        read: async () =>
          asJson({
            name: 'lib',
            versions: {
              '1': {
                name: 'lib',
                version: '1',
                dist: { tarball: 'https://127.0.0.1/private.tgz', integrity },
              },
            },
          }),
      },
    });
    expect((await f.read('/npm/lib')).status).toBe(502);
  });
  it('serves pip simple HTML with hashes and Basic local capability, not upstream credentials', async () => {
    const sha = createHash('sha256').update(body).digest('hex');
    const f = await fixture({
      policy: { routes: createPackageMirrorRoutes(options) },
      transport: {
        read: async (url) =>
          url.hostname === 'files.pythonhosted.org'
            ? { status: 200, contentType: 'application/octet-stream', body }
            : asJson({
                info: { name: 'a_pkg' },
                releases: {
                  '1': [
                    {
                      filename: 'a_pkg-1-py3-none-any.whl',
                      url: 'https://files.pythonhosted.org/packages/a.whl',
                      digests: { sha256: sha },
                      requires_python: '>=3.8',
                      yanked: false,
                    },
                  ],
                },
              }),
      },
    });
    const r = await f.read('/python/simple/a-pkg/', {
      headers: {
        authorization:
          'Basic ' +
          Buffer.from('egress:' + f.access.capability).toString('base64'),
      },
    });
    const html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain('#sha256=' + sha);
    expect(html).not.toContain('files.pythonhosted.org');
    expect(html).not.toContain(f.access.capability);
    const path = new URL(/href="([^"]+)/.exec(html)![1]!).pathname;
    expect((await f.read(path)).status).toBe(200);
  });
  it('denies nonconfigured package query and corrupt upstream bytes', async () => {
    const routes = createPackageMirrorRoutes(options);
    expect(() =>
      routes[0]!.target(
        new URLSearchParams('target=https://evil.invalid'),
        '/npm/lib',
      ),
    ).toThrow('DENIED');
    const metadata = routes[0]!.transform!(
      asJson({
        name: 'lib',
        versions: {
          '1': {
            name: 'lib',
            version: '1',
            dist: {
              tarball: 'https://registry.npmjs.org/lib/-/lib.tgz',
              integrity,
            },
          },
        },
      }),
      '/npm/lib',
      'http://gateway:1234',
    );
    const url = new URL(
      JSON.parse(Buffer.from(metadata.body).toString()).versions['1'].dist
        .tarball,
    );
    expect(() =>
      routes[2]!.transform!(
        {
          status: 200,
          contentType: 'application/octet-stream',
          body: Buffer.from('corrupt'),
        },
        url.pathname,
        url.origin,
      ),
    ).toThrow('INVALID_RESPONSE');
  });
});
