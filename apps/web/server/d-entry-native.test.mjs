/* global Response */
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { URLSearchParams } from 'node:url';
import {
  accountBrowserPresencePing,
  accountDocumentRoutingHeader,
  accountEntrySessionHeader,
  accountFramePrefix,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  accountPortalDeadlineHeader,
} from '@allrice/contracts';
import {
  accountNavigationClaimPrefix,
  accountNavigationReceiptPrefix,
  accountNavigationReleasePrefix,
  accountPublicationClaimPrefix,
  accountPublicationHeader,
  accountPublicationPeerHeader,
  bindDEntryAccountHttpPublication,
  DataAccessError,
  DEntryAccountBrowserRevoked,
  DEntryAccountHostLeaseBusy,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountReadDeadline,
} from '@allrice/database';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { AllRiceHttpServer, handleDEntryBrowserHttp } from '../server.mjs';
import configureNext from '../next.config.mjs';
import {
  claimDEntryBrowserNavigation,
  createDEntryNativeGateway,
} from './d-entry-native.mjs';
import {
  nativeEntryServer,
  deferred,
} from '../../worker/src/d-entry/native-entry.fixture.ts';
import {
  captureDEntryAccountPublicationOwner,
  createDEntryAccountWorkbenchHandlers,
} from '../../worker/src/d-entry/account-workbench-http.ts';
import { dEntryClientMount } from '../lib/d-entry/admission.ts';

it('requires the account kind in a production Portal admission response', async () => {
  const connect = vi.fn();
  const f = await fixture(connect);
  vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
  vi.stubEnv('ALLRICE_PORTAL_MODE', 'single');
  vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://app.example.test');
  f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { organizationId, workspaceId } = f.worker.identity;
  const query = new URLSearchParams({
    accountId: randomUUID(),
    organizationId,
    workspaceId,
  });
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') + '/api/v1/d-entry/account-mux?' + query,
    {
      headers: {
        origin: f.origin,
        cookie: '__Host-allrice_session=local_fixture_session_token',
      },
    },
  );
  cleanups.push(() => {
    if (browser.readyState === WebSocket.OPEN) browser.terminate();
  });
  const [request, response] = await once(browser, 'unexpected-response');
  response.resume();
  request.destroy();
  expect(response.statusCode).toBe(403);
  expect(f.probe).toHaveBeenCalledOnce();
  expect(connect).not.toHaveBeenCalled();
});

const cleanups = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});
async function fixture(connect, installPublisher = true) {
  const worker = await nativeEntryServer(),
    server = new AllRiceHttpServer(),
    peers = [];
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const loginSessionId = randomUUID();
  const probe = vi.fn(async () =>
    Response.json(
      {
        mount: dEntryClientMount(
          worker.identity,
          '4.0',
          worker.owner.bindingRef,
        ),
        controlReady: true,
      },
      { headers: { [accountEntrySessionHeader]: loginSessionId } },
    ),
  );
  const sendLoginFrame = vi.fn(async (login, signal, send) => {
    signal.throwIfAborted();
    expect(login).toMatchObject({
      loginSessionId,
      personId: worker.identity.personId,
      organizationId: worker.identity.organizationId,
      workspaceId: worker.identity.workspaceId,
    });
    return send();
  });
  const publishAccount = vi.fn(async (_proof, _token, signal, write) => {
    signal.throwIfAborted();
    write();
  });
  vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', worker.origin);
  server.dEntryNativeGateway = createDEntryNativeGateway({
    port: server.address().port,
    probe,
    connect,
    sendLoginFrame,
    ...(installPublisher && { publishAccount }),
  });
  const next = vi.fn((_request, socket) => socket.destroy());
  server.on('upgrade', next);
  cleanups.push(async () => {
    for (const peer of peers) peer.terminate();
    await server.dEntryNativeGateway.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await worker.close();
  });
  return {
    worker,
    server,
    origin,
    probe,
    publishAccount,
    next,
    connect(extra = {}) {
      const peer = new WebSocket(
        origin.replace('http:', 'ws:') +
          '/api/v1/d-entry/native-mux?' +
          new URLSearchParams({
            organizationId: worker.identity.organizationId,
            ...worker.selection,
          }),
        {
          headers: {
            origin,
            cookie: 'allrice_session=original_browser_session_token',
            ...extra,
          },
        },
      );
      peer.on('error', () => {});
      peers.push(peer);
      return peer;
    },
  };
}

it('rewrites admitted root documents to a relative path in the same Next request', async () => {
  const { beforeFiles } = await configureNext(
    'phase-production-build',
  ).rewrites();
  expect(beforeFiles).toContainEqual({
    source: '/',
    has: [{ type: 'header', key: accountDocumentRoutingHeader, value: '1' }],
    destination: '/chatflow/4.0/account',
  });
});

it('classifies root documents before Next and requires publication at the final write', async () => {
  const f = await fixture();
  const { organizationId, workspaceId, personId } = f.worker.identity;
  const published = 'authorized native bootstrap';
  const react = 'React entry or Flight response';
  let bind = false;
  let withdraw = false;
  const publish = vi.fn(async (_scope, _token, _signal, write) => {
    if (withdraw) throw new DEntryAccountBrowserRevoked();
    write();
  });
  f.server.on('request', (request, response) => {
    void handleDEntryBrowserHttp(
      request,
      response,
      () => {
        if (request.headers[accountDocumentRoutingHeader] !== '1')
          return response.end(react);
        if (bind)
          bindDEntryAccountHttpPublication({
            organizationId,
            workspaceId,
            personId,
            loginSessionId: randomUUID(),
            sources: [],
          });
        response.end(published);
      },
      publish,
    );
  });
  const select =
    '/?' +
    new URLSearchParams({
      workspaceId,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
    });
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      httpGet(
        f.origin + path,
        {
          headers: Object.fromEntries(
            Object.entries({
              accept: 'text/html',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-dest': 'document',
              cookie: 'allrice_session=original_browser_session_token',
              ...headers,
            }).filter(([, value]) => value !== undefined),
          ),
        },
        async (response) => {
          const bytes = [];
          for await (const chunk of response) bytes.push(chunk);
          resolve(
            new Response(Buffer.concat(bytes), { status: response.statusCode }),
          );
        },
      ).once('error', reject);
    });
  for (const [path, headers] of [
    ['/', {}],
    [select + '&prepare=1', {}],
    [select + '&openError=failed', {}],
    [select + '&_rsc=flight', {}],
    [select, { rsc: '1' }],
    [select, { 'next-router-prefetch': '1' }],
    [select, { 'sec-fetch-dest': 'iframe' }],
    [select, { 'sec-fetch-mode': undefined, 'sec-fetch-dest': undefined }],
    [select, { 'sec-fetch-mode': 'same-origin' }],
    [select, { accept: 'text/html;q=0.000, application/json;q=1' }],
    [select, { 'sec-purpose': 'other', purpose: 'prefetch' }],
    [select + '&mode=draft', {}],
    [
      select,
      { accept: 'application/json', [accountDocumentRoutingHeader]: '1' },
    ],
  ]) {
    const response = await get(path, headers);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(react);
  }
  expect(publish).not.toHaveBeenCalled();
  const missing = await get(select);
  expect(missing.status).toBe(403);
  expect(await missing.text()).toBe('');
  bind = true;
  expect(await (await get(select)).text()).toBe(published);
  withdraw = true;
  const revoked = await get(select);
  expect(revoked.status).toBe(403);
  expect(await revoked.text()).toBe('');
});

const deniedEntryEmployee = randomUUID();
const deniedEntryThread = randomUUID();
it.each([
  ['workspace withdrawal', new DEntryAccountBrowserRevoked(), 403],
  [
    'withdrawn employee',
    new DEntryAccountPublicationSourceDenied('authorization_denied', {
      employeeInstanceId: deniedEntryEmployee,
    }),
    403,
  ],
  [
    'archived thread',
    new DEntryAccountPublicationSourceDenied('not_found', {
      employeeInstanceId: deniedEntryEmployee,
      threadId: deniedEntryThread,
    }),
    403,
  ],
  ['expired login', new DataAccessError('authentication_required'), 401],
  ['unconfirmed failure', new Error('database unavailable'), 503],
])(
  'sends a login receipt only after confirmed expiry at the HTTP handoff (%s)',
  async (_reason, error, status) => {
    const f = await fixture();
    const { organizationId, workspaceId, personId } = f.worker.identity;
    const loginSessionId = randomUUID();
    let bind = true;
    f.server.on('request', (request, response) => {
      void handleDEntryBrowserHttp(
        request,
        response,
        () => {
          if (bind)
            bindDEntryAccountHttpPublication({
              organizationId,
              workspaceId,
              personId,
              loginSessionId,
              sources: [],
            });
          response.writeHead(200, {
            'content-type': 'application/json',
            [accountEntrySessionHeader]: randomUUID(),
          });
          response.end('{"directory":"private"}');
        },
        async () => {
          throw error;
        },
      );
    });
    const entry = () =>
      globalThis.fetch(f.origin + '/api/v1/d-entry/account/entry', {
        method: 'POST',
        headers: { cookie: 'allrice_session=original_browser_session_token' },
      });
    const denied = await entry();
    expect(denied.status).toBe(status);
    expect(denied.headers.get(accountEntrySessionHeader)).toBe(
      status === 401 ? loginSessionId : null,
    );
    expect(denied.headers.has('x-allrice-entry-draft-scope')).toBe(false);
    expect(await denied.text()).toBe('');
    bind = false;
    const unbound = await entry();
    expect(unbound.status).toBe(503);
    expect(unbound.headers.has(accountEntrySessionHeader)).toBe(false);
    expect(unbound.headers.has('x-allrice-entry-draft-scope')).toBe(false);
    expect(await unbound.text()).toBe('');
  },
);

it.each(['prepare', 'first-entry', 'bootstrap'])(
  'keeps transient %s publication failure retryable and refuses withdrawn authority',
  async (endpoint) => {
    const f = await fixture();
    const { organizationId, workspaceId, personId } = f.worker.identity;
    const loginSessionId = randomUUID();
    let failure = new Error('database unavailable');
    f.server.on('request', (request, response) => {
      void handleDEntryBrowserHttp(
        request,
        response,
        () => {
          bindDEntryAccountHttpPublication({
            organizationId,
            workspaceId,
            personId,
            loginSessionId,
            sources: [],
          });
          response.end('{"preparation":"private"}');
        },
        async () => {
          throw failure;
        },
      );
    });
    const request = () =>
      globalThis.fetch(f.origin + '/api/v1/d-entry/account/' + endpoint, {
        method: 'POST',
        headers: { cookie: 'allrice_session=original_browser_session_token' },
      });
    const unavailable = await request();
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.has('x-allrice-account-selection-denied')).toBe(
      false,
    );
    expect(await unavailable.text()).toBe('');
    failure = new DEntryAccountBrowserRevoked();
    const denied = await request();
    expect(denied.status).toBe(403);
    expect(denied.headers.has('x-allrice-account-selection-denied')).toBe(
      false,
    );
    expect(await denied.text()).toBe('');
  },
);

it.each([
  ['stale directory source', new DEntryAccountPublicationSourceDenied(), 503],
  ['database unavailable', new Error('database unavailable'), 503],
  ['confirmed access withdrawal', new DEntryAccountBrowserRevoked(), 410],
  ['expired login', new DataAccessError('authentication_required'), 401],
])(
  'classifies %s at the renewal HTTP handoff',
  async (_reason, error, status) => {
    const f = await fixture();
    const { organizationId, workspaceId, personId } = f.worker.identity;
    f.server.on('request', (request, response) => {
      void handleDEntryBrowserHttp(
        request,
        response,
        () => {
          bindDEntryAccountHttpPublication({
            organizationId,
            workspaceId,
            personId,
            loginSessionId: randomUUID(),
            renewedAccountId: randomUUID(),
            sources: [],
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"directory":"private"}');
        },
        async () => {
          throw error;
        },
      );
    });
    const reply = await globalThis.fetch(
      f.origin + '/api/v1/d-entry/account/renew',
      {
        method: 'POST',
        headers: { cookie: 'allrice_session=original_browser_session_token' },
      },
    );
    expect(reply.status).toBe(status);
    expect(await reply.text()).toBe('');
  },
);

it('refuses withdrawn workspace authority at ordinary RPC publication', async () => {
  const f = await fixture();
  const { organizationId, workspaceId, personId } = f.worker.identity;
  f.server.on('request', (request, response) => {
    void handleDEntryBrowserHttp(
      request,
      response,
      () => {
        bindDEntryAccountHttpPublication({
          organizationId,
          workspaceId,
          personId,
          loginSessionId: randomUUID(),
          owner: {
            accountId: randomUUID(),
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
            generation: randomUUID(),
            jobId: 'fixture-account-job',
          },
          sources: [],
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"value":"private"}');
      },
      async () => {
        throw new DEntryAccountBrowserRevoked();
      },
    );
  });
  const reply = await globalThis.fetch(
    f.origin + '/api/v1/d-entry/account/rpc',
    {
      method: 'POST',
      headers: { cookie: 'allrice_session=original_browser_session_token' },
    },
  );
  expect(reply.status).toBe(410);
  expect(reply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
  expect(await reply.text()).toBe('');
});

it.each([
  [
    'lock contention',
    Object.assign(new Error('busy'), { code: '55P03' }),
    503,
    null,
  ],
  ['database unavailable', new Error('database unavailable'), 503, null],
  [
    'login expiry',
    new DataAccessError('authentication_required'),
    401,
    'login',
  ],
  ['workspace withdrawal', new DEntryAccountBrowserRevoked(), 403, 'workspace'],
  [
    'employee withdrawal',
    new DEntryAccountPublicationSourceDenied(),
    403,
    'employee',
  ],
  [
    'source loss',
    new DEntryAccountPublicationSourceDenied('not_found'),
    403,
    'item',
  ],
])(
  'classifies %s at the DOI HTTP handoff',
  async (_reason, failure, status, accessLoss) => {
    const f = await fixture();
    const { organizationId, workspaceId, personId, employeeInstanceId } =
      f.worker.identity;
    f.server.on('request', (request, response) => {
      void handleDEntryBrowserHttp(
        request,
        response,
        () => {
          bindDEntryAccountHttpPublication({
            organizationId,
            workspaceId,
            personId,
            loginSessionId: randomUUID(),
            sources: [],
            scienceCitation: {
              employeeInstanceId,
              versionId: randomUUID(),
              receiptId: randomUUID(),
            },
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"verdict":"verified"}');
        },
        async () => {
          throw failure;
        },
      );
    });
    const reply = await globalThis.fetch(
      f.origin +
        `/api/v1/d-entry/employees/${employeeInstanceId}/science/bundles/${randomUUID()}/recheck`,
      {
        method: 'POST',
        headers: { cookie: 'allrice_session=original_browser_session_token' },
      },
    );
    expect(reply.status).toBe(status);
    expect(reply.headers.get('x-allrice-panel-access-loss')).toBe(accessLoss);
    expect(reply.headers.get('retry-after')).toBe(status === 503 ? '1' : null);
    expect(await reply.text()).toBe('');
  },
);

function mixedModelHistory() {
  const records = [
    'ordinary history',
    'authorized Team history',
    'withdrawn Team derivative',
  ].map((text, seq) => ({
    type: 'event',
    event: { seq, time: 5, type: 'assistant/message', data: { text } },
  }));
  return {
    records,
    unavailable: {
      type: 'event',
      event: {
        type: 'plugin:allrice/history-unavailable',
        seq: 2,
        time: 0,
        ignorable: true,
        data: {},
      },
    },
    disclosure: {
      sourceNativeSessionId: 'fixture-session',
      proofs: [0, 1].map(() => ({
        teamGrantEpoch: randomUUID(),
        teamHistorySubjects: [randomUUID()],
      })),
      records: [
        [1, 0],
        [2, 1],
      ],
    },
  };
}

it('filters the buffered native HTTP history at the last synchronous write', async () => {
  const f = await fixture();
  const { records, disclosure, unavailable } = mixedModelHistory();
  const { organizationId, workspaceId, personId } = f.worker.identity;
  const entered = deferred();
  const release = deferred();
  const frame = {
    type: 'server-response',
    rpcId: 'history',
    result: { ok: true, value: { records, hasMore: true } },
  };
  const body = JSON.stringify(frame);
  f.server.on('request', (request, response) => {
    void handleDEntryBrowserHttp(
      request,
      response,
      () => {
        bindDEntryAccountHttpPublication({
          organizationId,
          workspaceId,
          personId,
          loginSessionId: randomUUID(),
          sources: [],
          modelDisclosure: disclosure,
        });
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        response.write(body.slice(0, 80));
        response.end(body.slice(80));
      },
      async (scope, _token, _active, write) => {
        expect(scope.modelDisclosure).toEqual(disclosure);
        entered.resolve();
        await release.promise;
        write([true, false]);
      },
    );
  });
  const pending = globalThis.fetch(f.origin + '/api/v1/d-entry/account/rpc', {
    method: 'POST',
    headers: { cookie: 'allrice_session=original_browser_session_token' },
  });
  await entered.promise;
  release.resolve();
  const reply = await pending;
  const restored = await reply.text();
  expect(reply.headers.get('content-length')).toBe(
    String(Buffer.byteLength(restored)),
  );
  expect(restored).not.toContain('withdrawn Team derivative');
  expect(JSON.parse(restored).result.value).toEqual({
    hasMore: true,
    records: [records[0], records[1], unavailable],
  });
});

it('filters a claimed follow snapshot using the final browser WebSocket verdict', async () => {
  const secret = randomBytes(32).toString('hex');
  vi.stubEnv('ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET', secret);
  const serviceHeader = 'x-allrice-account-web-publication-v1';
  const f = await fixture();
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const socket of worker.clients) socket.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { organizationId, workspaceId, personId, employeeInstanceId } =
    f.worker.identity;
  const accountId = randomUUID();
  const connected = once(worker, 'connection');
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') +
      '/api/v1/d-entry/account-mux?' +
      new URLSearchParams({ accountId, organizationId, workspaceId }),
    {
      headers: {
        origin: f.origin,
        cookie: 'allrice_session=original_browser_session_token',
        [serviceHeader]: 'browser-supplied',
      },
    },
  );
  cleanups.push(() => browser.terminate());
  const opened = once(browser, 'open');
  const [peer, request] = await connected;
  await opened;
  const id = randomUUID();
  const streamId = 'history';
  const publicationPeer = request.headers[accountPublicationPeerHeader];
  expect(publicationPeer).toBeDefined();
  expect(request.headers[serviceHeader]).toBe(
    createHmac('sha256', secret)
      .update(
        JSON.stringify([
          serviceHeader,
          request.url,
          publicationPeer,
          'original_browser_session_token',
          null,
          null,
        ]),
      )
      .digest('hex'),
  );
  const claimed = new Promise((resolve) => {
    const onPing = (data) => {
      if (String(data) !== accountPublicationClaimPrefix + id) return;
      peer.off('ping', onPing);
      resolve();
    };
    peer.on('ping', onPing);
  });
  peer.send(
    JSON.stringify({
      type: 'follow-publication-offer',
      peer: publicationPeer,
      id,
      streamId,
    }),
  );
  await claimed;
  const { records, disclosure, unavailable } = mixedModelHistory();
  f.publishAccount.mockImplementationOnce(
    async (scope, _token, active, write) => {
      expect(scope.modelDisclosure).toEqual(disclosure);
      active.throwIfAborted();
      write([true, false]);
    },
  );
  const proof = {
    personId,
    organizationId,
    workspaceId,
    loginSessionId: randomUUID(),
    owner: {
      accountId,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
      jobId: 'fixture',
    },
    sources: [
      {
        employeeInstanceId,
        threadId: randomUUID(),
        nativeSessionId: disclosure.sourceNativeSessionId,
      },
    ],
  };
  const received = once(browser, 'message');
  peer.send(
    JSON.stringify({
      peer: publicationPeer,
      proof,
      frame: JSON.stringify({
        type: 'item',
        streamId,
        value: { type: 'snapshot', cursor: 2, records },
      }),
      pin: {
        id,
        streamId,
        remainingMs: 750,
        modelDisclosure: disclosure,
        webOnly: true,
      },
    }),
  );
  const [bytes] = await received;
  expect(String(bytes)).not.toContain('withdrawn Team derivative');
  expect(JSON.parse(String(bytes))).toEqual({
    type: 'item',
    streamId,
    value: {
      type: 'snapshot',
      cursor: 2,
      records: [records[0], records[1], unavailable],
    },
  });
  const controlDisclosure = {
    sourceNativeSessionId: disclosure.sourceNativeSessionId,
    proofs: disclosure.proofs,
    projections: [
      [['subagentCatalog', 0], 0],
      [['todos'], 1],
    ],
  };
  const projection = {
    type: 'projection',
    sessionId: disclosure.sourceNativeSessionId,
    seq: 9,
    changes: [
      {
        key: 'todos',
        val: [{ content: 'withdrawn Team todo', status: 'pending' }],
      },
      { key: 'subagentCatalog', val: [{ label: 'authorized Team child' }] },
      { key: 'title', val: 'Ordinary title' },
    ],
  };
  for (const current of [false, true]) {
    f.publishAccount.mockImplementationOnce(
      async (scope, _token, signal, write) => {
        expect(scope.modelDisclosure).toEqual(controlDisclosure);
        signal.throwIfAborted();
        write([true, current]);
      },
    );
    const received = once(browser, 'message');
    peer.send(
      JSON.stringify({
        peer: publicationPeer,
        proof: { ...proof, modelDisclosure: controlDisclosure },
        frame: JSON.stringify({
          type: 'item',
          streamId: 'control',
          value: projection,
        }),
      }),
    );
    const [bytes] = await received;
    expect(JSON.parse(String(bytes))).toEqual({
      type: 'item',
      streamId: 'control',
      value: {
        ...projection,
        changes: projection.changes.map((change) =>
          !current && change.key === 'todos'
            ? { ...change, val: null }
            : change,
        ),
      },
    });
  }
  const jobRows = {
    type: 'rows',
    jobs: [
      {
        id: 'retained-job',
        owner: disclosure.sourceNativeSessionId,
        label: 'legal job',
      },
      {
        id: 'withdrawn-job',
        owner: disclosure.sourceNativeSessionId,
        label: 'withdrawn Team job',
      },
    ],
  };
  const jobs = {
    sourceNativeSessionId: disclosure.sourceNativeSessionId,
    proofs: [disclosure.proofs[1]],
    projections: [[['jobs', 'withdrawn-job'], 0]],
  };
  f.publishAccount.mockImplementationOnce(
    async (scope, _token, signal, write) => {
      expect(scope.modelDisclosure).toEqual(jobs);
      signal.throwIfAborted();
      write([false]);
    },
  );
  const jobFrame = once(browser, 'message');
  peer.send(
    JSON.stringify({
      peer: publicationPeer,
      proof: { ...proof, modelDisclosure: jobs },
      frame: JSON.stringify({ type: 'item', streamId: 'jobs', value: jobRows }),
    }),
  );
  expect(JSON.parse(String((await jobFrame)[0]))).toEqual({
    type: 'item',
    streamId: 'jobs',
    value: { ...jobRows, jobs: [jobRows.jobs[0]] },
  });
  const checksBefore = f.publishAccount.mock.calls.length;
  const invalidBytes = vi.fn();
  browser.on('message', invalidBytes);
  const closed = once(browser, 'close');
  peer.send(
    JSON.stringify({
      peer: publicationPeer,
      proof: {
        ...proof,
        modelDisclosure: {
          ...controlDisclosure,
          projections: [
            [['subagentCatalog', 1], 0],
            [['todos'], 1],
          ],
        },
      },
      frame: JSON.stringify({
        type: 'item',
        streamId: 'control',
        value: projection,
      }),
    }),
  );
  expect((await closed)[0]).toBe(1011);
  expect(f.publishAccount).toHaveBeenCalledTimes(checksBefore);
  expect(invalidBytes).not.toHaveBeenCalled();
});

it('uses the Guest-measured work once and retires only the expired or denied follow stream', async () => {
  const f = await fixture();
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const socket of worker.clients) socket.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { organizationId, workspaceId, personId } = f.worker.identity;
  const accountId = randomUUID();
  const joined = once(worker, 'connection');
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') +
      '/api/v1/d-entry/account-mux?' +
      new URLSearchParams({ accountId, organizationId, workspaceId }),
    {
      headers: {
        origin: f.origin,
        cookie: 'allrice_session=original_browser_session_token',
      },
    },
  );
  cleanups.push(() => browser.terminate());
  const opened = once(browser, 'open');
  const [peer, request] = await joined;
  await opened;
  const publicationPeer = request.headers[accountPublicationPeerHeader];
  const proof = {
    personId,
    organizationId,
    workspaceId,
    loginSessionId: randomUUID(),
    owner: {
      accountId,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
      jobId: 'fixture',
    },
    sources: [
      {
        employeeInstanceId: randomUUID(),
        threadId: randomUUID(),
        nativeSessionId: 'fixture-session',
      },
    ],
  };
  let now = globalThis.performance.now();
  const clock = vi
    .spyOn(globalThis.performance, 'now')
    .mockImplementation(() => now);
  const messages = [];
  browser.on('message', (data) => messages.push(JSON.parse(String(data))));
  const cancels = [];
  peer.on('message', (data) => cancels.push(JSON.parse(String(data))));
  async function pinned(
    streamId,
    elapsed,
    { observedMs = 0, delegated = false } = {},
  ) {
    const id = randomUUID();
    await new Promise((resolve) => {
      const ack = (data) => {
        if (String(data) !== accountPublicationClaimPrefix + id) return;
        peer.off('ping', ack);
        resolve();
      };
      peer.on('ping', ack);
      peer.send(
        JSON.stringify({
          type: 'follow-publication-offer',
          peer: publicationPeer,
          id,
          streamId,
        }),
      );
    });
    now += elapsed;
    peer.send(
      JSON.stringify({
        peer: publicationPeer,
        proof: {
          ...proof,
          ...(delegated && { delegation: 'team-with-grant' }),
        },
        frame: JSON.stringify({
          type: 'item',
          streamId,
          value: 'protected ' + streamId,
        }),
        pin: { id, streamId, remainingMs: 750, observedMs },
      }),
    );
  }
  try {
    const historyEntered = deferred();
    const releaseHistory = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, active, write) => {
        historyEntered.resolve();
        await releaseHistory.promise;
        active.throwIfAborted();
        write();
      },
    );
    function historyPage(streamId) {
      peer.send(
        JSON.stringify({
          peer: publicationPeer,
          proof,
          frame: JSON.stringify({
            type: 'item',
            streamId,
            value: 'history page',
          }),
        }),
      );
    }
    historyPage('history');
    await historyEntered.promise;
    historyPage('queued-history-a');
    historyPage('queued-history-b');
    historyPage('queued-history-c');
    let acknowledged = false;
    const live = pinned('live-while-history-waits', 0).then(() => {
      acknowledged = true;
    });
    try {
      await vi.waitFor(() => expect(acknowledged).toBe(true));
      await vi.waitFor(() =>
        expect(messages.map(({ streamId }) => streamId)).toEqual([
          'live-while-history-waits',
        ]),
      );
    } finally {
      releaseHistory.resolve();
      await live;
    }
    await vi.waitFor(() =>
      expect(messages.map(({ streamId }) => streamId)).toEqual([
        'live-while-history-waits',
        'history',
        'queued-history-a',
        'queued-history-b',
        'queued-history-c',
      ]),
    );
    messages.length = 0;

    await pinned('slow-guest', 900, { observedMs: 800 });
    await vi.waitFor(() =>
      expect(messages).toEqual([
        { type: 'item', streamId: 'slow-guest', value: 'protected slow-guest' },
      ]),
    );
    await pinned('expired', 750);
    await vi.waitFor(() =>
      expect(cancels).toContainEqual({ type: 'cancel', streamId: 'expired' }),
    );
    await vi.waitFor(() =>
      expect(messages[1]).toMatchObject({
        type: 'error',
        streamId: 'expired',
        error: { code: 'gateway/unavailable' },
      }),
    );
    f.publishAccount.mockRejectedValueOnce(
      new DEntryAccountPublicationSourceDenied(),
    );
    await pinned('source-lost', 0, { delegated: true });
    await vi.waitFor(() =>
      expect(messages[2]).toMatchObject({
        type: 'error',
        streamId: 'source-lost',
        error: { code: 'gateway/forbidden' },
      }),
    );
    expect(f.publishAccount.mock.calls.at(-1)[0]).toEqual({
      ...proof,
      sources: [],
    });
    await pinned('unrelated', 0);
    await vi.waitFor(() =>
      expect(messages[3]).toMatchObject({
        type: 'item',
        streamId: 'unrelated',
      }),
    );
    const terminal = { type: 'end', streamId: 'unrelated' };
    f.publishAccount.mockImplementationOnce(
      async (subject, _token, active, write, _sql, _budget, streamTerminal) => {
        if (!streamTerminal) throw new DEntryAccountHostLeaseBusy();
        expect(subject.sources).toEqual([]);
        active.throwIfAborted();
        write();
      },
    );
    peer.send(
      JSON.stringify({
        type: 'follow-publication-terminal',
        peer: publicationPeer,
        proof: { ...proof, sources: [] },
        frame: JSON.stringify(terminal),
      }),
    );
    await vi.waitFor(() => expect(messages[4]).toEqual(terminal));
    expect(cancels).not.toContainEqual({
      type: 'cancel',
      streamId: 'unrelated',
    });
    expect(browser.readyState).toBe(WebSocket.OPEN);
    const closed = once(browser, 'close');
    f.publishAccount.mockRejectedValueOnce(
      new DataAccessError('authorization_denied'),
    );
    await pinned('account-revoked', 0);
    expect((await closed)[0]).toBe(4403);
    expect(messages).toHaveLength(5);
  } finally {
    clock.mockRestore();
  }
});

it('uses the same Web listener and original Bearer to Worker, whose Mux gate blocks a browser child write', async () => {
  const f = await fixture(),
    finished = deferred();
  vi.mocked(f.worker.admission.boundary.finish).mockImplementationOnce(
    async () => finished.resolve(),
  );
  const peer = f.connect();
  await once(peer, 'open');
  const closed = once(peer, 'close');
  peer.send(
    JSON.stringify({
      type: 'open',
      streamId: 'write',
      endpoint: 'session/prompt',
      payload: {
        args: {
          request: {
            sessionId: 'dsh-child',
            requestId: 'web-browser',
            mode: 'queue',
            content: [{ type: 'text', text: 'forbidden' }],
          },
        },
      },
    }),
  );
  await closed;
  await finished.promise;
  expect(f.worker.sent).not.toHaveBeenCalled();
  expect(f.next).not.toHaveBeenCalled();
  expect(f.worker.deps.authenticate).toHaveBeenCalledWith(
    'original_browser_session_token',
    {
      organizationId: f.worker.identity.organizationId,
      workspaceId: f.worker.identity.workspaceId,
    },
    undefined,
    { reportAccountDisabled: true },
  );
  const [url, options] = f.probe.mock.calls[0];
  expect(url).toBe(`${f.origin}/api/v1/d-entry/native-owner`);
  expect(options.redirect).toBe('error');
  expect(options.headers.cookie).toBe(
    'allrice_session=original_browser_session_token',
  );
});

it('denies cross-origin or missing-cookie Upgrade without probing or contacting the native owner', async () => {
  const f = await fixture();
  for (const [headers, status] of [
    [{ origin: 'https://foreign.invalid' }, 403],
    [{ cookie: '' }, 401],
  ]) {
    const peer = f.connect(headers);
    const [request, response] = await once(peer, 'unexpected-response');
    expect(response.statusCode).toBe(status);
    response.resume();
    request.destroy();
  }
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.worker.data.acquireMux).not.toHaveBeenCalled();
});

it('keeps a failed authenticated Worker probe unavailable and closes the per-request transports', async () => {
  const f = await fixture();
  f.probe.mockImplementationOnce(async () =>
    Response.json({ error: 'unbound' }, { status: 503 }),
  );
  const peer = f.connect();
  const [request, response] = await once(peer, 'unexpected-response');
  expect(response.statusCode).toBe(503);
  response.resume();
  request.destroy();
  expect(f.worker.data.acquireMux).not.toHaveBeenCalled();
});

it('forwards account presence only after a matching browser pong', async () => {
  const f = await fixture();
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const socket of worker.clients) socket.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const upstream = once(worker, 'connection');
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') +
      '/api/v1/d-entry/account-mux?' +
      new URLSearchParams({
        accountId: '9cb1d03d-297f-4d77-86fc-a02649d9156c',
        organizationId: f.worker.identity.organizationId,
        workspaceId: f.worker.identity.workspaceId,
      }),
    {
      autoPong: false,
      headers: {
        origin: f.origin,
        cookie: 'allrice_session=original_browser_session_token',
      },
    },
  );
  cleanups.push(() => browser.terminate());
  const challenge = once(browser, 'ping');
  const [peer] = await upstream;
  const seen = vi.fn();
  peer.on('ping', seen);
  const [nonce] = await challenge;
  const wrong = Buffer.from(nonce);
  wrong[0] ^= 1;
  const barrier = once(peer, 'message');
  browser.ping(accountBrowserPresencePing);
  browser.pong(wrong);
  browser.send('wrong proof was already received');
  await barrier;
  expect(seen).not.toHaveBeenCalled();
  const proof = once(peer, 'ping');
  browser.pong(nonce);
  expect((await proof)[0].toString()).toBe(accountBrowserPresencePing);
  const replay = once(peer, 'message');
  browser.pong(nonce);
  browser.send('replay was already received');
  await replay;
  expect(seen).toHaveBeenCalledOnce();
});

it.for([true, false])(
  'keeps the account relay construction contract with an injected dial: %s',
  async (injectedDial) => {
    const f = await fixture(
      injectedDial ? (url, options) => new WebSocket(url, options) : undefined,
      false,
    );
    const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(worker, 'listening');
    cleanups.push(async () => {
      for (const peer of worker.clients) peer.terminate();
      await new Promise((resolve) => worker.close(resolve));
    });
    vi.stubEnv(
      'ALLRICE_WORKER_INTERNAL_URL',
      'http://127.0.0.1:' + worker.address().port,
    );
    f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const query = new URLSearchParams({
      accountId: randomUUID(),
      organizationId: f.worker.identity.organizationId,
      workspaceId: f.worker.identity.workspaceId,
    });
    const joined = once(worker, 'connection');
    const browser = new WebSocket(
      f.origin.replace('http:', 'ws:') + '/api/v1/d-entry/account-mux?' + query,
      {
        headers: {
          origin: f.origin,
          cookie: 'allrice_session=original_browser_session_token',
        },
      },
    );
    cleanups.push(() => browser.terminate());
    const opened = once(browser, 'open');
    const [peer, request] = await joined;
    await opened;
    const publicationPeer = request.headers[accountPublicationPeerHeader];
    const frame = JSON.stringify({ type: 'end', streamId: 'fixture-follow' });
    if (injectedDial) {
      expect(publicationPeer).toBeUndefined();
      const delivered = once(browser, 'message');
      peer.send(frame);
      expect((await delivered)[0].toString()).toBe(frame);
    } else {
      expect(publicationPeer).toBeTypeOf('string');
      const received = vi.fn();
      browser.on('message', received);
      const closed = once(browser, 'close');
      peer.send(frame);
      expect((await closed)[0]).toBe(1011);
      expect(received).not.toHaveBeenCalled();
    }
  },
);

it.for([
  { closeCode: 4403, backpressured: false },
  { closeCode: 4403, backpressured: false, brandMedia: true },
  { closeCode: 1012, backpressured: false },
  { closeCode: 1012, backpressured: false, leaseBusy: true },
  { closeCode: 1011, backpressured: true },
  { closeCode: 4403, backpressured: true },
  { closeCode: 4403, backpressured: true, announce: true },
  { closeCode: 1012, backpressured: true, announce: true },
  { closeCode: 4401, backpressured: true },
  { closeCode: 1011, backpressured: true, workerError: true },
  { closeCode: 4403, backpressured: true, announce: true, workerError: true },
  {
    closeCode: 1011,
    backpressured: false,
    publicationFailure: Error('D_ENTRY_ACCOUNT_LOGIN_WINDOW_UNCERTAIN'),
  },
  {
    closeCode: 1011,
    backpressured: false,
    publicationFailure: Object.assign(Error('fixture after enqueue'), {
      code: '40001',
    }),
    browserReconnect: true,
  },
  {
    closeCode: 4401,
    backpressured: false,
    publicationFailure: new DataAccessError('authentication_required'),
  },
])(
  'relays account mux close $closeCode (backpressure: $backpressured, notice: $announce, BrandMedia: $brandMedia, publication failure: $publicationFailure, lease contention: $leaseBusy)',
  async ({
    closeCode,
    backpressured,
    announce,
    brandMedia,
    workerError,
    publicationFailure,
    leaseBusy,
    browserReconnect,
  }) => {
    let upstream;
    const f = await fixture((url, options) => {
      upstream = new WebSocket(url, options);
      return upstream;
    });
    const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(worker, 'listening');
    cleanups.push(async () => {
      for (const peer of worker.clients) peer.terminate();
      await new Promise((resolve) => worker.close(resolve));
    });
    vi.stubEnv(
      'ALLRICE_WORKER_INTERNAL_URL',
      'http://127.0.0.1:' + worker.address().port,
    );
    const signedDeadline = brandMedia ? '1800000000000' : undefined;
    f.probe.mockImplementationOnce(
      async () =>
        new Response(null, {
          status: 204,
          headers: signedDeadline
            ? { [accountPortalDeadlineHeader]: signedDeadline }
            : {},
        }),
    );
    const query = new URLSearchParams({
      accountId: '9cb1d03d-297f-4d77-86fc-a02649d9156c',
      organizationId: f.worker.identity.organizationId,
      workspaceId: f.worker.identity.workspaceId,
    });
    const joined = once(worker, 'connection');
    const muxQuery = new URLSearchParams(query);
    if (brandMedia) muxQuery.set('brandMedia', '1');
    const wrap = (request, frame) =>
      JSON.stringify({
        peer: request.headers[accountPublicationPeerHeader],
        proof: {
          personId: f.worker.identity.personId,
          organizationId: query.get('organizationId'),
          workspaceId: query.get('workspaceId'),
          loginSessionId: randomUUID(),
          ...(signedDeadline && { portalExpiresAt: Number(signedDeadline) }),
          owner: {
            accountId: query.get('accountId'),
            vmId: randomUUID(),
            instanceId: randomUUID(),
            leaseEpoch: 1,
            generation: randomUUID(),
            jobId: 'fixture-account-job',
          },
          sources: [],
        },
        frame,
      });
    if (leaseBusy)
      f.publishAccount.mockRejectedValueOnce(new DEntryAccountHostLeaseBusy());
    worker.once('connection', (ws, request) =>
      ws.send(wrap(request, 'initial authority frame')),
    );
    const browser = new WebSocket(
      f.origin.replace('http:', 'ws:') +
        '/api/v1/d-entry/account-mux?' +
        muxQuery,
      {
        headers: {
          origin: f.origin,
          cookie: 'allrice_session=original_browser_session_token',
          [accountPortalDeadlineHeader]: '1900000000000',
        },
      },
    );
    browser.on('error', () => {});
    const initial = once(browser, 'message');
    cleanups.push(() => browser.terminate());
    const [peer, request] = await joined;
    await once(browser, 'open');
    expect(request.url).toBe('/internal/d-entry/account/mux?' + muxQuery);
    expect(request.headers.authorization).toBe(
      'Bearer original_browser_session_token',
    );
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers[accountPortalDeadlineHeader]).toBe(signedDeadline);
    expect(f.probe.mock.calls[0][0]).toBe(
      f.origin + '/api/v1/d-entry/account/admission?' + query,
    );
    expect((await initial)[0].toString()).toBe('initial authority frame');
    if (leaseBusy) expect(f.publishAccount).toHaveBeenCalledTimes(2);
    const incoming = once(peer, 'message');
    browser.send('native prompt frame');
    expect((await incoming)[0].toString()).toBe('native prompt frame');
    if (publicationFailure) {
      const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
      cleanups.push(() => logs.mockRestore());
      if (browserReconnect) {
        const close = WebSocket.prototype.close;
        const requestClose = vi
          .spyOn(WebSocket.prototype, 'close')
          .mockImplementation(function (code, reason) {
            if (
              code === closeCode &&
              this !== browser &&
              this !== peer &&
              this !== upstream
            )
              return browser.close(4000, 'reconnect requested');
            return close.call(this, code, reason);
          });
        cleanups.push(() => requestClose.mockRestore());
        f.publishAccount.mockImplementationOnce(
          async (_proof, _token, _active, write) => {
            write();
            throw publicationFailure;
          },
        );
      } else f.publishAccount.mockRejectedValueOnce(publicationFailure);
      const received = vi.fn();
      browser.on('message', received);
      const closed = once(browser, 'close');
      peer.send(wrap(request, 'private frame'));
      expect((await closed)[0]).toBe(browserReconnect ? 4000 : closeCode);
      expect(received).toHaveBeenCalledTimes(browserReconnect ? 1 : 0);
      await vi.waitFor(() =>
        expect(logs).toHaveBeenCalledWith(
          '[d-entry] account mux closed',
          expect.objectContaining({
            browserCloseCode: browserReconnect ? 4000 : closeCode,
            requestedCloseCode: closeCode,
            firstDownlinkFailure: expect.objectContaining({
              phase: 'publication',
              singleStream: false,
              enqueued: Boolean(browserReconnect),
              ...(browserReconnect && { sqlState: '40001' }),
            }),
          }),
        ),
      );
      expect(f.publishAccount).toHaveBeenCalledTimes(2);
      return;
    }
    const frames = [],
      held = deferred(),
      release = deferred();
    if (backpressured) {
      const send = WebSocket.prototype.send;
      const spy = vi
        .spyOn(WebSocket.prototype, 'send')
        .mockImplementation(function (message, options, callback) {
          if (
            this !== peer &&
            this !== browser &&
            this !== upstream &&
            message.toString() === 'native reply frame'
          ) {
            return send.call(this, message, options, (error) => {
              held.resolve();
              void release.promise.then(() => callback(error));
            });
          }
          return send.call(this, message, options, callback);
        });
      cleanups.push(() => {
        release.resolve();
        spy.mockRestore();
      });
    }
    const noticeExpected =
      (announce && !workerError) || (!backpressured && closeCode === 4403);
    const done = new Promise((resolve) => {
      browser.on('message', (body) => {
        frames.push(body.toString());
        if (frames.length === (noticeExpected ? 2 : 1)) resolve();
      });
    });
    const firstReply = backpressured ? undefined : once(browser, 'message');
    peer.send(wrap(request, 'native reply frame'));
    if (backpressured) {
      await held.promise;
      peer.send(wrap(request, 'queued private frame'));
      if (announce) {
        const seen = deferred();
        const revocation = 'allrice-account-v1 {"type":"revoked"}';
        const notice = (message) => {
          if (message.toString() !== revocation) return;
          upstream.off('message', notice);
          seen.resolve();
        };
        upstream.on('message', notice);
        peer.send(revocation);
        await seen.promise;
        if (!workerError) {
          release.resolve();
          await done;
        }
      }
    } else {
      await firstReply;
      if (closeCode === 4403)
        peer.send('allrice-account-v1 {"type":"revoked"}');
      await done;
    }
    const closed = once(browser, 'close');
    const workerCloseCode = new Promise((resolve) =>
      upstream.once('close', resolve),
    );
    if (workerError)
      upstream.emit('error', Error('fixture Worker transport loss'));
    else peer.close(closeCode);
    expect(await workerCloseCode).toBe(workerError ? 1006 : closeCode);
    release.resolve();
    expect((await closed)[0]).toBe(announce ? 4403 : closeCode);
    expect(frames).toEqual([
      'native reply frame',
      ...(noticeExpected || announce
        ? ['allrice-account-v1 {"type":"revoked"}']
        : []),
    ]);
  },
);

function connectAccountBrowser(f, query) {
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') + '/api/v1/d-entry/account-mux?' + query,
    {
      headers: {
        cookie: 'allrice_session=original_browser_session_token',
        origin: f.origin,
      },
    },
  );
  cleanups.push(() => browser.terminate());
  return browser;
}

async function openAccountMuxFixture() {
  const f = await fixture();
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const peer of worker.clients) peer.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockImplementationOnce(
    async () => new Response(null, { status: 204 }),
  );
  const query = new URLSearchParams({
    accountId: '9cb1d03d-297f-4d77-86fc-a02649d9156c',
    organizationId: f.worker.identity.organizationId,
    workspaceId: f.worker.identity.workspaceId,
  });
  const joined = once(worker, 'connection');
  const browser = connectAccountBrowser(f, query);
  const opened = once(browser, 'open');
  const [peer, request] = await joined;
  await opened;

  const identity = {
    personId: f.worker.identity.personId,
    organizationId: query.get('organizationId'),
    workspaceId: query.get('workspaceId'),
    loginSessionId: randomUUID(),
    owner: {
      accountId: query.get('accountId'),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
      jobId: 'fixture-account-job',
    },
  };
  const makeProof = (sources = []) => ({ ...identity, sources });

  const send = (envelope, sources) =>
    peer.send(
      JSON.stringify({
        peer: request.headers[accountPublicationPeerHeader],
        proof: makeProof(sources),
        ...envelope,
      }),
    );
  async function sendUplink(frame) {
    const forwarded = once(peer, 'message');
    browser.send(JSON.stringify(frame));
    const [message] = await forwarded;
    expect(JSON.parse(message.toString())).toMatchObject({
      type: frame.type,
      streamId: frame.streamId,
    });
  }
  const openAccess = (streamId = 'access') =>
    sendUplink({
      type: 'open',
      streamId,
      endpoint: 'remoteAccess/follow',
      payload: { args: {} },
    });
  const baseline = JSON.stringify({
    type: 'item',
    streamId: 'access',
    value: { type: 'baseline', owner: false, grants: [] },
  });
  async function openAccessWithBaseline() {
    await openAccess();
    const opened = once(browser, 'message');
    send({ frame: baseline });
    expect((await opened)[0].toString()).toBe(baseline);
  }
  async function drainWorkerFrames() {
    const drained = once(peer, 'pong');
    peer.ping();
    await drained;
  }
  return {
    ...f,
    browser,
    send,
    revoke: (draftScope) =>
      peer.send(
        accountFramePrefix + JSON.stringify({ type: 'revoked', draftScope }),
      ),
    makeProof,
    sendUplink,
    takeUplink: async () => JSON.parse((await once(peer, 'message'))[0]),
    drainWorkerFrames,
    openAccess,
    openAccessWithBaseline,
    baseline,
  };
}

it('relays a Worker withdrawal ahead of queued publication and closes the browser', async () => {
  const f = await openAccountMuxFixture();
  const gate = deferred();
  const release = deferred();
  f.publishAccount.mockImplementationOnce(
    async (_proof, _token, signal, write) => {
      gate.resolve();
      await release.promise;
      signal.throwIfAborted();
      write();
    },
  );
  try {
    await f.openAccess();
    const frames = [];
    f.browser.on('message', (message) => frames.push(message.toString()));
    const closed = once(f.browser, 'close');
    f.send({ frame: f.baseline });
    await gate.promise;
    const draftScope = {
      workspaceId: f.worker.identity.workspaceId,
      employeeInstanceId: f.worker.identity.employeeInstanceId,
    };
    f.revoke(draftScope);
    expect((await closed)[0]).toBe(4403);
    expect(frames).toEqual([
      accountFramePrefix + JSON.stringify({ type: 'revoked' }),
    ]);
  } finally {
    release.resolve();
  }
});

it('delivers a Worker terminal received during the upgrade before closing the browser', async () => {
  let terminal;
  const f = await fixture((url, options) => {
    const socket = new WebSocket(url, options);
    socket.once('open', () =>
      socket.emit('message', Buffer.from(terminal), false),
    );
    return socket;
  });
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const socket of worker.clients) socket.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  const { workspaceId, organizationId, employeeInstanceId } = f.worker.identity;
  terminal =
    accountFramePrefix +
    JSON.stringify({
      type: 'revoked',
      draftScope: { workspaceId, employeeInstanceId },
    });
  f.probe.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const browser = connectAccountBrowser(
    f,
    new URLSearchParams({
      workspaceId,
      organizationId,
      accountId: randomUUID(),
    }),
  );
  const frames = [];
  browser.on('message', (frame) => frames.push(frame.toString()));
  expect((await once(browser, 'close'))[0]).toBe(4403);
  expect(frames).toEqual([
    accountFramePrefix + JSON.stringify({ type: 'revoked' }),
  ]);
});

it('publishes an account-only terminal after a model disclosure source is denied', async () => {
  const f = await openAccountMuxFixture();
  const streamId = 'disclosure';
  await f.sendUplink({
    type: 'open',
    streamId,
    endpoint: 'session/control',
    payload: { args: {} },
  });
  const { sourceNativeSessionId, proofs } = mixedModelHistory().disclosure;
  const proof = {
    ...f.makeProof([
      {
        employeeInstanceId: f.worker.identity.employeeInstanceId,
        threadId: randomUUID(),
        nativeSessionId: sourceNativeSessionId,
      },
    ]),
    modelDisclosure: {
      sourceNativeSessionId,
      proofs,
      projections: [[['todos'], 1]],
    },
  };
  f.publishAccount.mockImplementation(async (proof, _token, signal, write) => {
    signal.throwIfAborted();
    if (proof.modelDisclosure) throw new DEntryAccountPublicationSourceDenied();
    write();
  });

  const cancelled = f.takeUplink();
  const terminal = Promise.race([
    once(f.browser, 'message').then(([data]) => JSON.parse(data.toString())),
    once(f.browser, 'close').then(([code]) => ({ closeCode: code })),
  ]);
  f.send({
    proof,
    frame: JSON.stringify({
      type: 'item',
      streamId,
      value: {
        type: 'projection',
        sessionId: sourceNativeSessionId,
        seq: 9,
        changes: [
          {
            key: 'todos',
            val: [{ content: 'withdrawn Team todo', status: 'pending' }],
          },
        ],
      },
    }),
  });
  expect(await cancelled).toEqual({ type: 'cancel', streamId });
  expect(await terminal).toEqual({
    type: 'error',
    streamId,
    error: {
      code: 'gateway/forbidden',
      message: 'ENTRY_ACTION_UNAVAILABLE',
      details: {},
    },
  });
  expect(f.publishAccount.mock.calls.map(([proof]) => proof)).toEqual([
    proof,
    f.makeProof(),
  ]);
  const sibling = { type: 'item', streamId: 'other', value: 'authorized' };
  const available = once(f.browser, 'message');
  f.send({ frame: JSON.stringify(sibling) });
  expect(JSON.parse((await available)[0].toString())).toEqual(sibling);
});

async function openProductionAccountMuxFixture() {
  const upstream = deferred();
  const f = await fixture((url, options) => {
    const socket = new WebSocket(url, options);
    upstream.resolve(socket);
    return socket;
  });
  const { personId, organizationId, workspaceId } = f.worker.identity;
  const scope = { accountId: randomUUID(), organizationId, workspaceId };
  const host = {
    organizationId,
    personId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const lifetime = new globalThis.AbortController();
  const connected = deferred();
  const uplink = new EventEmitter();
  const document = {
    scope,
    personId,
    loginSessionId: randomUUID(),
    vmId: host.vmId,
    revoked: lifetime.signal,
    async assertCurrent() {
      captureDEntryAccountPublicationOwner({
        host,
        jobId: 'access-wire-fixture',
      });
    },
    async directory() {
      return {
        revision: 1,
        workspace: {
          organizationId,
          workspaceId,
          viewerId: personId,
          employees: [],
          sessions: [],
        },
        roots: [],
      };
    },
    async mux(port) {
      connected.resolve(port);
      for await (const message of port.incoming)
        uplink.emit('message', message);
    },
  };
  const owner = {
    lookup: (id) => (id === scope.accountId ? document : undefined),
  };
  const handlers = createDEntryAccountWorkbenchHandlers(lifetime.signal, {
    owner: () => owner,
    authenticate: async () => ({
      actor: { type: 'user', id: personId },
      organizationId,
      workspaceId,
      sessionId: document.loginSessionId,
      requestId: randomUUID(),
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    }),
    assertOpen: async () => {},
    publishAccount: async (_proof, _token, signal, write) => {
      signal.throwIfAborted();
      write();
    },
  });
  const worker = createServer();
  worker.on('upgrade', (request, socket, head) => {
    void handlers.upgrade(request, socket, head, false);
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  cleanups.push(async () => {
    await handlers.close();
    lifetime.abort();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockImplementationOnce(
    async () => new Response(null, { status: 204 }),
  );
  const browser = connectAccountBrowser(f, new URLSearchParams(scope));
  await once(browser, 'message'); // No permission frames precede the directory.
  const port = await connected.promise;
  const workerSocket = await upstream.promise;

  async function sendUplink(message) {
    const observed = once(uplink, 'message');
    browser.send(JSON.stringify(message));
    expect((await observed)[0]).toMatchObject({
      type: message.type,
      streamId: message.streamId,
    });
  }
  async function drainWorkerFrames() {
    const drained = once(workerSocket, 'pong');
    workerSocket.ping();
    await drained;
  }
  return { ...f, browser, port, workerSocket, sendUplink, drainWorkerFrames };
}

function accessRestorations() {
  const sources = Array.from({ length: 70 }, (_, index) => ({
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: 'root-' + index,
  }));
  const frames = sources.map(({ nativeSessionId }) =>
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
  return {
    frames,
    sources,
    envelope: {
      streamId: 'access',
      frames,
    },
  };
}

function accessRevocations() {
  const frames = Array.from({ length: 70 }, (_, index) =>
    JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: {
        type: 'remove',
        resource: { kind: 'session', id: 'root-' + index },
      },
    }),
  );
  return {
    frames,
    sources: [],
    envelope: {
      streamId: 'access',
      frames,
    },
  };
}

it.each([
  'active',
  'cancel before write',
  'cancel after write',
  'cancel before arrival',
])(
  'uses the production Worker envelope for a sourced baseline and permission batches (%s)',
  async (scenario) => {
    const f = await openProductionAccountMuxFixture();
    const restorations = accessRestorations();
    const removals = accessRevocations();
    const baseline = JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: {
        type: 'baseline',
        owner: false,
        grants: [
          { resource: { kind: 'global' }, actions: ['settings/describe'] },
          {
            resource: {
              kind: 'session',
              id: restorations.sources[0].nativeSessionId,
            },
            actions: ['schedule/list'],
          },
        ],
      },
    });
    await f.sendUplink({
      type: 'open',
      streamId: 'access',
      endpoint: 'remoteAccess/follow',
      payload: { args: {} },
    });
    const cancel = () => f.sendUplink({ type: 'cancel', streamId: 'access' });
    const entered = deferred();
    const release = deferred();
    const received = [];
    f.browser.on('message', (data) => received.push(data.toString()));
    try {
      if (scenario === 'cancel before arrival') await cancel();
      if (
        scenario === 'cancel before write' ||
        scenario === 'cancel after write'
      ) {
        f.publishAccount.mockImplementationOnce(
          async (_proof, _token, _signal, write) => {
            if (scenario === 'cancel after write') write();
            entered.resolve();
            await release.promise;
            if (scenario === 'cancel before write') write();
          },
        );
      }
      await f.port.sendBatch(
        [baseline],
        undefined,
        restorations.sources.slice(0, 1),
        'access',
      );
      if (
        scenario === 'cancel before write' ||
        scenario === 'cancel after write'
      ) {
        await entered.promise;
        if (scenario === 'cancel after write')
          await vi.waitFor(() => expect(received).toEqual([baseline]));
        await f.port.sendBatch(
          restorations.frames,
          undefined,
          restorations.sources,
          'access',
        );
        await cancel();
      }
      await f.port.sendBatch(
        restorations.frames,
        undefined,
        restorations.sources,
        'access',
      );
      await f.port.sendBatch(removals.frames, undefined, [], 'access');
      const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
      await f.port.send(sibling, undefined, undefined, undefined, []);
      release.resolve();
      await vi.waitFor(() =>
        expect(received).toEqual([
          ...(scenario === 'active' || scenario === 'cancel after write'
            ? [baseline]
            : []),
          ...(scenario === 'active'
            ? [...restorations.frames, ...removals.frames]
            : []),
          sibling,
        ]),
      );
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

it('publishes 70 access deltas after the opening baseline under one proof transaction per batch', async () => {
  const f = await openAccountMuxFixture();
  const { browser, send, baseline } = f;
  const received = [];
  const threeReceived = new Promise((resolve) => {
    browser.on('message', (body) => {
      received.push(body.toString());
      if (received.length === 3) resolve();
    });
  });
  send({ frames: ['batch-1', 'batch-2', 'batch-3'] });
  await threeReceived;
  expect(received).toEqual(['batch-1', 'batch-2', 'batch-3']);
  expect(f.publishAccount).toHaveBeenCalledTimes(1);

  await f.openAccessWithBaseline();
  const { frames: removals, envelope: revocations } = accessRevocations();
  const allRevoked = new Promise((resolve) => {
    browser.on('message', () => {
      if (received.length === 74) resolve();
    });
  });
  send(revocations);
  await allRevoked;
  expect(received.slice(3)).toEqual([baseline, ...removals]);
  expect(f.publishAccount).toHaveBeenCalledTimes(3);

  const restorations = accessRestorations();
  const allRestored = new Promise((resolve) => {
    browser.on('message', () => {
      if (received.length === 144) resolve();
    });
  });
  send(restorations.envelope, restorations.sources);
  await allRestored;
  expect(received.slice(74)).toEqual(restorations.frames);
  expect(f.publishAccount).toHaveBeenCalledTimes(4);

  // A later denied publication cannot release any of its queued frames.
  f.publishAccount.mockRejectedValueOnce(
    new DataAccessError('authorization_denied'),
  );
  const closed = once(browser, 'close');
  send({ frames: ['secret-1', 'secret-2'] });
  expect((await closed)[0]).toBe(4403);
  expect(received).toEqual([
    'batch-1',
    'batch-2',
    'batch-3',
    baseline,
    ...removals,
    ...restorations.frames,
  ]);
});

it.each(['restoration', 'revocation'])(
  'drops an access %s queued or authorized for a cancelled stream without stopping sibling streams',
  async (kind) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, _signal, write) => {
        entered.resolve();
        await release.promise;
        write();
      },
    );
    const batch =
      kind === 'restoration' ? accessRestorations() : accessRevocations();
    const received = [];
    f.browser.on('message', (message) => received.push(message.toString()));
    try {
      f.send(batch.envelope, batch.sources);
      await entered.promise;
      f.send(batch.envelope, batch.sources);
      await f.drainWorkerFrames();
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      // The id is absent from the live map when this batch arrives.
      f.send(batch.envelope, batch.sources);
      await f.drainWorkerFrames();
      const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
      f.send({ streamId: 'sibling', frames: [alive] });
      await f.openAccess();
      f.send({ frame: f.baseline });
      release.resolve();
      await vi.waitFor(() => expect(received).toEqual([alive, f.baseline]));
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
      expect(f.publishAccount).toHaveBeenCalledTimes(4);
    } finally {
      release.resolve();
    }
  },
);

it.each(['single remove', 'ordinary batch'])(
  'isolates an in-flight %s when the browser reopens the same permission stream',
  async (kind) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    const grant = JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: {
        type: 'upsert',
        grant: { resource: { kind: 'global' }, actions: ['settings/describe'] },
      },
    });
    const remove = JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: { type: 'remove', resource: { kind: 'global' } },
    });
    const batch = { streamId: 'access', frames: [grant, remove] };
    const first = once(f.browser, 'message');
    f.send({ frame: grant });
    expect((await first)[0].toString()).toBe(grant);
    const next = once(f.browser, 'message');
    f.send({ frame: remove });
    expect((await next)[0].toString()).toBe(remove);

    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, _signal, write) => {
        entered.resolve();
        await release.promise;
        write();
      },
    );
    const received = [];
    f.browser.on('message', (message) => received.push(message.toString()));
    try {
      f.send(kind === 'single remove' ? { frame: remove } : batch);
      await entered.promise;
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      await f.openAccess();
      f.send({ frame: f.baseline });
      f.send(batch);
      release.resolve();
      await vi.waitFor(() =>
        expect(received).toEqual([f.baseline, grant, remove]),
      );
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

const unavailableAccessTerminal = JSON.stringify({
  type: 'error',
  streamId: 'access',
  error: {
    code: 'gateway/unavailable',
    message: 'ENTRY_ACTION_UNAVAILABLE',
    details: { stage: 'publication-read-unavailable' },
  },
});

it.each(['ordinary error', 'protected terminal'])(
  'delivers the real Worker %s before the first access baseline and admits a later open',
  async (kind) => {
    const f = await openProductionAccountMuxFixture();
    const open = () =>
      f.sendUplink({
        type: 'open',
        streamId: 'access',
        endpoint: 'remoteAccess/follow',
        payload: { args: {} },
      });
    const announce = once(f.browser, 'message');
    await f.port.send(
      seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }).frame,
      undefined,
      undefined,
      undefined,
      [],
    );
    await announce;
    await open();
    const message = once(f.browser, 'message');
    if (kind === 'protected terminal')
      await f.port.finishFollow(unavailableAccessTerminal, f.port.signal);
    else
      await f.port.send(
        unavailableAccessTerminal,
        undefined,
        undefined,
        undefined,
        [],
      );
    expect((await message)[0].toString()).toBe(unavailableAccessTerminal);
    const release = once(f.browser, 'message');
    await f.port.send(
      seatFrame({ type: 'stream-released', streamId: 'access' }).frame,
      undefined,
      undefined,
      undefined,
      [],
    );
    await release;
    await open();
    const received = [];
    f.browser.on('message', (raw) => received.push(raw.toString()));
    const baseline = JSON.stringify({
      type: 'item',
      streamId: 'access',
      value: { type: 'baseline', owner: false, grants: [] },
    });
    const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
    await f.port.send(baseline, undefined, undefined, undefined, []);
    await f.port.send(sibling, undefined, undefined, undefined, []);
    await vi.waitFor(() => expect(received).toEqual([baseline, sibling]));
    expect(f.browser.readyState).toBe(WebSocket.OPEN);
  },
);

it('waits for seat release when the browser reopens as soon as an ordinary access terminal arrives', async () => {
  const f = await openAccountMuxFixture();
  const seats = once(f.browser, 'message');
  f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
  await seats;
  await f.openAccessWithBaseline();

  const release = deferred();
  f.publishAccount.mockImplementationOnce(
    async (_proof, _token, _signal, write) => {
      write();
      await release.promise;
    },
  );
  const received = [];
  f.browser.on('message', (message) => received.push(message.toString()));
  try {
    const terminal = once(f.browser, 'message');
    f.send({ frame: unavailableAccessTerminal });
    expect((await terminal)[0].toString()).toBe(unavailableAccessTerminal);

    f.browser.send(
      JSON.stringify({
        type: 'open',
        streamId: 'access',
        endpoint: 'remoteAccess/follow',
        payload: { args: {} },
      }),
    );
    // A subsequent uplink reaches Worker while the reopen is still local.
    await f.sendUplink({
      type: 'open',
      streamId: 'sibling',
      endpoint: 'workspace/follow',
      payload: { args: {} },
    });
    const restoration = accessRestorations();
    f.send(restoration.envelope, restoration.sources);
    f.send(accessRevocations().envelope);
    f.send({ frame: f.baseline });
    f.send({
      type: 'follow-publication-terminal',
      frame: unavailableAccessTerminal,
    });
    const reopened = f.takeUplink();
    f.send(seatFrame({ type: 'stream-released', streamId: 'access' }));
    release.resolve();
    expect(await reopened).toMatchObject({ type: 'open', streamId: 'access' });

    const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
    f.send({ frame: f.baseline });
    f.send({ streamId: 'sibling', frames: [alive] });
    await vi.waitFor(() =>
      expect(received).toEqual([unavailableAccessTerminal, f.baseline, alive]),
    );
    expect(f.publishAccount).toHaveBeenCalledTimes(6);
    expect(f.browser.readyState).toBe(WebSocket.OPEN);
  } finally {
    release.resolve();
  }
});

it.each([
  ['completes', undefined],
  [
    'hits PG contention',
    Object.assign(Error('fixture row lock'), { code: '55P03' }),
  ],
  ['times out after a skipped handoff', new DEntryAccountReadDeadline(), true],
])(
  'drops a cancelled protected access terminal when its final publication %s',
  async (_outcome, failure, afterWrite) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, _signal, write) => {
        entered.resolve();
        await release.promise;
        if (!failure || afterWrite) write();
        if (failure) throw failure;
      },
    );
    try {
      const terminal = {
        type: 'follow-publication-terminal',
        frame: unavailableAccessTerminal,
      };
      f.send(terminal);
      await entered.promise;
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      f.send(terminal);
      const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
      const sibling = once(f.browser, 'message');
      f.send({ streamId: 'sibling', frames: [alive] });
      release.resolve();
      expect((await sibling)[0].toString()).toBe(alive);
      expect(f.publishAccount).toHaveBeenCalledTimes(3);
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

it.each([
  'matching identity',
  'matching identity after directory refresh',
  'personId',
  'loginSessionId',
  'owner',
])(
  'checks a cancelled protected terminal with %s against the first directory',
  async (identity) => {
    const f = await openAccountMuxFixture();
    const proof = f.makeProof();
    const refreshing = identity === 'matching identity after directory refresh';
    const matching = identity === 'matching identity' || refreshing;
    const initial = {
      revision: 1,
      workspace: {
        organizationId: proof.organizationId,
        workspaceId: proof.workspaceId,
        viewerId: proof.personId,
        employees: [],
        sessions: [],
      },
      roots: [],
    };
    const refreshed = { ...initial, revision: 2 };
    const directory = (snapshot) =>
      accountFramePrefix +
      JSON.stringify({ type: 'directory', directory: snapshot });
    if (refreshing) {
      const status = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json(refreshed, {
          headers: {
            [accountPublicationHeader]: Buffer.from(
              JSON.stringify(proof),
            ).toString('base64url'),
          },
        }),
      );
      cleanups.push(() => status.mockRestore());
    }
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, signal, write) => {
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
        if (refreshing) throw new DEntryAccountPublicationSourceDenied();
        write();
      },
    );

    const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
    const received = [];
    const sibling = deferred();
    f.browser.on('message', (raw) => {
      const frame = raw.toString();
      received.push(frame);
      if (frame === alive) sibling.resolve(frame);
    });
    const closed = once(f.browser, 'close').then(([code]) => code);
    try {
      f.send(
        { frame: directory(initial) },
        refreshing ? [{ employeeInstanceId: randomUUID() }] : undefined,
      );
      await entered.promise;
      await f.openAccess();
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      if (identity === 'owner')
        proof.owner = { ...proof.owner, generation: randomUUID() };
      else if (!matching) proof[identity] = randomUUID();
      f.send({
        type: 'follow-publication-terminal',
        frame: unavailableAccessTerminal,
        proof,
      });
      // The baseline joins the terminal on its stream. The sibling then
      // joins the baseline through the history delivery chain.
      f.send({ frame: f.baseline });
      f.send({ streamId: 'sibling', frames: [alive] });
      await f.drainWorkerFrames();
      release.resolve();

      expect(await Promise.race([closed, sibling.promise])).toBe(
        matching ? alive : 1011,
      );
      const firstDelivery = directory(refreshing ? refreshed : initial);
      expect(received).toEqual(
        matching ? [firstDelivery, alive] : [firstDelivery],
      );
      expect(f.publishAccount).toHaveBeenCalledTimes(
        1 + Number(matching) + Number(refreshing),
      );
      if (matching) expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

it.each([
  [
    'protected',
    { type: 'follow-publication-terminal', frame: unavailableAccessTerminal },
  ],
  ['ordinary end', { frame: '{"type":"end","streamId":"access"}' }],
  ['ordinary error', { frame: unavailableAccessTerminal }],
])(
  'rejects a cancelled %s terminal before any verified account write',
  async (_kind, terminal) => {
    const f = await openAccountMuxFixture();
    await f.openAccess();
    await f.sendUplink({ type: 'cancel', streamId: 'access' });
    const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
    const sibling = once(f.browser, 'message').then(([raw]) => raw.toString());
    const closed = once(f.browser, 'close').then(([code]) => code);
    f.send(terminal);
    f.send({ frame: f.baseline });
    f.send({ streamId: 'sibling', frames: [alive] });
    expect(await Promise.race([closed, sibling])).toBe(1011);
    expect(f.publishAccount).not.toHaveBeenCalled();
  },
);

it.each([
  [
    'protected',
    { type: 'follow-publication-terminal', frame: unavailableAccessTerminal },
  ],
  ['ordinary', { frame: unavailableAccessTerminal }],
])(
  'checks identity when the first %s terminal is cancelled during PG publication',
  async (_kind, terminal) => {
    const f = await openAccountMuxFixture();
    await f.openAccess();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw Object.assign(Error('fixture row lock'), { code: '55P03' });
    });
    const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
    const sibling = once(f.browser, 'message').then(([raw]) => raw.toString());
    const closed = once(f.browser, 'close').then(([code]) => code);
    try {
      f.send(terminal);
      await entered.promise;
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      f.send({ frame: f.baseline });
      f.send({ streamId: 'sibling', frames: [alive] });
      release.resolve();
      expect(await Promise.race([closed, sibling])).toBe(1011);
      expect(f.publishAccount).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
    }
  },
);

it('publishes the first seat announcement before the protected terminal and release on an open carrier', async () => {
  const f = await openProductionAccountMuxFixture();
  const entered = deferred();
  const release = deferred();
  f.publishAccount.mockImplementationOnce(
    async (_proof, _token, _signal, write) => {
      entered.resolve();
      await release.promise;
      write();
    },
  );
  const announcement = seatFrame({
    type: 'mux-seats',
    limit: accountMuxStreamLimit,
  }).frame;
  const released = seatFrame({
    type: 'stream-released',
    streamId: 'access',
  }).frame;
  const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
  const received = [];
  f.browser.on('message', (message) => received.push(message.toString()));
  const send = (frame) =>
    f.port.send(frame, undefined, undefined, undefined, []);
  try {
    await send(announcement);
    await entered.promise;
    const publicationCalls = f.publishAccount.mock.calls.length;
    await f.sendUplink({
      type: 'open',
      streamId: 'access',
      endpoint: 'remoteAccess/follow',
      payload: { args: {} },
    });
    await f.sendUplink({
      type: 'open',
      streamId: 'sibling',
      endpoint: 'workspace/follow',
      payload: { args: {} },
    });
    await f.port.finishFollow(unavailableAccessTerminal, f.port.signal);
    await send(released);
    await send(sibling);
    await f.drainWorkerFrames();
    expect(f.publishAccount).toHaveBeenCalledTimes(publicationCalls);
    release.resolve();
    await vi.waitFor(() =>
      expect(received).toEqual([
        announcement,
        unavailableAccessTerminal,
        released,
        sibling,
      ]),
    );
    expect(f.browser.readyState).toBe(WebSocket.OPEN);
  } finally {
    release.resolve();
  }
});

it.each(['snapshot', 'expired pin'])(
  'waits to issue a pinned follow claim until the first seat announcement is delivered (%s)',
  async (outcome) => {
    const f = await openProductionAccountMuxFixture();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, _signal, write) => {
        entered.resolve();
        await release.promise;
        write();
      },
    );
    const now = globalThis.performance.now.bind(globalThis.performance);
    let elapsed = 0;
    const clock = vi
      .spyOn(globalThis.performance, 'now')
      .mockImplementation(() => now() + elapsed);
    if (outcome === 'expired pin')
      f.publishAccount.mockImplementationOnce(
        async (_proof, _token, _signal, write) => {
          elapsed += 800;
          write();
        },
      );
    const announcement = seatFrame({
      type: 'mux-seats',
      limit: accountMuxStreamLimit,
    }).frame;
    const streamId = 'follow';
    const snapshot = { type: 'item', streamId, value: 'session snapshot' };
    const received = [];
    f.browser.on('message', (message) => received.push(JSON.parse(message)));
    const offered = deferred();
    const onOffer = (message) => {
      const frame = JSON.parse(message);
      if (frame.type === 'follow-publication-offer') offered.resolve(frame.id);
    };
    f.workerSocket.on('message', onOffer);
    const pings = vi.spyOn(f.workerSocket, 'ping');
    try {
      await f.port.send(announcement, undefined, undefined, undefined, []);
      await entered.promise;
      await f.sendUplink({
        type: 'open',
        streamId,
        endpoint: 'session/follow',
        payload: { args: {} },
      });
      const sent = f.port.sendPinned(
        [],
        f.port.signal,
        async () => ({
          frame: JSON.stringify(snapshot),
          deadline: now() + 750,
          observedMs: 0,
          validForMs: 750,
        }),
        streamId,
      );
      void sent.catch(() => {});
      const claim = accountPublicationClaimPrefix + (await offered.promise);
      const claimIssued = () =>
        pings.mock.calls.some(([data]) => data === claim);
      expect(claimIssued()).toBe(false);
      expect(received).toEqual([]);
      release.resolve();
      await sent;
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(claimIssued()).toBe(true);
      expect(received[0]).toEqual(JSON.parse(announcement));
      expect(received[1]).toMatchObject(
        outcome === 'snapshot'
          ? snapshot
          : {
              type: 'error',
              streamId,
              error: { details: { stage: 'follow-pin-expired' } },
            },
      );
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
      f.workerSocket.off('message', onOffer);
      pings.mockRestore();
      clock.mockRestore();
    }
  },
);

it.each([
  [
    'ordinary terminal',
    'expired login',
    new DataAccessError('authentication_required'),
    4401,
  ],
  [
    'ordinary terminal',
    'revoked account',
    new DEntryAccountBrowserRevoked(),
    4403,
  ],
  [
    'protected terminal',
    'expired login',
    new DataAccessError('authentication_required'),
    4401,
  ],
  [
    'protected terminal',
    'revoked account',
    new DEntryAccountBrowserRevoked(),
    4403,
  ],
])(
  'closes the carrier when a cancelled access %s confirms %s',
  async (terminal, _why, failure, status) => {
    const f = await openAccountMuxFixture();
    await f.openAccess();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw failure;
    });
    const closed = once(f.browser, 'close');
    try {
      f.send({
        ...(terminal === 'protected terminal' && {
          type: 'follow-publication-terminal',
        }),
        frame: unavailableAccessTerminal,
      });
      await entered.promise;
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      release.resolve();
      expect((await closed)[0]).toBe(status);
    } finally {
      release.resolve();
    }
  },
);

it.each(['ended', 'reopened'])(
  'discards late access batches after source denial while the stream is %s',
  async (state) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    const restoration = accessRestorations();
    const received = [];
    const entered = deferred();
    const release = deferred();
    f.browser.on('message', (message) => received.push(message.toString()));
    f.publishAccount.mockRejectedValueOnce(
      new DEntryAccountPublicationSourceDenied(),
    );
    if (state === 'reopened')
      f.publishAccount.mockImplementationOnce(
        async (_proof, _token, _signal, write) => {
          entered.resolve();
          await release.promise;
          write();
        },
      );
    try {
      const cancelled = f.takeUplink();
      f.send(restoration.envelope, restoration.sources);
      expect(await cancelled).toEqual({ type: 'cancel', streamId: 'access' });
      f.send(restoration.envelope, restoration.sources);
      f.send(accessRevocations().envelope);
      if (state === 'reopened') {
        await entered.promise;
        await f.drainWorkerFrames();
        await f.openAccess();
        f.send({ frame: f.baseline });
      }
      const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
      f.send({ streamId: 'sibling', frames: [sibling] });
      release.resolve();
      await vi.waitFor(() =>
        expect(received).toEqual([
          state === 'reopened'
            ? f.baseline
            : '{"type":"end","streamId":"access"}',
          sibling,
        ]),
      );
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

function seatFrame(value) {
  return {
    frame: JSON.stringify({
      type: 'item',
      streamId: accountMuxSeatStream,
      value,
    }),
  };
}

it.each(['lease busy', 'source withdrawn'])(
  'drops old permission frames and reopens only after a protected release when opening fails (%s)',
  async (failure) => {
    const f = await openAccountMuxFixture();
    const seats = once(f.browser, 'message');
    f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
    await seats;
    await f.openAccess();
    const entered = deferred();
    const release = deferred();
    f.publishAccount.mockImplementationOnce(
      async (_proof, _token, _signal, _write, _sharedAt, budget) => {
        entered.resolve();
        await release.promise;
        if (failure === 'source withdrawn')
          throw new DEntryAccountPublicationSourceDenied();
        budget.start();
        throw new DEntryAccountHostLeaseBusy();
      },
    );
    if (failure === 'lease busy')
      f.publishAccount.mockImplementationOnce(
        async (_proof, _token, _signal, _write, _sharedAt, budget) => {
          budget.start();
          throw new DEntryAccountHostLeaseBusy();
        },
      );
    const restoration = accessRestorations();
    const received = [];
    f.browser.on('message', (message) => received.push(message.toString()));
    try {
      const baseline = { streamId: 'access', frames: [f.baseline] };
      f.send(baseline, restoration.sources.slice(0, 1));
      await entered.promise;
      f.send(restoration.envelope, restoration.sources);
      f.send(accessRevocations().envelope);
      await f.drainWorkerFrames();
      const cancelled = f.takeUplink();
      release.resolve();
      expect(await cancelled).toEqual({ type: 'cancel', streamId: 'access' });
      // The Worker may have put these on the wire before consuming the cancel.
      f.send(restoration.envelope, restoration.sources);
      f.send(accessRevocations().envelope);
      const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
      f.send({ streamId: 'sibling', frames: [sibling] });
      await vi.waitFor(() => expect(received).toEqual([sibling]));
      const reopened = f.takeUplink();
      f.send(seatFrame({ type: 'stream-released', streamId: 'access' }));
      expect(await reopened).toMatchObject({
        type: 'open',
        streamId: 'access',
      });
      f.send(baseline, restoration.sources.slice(0, 1));
      f.send(restoration.envelope, restoration.sources);
      await vi.waitFor(() =>
        expect(received).toEqual([sibling, f.baseline, ...restoration.frames]),
      );
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

it.each(['published', 'awaiting publication', 'not announced at cancellation'])(
  'waits for the old seat release before a browser reopen with the seat announcement %s',
  async (announcement) => {
    const f = await openAccountMuxFixture();
    const entered = deferred();
    const release = deferred();
    const holdAnnouncement = announcement !== 'published';
    const cancelBeforeAnnouncement =
      announcement === 'not announced at cancellation';
    const seats = once(f.browser, 'message');
    if (holdAnnouncement)
      f.publishAccount.mockImplementationOnce(
        async (_proof, _token, _signal, write) => {
          entered.resolve();
          await release.promise;
          write();
        },
      );
    const cancelAccess = async () => {
      await f.openAccess();
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
    };
    try {
      if (cancelBeforeAnnouncement) await cancelAccess();
      f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
      await (holdAnnouncement ? entered.promise : seats);
      if (!cancelBeforeAnnouncement) await cancelAccess();
      f.browser.send(
        JSON.stringify({
          type: 'open',
          streamId: 'access',
          endpoint: 'remoteAccess/follow',
          payload: { args: {} },
        }),
      );
      // Flush the browser uplink before the Worker sends the old baseline.
      await f.sendUplink({
        type: 'open',
        streamId: 'sibling',
        endpoint: 'workspace/follow',
        payload: { args: {} },
      });
      const received = [];
      f.browser.on('message', (message) => {
        if (JSON.parse(message.toString()).streamId !== accountMuxSeatStream)
          received.push(message.toString());
      });
      f.send({ frame: f.baseline });
      f.send(accessRevocations().envelope);
      f.send({ frame: '{"type":"end","streamId":"access"}' });
      const reopened = f.takeUplink();
      f.send(seatFrame({ type: 'stream-released', streamId: 'access' }));
      release.resolve();
      expect(await reopened).toMatchObject({
        type: 'open',
        streamId: 'access',
      });
      f.send({ frame: f.baseline });
      await vi.waitFor(() => expect(received).toEqual([f.baseline]));
      expect(f.browser.readyState).toBe(WebSocket.OPEN);
    } finally {
      release.resolve();
    }
  },
);

it('drops the opening baseline and queued access deltas when their stream is cancelled before the write', async () => {
  const f = await openAccountMuxFixture();
  await f.openAccess();
  const entered = deferred();
  const release = deferred();
  f.publishAccount.mockImplementationOnce(
    async (_proof, _token, _signal, write) => {
      entered.resolve();
      await release.promise;
      write();
    },
  );
  const received = [];
  f.browser.on('message', (message) => received.push(message.toString()));
  try {
    f.send({ frame: f.baseline });
    await entered.promise;
    const restoration = accessRestorations();
    f.send(restoration.envelope, restoration.sources);
    f.send(accessRevocations().envelope);
    await f.drainWorkerFrames();
    await f.sendUplink({ type: 'cancel', streamId: 'access' });
    f.send(restoration.envelope, restoration.sources);
    f.send(accessRevocations().envelope);
    await f.drainWorkerFrames();
    await f.openAccess();
    const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
    f.send({ streamId: 'sibling', frames: [sibling] });
    f.send({ frame: f.baseline });
    release.resolve();
    await vi.waitFor(() => expect(received).toEqual([sibling, f.baseline]));
    expect(f.browser.readyState).toBe(WebSocket.OPEN);
    expect(f.publishAccount).toHaveBeenCalledTimes(3);
  } finally {
    release.resolve();
  }
});

it('drops a cancelled access stream even if its opening frame arrives after the cancel', async () => {
  const f = await openAccountMuxFixture();
  await f.openAccess();
  await f.sendUplink({ type: 'cancel', streamId: 'access' });
  const next = once(f.browser, 'message');
  const restoration = accessRestorations();
  f.send({ frame: f.baseline });
  f.send(restoration.envelope, restoration.sources);
  f.send(accessRevocations().envelope);
  const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
  f.send({ streamId: 'sibling', frames: [sibling] });
  expect((await next)[0].toString()).toBe(sibling);
  expect(f.browser.readyState).toBe(WebSocket.OPEN);
  expect(f.publishAccount).toHaveBeenCalledTimes(1);
});

it('drops a late access restoration when cancellation follows the baseline write but precedes publication completion', async () => {
  const f = await openAccountMuxFixture();
  await f.openAccess();
  const release = deferred();
  f.publishAccount.mockImplementationOnce(
    async (_proof, _token, _signal, write) => {
      write();
      await release.promise;
    },
  );
  try {
    const baseline = once(f.browser, 'message');
    f.send({ frame: f.baseline });
    expect((await baseline)[0].toString()).toBe(f.baseline);
    await f.sendUplink({ type: 'cancel', streamId: 'access' });
    const restoration = accessRestorations();
    f.send(restoration.envelope, restoration.sources);
    await f.drainWorkerFrames();
    const next = once(f.browser, 'message');
    const sibling = '{"type":"item","streamId":"sibling","value":"alive"}';
    f.send({ streamId: 'sibling', frames: [sibling] });
    release.resolve();
    expect((await next)[0].toString()).toBe(sibling);
    expect(f.browser.readyState).toBe(WebSocket.OPEN);
    expect(f.publishAccount).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
  }
});

it.each([
  'unknown',
  'before baseline',
  'revocation before baseline',
  'ordinary batch before baseline',
  'single delta before baseline',
  'terminal with delta before baseline',
  'wrong opening stream ID',
  'cancelled before baseline',
  'mixed',
])(
  'rejects a %s access batch before publishing any grant delta',
  async (scenario) => {
    const f = await openAccountMuxFixture();
    if (scenario === 'mixed') await f.openAccessWithBaseline();
    else if (scenario !== 'unknown') await f.openAccess();
    if (scenario === 'cancelled before baseline')
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
    const restoration =
      scenario === 'revocation before baseline'
        ? accessRevocations()
        : accessRestorations();
    if (scenario === 'mixed')
      restoration.frames[69] = JSON.stringify({
        type: 'item',
        streamId: 'access',
        value: {
          type: 'remove',
          resource: { kind: 'session', id: 'root-69' },
        },
      });
    const received = [];
    f.browser.on('message', (body) => received.push(body.toString()));
    const closed = once(f.browser, 'close');
    if (scenario === 'single delta before baseline') {
      f.send({ frame: restoration.frames[0] }, restoration.sources.slice(0, 1));
    } else if (scenario === 'ordinary batch before baseline') {
      f.send(
        { streamId: 'access', frames: restoration.frames.slice(0, 2) },
        restoration.sources.slice(0, 2),
      );
    } else if (scenario === 'terminal with delta before baseline') {
      f.send(
        {
          streamId: 'access',
          frames: [unavailableAccessTerminal, restoration.frames[0]],
        },
        restoration.sources.slice(0, 1),
      );
    } else if (scenario === 'wrong opening stream ID') {
      f.send(
        { streamId: 'other', frames: [f.baseline] },
        restoration.sources.slice(0, 1),
      );
    } else {
      f.send(restoration.envelope, restoration.sources);
    }
    expect((await closed)[0]).toBe(1011);
    expect(received).toEqual([]);
    expect(f.publishAccount).toHaveBeenCalledTimes(
      scenario === 'mixed' ? 1 : 0,
    );
  },
);

it.each([1, 2, 64, 65])(
  'publishes %i matching session grants and revocations using the flat carrier',
  async (count) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    const restoration = accessRestorations();
    const revocation = accessRevocations();
    const received = [];
    f.browser.on('message', (message) => received.push(message.toString()));
    const upserts = restoration.frames.slice(0, count);
    const removals = revocation.frames.slice(0, count);
    f.send(
      { streamId: 'access', frames: upserts },
      restoration.sources.slice(0, count),
    );
    f.send({ streamId: 'access', frames: removals });
    await vi.waitFor(() => expect(received).toEqual([...upserts, ...removals]));
    expect(f.publishAccount).toHaveBeenCalledTimes(3);
  },
);

it.each([1, 2, 64, 65])(
  'rejects %i session grants with a mismatched proof before or after cancellation',
  async (count) => {
    for (const cancelled of [false, true]) {
      const f = await openAccountMuxFixture();
      await f.openAccessWithBaseline();
      if (cancelled) await f.sendUplink({ type: 'cancel', streamId: 'access' });
      const { frames, sources } = accessRestorations();
      const batch = { streamId: 'access', frames: frames.slice(0, count) };
      const proof = sources.slice(0, count);
      proof[count - 1] = {
        ...proof[count - 1],
        nativeSessionId: 'unrelated-root',
      };
      const received = vi.fn();
      f.browser.on('message', received);
      const closed = once(f.browser, 'close');
      f.send(batch, proof);
      expect((await closed)[0]).toBe(1011);
      expect(received).not.toHaveBeenCalled();
      expect(f.publishAccount).toHaveBeenCalledOnce();
    }
  },
);

it.each([
  'unsourced baseline',
  'unsourced upsert',
  'malformed grant',
  'sourced revocation',
  'sourced terminal',
])(
  'rejects an %s even when its access generation is retired',
  async (scenario) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    await f.sendUplink({ type: 'cancel', streamId: 'access' });
    const restoration = accessRestorations();
    const source = restoration.sources[0];
    const grantFrame = JSON.parse(restoration.frames[0]);
    const samples = {
      'unsourced baseline': [
        JSON.stringify({
          ...JSON.parse(f.baseline),
          value: {
            type: 'baseline',
            owner: false,
            grants: [grantFrame.value.grant],
          },
        }),
      ],
      'unsourced upsert': [restoration.frames[0]],
      'malformed grant': [
        JSON.stringify({
          ...grantFrame,
          value: {
            type: 'upsert',
            grant: {
              ...grantFrame.value.grant,
              actions: ['schedule/list', null],
            },
          },
        }),
        [source],
      ],
      'sourced revocation': [accessRevocations().frames[0], [source]],
      'sourced terminal': [unavailableAccessTerminal, [source]],
    };
    const [frame, sources] = samples[scenario];
    const received = vi.fn();
    f.browser.on('message', received);
    const closed = once(f.browser, 'close');
    f.send({ frame }, sources);
    expect((await closed)[0]).toBe(1011);
    expect(received).not.toHaveBeenCalled();
    expect(f.publishAccount).toHaveBeenCalledOnce();
  },
);

it.each(['active access', 'batched receipt'])(
  'rejects a release for %s before browser handoff',
  async (kind) => {
    const f = await openAccountMuxFixture();
    const seats = once(f.browser, 'message');
    f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
    await seats;
    await f.openAccessWithBaseline();
    const receipt = seatFrame({ type: 'stream-released', streamId: 'access' });
    const message = once(f.browser, 'message').then(([raw]) => raw.toString());
    const closed = once(f.browser, 'close').then(([code]) => code);
    if (kind === 'batched receipt') {
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
      f.send({ streamId: accountMuxSeatStream, frames: [receipt.frame] });
    } else f.send(receipt);
    expect(await Promise.race([closed, message])).toBe(1011);
  },
);

it('rejects incompatible proof on a retired protected access terminal', async () => {
  const f = await openAccountMuxFixture();
  await f.openAccessWithBaseline();
  await f.sendUplink({ type: 'cancel', streamId: 'access' });
  const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
  const sibling = once(f.browser, 'message').then(([raw]) => raw.toString());
  const closed = once(f.browser, 'close').then(([code]) => code);
  f.send({
    type: 'follow-publication-terminal',
    frame: unavailableAccessTerminal,
    proof: { ...f.makeProof(), renewedAccountId: randomUUID() },
  });
  f.send({ frame: f.baseline });
  f.send({ streamId: 'sibling', frames: [alive] });
  expect(await Promise.race([closed, sibling])).toBe(1011);
  expect(f.publishAccount).toHaveBeenCalledOnce();
});

it('reuses a released access stream ID for terminal attach', async () => {
  const f = await openAccountMuxFixture();
  const seats = once(f.browser, 'message');
  f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
  await seats;
  await f.openAccessWithBaseline();
  await f.sendUplink({ type: 'cancel', streamId: 'access' });
  const receipt = once(f.browser, 'message');
  const release = seatFrame({ type: 'stream-released', streamId: 'access' });
  f.send(release);
  expect((await receipt)[0].toString()).toBe(release.frame);
  await f.sendUplink({
    type: 'open',
    streamId: 'access',
    endpoint: 'terminal/attach',
    payload: { args: {} },
  });
  const terminalFrame =
    '{"type":"item","streamId":"access","value":"attached"}';
  const data = once(f.browser, 'message');
  f.send({ streamId: 'access', frames: [terminalFrame] });
  expect((await data)[0].toString()).toBe(terminalFrame);
  expect(f.browser.readyState).toBe(WebSocket.OPEN);
});

it.each([
  'grant after handoff',
  'ordinary terminal after handoff',
  'protected terminal after handoff',
  'queued grant',
  'queued protected terminal',
])(
  'rejects access output after a released access seat (%s)',
  async (scenario) => {
    const f = await openAccountMuxFixture();
    const seats = once(f.browser, 'message');
    f.send(seatFrame({ type: 'mux-seats', limit: accountMuxStreamLimit }));
    await seats;
    await f.openAccessWithBaseline();
    await f.sendUplink({ type: 'cancel', streamId: 'access' });

    const entered = deferred();
    const release = deferred();
    const receipt = seatFrame({ type: 'stream-released', streamId: 'access' });
    const handoff = once(f.browser, 'message');
    const queued = scenario.startsWith('queued');
    if (queued)
      f.publishAccount.mockImplementationOnce(
        async (_proof, _token, signal, write) => {
          entered.resolve();
          await release.promise;
          signal.throwIfAborted();
          write();
        },
      );
    const alive = '{"type":"item","streamId":"sibling","value":"alive"}';
    const received = [];
    const sibling = deferred();
    f.browser.on('message', (raw) => {
      const frame = raw.toString();
      received.push(frame);
      if (frame === alive || frame === unavailableAccessTerminal)
        sibling.resolve(frame);
    });
    const closed = once(f.browser, 'close').then(([code]) => code);
    try {
      f.send(receipt);
      if (queued) await entered.promise;
      else expect((await handoff)[0].toString()).toBe(receipt.frame);
      if (scenario.includes('terminal')) {
        f.send({
          ...(scenario.includes('protected') && {
            type: 'follow-publication-terminal',
          }),
          frame: unavailableAccessTerminal,
        });
      } else {
        f.send(accessRevocations().envelope);
        f.send({ streamId: 'sibling', frames: [alive] });
      }
      await f.drainWorkerFrames();
      release.resolve();

      expect(await Promise.race([closed, sibling.promise])).toBe(1011);
      expect(received).toEqual([receipt.frame]);
      expect(f.publishAccount).toHaveBeenCalledTimes(3);
    } finally {
      release.resolve();
    }
  },
);

it.each(['session grant', 'workspace grant', 'retired terminal'])(
  'rejects a %s following an opaque frame in an unbound batch',
  async (kind) => {
    const f = await openAccountMuxFixture();
    const restoration = accessRestorations();
    const grant = JSON.parse(restoration.frames[0]);
    const workspaceGrant = {
      ...grant,
      value: {
        type: 'upsert',
        grant: {
          ...grant.value.grant,
          resource: { kind: 'workspace', id: 'workspace-root' },
        },
      },
    };
    if (kind === 'retired terminal') {
      await f.openAccessWithBaseline();
      await f.sendUplink({ type: 'cancel', streamId: 'access' });
    }
    const members = {
      'session grant': restoration.frames[0],
      'workspace grant': JSON.stringify(workspaceGrant),
      'retired terminal': unavailableAccessTerminal,
    };
    const received = vi.fn();
    f.browser.on('message', received);
    const closed = once(f.browser, 'close');
    f.send(
      { frames: ['opaque', members[kind]] },
      kind === 'session grant' ? restoration.sources.slice(0, 1) : [],
    );
    expect((await closed)[0]).toBe(1011);
    expect(received).not.toHaveBeenCalled();
    expect(f.publishAccount).toHaveBeenCalledTimes(
      Number(kind === 'retired terminal'),
    );
  },
);

it.each([
  ['missing proof', () => ({ proof: undefined })],
  ['malformed proof', () => ({ proof: { sources: [] } })],
  ['another connection', () => ({ peer: randomUUID() })],
  [
    'another account',
    (proof) => ({
      proof: { ...proof, owner: { ...proof.owner, accountId: randomUUID() } },
    }),
  ],
  [
    'another organization',
    (proof) => ({ proof: { ...proof, organizationId: randomUUID() } }),
  ],
  [
    'another workspace',
    (proof) => ({ proof: { ...proof, workspaceId: randomUUID() } }),
  ],
  [
    'another person',
    (proof) => ({ proof: { ...proof, personId: randomUUID() } }),
  ],
  [
    'another login',
    (proof) => ({ proof: { ...proof, loginSessionId: randomUUID() } }),
  ],
  [
    'another Host generation',
    (proof) => ({
      proof: { ...proof, owner: { ...proof.owner, generation: randomUUID() } },
    }),
  ],
  [
    'another stream within a batch',
    (_proof, frames) => ({
      frames: [
        ...frames.slice(0, -1),
        frames.at(-1).replace('"access"', '"other"'),
      ],
    }),
  ],
  [
    'restoration without its last source',
    (proof) => ({
      proof: { ...proof, sources: proof.sources.slice(0, -1) },
    }),
  ],
  [
    'malformed terminal',
    () => ({
      frames: undefined,
      streamId: undefined,
      frame: '{"type":"error","streamId":"access"}',
    }),
  ],
  [
    'protected terminal with sources',
    (proof) => ({
      proof,
      frames: undefined,
      streamId: undefined,
      type: 'follow-publication-terminal',
      frame: unavailableAccessTerminal,
    }),
  ],
])(
  'closes the carrier on %s even for a cancelled access generation',
  async (_why, invalid) => {
    const f = await openAccountMuxFixture();
    await f.openAccessWithBaseline();
    await f.sendUplink({ type: 'cancel', streamId: 'access' });
    const restoration = accessRestorations();
    const proof = f.makeProof(restoration.sources);
    const received = vi.fn();
    f.browser.on('message', received);
    const closed = once(f.browser, 'close');
    f.send({
      ...restoration.envelope,
      proof,
      ...invalid(proof, restoration.frames),
    });
    expect((await closed)[0]).toBe(1011);
    expect(received).not.toHaveBeenCalled();
    expect(f.publishAccount).toHaveBeenCalledOnce();
  },
);

it('isolates legacy single frames and batched mux frames without closing the shared socket and rejects control-prefixed frames', async () => {
  const f = await fixture();
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const peer of worker.clients) peer.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockImplementationOnce(
    async () => new Response(null, { status: 204 }),
  );
  const query = new URLSearchParams({
    accountId: '9cb1d03d-297f-4d77-86fc-a02649d9156c',
    organizationId: f.worker.identity.organizationId,
    workspaceId: f.worker.identity.workspaceId,
  });
  const joined = once(worker, 'connection');
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') + '/api/v1/d-entry/account-mux?' + query,
    {
      headers: {
        cookie: 'allrice_session=original_browser_session_token',
        origin: f.origin,
      },
    },
  );
  cleanups.push(() => browser.terminate());
  const opened = once(browser, 'open');
  const [peer, request] = await joined;
  await opened;

  const rootSource = {
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: randomUUID(),
    a2WriteOpen: true,
  };
  const makeProof = (sources) => ({
    personId: f.worker.identity.personId,
    organizationId: query.get('organizationId'),
    workspaceId: query.get('workspaceId'),
    loginSessionId: randomUUID(),
    owner: {
      accountId: query.get('accountId'),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
      jobId: 'fixture-account-job',
    },
    sources,
  });

  const received = [];
  browser.on('message', (body) => received.push(body.toString()));
  const workerReceived = [];
  peer.on('message', (body) => workerReceived.push(body.toString()));

  // Single-stream source denial sends a single stream error with empty sources,
  // sends upstream cancel to Worker, suppresses trailing batched AND single-frame
  // error/end envelopes for that stream, and keeps the shared account mux open.
  f.publishAccount.mockRejectedValueOnce(
    new DEntryAccountPublicationSourceDenied(),
  );
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([rootSource]),
      frame: '{"type":"item","streamId":"term-revoked","value":"SECRET"}',
    }),
  );
  // Trailing batched item AND trailing Worker single-frame error/end are dropped.
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([rootSource]),
      streamId: 'term-revoked',
      frames: ['{"type":"item","streamId":"term-revoked","value":"SECRET-2"}'],
    }),
  );
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      frame:
        '{"type":"error","streamId":"term-revoked","error":{"code":"gateway/forbidden","message":"DUPLICATE","details":{}}}',
    }),
  );
  // Sibling stream continues cleanly over the same open socket.
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      streamId: 'term-survivor',
      frames: ['{"type":"item","streamId":"term-survivor","value":"ALIVE"}'],
    }),
  );
  await vi.waitFor(() => {
    expect(received).toHaveLength(2);
    expect(workerReceived).toContain(
      '{"type":"cancel","streamId":"term-revoked"}',
    );
  });
  expect(JSON.parse(received[0])).toMatchObject({
    type: 'error',
    streamId: 'term-revoked',
    error: { code: 'gateway/forbidden' },
  });
  expect(received[1]).toBe(
    '{"type":"item","streamId":"term-survivor","value":"ALIVE"}',
  );
  expect(received.join('')).not.toContain('SECRET');
  expect(received.join('')).not.toContain('DUPLICATE');
  expect(browser.readyState).toBe(WebSocket.OPEN);

  // Reusing a previously denied streamId via a fresh browser open clears
  // deniedStreams so the new stream is not permanently blackholed.
  browser.send(
    JSON.stringify({
      type: 'open',
      streamId: 'term-revoked',
      endpoint: 'terminal/attach',
      payload: { args: {} },
    }),
  );
  await vi.waitFor(() =>
    expect(workerReceived).toContain(
      '{"type":"open","streamId":"term-revoked","endpoint":"terminal/attach","payload":{"args":{}}}',
    ),
  );
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      streamId: 'term-revoked',
      frames: ['{"type":"item","streamId":"term-revoked","value":"REOPENED"}'],
    }),
  );
  await vi.waitFor(() => expect(received).toHaveLength(3));
  expect(received[2]).toBe(
    '{"type":"item","streamId":"term-revoked","value":"REOPENED"}',
  );

  // FIFO eviction when >256 streams are denied preserves recently denied entries
  // instead of wiping the entire set.
  const basePublish = f.publishAccount.getMockImplementation();
  f.publishAccount.mockImplementation(async (proof, token, signal, write) => {
    if (proof.sources.length) throw new DEntryAccountPublicationSourceDenied();
    return basePublish(proof, token, signal, write);
  });
  for (let i = 0; i < 260; i++) {
    peer.send(
      JSON.stringify({
        peer: request.headers[accountPublicationPeerHeader],
        proof: makeProof([rootSource]),
        streamId: `fifo-${i}`,
        frames: [`{"type":"item","streamId":"fifo-${i}","value":"DROP"}`],
      }),
    );
  }
  await vi.waitFor(() => expect(received).toHaveLength(3 + 260));
  f.publishAccount.mockImplementation(basePublish);
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      streamId: 'fifo-259',
      frames: ['{"type":"item","streamId":"fifo-259","value":"STILL_DENIED"}'],
    }),
  );
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      streamId: 'term-survivor',
      frames: [
        '{"type":"item","streamId":"term-survivor","value":"AFTER_FIFO"}',
      ],
    }),
  );
  await vi.waitFor(() => expect(received).toHaveLength(3 + 260 + 1));
  expect(received.at(-1)).toBe(
    '{"type":"item","streamId":"term-survivor","value":"AFTER_FIFO"}',
  );
  expect(received.join('')).not.toContain('STILL_DENIED');

  // Control-prefixed frames inside batched frames are rejected with zero delivery.
  const callsBeforeInvalid = f.publishAccount.mock.calls.length;
  const closed = once(browser, 'close');
  peer.send(
    JSON.stringify({
      peer: request.headers[accountPublicationPeerHeader],
      proof: makeProof([]),
      frames: ['allrice-account-v1 {"type":"revoked"}'],
    }),
  );
  expect((await closed)[0]).toBe(1011);
  expect(f.publishAccount).toHaveBeenCalledTimes(callsBeforeInvalid);
  expect(received).toHaveLength(3 + 260 + 1);
});

it('invalidates navigation guard locally before sending release ping and blocks post-release writes with zero extra bytes', async () => {
  let upstream;
  const f = await fixture((url, options) => {
    upstream = new WebSocket(url, options);
    return upstream;
  });
  const worker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(worker, 'listening');
  cleanups.push(async () => {
    for (const peer of worker.clients) peer.terminate();
    await new Promise((resolve) => worker.close(resolve));
  });
  vi.stubEnv(
    'ALLRICE_WORKER_INTERNAL_URL',
    'http://127.0.0.1:' + worker.address().port,
  );
  f.probe.mockImplementationOnce(
    async () => new Response(null, { status: 204 }),
  );
  const accountId = '9cb1d03d-297f-4d77-86fc-a02649d9156c';
  const query = new URLSearchParams({
    accountId,
    organizationId: f.worker.identity.organizationId,
    workspaceId: f.worker.identity.workspaceId,
    brandMedia: '1',
  });
  const token = 'original_browser_session_token';
  const joined = once(worker, 'connection');
  const browser = new WebSocket(
    f.origin.replace('http:', 'ws:') + '/api/v1/d-entry/account-mux?' + query,
    {
      headers: {
        cookie: 'allrice_session=' + token,
        origin: f.origin,
      },
    },
  );
  cleanups.push(() => browser.terminate());
  const opened = once(browser, 'open');
  const [peer, request] = await joined;
  await opened;
  const publicationPeer = request.headers[accountPublicationPeerHeader];
  expect(publicationPeer).toBeTypeOf('string');

  const connectionId = randomUUID();
  const claims = [];
  const releases = [];
  let holdReceipt = false;
  peer.on('ping', (payload) => {
    const text = payload.toString();
    if (text.startsWith(accountNavigationClaimPrefix)) {
      const [claimId, connId, seq] = text
        .slice(accountNavigationClaimPrefix.length)
        .split(' ');
      claims.push({ claimId, connId, seq });
      if (!holdReceipt)
        peer.pong(accountNavigationReceiptPrefix + claimId + ' 750');
    } else if (text.startsWith(accountNavigationReleasePrefix)) {
      releases.push(text.slice(accountNavigationReleasePrefix.length));
    }
  });

  const navScope = (sequence) => ({
    organizationId: f.worker.identity.organizationId,
    personId: f.worker.identity.personId,
    workspaceId: f.worker.identity.workspaceId,
    loginSessionId: randomUUID(),
    sources: [],
    navigation: {
      accountId,
      peer: publicationPeer,
      connectionId,
      sequence,
    },
  });
  const selectedEmployee = randomUUID();
  const otherEmployee = randomUUID();

  // 1. Direct guard lifecycle: assert passes before release, local guard is ALREADY
  //    invalidated BEFORE worker.ping(release) is invoked, throws immediately after
  //    release, and repeated release() is idempotent (only one release ping sent).
  const guard = await claimDEntryBrowserNavigation(
    navScope(1),
    token,
    new globalThis.AbortController().signal,
  );
  expect(() => guard.assert()).not.toThrow();
  let retiredBeforePing = false;
  const originalPing = upstream.ping.bind(upstream);
  const pingSpy = vi
    .spyOn(upstream, 'ping')
    .mockImplementation((data, mask, cb) => {
      if (
        typeof data === 'string' &&
        data.startsWith(accountNavigationReleasePrefix)
      ) {
        try {
          guard.assert();
        } catch (error) {
          retiredBeforePing = error?.message === 'D_ENTRY_NAVIGATION_RETIRED';
        }
      }
      return originalPing(data, mask, cb);
    });
  try {
    guard.release();
  } finally {
    pingSpy.mockRestore();
  }
  expect(retiredBeforePing).toBe(true);
  expect(() => guard.assert()).toThrow('D_ENTRY_NAVIGATION_RETIRED');
  guard.release();
  await vi.waitFor(() => expect(releases).toEqual([claims[0].claimId]));

  // 2. Aborting while awaiting claim receipt still releases any claim Worker may have granted.
  holdReceipt = true;
  const aborting = new globalThis.AbortController();
  const pendingClaim = claimDEntryBrowserNavigation(
    navScope(2),
    token,
    aborting.signal,
  );
  await vi.waitFor(() => expect(claims).toHaveLength(2));
  aborting.abort(Error('caller cancelled'));
  await expect(pendingClaim).rejects.toThrow('caller cancelled');
  await vi.waitFor(() =>
    expect(releases).toEqual([claims[0].claimId, claims[1].claimId]),
  );
  holdReceipt = false;

  // 3. HTTP handleDEntryBrowserHttp: reusing the same claim after writeNative returns
  //    (while response is still open!) throws D_ENTRY_NAVIGATION_RETIRED and writes 0 extra bytes.
  let secondAttemptError;
  let httpNativeWriteCount = 0;
  let publishMode = 'reuse-after-release';
  const finishOpenChunk = deferred();
  f.server.on('request', (req, res) => {
    const originalWrite = res.write.bind(res);
    res.write = (...args) => {
      httpNativeWriteCount++;
      return originalWrite(...args);
    };
    void handleDEntryBrowserHttp(
      req,
      res,
      async () => {
        bindDEntryAccountHttpPublication({
          ...navScope(
            publishMode === 'reuse-after-release'
              ? 3
              : publishMode === 'deny-before-write'
                ? 4
                : 5,
          ),
          selectionTarget: {
            employeeInstanceId: selectedEmployee,
            threadId: accountId,
          },
          sources: [selectedEmployee, otherEmployee].map(
            (employeeInstanceId) => ({ employeeInstanceId }),
          ),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"chunk":1}');
        if (publishMode === 'reuse-after-release') {
          await finishOpenChunk.promise;
        }
        res.end();
      },
      async (_proof, _token, signal, enqueue) => {
        signal.throwIfAborted();
        if (publishMode === 'deny-before-write')
          throw new DEntryAccountPublicationSourceDenied(
            'authorization_denied',
            { employeeInstanceId: otherEmployee },
          );
        if (publishMode === 'deny-target')
          throw new DEntryAccountPublicationSourceDenied(
            'authorization_denied',
            { employeeInstanceId: selectedEmployee },
          );
        enqueue();
        if (secondAttemptError === undefined) {
          try {
            enqueue();
          } catch (error) {
            secondAttemptError = error;
          }
          finishOpenChunk.resolve();
        }
      },
    );
  });

  const reusedReply = await globalThis.fetch(
    f.origin + '/api/v1/d-entry/account/select',
    {
      method: 'POST',
      headers: { cookie: 'allrice_session=' + token },
    },
  );
  expect(reusedReply.status).toBe(200);
  expect(await reusedReply.text()).toBe('{"chunk":1}');
  expect(httpNativeWriteCount).toBe(1);
  expect(secondAttemptError).toBeInstanceOf(Error);
  expect(secondAttemptError.message).toBe('D_ENTRY_NAVIGATION_RETIRED');
  await vi.waitFor(() => expect(releases).toContain(claims[2].claimId));

  // 4. Failed publication still releases the claimed lease via finally and delivers 0 body bytes.
  publishMode = 'deny-before-write';
  httpNativeWriteCount = 0;
  const deniedReply = await globalThis.fetch(
    f.origin + '/api/v1/d-entry/account/select',
    {
      method: 'POST',
      headers: { cookie: 'allrice_session=' + token },
    },
  );
  expect(deniedReply.status).toBe(503);
  expect(deniedReply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
  expect(deniedReply.headers.has('x-allrice-account-selection-denied')).toBe(
    false,
  );
  expect(await deniedReply.text()).toBe('');
  expect(httpNativeWriteCount).toBe(0);
  await vi.waitFor(() => expect(releases).toContain(claims[3].claimId));

  publishMode = 'deny-target';
  const targetReply = await globalThis.fetch(
    f.origin + '/api/v1/d-entry/account/select',
    {
      method: 'POST',
      headers: { cookie: 'allrice_session=' + token },
    },
  );
  expect(targetReply.status).toBe(403);
  expect(targetReply.headers.has('x-allrice-entry-draft-scope')).toBe(false);
  expect(await targetReply.text()).toBe('');
  expect(httpNativeWriteCount).toBe(0);
  await vi.waitFor(() => expect(releases).toContain(claims[4].claimId));
});
