import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { RequestContext } from '@allrice/contracts';
import { EgressError } from '@allrice/egress-gateway';
import type {
  PersonVmAdmissionBoundary,
  PersonVmBinding,
} from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import { HandlerError } from '../errors.js';
import { DshClientCleanupError } from '../harness/dsh-client-cleanup.js';
import { selectAccountSearchProvider } from './production-account-search-provider.js';
import {
  createHostSearch,
  readGuestSearch,
  searchWhileAuthorized,
  type JoinedSearchProvider,
} from './production-web-search.js';

const wire = {
  adapterId: 'a'.repeat(64),
  sessionId: 'native-session',
  ticket: randomUUID(),
  query: 'Shanghai weather',
  maxResults: 1,
};

function body(value: unknown): IncomingMessage {
  const bytes = Buffer.from(JSON.stringify(value));
  return Object.assign(Readable.from([bytes]), {
    headers: {
      'content-type': 'application/json',
      'content-length': String(bytes.length),
    },
  }) as unknown as IncomingMessage;
}

it('gates query shape and never accepts a guest-selected credential or URL', async () => {
  const signal = new AbortController().signal;
  expect(await readGuestSearch(body(wire), signal)).toEqual(wire);
  expect(
    await readGuestSearch(body({ ...wire, query: '  weather  ' }), signal),
  ).toMatchObject({ query: '  weather  ' });
  await expect(
    readGuestSearch(
      body({ ...wire, baseURL: 'https://other.example' }),
      signal,
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
  await expect(
    readGuestSearch(body({ ...wire, query: 'x'.repeat(8192) }), signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  const query = '😀'.repeat(1_000);
  expect(await readGuestSearch(body({ ...wire, query }), signal)).toEqual({
    ...wire,
    query,
  });
  await expect(
    readGuestSearch(body({ ...wire, query: query + 'x' }), signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
  const remaining =
    8_192 - Buffer.byteLength(JSON.stringify({ ...wire, query: '' }));
  const boundary = {
    ...wire,
    query:
      '\u0001'.repeat(Math.floor(remaining / 6)) + 'x'.repeat(remaining % 6),
  };
  expect(Buffer.byteLength(JSON.stringify(boundary))).toBe(8_192);
  expect(await readGuestSearch(body(boundary), signal)).toEqual(boundary);
  await expect(
    readGuestSearch(body({ ...boundary, query: boundary.query + 'x' }), signal),
  ).rejects.toMatchObject({ code: 'DENIED' });
});

function fixture(limit = 1, provider?: JoinedSearchProvider) {
  const stop = new AbortController();
  const binding: PersonVmBinding = {
    vmId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    instanceId: randomUUID(),
    leaseEpoch: 4,
  };
  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    actor: { type: 'user', id: binding.personId },
    organizationId: binding.organizationId,
    workspaceId: null,
    memberships: [],
    authenticatedAt: '2026-11-26T00:00:00.000Z',
  };
  const permit = {
    permitId: randomUUID(),
    binding,
    participant: 'gateway' as const,
    disposition: 'queued' as const,
    signal: stop.signal,
  };
  const release = vi.fn(async () => {});
  const admission: PersonVmAdmissionBoundary = {
    admit: vi.fn(async () => permit),
    queued: async (_permit, run, signal) => run(signal),
    activate: async (_permit, run, signal) => run(signal),
    waitUntilReady: async () => binding,
    finish: release,
  };
  const search = vi.fn<JoinedSearchProvider['search']>(async () => ({
    ok: true,
    value: {
      sources: [{ url: 'https://one.example' }, { url: 'https://two.example' }],
      truncated: false,
    },
  }));
  const checkBinding = vi.fn(async () => {});
  const assertCurrent = vi.fn(async () => {});
  const dispatch = createHostSearch({
    provider: provider ?? { codex: true, search },
    vm: { assertAdmissionBinding: checkBinding },
    admission,
    requestsPerPersonPerMinute: limit,
  });
  return {
    dispatch,
    authority: {
      binding,
      context,
      signal: stop.signal,
      assertCurrent,
      closeProof: vi.fn(async () => {}),
    },
    stop,
    admission,
    release,
    search,
    checkBinding,
  };
}

async function local<T>(
  handle: (response: ServerResponse, caller: AbortSignal) => Promise<void>,
  run: (origin: string) => Promise<T>,
) {
  const server = createServer((_request, response) => {
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    void handle(response, disconnected.signal).catch((error: unknown) => {
      if (response.writableFinished) return;
      const failure =
        error instanceof EgressError
          ? error.code
          : error instanceof Error
            ? error.name
            : 'UNKNOWN';
      response.writeHead(403).end(failure);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('missing listener');
    return await run('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

it('checks the exact binding before and after search and shares the rate limit across VM epochs', async () => {
  const f = fixture();
  let epoch = f.authority.binding.leaseEpoch;
  const signal = new AbortController().signal;
  await local(
    (response) =>
      f.dispatch(
        {
          ...f.authority,
          binding: { ...f.authority.binding, leaseEpoch: epoch },
        },
        wire,
        response,
        signal,
      ),
    async (origin) => {
      const first = await fetch(origin);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        sources: [{ url: 'https://one.example' }],
        truncated: true,
      });
      epoch++;
      expect(await (await fetch(origin)).text()).toBe('LIMIT_EXCEEDED');
    },
  );
  expect(f.search).toHaveBeenCalledTimes(1);
  expect(f.checkBinding).toHaveBeenNthCalledWith(
    2,
    f.authority.context,
    f.authority.binding,
    expect.any(AbortSignal),
  );
  expect(f.release).toHaveBeenCalledTimes(2);
});

it('joins a successfully finished HTTP response when the gateway closes its caller signal', async () => {
  const f = fixture();
  let complete!: (outcome: unknown) => void;
  const completed = new Promise<unknown>((resolve) => {
    complete = resolve;
  });
  await local(
    async (response, caller) => {
      try {
        await f.dispatch(
          { ...f.authority, renewWhileRunning: true },
          wire,
          response,
          caller,
        );
        complete({ ok: true, aborted: caller.aborted });
      } catch (error) {
        complete({ ok: false, error });
      }
    },
    async (origin) => {
      const result = await fetch(origin);
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({
        sources: [{ url: 'https://one.example' }],
      });
      await expect(completed).resolves.toEqual({
        ok: true,
        aborted: true,
      });
    },
  );
  expect(f.authority.closeProof).toHaveBeenCalledBefore(f.release);
});

it.each(['authority_renew', 'slot_renew'] as const)(
  'keeps %s as the first revocation during an interrupted response write',
  async (stage) => {
    const f = fixture();
    const slot = new AbortController();
    const denied = new EgressError('DENIED');
    f.search.mockResolvedValue({
      ok: true,
      value: { sources: [], truncated: false },
      authority: { revoked: slot.signal, async assertCurrent() {} },
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      await local(
        async (response, caller) => {
          vi.spyOn(response, 'end').mockImplementationOnce(() => {
            (stage === 'slot_renew' ? slot : f.stop).abort(denied);
            return response;
          });
          try {
            await f.dispatch(
              { ...f.authority, renewWhileRunning: true },
              wire,
              response,
              caller,
            );
          } catch {
            // The fixture waits for the real close and diagnostic below.
          } finally {
            settle();
          }
        },
        async (origin) => {
          await expect(fetch(origin)).rejects.toThrow();
          await settled;
        },
      );
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[person-vm.web-search] failed',
        {
          stage,
          errorCode: 'DENIED',
          elapsedMs: expect.any(Number),
          aborted: true,
        },
      );
    } finally {
      warning.mockRestore();
    }
  },
);

it('cancels the upstream and does not emit a result after revocation', async () => {
  const f = fixture();
  let upstreamAborted = false;
  f.search.mockImplementationOnce(async (_query, signal) => {
    signal?.addEventListener(
      'abort',
      () => {
        upstreamAborted = true;
      },
      { once: true },
    );
    f.stop.abort();
    return {
      ok: true,
      value: { sources: [{ url: 'https://one.example' }], truncated: false },
    };
  });
  const signal = new AbortController().signal;
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await local(
      (response) => f.dispatch(f.authority, wire, response, signal),
      async (origin) => {
        const response = await fetch(origin);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('AbortError');
      },
    );
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      '[person-vm.web-search] failed',
      {
        stage: 'authority_renew',
        errorCode: 'AbortError',
        elapsedMs: expect.any(Number),
        aborted: true,
      },
    );
  } finally {
    warning.mockRestore();
  }
  expect(upstreamAborted).toBe(true);
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('joins a revoked pre-activation error without retaining an unsafe permit', async () => {
  const f = fixture();
  const persisted = new Set(['queued-permit']);
  let unsafe = false;
  f.admission.queued = async (_permit, run, signal) => {
    try {
      return await run(signal);
    } catch (err) {
      unsafe = true;
      throw err;
    }
  };
  f.admission.activate = async () => {
    throw new Error('lease revoked during admission');
  };
  f.admission.finish = async () => {
    if (!unsafe) persisted.delete('queued-permit');
  };
  await expect(
    f.dispatch(
      f.authority,
      wire,
      {} as ServerResponse,
      new AbortController().signal,
    ),
  ).rejects.toThrow('lease revoked during admission');
  expect(f.search).not.toHaveBeenCalled();
  expect(persisted.size).toBe(0);
});

it('reports an admission failure once before the provider can start', async () => {
  const f = fixture();
  const denied = new EgressError('STALE_BINDING');
  f.admission.admit = async () => {
    throw denied;
  };
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(
      f.dispatch(
        f.authority,
        wire,
        {} as ServerResponse,
        new AbortController().signal,
      ),
    ).rejects.toBe(denied);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      '[person-vm.web-search] failed',
      {
        stage: 'authority_init',
        errorCode: 'STALE_BINDING',
        elapsedMs: expect.any(Number),
        aborted: false,
      },
    );
    expect(f.search).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});

it('renews account authority and joins a canceled upstream before returning the permit', async () => {
  const f = fixture();
  const withdrawn = new Error('login revoked');
  f.authority.assertCurrent
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(withdrawn);
  let providerJoined = false;
  f.search.mockImplementationOnce(async (_query, signal) => {
    if (!signal.aborted) await once(signal, 'abort');
    providerJoined = true;
    return { ok: false, error: signal.reason };
  });
  await expect(
    f.dispatch(
      { ...f.authority, renewWhileRunning: true },
      wire,
      {} as ServerResponse,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.authority.assertCurrent).toHaveBeenCalledTimes(2);
  expect(providerJoined).toBe(true);
  expect(f.authority.closeProof).toHaveBeenCalledBefore(f.release);
});

it('expires the original lease when a temporary renewal failure persists', async () => {
  const busy = Object.assign(Error('SQL lock wait'), { code: '55P03' });
  const refresh = vi.fn(async () => {
    throw busy;
  });
  const expired = vi.fn();
  await expect(
    searchWhileAuthorized(
      (active) => delay(10_000, undefined, { signal: active }),
      new AbortController().signal,
      refresh,
      performance.now(),
      expired,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(refresh.mock.calls.length).toBeGreaterThan(1);
  expect(expired).toHaveBeenCalledExactlyOnceWith(busy, expect.any(Error));
});

it('checks the lease against the clock before a delayed timer can run', async () => {
  const started = performance.now();
  await expect(
    searchWhileAuthorized(
      async (_signal, assertLease) => {
        const clock = vi
          .spyOn(performance, 'now')
          .mockReturnValue(started + 2_001);
        try {
          assertLease();
        } finally {
          clock.mockRestore();
        }
      },
      new AbortController().signal,
      async () => {},
      started,
    ),
  ).rejects.toThrow('WEB_SEARCH_AUTHORITY_EXPIRED');
});

it('withholds an already joined result if the pinned slot changes during final binding verification', async () => {
  const f = fixture();
  const slot = new AbortController();
  const changed = new EgressError('DENIED');
  f.search.mockResolvedValueOnce({
    ok: true,
    value: { sources: [{ url: 'https://one.example' }], truncated: false },
    authority: {
      revoked: slot.signal,
      async assertCurrent(signal) {
        signal.throwIfAborted();
      },
    },
  });
  f.checkBinding
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(async () => {
      slot.abort(changed);
    });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await local(
      (response) =>
        f.dispatch(
          { ...f.authority, renewWhileRunning: true },
          wire,
          response,
          new AbortController().signal,
        ),
      async (origin) => {
        const response = await fetch(origin);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('DENIED');
      },
    );
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      '[person-vm.web-search] failed',
      {
        stage: 'slot_renew',
        errorCode: 'DENIED',
        elapsedMs: expect.any(Number),
        aborted: true,
      },
    );
  } finally {
    warning.mockRestore();
  }
  expect(f.checkBinding).toHaveBeenCalledTimes(2);
  expect(f.authority.closeProof).toHaveBeenCalledBefore(f.release);
});

it('leaves transport closure failures unknown instead of certifying the activation joined', async () => {
  const f = fixture();
  const failure = new Error('dispatcher closure unknown');
  f.search.mockRejectedValueOnce(failure);
  let activationEscaped = false;
  f.admission.activate = async (_permit, invoke, active) => {
    try {
      return await invoke(active);
    } catch (error) {
      activationEscaped = true;
      throw error;
    }
  };
  await expect(
    f.dispatch(
      f.authority,
      wire,
      {} as ServerResponse,
      new AbortController().signal,
    ),
  ).rejects.toBe(failure);
  expect(activationEscaped).toBe(true);
  expect(f.release).toHaveBeenCalledOnce();
});

it('closes the native proof before the admitted permit is finished', async () => {
  const f = fixture();
  f.search.mockResolvedValueOnce({ ok: false, error: new Error('upstream') });
  await expect(
    f.dispatch(
      f.authority,
      wire,
      {} as ServerResponse,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.authority.closeProof).toHaveBeenCalledBefore(f.release);
});

it.each([
  [429, false],
  [503, false],
  [undefined, false],
  [429, true],
] as const)(
  'logs one redacted broker failure with upstream status %s and uncertain cleanup %s',
  async (status, cleanup) => {
    const signal = new AbortController().signal;
    const provider = selectAccountSearchProvider(
      undefined,
      async () => ({
        slot: 1,
        model: 'gpt-6.2-sol',
        revoked: signal,
        async assertCurrent() {},
      }),
      async () => {
        const error = status
          ? new HandlerError(
              'DSH_REQUEST_FAILED',
              `Codex search failed with HTTP ${status}`,
              true,
            )
          : Object.assign(Error('query, cookie and token must never appear'), {
              code: 'SYNTHETIC_PRIVATE_VALUE',
            });
        if (cleanup)
          throw new DshClientCleanupError(Error('uncertain'), { error });
        throw error;
      },
    );
    const f = fixture(1, provider);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        f.dispatch(f.authority, wire, {} as ServerResponse, signal),
      ).rejects.toMatchObject({
        code: cleanup ? 'DSH_CLIENT_CLEANUP_UNCONFIRMED' : 'UNAVAILABLE',
      });
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[person-vm.web-search] failed',
        {
          stage: 'codex_broker',
          errorCode: cleanup
            ? 'DSH_CLIENT_CLEANUP_UNCONFIRMED'
            : status
              ? 'DSH_REQUEST_FAILED'
              : 'UNKNOWN',
          ...(status && { httpStatus: status }),
          elapsedMs: expect.any(Number),
          aborted: false,
        },
      );
    } finally {
      warning.mockRestore();
    }
  },
);
