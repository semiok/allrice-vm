import { renderAccountWorkbenchDocument } from '../../../../lib/d-entry/account-workbench-http';
import { beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  accountPublicationHeader,
  DataAccessError,
  IdentityError,
  withDEntryAccountHttpPublication,
} from '@allrice/database';
import type * as Database from '@allrice/database';
import {
  accountEntrySessionHeader,
  dEntrySavedThreadUnavailable,
  DSH_INSTALLED_DISTRIBUTION,
} from '@allrice/contracts';
import { GET, HEAD } from './route';
import EmployeeNativeEntryPage from '../employee-entry-page';
import { EmployeeAccountUnavailable } from '../employee-entry-status';
import { EmployeeAccountEntry } from '../employee-entry-transition';
import {
  EntryIllustration,
  type EntryScene,
} from '../employee-entry-illustrations';
import entryStyles from '../employee-entry-status.module.css';
import { HEAD as bootstrapHead } from '../../../api/v1/d-entry/profile/bootstrap/route';
import { GET as legacyAccount, HEAD as accountHead } from '../account/route';
import { GET as legacyPresentedHost } from '../api/present.host/route';
import { GET as presentedHost } from '../../../api/present.host/route';
import { controlAccountWorkbench } from '../../../../lib/d-entry/account-workbench-http';
import {
  accountWorkbenchEntryScript,
  accountWorkbenchLoading,
} from '../../../../lib/d-entry/account-workbench-loading';
import {
  DEntryWorkerProblem,
  DEntryWorkerTransportUnavailable,
} from '../../../../lib/d-entry/native-worker';
import type * as NativeWorker from '../../../../lib/d-entry/native-worker';
import type * as SessionIdentity from '../../../../lib/identity/session';
import { loginLandingScript } from '../../../../lib/portal/login-landing';

const authenticated = vi.hoisted(() => vi.fn());
const requestAccount = vi.hoisted(() => vi.fn());
const releasedAssets = vi.hoisted(() => vi.fn());
const authorizeStartup = vi.hoisted(() => vi.fn());
const authorizeNative = vi.hoisted(() => vi.fn());
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  requireDEntryAccountStartupIdentity: authorizeStartup,
  requireDEntryNativeIdentity: authorizeNative,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: () => ({ value: 'the-original-login-session' }),
  }),
}));
vi.mock('../../../../lib/d-entry/native-worker', async (importOriginal) => ({
  ...(await importOriginal<typeof NativeWorker>()),
  requestAccountWorkbench: requestAccount,
}));
vi.mock('../../../../lib/identity/session', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionIdentity>()),
  requireRequestContext: authenticated,
  getRequestContext: authenticated,
}));
vi.mock('../../../../lib/d-entry/released-profile-assets', () => ({
  readReleasedProfileAssets: releasedAssets,
}));

const selection = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  employeeInstanceId: '00000000-0000-4000-8000-000000000002',
  threadId: '00000000-0000-4000-8000-000000000003',
};
const context = {
  actor: { type: 'user', id: '00000000-0000-4000-8000-000000000004' },
  organizationId: '00000000-0000-4000-8000-000000000005',
  sessionId: '00000000-0000-4000-8000-000000000006',
  workspaceId: selection.workspaceId,
};
const query = new URLSearchParams(selection).toString();
const stamp = '1'.repeat(64);
const accountId = '00000000-0000-4000-8000-000000000007';
const vmId = '00000000-0000-4000-8000-000000000008';

it.each(['renew', 'prepare'] as const)(
  'keeps a still-authorized startup retryable after a rejected directory (%s)',
  async (operation) => {
    authorizeNative.mockResolvedValueOnce(undefined);
    requestAccount.mockRejectedValueOnce(
      new DEntryWorkerProblem(404, {
        error: {
          code: 'RESOURCE_NOT_FOUND',
          message: 'The selected entry is not available',
          requestId: accountId,
          retryable: false,
        },
      }),
    );
    const request = new Request(
      'https://allrice.test/api/v1/d-entry/account/' + operation,
      {
        method: 'POST',
        headers: {
          origin: 'https://allrice.test',
          'content-type': 'application/json',
          'x-allrice-expected-session-id': context.sessionId,
        },
        body: JSON.stringify(
          operation === 'renew'
            ? { selection, vmId, manifestSha256: stamp }
            : { selection },
        ),
      },
    );
    const response = await controlAccountWorkbench(request, operation);
    expect(authorizeNative).toHaveBeenCalledExactlyOnceWith(context, selection);
    expect(response.status).toBe(503);
    expect(response.headers.has('x-allrice-account-selection-denied')).toBe(
      false,
    );
  },
);

it.each([false, true])(
  'returns a body-free account denial without draft cleanup instructions (bound login: %s)',
  async (bound) => {
    for (const operation of [
      'entry',
      'status',
      'select',
      'renew',
      'rpc',
      'bundle',
      'attachment',
      'delegation',
    ]) {
      authenticated.mockRejectedValueOnce(
        new IdentityError('tenant_context_invalid', context.sessionId),
      );
      const request = new Request(
        'https://allrice.test/api/v1/d-entry/account/' + operation,
        {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            ...(bound && {
              'x-allrice-expected-session-id': context.sessionId,
            }),
          },
        },
      );
      const response = await withDEntryAccountHttpPublication(() =>
        controlAccountWorkbench(request, operation),
      );
      expect(response.status).toBe(
        !bound || ['entry', 'status'].includes(operation) ? 403 : 410,
      );
      expect(await response.text()).toBe('');
      expect(response.headers.has('x-allrice-entry-draft-scope')).toBe(false);
      expect(response.headers.has('x-allrice-account-selection-denied')).toBe(
        false,
      );
      if (operation === 'entry')
        expect(response.headers.get(accountEntrySessionHeader)).toBe(
          context.sessionId,
        );
    }
  },
);

it('scopes renewal to its requested workspace when the bound workspace differs', async () => {
  const requested = { ...selection, workspaceId: vmId };
  const response = await controlAccountWorkbench(
    new Request('https://allrice.test/api/v1/d-entry/account/renew', {
      method: 'POST',
      headers: {
        origin: 'https://allrice.test',
        'x-allrice-expected-session-id': context.sessionId,
      },
      body: JSON.stringify({
        selection: requested,
        vmId,
        manifestSha256: stamp,
      }),
    }),
    'renew',
  );
  expect(response.status).toBe(410);
  expect(response.headers.has('x-allrice-entry-draft-scope')).toBe(false);
  expect(requestAccount).not.toHaveBeenCalled();
});

it('preserves confirmed account withdrawal from the Worker status response', async () => {
  requestAccount.mockRejectedValueOnce(
    new DEntryWorkerProblem(403, {
      error: {
        code: 'RESOURCE_NOT_FOUND',
        message: 'The selected entry is not available',
        requestId: accountId,
        retryable: false,
      },
    }),
  );
  const request = new Request(
    'https://allrice.test/api/v1/d-entry/account/status',
    {
      method: 'POST',
      headers: {
        origin: 'https://allrice.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ accountId, workspaceId: selection.workspaceId }),
    },
  );
  const response = await controlAccountWorkbench(request, 'status');
  expect(response.status).toBe(403);
  expect(response.headers.has('x-allrice-account-selection-denied')).toBe(
    false,
  );
});

it.each([
  [true, false],
  [false, false],
  [true, true],
])(
  'forwards a legacy replay only with its scoped marker (matching=%s exactRead=%s)',
  async (matching, exactRead) => {
    const cookie = `allrice-draft-replay-${selection.threadId}=${matching ? accountId : vmId}.${selection.workspaceId}.${selection.employeeInstanceId}`;
    const navigation = { connectionId: vmId, sequence: 3 };
    const replay = new Request(
      'https://allrice.test/api/v1/d-entry/account/select',
      {
        method: 'POST',
        headers: {
          origin: 'https://allrice.test',
          'content-type': 'application/json',
          'x-allrice-expected-session-id': context.sessionId,
          cookie,
        },
        body: JSON.stringify({
          accountId,
          navigation,
          selection,
          ...(exactRead && { draft: true }),
        }),
      },
    );
    const { directory } = admission();
    const root = directory.roots[0]!;
    const updatedAt = '2026-11-30T06:00:00Z';
    const receipt = {
      threadId: selection.threadId,
      directory: {
        ...directory,
        workspace: {
          ...directory.workspace,
          sessions: directory.workspace.sessions.map((session) => ({
            ...session,
            awaitingFirstPrompt: true,
          })),
        },
      },
      nativeDraft: {
        session: {
          sessionId: root.nativeSessionId,
          updatedAt: Date.parse(updatedAt),
          agentAvailable: true,
          blank: true,
          running: false,
        },
        workspace: {
          workspaceId: root.nativeWorkspaceId,
          title: '小 A',
          path: '/work/employees/' + selection.employeeInstanceId,
          createdAt: updatedAt,
          updatedAt,
        },
      },
    };
    const proof = {
      organizationId: context.organizationId,
      personId: context.actor.id,
      workspaceId: selection.workspaceId,
      loginSessionId: context.sessionId,
      owner: {
        accountId,
        vmId,
        instanceId: vmId,
        leaseEpoch: 1,
        generation: vmId,
        jobId: 'fixture-job',
      },
      sources: [],
      navigation: { ...navigation, accountId, peer: vmId },
    };
    requestAccount.mockResolvedValueOnce(
      Response.json(receipt, {
        headers: {
          [accountPublicationHeader]: Buffer.from(
            JSON.stringify(proof),
          ).toString('base64url'),
        },
      }),
    );
    const legacyReplay = matching && !exactRead;
    const { response, publication } = await withDEntryAccountHttpPublication(
      async (current) => {
        const response = await controlAccountWorkbench(replay, 'select');
        return { response, publication: current() };
      },
    );
    expect(requestAccount).toHaveBeenCalledTimes(1);
    const forwarded = requestAccount.mock.calls[0]?.[2];
    expect(forwarded).toMatchObject({ accountId, navigation });
    expect(forwarded.operationId).toBe(
      legacyReplay ? selection.threadId : undefined,
    );
    expect(forwarded.draft).toBe(legacyReplay || exactRead ? true : undefined);
    expect(forwarded.selection.threadId).toBe(
      legacyReplay ? undefined : selection.threadId,
    );
    expect(response.status).toBe(legacyReplay ? 200 : 403);
    if (legacyReplay) {
      await expect(response.json()).resolves.toEqual(receipt);
      expect(publication?.sources).toContainEqual({
        employeeInstanceId: selection.employeeInstanceId,
        threadId: selection.threadId,
        nativeSessionId: root.nativeSessionId,
        nativeWorkspaceId: root.nativeWorkspaceId,
      });
    } else {
      expect(publication).toBeUndefined();
    }
  },
);

const account = renderAccountWorkbenchDocument;

function request(suffix = query, destination = 'document') {
  return new Request('https://allrice.test/chatflow/4.0/account?' + suffix, {
    headers: {
      'sec-fetch-dest': destination,
      'x-allrice-native-session-id': 'caller-value',
    },
  });
}

function admission() {
  const reference = 'plugins/??fixture/client.js&rev=r1';
  return {
    accountId,
    vmId,
    initial: selection,
    profile: {
      manifestSha256: stamp,
      graph: {
        rev: 'r1',
        release: { version: DSH_INSTALLED_DISTRIBUTION.version },
        entries: [{ id: 'fixture', url: reference, rev: 'r1' }],
        batches: [
          {
            phase: 'bootstrap',
            url: reference,
            rev: 'r1',
            entries: ['fixture'],
          },
        ],
      },
      injections: [{ kind: 'global', name: '__DSH_BOOT__', value: {} }],
    },
    directory: {
      revision: 1,
      workspace: {
        organizationId: context.organizationId,
        workspaceId: selection.workspaceId,
        viewerId: context.actor.id,
        employees: [
          {
            id: selection.employeeInstanceId,
            instanceId: selection.employeeInstanceId,
            employeeId: vmId,
            isDefault: true,
            currentVersion: { id: vmId, manifest: { name: '小 A' } },
            versions: [{ id: vmId, manifest: { name: '小 A' } }],
          },
        ],
        sessions: [
          {
            id: selection.threadId,
            ownerId: context.actor.id,
            title: '</script><script>workspace title</script>',
            employeeAssignmentId: selection.employeeInstanceId,
            employeeInstanceId: selection.employeeInstanceId,
            employeeVersionId: vmId,
            visibility: 'private',
            updatedAt: '2026-11-30T06:00:00Z',
            archivedAt: null,
          },
        ],
      },
      roots: [
        {
          ...selection,
          personId: context.actor.id,
          organizationId: context.organizationId,
          vmId,
          nativeSessionId: 'native-session',
          nativeWorkspaceId: 'native-workspace',
        },
      ],
    },
  };
}

const draftSelection = {
  mode: 'draft' as const,
  workspaceId: selection.workspaceId,
  employeeInstanceId: selection.employeeInstanceId,
};

function draftAdmission() {
  const boot = admission();
  return {
    ...boot,
    initial: draftSelection,
    directory: {
      ...boot.directory,
      roots: [],
      workspace: { ...boot.directory.workspace, sessions: [] },
    },
  };
}

function settingsReply(rpcId: string, preference: unknown) {
  return {
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: {
        namespaces: [
          { ns: 'ui-theme', value: { preference } },
          { ns: 'other', value: { field: 'only for the native settings UI' } },
        ],
      },
    },
  };
}

beforeEach(() => {
  authenticated.mockReset().mockResolvedValue(context);
  authorizeStartup.mockReset();
  authorizeNative.mockReset();
  requestAccount
    .mockReset()
    .mockImplementation(async (_input, operation, fields) => {
      if (operation === 'prepare') return Response.json({ state: 'ready' });
      if (operation === 'rpc')
        return Response.json(
          settingsReply(JSON.parse(fields.envelope).rpcId, 'light'),
        );
      return Response.json(admission());
    });
  releasedAssets.mockReset().mockResolvedValue({
    root: '/_next/static/dsh-profile/' + stamp + '/',
    bundles: [],
    startup: [
      '/_next/static/dsh-profile/' + stamp + '/managed/chunk.js',
      '/_next/static/dsh-profile/' + stamp + '/bundles/' + stamp + '.js',
      '/api/v1/d-entry/account/bootstrap',
    ],
    paths: new Set([
      ...DSH_INSTALLED_DISTRIBUTION.webFrontend.styles.map(
        (path) => 'native/' + path,
      ),
      'managed/employee-account-entry.css',
      'managed/employee-account-entry.js',
    ]),
  });
});

it('retires the old carrier and stops HEAD before either startup path', () => {
  expect(GET().status).toBe(410);
  expect(HEAD().status).toBe(405);
  expect(accountHead().status).toBe(405);
  expect(bootstrapHead().status).toBe(405);
  expect(requestAccount).not.toHaveBeenCalled();
});

it.each(['0', '1'])(
  'only advertises the cloud sidebar when enabled (%s)',
  async (enabled) => {
    vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', enabled);
    try {
      const response = await account(request());
      expect(response.status).toBe(200);
      expect(
        (await response.text()).includes('"sidebarBrowserEnabled":true'),
      ).toBe(enabled === '1');
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  [query + '&nativeSessionId=forged', 'document'],
  [query + '&workspaceId=' + selection.workspaceId, 'document'],
  [query, 'iframe'],
])('rejects unqualified document startup', async (suffix, destination) => {
  const response = await account(request(suffix, destination));
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toContain('/?');
  expect(requestAccount).not.toHaveBeenCalled();
});

it('redirects an expired login before contacting the account Host', async () => {
  authenticated.mockRejectedValueOnce(
    new DataAccessError('authentication_required'),
  );
  const response = await account(request());
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toMatch(/^\/login\?next=/);
  expect(requestAccount).not.toHaveBeenCalled();
});

it('preserves an employee draft deep link across a new login', async () => {
  authenticated.mockRejectedValueOnce(
    new DataAccessError('authentication_required'),
  );
  const response = await account(
    request(new URLSearchParams(draftSelection).toString()),
  );
  const redirect = new URL(
    response.headers.get('location')!,
    'https://allrice.test',
  );
  expect(response.status).toBe(307);
  expect(redirect.pathname).toBe('/login');
  expect(redirect.searchParams.get('next')).toBe(
    '/?' +
      new URLSearchParams({
        workspaceId: selection.workspaceId,
        employeeInstanceId: selection.employeeInstanceId,
      }),
  );
  expect(requestAccount).not.toHaveBeenCalled();
});

it('redirects a cold document to the preparation page without asking for assets or a carrier', async () => {
  requestAccount.mockResolvedValueOnce(Response.json({ state: 'preparing' }));
  const response = await account(request());
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toBe(
    '/?' + new URLSearchParams({ ...selection, prepare: '1' }),
  );
  expect(await response.text()).toBe('');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(releasedAssets).not.toHaveBeenCalled();
});

it('opens the replacement Host after a bootstrap 202 without another navigation', async () => {
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockResolvedValueOnce(
      Response.json({ state: 'preparing' }, { status: 202 }),
    );
  const response = await account(request());
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('allrice-account-bootstrap');
  expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual([
    'prepare',
    'bootstrap',
    'bootstrap',
    'rpc',
  ]);
});

it('settles persistent bootstrap 202s as a retryable failure on the same document attempt', async () => {
  const budget = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 25_000 ? budget.signal : timeout(ms)));
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockResolvedValueOnce(
      Response.json({ state: 'preparing' }, { status: 202 }),
    )
    .mockImplementationOnce(async () => {
      budget.abort(new DOMException('Bootstrap budget', 'TimeoutError'));
      return Response.json({ state: 'preparing' }, { status: 202 });
    });
  try {
    const response = await account(request());
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      '/?' + query + '&openError=failed',
    );
    expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual(
      ['prepare', 'bootstrap', 'bootstrap'],
    );
  } finally {
    spy.mockRestore();
  }
});

it.each(['saved session', 'draft'])(
  'stops persistent bootstrap 202s for a %s when the budget expires between requests',
  async (kind) => {
    const budget = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        ms === 25_000 ? budget.signal : timeout(ms),
      );
    let expire: ReturnType<typeof setTimeout> | undefined;
    requestAccount
      .mockResolvedValueOnce(Response.json({ state: 'ready' }))
      .mockImplementationOnce(async () => {
        expire = setTimeout(() => budget.abort(), 30);
        return Response.json({ state: 'preparing' }, { status: 202 });
      });
    try {
      const selectors = new URLSearchParams(selection);
      if (kind === 'draft') {
        selectors.delete('threadId');
        selectors.set('mode', 'draft');
      }
      const response = await account(request(selectors.toString()));
      expect(response.status).toBe(307);
      selectors.delete('mode');
      expect(response.headers.get('location')).toBe(
        '/?' + selectors + '&openError=failed',
      );
      expect(
        requestAccount.mock.calls.map(([, operation]) => operation),
      ).toEqual(['prepare', 'bootstrap']);
    } finally {
      clearTimeout(expire);
      spy.mockRestore();
    }
  },
);

it('tries authenticated bootstrap when the short preparation observation times out', async () => {
  requestAccount.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      ),
  );
  const response = await account(request());
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('allrice-account-bootstrap');
  expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual([
    'prepare',
    'bootstrap',
    'rpc',
  ]);
});

it('binds a Worker-confirmed missing thread to the exact login and selection', async () => {
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockRejectedValueOnce(
      new DEntryWorkerProblem(404, {
        error: {
          code: dEntrySavedThreadUnavailable,
          message: 'The selected entry is not available',
          requestId: accountId,
          retryable: false,
        },
      }),
    );
  const response = await account(request());
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toMatch(
    new RegExp('openError=missing&openProof=[0-9a-f]{64}$'),
  );
  expect(await response.text()).toBe('');
});

it.each(['first-entry', 'bootstrap'] as const)(
  'opens the first document when %s takes longer than four seconds',
  { timeout: 15_000 },
  async (slowStage) => {
    const worker = await vi.importActual<typeof NativeWorker>(
      '../../../../lib/d-entry/native-worker',
    );
    requestAccount.mockImplementation(worker.requestAccountWorkbench);
    const operations: string[] = [];
    let deferredResponse: ReturnType<typeof setTimeout> | undefined;
    const server = createServer((req, res) => {
      const operation = req.url?.split('/').at(-1) ?? '';
      operations.push(operation);
      req.resume();
      if (operation === 'rpc') return res.end('{}');
      const result =
        operation === 'first-entry'
          ? { state: 'created', selection: draftSelection }
          : operation === 'prepare'
            ? { state: 'ready' }
            : operation === 'bootstrap'
              ? draftAdmission()
              : undefined;
      if (!result) return res.writeHead(404).end();
      const respond = () => res.end(JSON.stringify(result));
      if (operation === slowStage)
        deferredResponse = setTimeout(respond, 4_500);
      else respond();
    });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('No Worker port');
      vi.stubEnv(
        'ALLRICE_WORKER_INTERNAL_URL',
        `http://127.0.0.1:${address.port}`,
      );
      const created = await controlAccountWorkbench(
        new Request('https://allrice.test/api/v1/d-entry/account/first-entry', {
          method: 'POST',
          headers: {
            origin: 'https://allrice.test',
            'x-allrice-expected-session-id': context.sessionId,
          },
          body: JSON.stringify({
            workspaceId: selection.workspaceId,
            phase: 'create',
            proofId: accountId,
          }),
        }),
        'first-entry',
      );
      expect(await created.json()).toEqual({
        state: 'created',
        selection: draftSelection,
      });
      const response = await account(
        request(new URLSearchParams(draftSelection).toString()),
      );
      expect(response.status, response.headers.get('location') ?? '').toBe(200);
      expect(await response.text()).toContain('allrice-account-bootstrap');
      expect(operations).toEqual([
        'first-entry',
        'prepare',
        'bootstrap',
        'rpc',
      ]);
    } finally {
      clearTimeout(deferredResponse);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  },
);

async function workerUnavailable() {
  const worker = await vi.importActual<typeof NativeWorker>(
    '../../../../lib/d-entry/native-worker',
  );
  return new worker.DEntryWorkerProblem(503, {
    error: {
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'private provider diagnostic',
      requestId: accountId,
      retryable: false,
    },
  });
}

it('rechecks through bootstrap when the document readiness observation is temporarily unavailable', async () => {
  requestAccount.mockRejectedValueOnce(await workerUnavailable());
  const response = await account(request());
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('allrice-account-bootstrap');
  expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual([
    'prepare',
    'bootstrap',
    'rpc',
  ]);
});

it('rechecks through bootstrap if the Worker loses the readiness response after the headers', async () => {
  const worker = await vi.importActual<typeof NativeWorker>(
    '../../../../lib/d-entry/native-worker',
  );
  requestAccount.mockImplementationOnce(worker.requestAccountWorkbench);
  vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', 'http://127.0.0.1:3101');
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode('{"state":'));
            stream.error(new TypeError('Synthetic reset after headers'));
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  try {
    const response = await account(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('allrice-account-bootstrap');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual(
      ['prepare', 'bootstrap', 'rpc'],
    );
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('surfaces a malformed Worker URL as a configuration failure', async () => {
  const worker = await vi.importActual<typeof NativeWorker>(
    '../../../../lib/d-entry/native-worker',
  );
  requestAccount.mockImplementation(worker.requestAccountWorkbench);
  vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', 'invalid URL');
  try {
    const response = await account(request());
    expect(response.headers.get('location')).toContain('openError=failed');
    expect(releasedAssets).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  'upstream unavailable',
  'transport timeout',
  'connection reset',
] as const)(
  'opens the selected document after two transient %s results',
  { timeout: 10_000 },
  async (problem) => {
    const unavailable =
      problem === 'upstream unavailable'
        ? await workerUnavailable()
        : new DEntryWorkerTransportUnavailable(
            problem === 'transport timeout'
              ? new DOMException('Synthetic timeout', 'TimeoutError')
              : new TypeError('Synthetic connection reset'),
          );
    requestAccount
      .mockResolvedValueOnce(Response.json({ state: 'ready' }))
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable);
    const response = await account(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('allrice-account-bootstrap');
    expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual(
      ['prepare', 'bootstrap', 'bootstrap', 'bootstrap', 'rpc'],
    );
  },
);

it(
  'surfaces a persistent Worker failure with only the document stage and status',
  { timeout: 25_000 },
  async () => {
    const unavailable = await workerUnavailable();
    requestAccount
      .mockResolvedValueOnce(Response.json({ state: 'ready' }))
      .mockRejectedValue(unavailable);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalTimeout = AbortSignal.timeout;
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => originalTimeout(ms === 25_000 ? 1_500 : ms));
    try {
      const response = await account(request());
      expect(response.headers.get('location')).toContain('openError=failed');
      expect(requestAccount).toHaveBeenCalledTimes(3);
      expect(releasedAssets).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [
          '[d-entry] account document unavailable',
          { stage: 'bootstrap', status: 503, transportTimeout: false },
        ],
      ]);
    } finally {
      warn.mockRestore();
      timeout.mockRestore();
    }
  },
);

it('requires the current login scope and sealed assets before publishing the top-level document', async () => {
  const original = request();
  const response = await account(original);
  expect(requestAccount.mock.calls.map(([, operation]) => operation)).toEqual([
    'prepare',
    'bootstrap',
    'rpc',
  ]);
  expect(requestAccount).toHaveBeenLastCalledWith(
    {
      context,
      token: 'the-original-login-session',
      signal: expect.any(AbortSignal),
      publication: { accountKind: undefined, portalExpiresAt: undefined },
    },
    'rpc',
    {
      workspaceId: selection.workspaceId,
      accountId,
      endpoint: 'settings/describe',
      envelope: expect.any(String),
    },
    { allowAuthorityRejection: true },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-security-policy')).toContain(
    "frame-ancestors 'none'",
  );
  const serverTiming = response.headers.get('server-timing') ?? '';
  expect(serverTiming).toMatch(
    /^auth;dur=\d+, prepare;dur=\d+, bootstrap;dur=\d+, assets;dur=\d+, appearance;dur=\d+, ssr;dur=\d+$/,
  );
  expect(serverTiming).not.toContain(accountId);
  expect(serverTiming).not.toContain(context.organizationId);
  expect(serverTiming).not.toContain(context.actor.id);
  expect(serverTiming).not.toContain(selection.workspaceId);
  const html = await response.text();
  expect(html).toContain('data-ds-theme-source="light"');
  expect(html).toContain('<meta name="color-scheme" content="light">');
  expect(html).not.toMatch(/<body\b[^>]*\sdata-ds-dark-theme(?:[\s=>])/);
  expect(html).not.toContain('only for the native settings UI');
  expect(html).toContain(
    '<div id="app" style="height:100%"></div><div id="allrice-workbench-loading" class="allrice-entry-status" data-allrice-account-wait-surface data-entry-loading-scene="workbench-load">',
  );
  expect(html).toContain('<h1>正在加载工作台</h1><p>准备好后会自动打开</p>');
  expect(html).toContain('<h1>正在重新连接</h1><p>连接恢复后会自动继续</p>');
  expect(html).toContain('<h1>正在启动工作空间</h1><p>准备好后会自动继续</p>');
  expect(html).not.toMatch(
    /allrice-loading-spinner|data-allrice-account-wait-indicator/,
  );
  expect(html).not.toMatch(/HARNESS|Loading plugins/);
  const head = html.split('</head>')[0];
  expect(head).toContain(accountWorkbenchLoading.styles);
  expect(head).toContain(
    'animation: allrice-entry-workbenchReveal var(--ar-entry-load-fade) ease-out 360ms forwards;',
  );
  expect(head).toContain(`<script>${loginLandingScript}</script>`);
  expect(html).toContain(
    accountWorkbenchEntryScript(
      '/_next/static/dsh-profile/' +
        stamp +
        '/managed/employee-account-entry.js',
    ),
  );
  expect(html).toContain(
    '<link rel="modulepreload" href="/_next/static/dsh-profile/' +
      stamp +
      '/managed/chunk.js">',
  );
  expect(html).not.toContain('/bundles/');
  expect(html).not.toContain('/api/v1/d-entry/account/bootstrap');
  expect(html).toContain('allrice-account-bootstrap');
  expect(html).not.toContain('<iframe');
  expect(html).not.toContain('<script>workspace title');

  const foreign = admission();
  foreign.directory.workspace.viewerId = vmId;
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockResolvedValueOnce(Response.json(foreign));
  const denied = await account(request());
  expect(denied.headers.get('location')).toContain('openError=denied');
  expect(await denied.text()).toBe('');

  releasedAssets.mockResolvedValueOnce(undefined);
  const missing = await account(request());
  expect(missing.headers.get('location')).toContain('openError=failed');
  expect(await missing.text()).toBe('');
});

it.each([
  'workbench-load',
  'reconnect',
  'workspace-start',
] satisfies EntryScene[])(
  'paints the approved %s artwork in the raw document',
  (scene) => {
    const classNames = [
      ...accountWorkbenchLoading.styles.matchAll(
        /\.allrice-entry-([a-zA-Z][\w-]*)/g,
      ),
    ].map((match) => match[1]!);
    const approvedClasses = new Map(
      classNames.map((name) => [entryStyles[name], 'allrice-entry-' + name]),
    );
    const approved = renderToStaticMarkup(
      <EntryIllustration scene={scene} moving />,
      { identifierPrefix: 'account-' + scene + '-' },
    )
      .replaceAll('_account-' + scene + '-R_0_', 'allrice-account-' + scene)
      .replace(/class="([^"]+)"/g, (_attribute, name: string) => {
        const replacement = approvedClasses.get(name);
        expect(replacement).toBeDefined();
        return `class="${replacement}"`;
      });
    const html = accountWorkbenchLoading.overlay.replace(/>\s+</g, '><');
    expect(html).toContain(approved);
    expect(html).toContain('role="status" aria-atomic="true"');
    expect(accountWorkbenchLoading.styles).toContain(
      'prefers-reduced-motion: no-preference',
    );
  },
);

it('publishes a draft document without reading or pinning a native Session', async () => {
  requestAccount.mockImplementation(async (_input, operation, fields) => {
    if (operation === 'prepare') return Response.json({ state: 'ready' });
    if (operation === 'rpc' && fields.endpoint === 'settings/describe')
      return Response.json(
        settingsReply(JSON.parse(fields.envelope).rpcId, 'dark'),
      );
    if (operation !== 'bootstrap')
      throw Error('Unexpected native Session call');
    return Response.json(draftAdmission());
  });
  const response = await account(
    new Request(
      'https://allrice.test/chatflow/4.0/account?' +
        new URLSearchParams(draftSelection),
    ),
  );
  expect(response.status).toBe(200);
  expect(
    requestAccount.mock.calls.map(([, operation, fields]) => [
      operation,
      fields,
    ]),
  ).toEqual([
    ['prepare', { selection: draftSelection }],
    ['bootstrap', { selection: draftSelection }],
    [
      'rpc',
      {
        accountId,
        workspaceId: selection.workspaceId,
        endpoint: 'settings/describe',
        envelope: expect.any(String),
      },
    ],
  ]);
  const html = await response.text();
  expect(html).toContain('data-entry-loading-scene="workspace-start"');
  expect(html).toContain('正在启动工作空间');
  const state = html.match(
    /id="allrice-account-bootstrap">([^<]+)<\/script>/,
  )?.[1];
  expect(JSON.parse(state!).bootstrap.initial).toEqual(draftSelection);
  expect(html).toContain('data-ds-theme-source="dark"');
  expect(html).not.toContain(selection.threadId);
  expect(html).not.toContain('native-session');
});

it('drops a delayed document result after its navigation is aborted', async () => {
  const stop = new AbortController();
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockImplementationOnce(async () => {
      enter();
      return held;
    });
  const document = account(new Request(request(), { signal: stop.signal }));
  await entered;
  stop.abort();
  release(Response.json(admission()));

  const response = await document;
  expect(response.status).toBe(499);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.text()).toBe('');
  expect(releasedAssets).not.toHaveBeenCalled();
});

it('leaves a forged openError invalid when returning a malformed account navigation', async () => {
  const response = await account(request(query + '&openError=denied'));
  expect(response.status).toBe(307);
  const location = new URL(response.headers.get('location')!, request().url);
  expect(location.pathname).toBe('/');
  expect(location.searchParams.getAll('openError')).toEqual([
    'denied',
    'failed',
  ]);
  expect(requestAccount).not.toHaveBeenCalled();
  expect(await response.text()).toBe('');

  const entry = await EmployeeNativeEntryPage({
    searchParams: Promise.resolve({
      ...selection,
      openError: location.searchParams.getAll('openError'),
    }),
  });
  expect(entry.type).toBe(EmployeeAccountUnavailable);
  expect(entry.props).toEqual({ status: 'selection-unavailable' });
  const html = renderToStaticMarkup(entry);
  expect(html).toContain('role="alert"');
  expect(html).toContain('href="/"');
  expect(html).toContain('打开工作台');
  expect(html).not.toContain(selection.threadId);
  expect(requestAccount).not.toHaveBeenCalled();
});

it('renders a retryable entry shell when the server cannot read the current login', async () => {
  authenticated.mockRejectedValueOnce(new Error('identity lookup unavailable'));
  const entry = await EmployeeNativeEntryPage({
    searchParams: Promise.resolve(selection),
  });
  expect(entry.type).toBe(EmployeeAccountEntry);
  expect(entry.props).toEqual({ initiallyFailed: true });
  const html = renderToStaticMarkup(entry);
  expect(html).toContain('role="alert"');
  expect(html).toContain('重试');
  expect(html).not.toContain(selection.threadId);
  expect(requestAccount).not.toHaveBeenCalled();
});

it('redirects a bare account navigation to discovery after authenticating', async () => {
  const original = new Request('https://allrice.test/chatflow/4.0/account');
  const response = await account(original);
  expect(authenticated).toHaveBeenCalledExactlyOnceWith(original, true);
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toBe('/');
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(requestAccount).not.toHaveBeenCalled();
});

it('canonicalizes only complete legacy document bookmarks', async () => {
  const request = (search: string) =>
    new Request('https://allrice.test/chatflow/4.0/account?' + search);
  const compatible = await legacyAccount(
    request(query + '&session=former&employee=old'),
  );
  expect(compatible.status).toBe(307);
  expect(compatible.headers.get('location')).toBe('/?' + query);
  const conflict = query + '&mode=draft&session=former';
  const conflicting = await legacyAccount(request(conflict));
  expect(conflicting.status).toBe(307);
  expect(conflicting.headers.get('location')).toBe('/?' + conflict);
});

it('retains the login redirect for a bare account navigation', async () => {
  authenticated.mockRejectedValueOnce(
    new DataAccessError('authentication_required'),
  );
  const original = new Request('https://allrice.test/chatflow/4.0/account');
  const response = await account(original);
  expect(response.status).toBe(307);
  const redirect = new URL(response.headers.get('location')!, original.url);
  expect(redirect.pathname).toBe('/login');
  expect(redirect.searchParams.get('next')).toBe('/?');
  expect(requestAccount).not.toHaveBeenCalled();
});

it.each([
  ['workspaceId=', 'failed'],
  ['unknown=', 'failed'],
  [`${query}&workspaceId=${selection.workspaceId}`, 'failed'],
  [query.replace(selection.workspaceId, accountId), 'denied'],
])(
  'retains the rejection of account selectors %s',
  async (selectors, reason) => {
    const response = await account(request(selectors));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain(`openError=${reason}`);
    expect(requestAccount).not.toHaveBeenCalled();
  },
);

it.each(['dark', 'system', '<script>bad-preference</script>'])(
  'paints the Host preference or the system fallback (%s)',
  async (preference) => {
    requestAccount
      .mockResolvedValueOnce(Response.json({ state: 'ready' }))
      .mockResolvedValueOnce(Response.json(admission()))
      .mockImplementationOnce(async (_input, _operation, fields) =>
        Response.json(
          settingsReply(JSON.parse(fields.envelope).rpcId, preference),
        ),
      );
    const html = await (await account(request())).text();
    if (preference === 'dark') {
      expect(html).toContain('data-ds-theme-source="dark"');
      expect(html).toContain('<body data-ds-dark-theme>');
    } else if (preference === 'system') {
      expect(html).toContain('data-ds-theme-source="system"');
      expect(html).toMatch(
        /matchMedia\((['"])\(prefers-color-scheme: dark\)\1\)\.matches/,
      );
    } else {
      expect(html).toContain(
        '<html lang="zh-CN" data-ds-theme-source="system">',
      );
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).not.toContain('bad-preference');
    }
  },
);

it('returns to preparation if the appearance read finds the document retired', async () => {
  requestAccount
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
    .mockResolvedValueOnce(Response.json(admission()))
    .mockResolvedValueOnce(
      Response.json(
        { state: 'renew' },
        {
          status: 409,
          headers: { 'x-allrice-account-renew': '1' },
        },
      ),
    );
  const response = await account(request());
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toBe('/?' + query + '&prepare=1');
  expect(await response.text()).toBe('');
});

it.each([401, 403, 404, 410])(
  'does not serve a document when its appearance probe reports HTTP %s without a problem body',
  async (status) => {
    requestAccount
      .mockResolvedValueOnce(Response.json({ state: 'ready' }))
      .mockResolvedValueOnce(Response.json(admission()))
      .mockResolvedValueOnce(new Response(null, { status }));
    const response = await account(request());
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain(
      status === 401 ? '/login?next=' : 'openError=denied',
    );
    expect(await response.text()).toBe('');
  },
);

it.each([
  ['/api/present.host', presentedHost],
  ['/chatflow/4.0/api/present.host', legacyPresentedHost],
] as const)(
  'requires authentication for headless metadata at %s',
  async (path, route) => {
    const original = new Request('https://allrice.test' + path);
    const response = await route(original);
    expect(authenticated).toHaveBeenCalledExactlyOnceWith(original);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      name: 'AllRice',
      available: false,
      fileManager: null,
    });

    authenticated.mockRejectedValueOnce(
      new DataAccessError('authentication_required'),
    );
    expect((await route(original)).status).toBe(401);
    expect(requestAccount).not.toHaveBeenCalled();
  },
);

it('redirects an external legacy account GET with its query before opening a Host', async () => {
  const response = await legacyAccount(request());
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toBe('/?' + query);
  expect(authenticated).not.toHaveBeenCalled();
  expect(requestAccount).not.toHaveBeenCalled();
});
