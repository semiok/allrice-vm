import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Database from '@allrice/database';
import {
  accountPublicationHeader,
  DataAccessError,
  withDEntryAccountHttpPublication,
} from '@allrice/database';
import {
  accountDraftModelCatalogEndpoint,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { DEntryDependencyUnavailable } from './release-policy';
import { requestAccountWorkbench } from './native-worker';
import { controlAccountWorkbench } from './account-workbench-http';
import { POST as owner } from '../../app/api/v1/d-entry/native-owner/route';
import { POST as resource } from '../../app/api/v1/d-entry/native-resource/route';
import { POST as rpc } from '../../app/api/v1/d-entry/native-rpc/route';
import { POST as root } from '../../app/api/v1/d-entry/native-root/route';
import { POST as prewarm } from '../../app/api/v1/d-entry/native-prewarm/route';
import {
  DELETE as cancelPrewarmStatus,
  GET as prewarmStatus,
} from '../../app/api/v1/d-entry/native-prewarm/status/route';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  identity: vi.fn(),
  token: 'original_browser_session_token',
}));
vi.mock('../identity/session', () => ({
  requireRequestContext: ports.context,
  sessionCookieName: () => 'allrice_session',
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => (ports.token ? { value: ports.token } : undefined),
  }),
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  resolveDEntryIdentity: ports.identity,
}));

const identity: DEntryIdentity = {
  organizationId: randomUUID(),
  workspaceId: randomUUID(),
  personId: randomUUID(),
  employeeInstanceId: randomUUID(),
  employeeRevision: 1,
  employeeVersionId: randomUUID(),
  threadId: randomUUID(),
};
const context: RequestContext = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user', id: identity.personId },
  organizationId: identity.organizationId,
  workspaceId: identity.workspaceId,
  memberships: [],
  authenticatedAt: new Date().toISOString(),
};
const selection = {
  workspaceId: identity.workspaceId,
  employeeInstanceId: identity.employeeInstanceId,
  threadId: identity.threadId!,
};
const discovery = () => ({
  identity,
  bindingRef: 'exact-native-owner',
  controlReady: true,
  receipt: { endpoints: [{ hostPort: 12345 }], nativeCookie: 'never-return' },
});
function request(body: unknown, origin = 'https://allrice.test') {
  return new Request('https://allrice.test/api/v1/d-entry/native-owner', {
    method: 'POST',
    headers: { host: 'allrice.test', origin },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  ports.token = 'original_browser_session_token';
  ports.context.mockReset().mockResolvedValue(context);
  ports.identity.mockReset().mockResolvedValue(identity);
  vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', 'http://worker.internal:3101');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Web original-cookie to fixed Worker adapters', () => {
  it.each(['models/catalog', accountDraftModelCatalogEndpoint])(
    'requests a body publication proof for %s regardless of the catalog size',
    async (endpoint) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({}));
      vi.stubGlobal('fetch', fetch);
      await requestAccountWorkbench(
        {
          token: ports.token,
          context,
          signal: new AbortController().signal,
          publication: { accountKind: 'employee' },
        },
        'rpc',
        { endpoint, envelope: '{}' },
      );
      expect(
        new Headers(fetch.mock.calls[0]?.[1]?.headers).get(
          'x-allrice-account-publication',
        ),
      ).toBe('catalog');
    },
  );

  it('forwards a large draft model catalog only for the requested employee version', async () => {
    const accountId = randomUUID();
    const root = {
      workspaceId: identity.workspaceId,
      employeeInstanceId: identity.employeeInstanceId,
      employeeVersionId: identity.employeeVersionId,
    };
    const providerConnection = { openai: randomUUID(), google: randomUUID() };
    const modelRoutes = Array.from({ length: 66 }, (_, index) => {
      const provider = index < 42 ? 'openai' : 'google';
      return {
        connectionId: providerConnection[provider],
        provider,
        model: 'fixture-model-' + index,
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        credentialRevision: 1,
        platformDefault: false,
        platformDefaultConfigured: false,
        defaultEffort: 'medium',
      };
    });
    const publication = {
      organizationId: identity.organizationId,
      workspaceId: identity.workspaceId,
      personId: identity.personId,
      loginSessionId: context.sessionId,
      owner: {
        accountId,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
        jobId: 'model-catalog',
      },
      sources: [{ ...root, modelRoutes }],
    };
    expect(
      Buffer.from(JSON.stringify(publication)).toString('base64url').length,
    ).toBeGreaterThan(16_384);
    const frame = {
      type: 'server-response',
      rpcId: 'model-catalog',
      result: {
        ok: true,
        value: {
          options: modelRoutes.map(({ provider, model, defaultEffort }) => ({
            provider,
            model,
            reasoningEffort: defaultEffort,
            label: model,
          })),
          current: null,
        },
      },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json(
          { publication, frame },
          { headers: { [accountPublicationHeader]: 'catalog' } },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const issue = () =>
      controlAccountWorkbench(
        request({
          accountId,
          endpoint: accountDraftModelCatalogEndpoint,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: frame.rpcId,
            method: accountDraftModelCatalogEndpoint,
            payload: { args: root },
          }),
        }),
        'rpc',
      );
    await withDEntryAccountHttpPublication(async (current) => {
      const result = await issue();
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual(frame);
      expect(current()?.workspaceId).toBe(root.workspaceId);
      expect(current()?.sources).toMatchObject([
        {
          employeeInstanceId: root.employeeInstanceId,
          employeeVersionId: root.employeeVersionId,
          modelRoutes,
        },
      ]);
    });
    publication.sources[0]!.employeeVersionId = randomUUID();
    await withDEntryAccountHttpPublication(async () => {
      expect((await issue()).status).toBe(403);
    });
  });

  it.each([
    {
      operation: 'first-entry',
      fields: { phase: 'prepare', workspaceId: selection.workspaceId },
    },
    { operation: 'prepare', fields: { selection } },
  ] as const)(
    'does not close the admitted Worker request when the $operation observer disconnects',
    async ({ operation, fields }) => {
      let sendReply!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        sendReply = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending);
      vi.stubGlobal('fetch', fetch);
      const observer = new AbortController();
      const seeing = requestAccountWorkbench(
        { token: ports.token, context, signal: observer.signal },
        operation,
        fields,
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      const transport = fetch.mock.calls[0]?.[1]?.signal;
      expect(transport).toBeInstanceOf(AbortSignal);
      observer.abort();
      await expect(seeing).rejects.toThrow();
      expect(transport?.aborted).toBe(false);
      const cancel = vi.fn();
      sendReply(new Response(new ReadableStream({ cancel }), { status: 200 }));
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    },
  );

  it.each([
    {
      operation: 'first-entry',
      fields: { phase: 'prepare', workspaceId: selection.workspaceId },
    },
    { operation: 'prepare', fields: { selection } },
  ] as const)(
    'allows $operation long polls past the old 4s cutoff up to the aligned 12s observer timeout',
    { timeout: 10_000 },
    async ({ operation, fields }) => {
      const fetch = vi.fn<typeof globalThis.fetch>(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(Response.json({ state: 'preparing' }));
            }, 4_300);
          }),
      );
      vi.stubGlobal('fetch', fetch);
      const observer = new AbortController();
      const startedAt = performance.now();
      const response = await requestAccountWorkbench(
        { token: ports.token, context, signal: observer.signal },
        operation,
        fields,
      );
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4_200);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ state: 'preparing' });
    },
  );

  it.each([
    {
      operation: 'first-entry',
      fields: { phase: 'prepare', workspaceId: selection.workspaceId },
    },
    { operation: 'prepare', fields: { selection } },
  ] as const)(
    'ends only SSR 800ms observation for $operation without aborting the Worker request',
    async ({ operation, fields }) => {
      let sendReply!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        sendReply = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending);
      vi.stubGlobal('fetch', fetch);
      const startedAt = performance.now();
      const seeing = requestAccountWorkbench(
        { token: ports.token, context, signal: AbortSignal.timeout(800) },
        operation,
        fields,
      );
      const rejection = await seeing.catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(DEntryDependencyUnavailable);
      expect((rejection as Error).cause).toMatchObject({
        name: 'TimeoutError',
      });
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(750);
      expect(elapsedMs).toBeLessThan(2_000);
      // Opus P1-5 invariant: upstream fetch stays bound to prewarmHttpTimeoutMs
      // so the Worker owns the cold start; late body is cancelled cleanly.
      const transport = fetch.mock.calls[0]?.[1]?.signal;
      expect(transport?.aborted).toBe(false);
      const cancel = vi.fn();
      sendReply(new Response(new ReadableStream({ cancel }), { status: 200 }));
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    },
  );

  it(
    'times out preparation observation at 12s while leaving the 15s upstream fetch alive',
    { timeout: 16_000 },
    async () => {
      let sendReply!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        sendReply = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending);
      vi.stubGlobal('fetch', fetch);
      const startedAt = performance.now();
      const seeing = requestAccountWorkbench(
        { token: ports.token, context, signal: new AbortController().signal },
        'first-entry',
        { phase: 'prepare', workspaceId: selection.workspaceId },
      );
      const rejection = await seeing.catch((error: unknown) => error);
      const elapsedMs = performance.now() - startedAt;
      expect(rejection).toBeInstanceOf(DEntryDependencyUnavailable);
      expect((rejection as Error).cause).toMatchObject({
        name: 'TimeoutError',
      });
      expect(elapsedMs).toBeGreaterThanOrEqual(11_800);
      expect(elapsedMs).toBeLessThan(14_000);
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      const cancel = vi.fn();
      sendReply(new Response(new ReadableStream({ cancel }), { status: 200 }));
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    },
  );

  it.each(['status', 'rpc', 'select'] as const)(
    'returns an explicit %s stale-document receipt to the browser',
    async (operation) => {
      const renewal = Response.json(
        { state: 'renew' },
        { status: 409, headers: { 'x-allrice-account-renew': '1' } },
      );
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(renewal);
      vi.stubGlobal('fetch', fetch);
      const result = await requestAccountWorkbench(
        { token: ports.token, context, signal: new AbortController().signal },
        operation,
        {},
      );
      expect(result).toBe(renewal);
      const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
      expect(body.workspaceId).toBe(
        operation === 'rpc' ? context.workspaceId : undefined,
      );
      fetch.mockResolvedValueOnce(
        Response.json({ state: 'renew' }, { status: 409 }),
      );
      await expect(
        requestAccountWorkbench(
          { token: ports.token, context, signal: new AbortController().signal },
          operation,
          {},
        ),
      ).rejects.toThrow();
    },
  );

  it.each([401, 403, 404])(
    'preserves an authority HTTP %s without reading its nonstandard problem body',
    async (status) => {
      const response = new Response('{}', { status });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      await expect(
        requestAccountWorkbench(
          { token: ports.token, context, signal: new AbortController().signal },
          'rpc',
          {},
          { allowAuthorityRejection: true },
        ),
      ).resolves.toBe(response);
      expect(response.bodyUsed).toBe(false);
    },
  );

  it('submits an authenticated wake even when the document has already disconnected', async () => {
    const cancel = vi.fn();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(new ReadableStream({ cancel }), { status: 200 }),
      );
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestAccountWorkbench(
        {
          token: ports.token,
          context,
          signal: AbortSignal.abort(),
        },
        'prepare',
        { selection },
      ),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it('validates same-origin and current authority when cancelling a capacity wait', async () => {
    const operationId = randomUUID();
    const query = new URLSearchParams({ ...selection, operationId });
    const url =
      'https://allrice.test/api/v1/d-entry/native-prewarm/status?' + query;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ state: 'waiting_for_capacity', activeLimit: 3 }),
      )
      .mockResolvedValueOnce(
        Response.json({ state: 'expired' }, { status: 410 }),
      );
    vi.stubGlobal('fetch', fetch);
    const cancel = (origin: string) =>
      cancelPrewarmStatus(
        new Request(url, {
          method: 'DELETE',
          headers: { origin },
        }),
      );
    expect((await cancel('https://other.test')).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    const waiting = await prewarmStatus(new Request(url));
    expect(waiting.headers.get('cache-control')).toBe('private, no-store');
    expect(await waiting.json()).toEqual({
      state: 'waiting_for_capacity',
      activeLimit: 3,
    });
    const cancelled = await cancel('https://allrice.test');
    expect(cancelled.status).toBe(410);
    expect(await cancelled.json()).toEqual({ state: 'expired' });
    expect(ports.identity).toHaveBeenCalledTimes(2);
    const [worker, options] = fetch.mock.calls[1]!;
    expect(worker).toEqual(
      new URL(
        'http://worker.internal:3101/internal/d-entry/native-prewarm/status?' +
          new URLSearchParams({
            ...selection,
            organizationId: identity.organizationId,
            operationId,
          }),
      ),
    );
    expect(options).toMatchObject({
      method: 'DELETE',
      headers: { authorization: `Bearer ${ports.token}` },
    });
  });

  it('returns only the cold ticket and reauthenticates each status GET, including an expired ticket', async () => {
    const ticket = {
      operationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      pollAfterMs: 1000,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ identity, trigger: 'page', ticket }, { status: 202 }),
      )
      .mockResolvedValueOnce(Response.json({ state: 'starting' }))
      .mockResolvedValueOnce(
        Response.json({ state: 'expired' }, { status: 410 }),
      );
    vi.stubGlobal('fetch', fetch);
    const accepted = await prewarm(request({ selection, trigger: 'page' }));
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual(ticket);
    const query = new URLSearchParams({
      ...selection,
      operationId: ticket.operationId,
    });
    const poll = () =>
      prewarmStatus(
        new Request(
          'https://allrice.test/api/v1/d-entry/native-prewarm/status?' + query,
        ),
      );
    expect(await (await poll()).json()).toEqual({ state: 'starting' });
    const gone = await poll();
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ state: 'expired' });
    expect(gone.headers.get('cache-control')).toBe('private, no-store');
    expect(ports.context).toHaveBeenCalledTimes(3);
    expect(ports.identity).toHaveBeenCalledTimes(3);
    const [target, options] = fetch.mock.calls[2]! as [URL, RequestInit];
    expect(target.pathname).toBe('/internal/d-entry/native-prewarm/status');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      ...selection,
      organizationId: context.organizationId,
      operationId: ticket.operationId,
    });
    expect(options.method).toBe('GET');
    expect(options.headers).toEqual({ authorization: `Bearer ${ports.token}` });
  });
  it('relays the expired duplicate POST without issuing a browser ticket', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ state: 'expired' }, { status: 410 }),
      )
      .mockResolvedValueOnce(
        Response.json({ state: 'starting' }, { status: 410 }),
      );
    vi.stubGlobal('fetch', fetch);
    const post = () => prewarm(request({ selection, trigger: 'page' }));
    const gone = await post();
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ state: 'expired' });
    expect(gone.headers.get('cache-control')).toBe('private, no-store');
    expect((await post()).status).toBe(503);
    expect(ports.context).toHaveBeenCalledTimes(2);
    expect(ports.identity).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('prewarms page/input with only selectors and original Session, returning no readiness capability', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ identity, trigger: 'page' }),
    );
    vi.stubGlobal('fetch', fetch);
    for (const invalid of [
      { selection, trigger: 'page', personId: identity.personId },
      { selection, trigger: 'send' },
    ])
      expect((await prewarm(request(invalid))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    const response = await prewarm(request({ selection, trigger: 'page' }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toEqual(
      new URL('http://worker.internal:3101/internal/d-entry/native-prewarm'),
    );
    expect(JSON.parse(String(options?.body))).toEqual({
      organizationId: context.organizationId,
      selection,
      trigger: 'page',
    });
    expect(options?.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${ports.token}`,
    });
    fetch.mockResolvedValueOnce(Response.json({ identity, trigger: 'input' }));
    expect(
      (await prewarm(request({ selection, trigger: 'input' }))).status,
    ).toBe(204);
  });
  it('prewarm rejects cross-origin writes, unavailable Worker and mismatching current identity', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        identity: { ...identity, personId: randomUUID() },
        trigger: 'page',
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(
      (
        await prewarm(
          request({ selection, trigger: 'page' }, 'https://other.test'),
        )
      ).status,
    ).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (await prewarm(request({ selection, trigger: 'page' }))).status,
    ).toBe(403);
    fetch.mockRejectedValueOnce(new Error('Worker unavailable'));
    expect(
      (await prewarm(request({ selection, trigger: 'page' }))).status,
    ).toBe(503);
  });
  it('forwards only selectors for explicit native root creation and validates the returned root', async () => {
    const native = {
      organizationId: identity.organizationId,
      personId: identity.personId,
      employeeInstanceId: identity.employeeInstanceId,
      threadId: identity.threadId,
      nativeSessionId: 'actual-created-root',
      rootNativeSessionId: 'actual-created-root',
      parentNativeSessionId: null,
      bindingRef: 'exact-native-owner',
    };
    const fetch = vi.fn(async () => Response.json(native));
    vi.stubGlobal('fetch', fetch);
    expect(
      (await root(request({ selection, nativeSessionId: 'guest-root' })))
        .status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(await (await root(request({ selection }))).json()).toEqual(native);
    const [url, options] = fetch.mock.calls[0]! as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.pathname).toBe('/internal/d-entry/native-root');
    expect(JSON.parse(String(options.body))).toEqual({
      organizationId: context.organizationId,
      selection,
    });
    fetch.mockResolvedValueOnce(
      Response.json({ ...native, parentNativeSessionId: 'other-root' }),
    );
    expect((await root(request({ selection }))).status).toBe(403);
  });
  it('authenticates current selection, forwards only original Bearer, and hides endpoint/native auth/editor readiness', async () => {
    const fetch = vi.fn(async () => Response.json(discovery()));
    vi.stubGlobal('fetch', fetch);
    const response = await owner(request(selection));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      mount: {
        identity,
        executionGeneration: '4.0',
        bindingRef: 'exact-native-owner',
      },
      controlReady: true,
    });
    expect(body.mount.remountKey).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(body)).not.toMatch(
      /hostPort|nativeCookie|never-return|editorReady|canSend/,
    );
    expect(ports.identity).toHaveBeenCalledWith(context, selection, 'execute');
    const [url, options] = fetch.mock.calls[0]! as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.href).toBe(
      'http://worker.internal:3101/internal/d-entry/native-owner',
    );
    expect(options.redirect).toBe('error');
    expect(options.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer original_browser_session_token',
    });
    expect(JSON.parse(String(options.body))).toEqual({
      organizationId: identity.organizationId,
      selection,
    });
  });

  it('rejects changed owner, current-authority denial, foreign origin and absent original cookie', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        ...discovery(),
        identity: { ...identity, personId: randomUUID() },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect((await owner(request(selection))).status).toBe(403);
    fetch.mockClear();
    ports.identity.mockRejectedValueOnce(
      new DataAccessError('authorization_denied'),
    );
    expect((await owner(request(selection))).status).toBe(403);
    expect(
      (await owner(request(selection, 'https://foreign.invalid'))).status,
    ).toBe(403);
    ports.token = '';
    expect((await owner(request(selection))).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not fall back after a Worker denial and preserves the public error contract', async () => {
    const problem = {
      error: {
        code: 'DEPENDENCY_UNAVAILABLE',
        requestId: randomUUID(),
        message: 'Not available',
        retryable: false,
      },
    };
    const fetch = vi.fn(async () => Response.json(problem, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const response = await owner(request(selection));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(problem);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.stubEnv(
      'ALLRICE_WORKER_INTERNAL_URL',
      'https://user:secret@foreign.invalid',
    );
    expect((await owner(request(selection))).status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns only the exact resource and refuses a mismatched thread/session projection', async () => {
    const facts = {
      organizationId: identity.organizationId,
      personId: identity.personId,
      employeeInstanceId: identity.employeeInstanceId,
      threadId: identity.threadId!,
      nativeSessionId: 'dsh-child',
      rootNativeSessionId: 'dsh-root',
      parentNativeSessionId: 'dsh-root',
      bindingRef: 'exact-native-owner',
    };
    const fetch = vi.fn(async () => Response.json(facts));
    vi.stubGlobal('fetch', fetch);
    expect(
      await (
        await resource(request({ selection, nativeSessionId: 'dsh-child' }))
      ).json(),
    ).toEqual(facts);
    fetch.mockImplementationOnce(async () =>
      Response.json({ ...facts, threadId: randomUUID() }),
    );
    expect(
      (await resource(request({ selection, nativeSessionId: 'dsh-child' })))
        .status,
    ).toBe(403);
  });

  it('passes the native RPC body without native cookies, arbitrary proxy URLs or browser identity', async () => {
    const fetch = vi.fn(
      async () =>
        new Response('native-result', {
          headers: {
            'set-cookie': 'native=secret',
            'content-type': 'application/json',
          },
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const payload = { args: { request: { sessionId: 'dsh-root' } } };
    const response = await rpc(
      request({ selection, endpoint: 'session/cancel', payload }),
    );
    expect(await response.text()).toBe('native-result');
    expect(response.headers.get('set-cookie')).toBeNull();
    const [url, options] = fetch.mock.calls[0]! as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.pathname).toBe('/internal/d-entry/native-rpc');
    expect(JSON.parse(String(options.body))).toEqual({
      organizationId: identity.organizationId,
      selection,
      endpoint: 'session/cancel',
      payload,
    });
    expect(
      (
        await rpc(
          request({
            selection,
            endpoint: 'session/cancel',
            payload,
            upstreamUrl: 'https://foreign.invalid',
          }),
        )
      ).status,
    ).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('accepts native page endpoint names without a Web allowlist and keeps the original login', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ type: 'server-response' }),
    );
    vi.stubGlobal('fetch', fetch);
    const scopeId = randomUUID();
    const payload = { args: { request: { query: 'meeting' } } };
    const invoke = (endpoint: string) =>
      rpc(
        new Request(
          'https://allrice.test/api/v1/d-entry/native-rpc?carrier=page',
          {
            method: 'POST',
            headers: { host: 'allrice.test', origin: 'https://allrice.test' },
            body: JSON.stringify({
              selection,
              scopeId,
              endpoint,
              rpcId: 'native-rpc-id',
              payload,
            }),
          },
        ),
      );
    expect((await invoke('session/search')).status).toBe(200);
    expect((await invoke('session/search/other')).status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname + url.search).toBe(
      '/internal/d-entry/native-rpc?carrier=page',
    );
    expect(options.headers).toMatchObject({
      authorization: `Bearer ${ports.token}`,
    });
    expect(JSON.parse(String(options.body))).toMatchObject({
      scopeId,
      payload,
      endpoint: 'session/search',
      organizationId: identity.organizationId,
      selection,
    });
  });

  it('binds a Page history reply to the requested child and keeps the proof internal', async () => {
    const rpcId = 'page-history-rpc';
    const address = {
      kind: 'subagent',
      parentSessionId: 'parent',
      childSessionId: 'child',
      mode: 'one-shot',
    };
    const proof = {
      endpoint: 'session/events',
      identity,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      rootNativeSessionId: 'parent',
      rootOriginDigest: 'sha256:' + 'a'.repeat(64),
      rootBindingRef: randomUUID(),
      nativeSessionId: 'child',
      parentNativeSessionId: 'parent',
      modelDisclosure: {
        sourceNativeSessionId: 'child',
        proofs: [{ liveLoginIds: [context.sessionId] }],
      },
    };
    const frame = {
      type: 'server-response',
      rpcId,
      result: { ok: true, value: { cursor: 2, records: [], hasMore: false } },
    };
    const upstream = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json({ publication: proof, frame }),
      );
    vi.stubGlobal('fetch', upstream);
    const issue = () =>
      rpc(
        new Request(
          'https://allrice.test/api/v1/d-entry/native-rpc?carrier=page',
          {
            method: 'POST',
            headers: { host: 'allrice.test', origin: 'https://allrice.test' },
            body: JSON.stringify({
              selection,
              scopeId: randomUUID(),
              rpcId,
              endpoint: 'session/events',
              payload: { args: { request: { address } } },
            }),
          },
        ),
      );
    expect((await issue()).status).toBe(403);
    await withDEntryAccountHttpPublication(async (current) => {
      const response = await issue();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(frame);
      expect(current()?.pageHistory).toEqual(proof);
    });
    proof.parentNativeSessionId = 'other-parent';
    await withDEntryAccountHttpPublication(async (current) => {
      expect((await issue()).status).toBe(403);
      expect(current()).toBeUndefined();
    });
  });
});
