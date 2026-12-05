import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { expect, it } from 'vitest';
import {
  closeServer,
  deferred,
  FixtureStore,
  listen,
  modelBinding,
} from '../../../../../packages/model-gateway/src/gateway.fixture.js';
import {
  createMeteredTransport,
  installScopedFetch,
  withGatewayAuthTransaction,
} from '../../../../../packages/model-gateway/src/transport.js';
import { createCodexUpstreamTransport } from './codex-transport.js';

it('closes model sockets independently while the OAuth response and durable writer finish', async () => {
  const modelClosed = deferred();
  const authClosed = deferred();
  const authArrived = deferred<Socket>();
  const releaseAuthResponse = deferred();
  const readyToSave = deferred();
  const releaseSave = deferred();
  let modelSocket: Socket | undefined;
  const server = createServer((request, response) => {
    request.resume();
    request.once('end', () => {
      if (request.url === '/model') {
        modelSocket = request.socket;
        modelSocket.once('close', () => modelClosed.resolve());
        response.end('completed');
        return;
      }
      request.socket.once('close', () => authClosed.resolve());
      authArrived.resolve(request.socket);
      void releaseAuthResponse.promise.then(() => response.end('rotated'));
    });
  });
  const origin = await listen(server);
  const ownerId = 'codex-socket-retirement';
  const oauthEndpoint = origin + '/oauth';
  const owner = createCodexUpstreamTransport(ownerId, oauthEndpoint);
  const epoch = owner.openEpoch();
  function post(url: string) {
    const proof = epoch.bind({ assertCurrent() {} });
    return owner.fetchOwned(
      fetch,
      new Request(url, { method: 'POST', body: '{}' }),
      { signal: AbortSignal.timeout(3_000) },
      proof,
    );
  }
  let refresh: Promise<void> | undefined;
  try {
    await expect((await post(origin + '/model')).text()).resolves.toBe(
      'completed',
    );
    refresh = epoch.authenticate(async () => {
      await expect((await post(oauthEndpoint)).text()).resolves.toBe('rotated');
      readyToSave.resolve();
      await releaseSave.promise;
    });
    void refresh.catch(() => {});
    const authSocket = await authArrived.promise;
    expect(modelSocket).toBeDefined();
    expect(authSocket).not.toBe(modelSocket);
    const stopping = owner.close();
    void stopping.catch(() => {});
    await modelClosed.promise;
    expect(await owner.confirmClosed()).toBe(true);
    expect(authSocket.destroyed).toBe(false);
    let proofReady = false;
    const proof = owner
      .stoppedEvidence(ownerId, AbortSignal.timeout(3_000))
      .then((evidence) => {
        proofReady = true;
        return evidence;
      });
    void proof.catch(() => {});
    releaseAuthResponse.resolve();
    await readyToSave.promise;
    expect(authSocket.destroyed).toBe(false);
    expect(proofReady).toBe(false);
    releaseSave.resolve();
    await refresh;
    await stopping;
    await authClosed.promise;
    const evidence = await proof;
    expect(evidence).toContain('undici-owner-stopped:' + ownerId + ':auth:');
    expect(evidence.split('|')).toHaveLength(2);
  } finally {
    releaseAuthResponse.resolve();
    releaseSave.resolve();
    try {
      await Promise.all([owner.close(), refresh]);
    } finally {
      await closeServer(server);
    }
  }
}, 10_000);

it('refuses an OAuth attempt bound to the retired credential writer before any dispatch', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.end('rotated');
  });
  const endpoint = (await listen(server)) + '/oauth';
  const owner = createCodexUpstreamTransport('codex-writer-epoch', endpoint);
  const previous = owner.openEpoch();
  let selected = previous;
  const store = new FixtureStore();
  const starting = deferred();
  const continueStart = deferred();
  store.beforeStart = async () => {
    starting.resolve();
    await continueStart.promise;
  };
  const restoreFetch = installScopedFetch();
  const meter = createMeteredTransport({
    binding: modelBinding(),
    callId: 'fixture-refresh',
    ownerId: 'codex-writer-epoch',
    store,
    signal: AbortSignal.timeout(3_000),
    async activate() {},
    async assertCurrent() {},
    provider: {
      classify: () => ({ kind: 'auth-refresh', protocol: 'opaque' }),
      async *stream() {},
      async assertDispatchCurrent() {
        return selected.bind({ assertCurrent() {} });
      },
      fetchOwned: owner.fetchOwned,
      requireTransportProof: true,
    },
  });
  try {
    const pending = previous.authenticate(() =>
      meter.run(() =>
        withGatewayAuthTransaction(() =>
          fetch(endpoint, {
            method: 'POST',
            body: '{}',
            signal: AbortSignal.timeout(3_000),
          }),
        ),
      ),
    );
    void pending.catch(() => {});
    await Promise.race([starting.promise, pending]);
    const retiring = previous.close();
    void retiring.catch(() => {});
    selected = owner.openEpoch();
    continueStart.resolve();
    await expect(pending).rejects.toMatchObject({
      code: 'AUTH_TRANSACTION_REQUIRED',
    });
    await retiring;
    expect(requests).toBe(0);
    expect([...store.rows.values()]).toMatchObject([
      {
        kind: 'auth-refresh',
        dispatchObserved: false,
        outcome: 'failed',
        httpStatus: null,
      },
    ]);
  } finally {
    continueStart.resolve();
    try {
      await owner.close();
      await meter.drain();
    } finally {
      restoreFetch();
      await closeServer(server);
    }
  }
});
