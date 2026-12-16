import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import type * as Net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { Client } from 'undici';
import { expect, it, vi } from 'vitest';
import {
  closeServer,
  deferred,
  FixtureStore,
  listen,
  modelBinding,
} from './gateway.fixture.ts';
import { createOwnedModelTransport } from './owned-transport.ts';
import { ModelGatewayError } from './contract.ts';
import { observeNativeClose } from './native-close.ts';
import {
  createMeteredTransport,
  installScopedFetch,
  runWithOwnedNativeFetch,
} from './transport.ts';

const fixture = vi.hoisted(() => ({
  lookup: undefined as Net.LookupFunction | undefined,
  onConnect: undefined as ((socket: Net.Socket) => void) | undefined,
}));
vi.mock('node:net', async (importOriginal) => {
  const real = await importOriginal<typeof Net>();
  return {
    ...real,
    connect(options: Net.TcpNetConnectOpts) {
      const socket = real.connect(
        fixture.lookup
          ? { ...options, autoSelectFamily: true, lookup: fixture.lookup }
          : options,
      );
      fixture.onConnect?.(socket);
      return socket;
    },
  };
});

async function localCertificate(dir: string, hostname: string) {
  const keyPath = join(dir, 'fixture-key.pem');
  const certPath = join(dir, 'fixture-cert.pem');
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-subj',
    `/CN=${hostname}`,
    '-addext',
    `subjectAltName=DNS:${hostname}`,
    '-days',
    '1',
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ]);
  const [key, cert] = await Promise.all([
    readFile(keyPath, 'utf8'),
    readFile(certPath, 'utf8'),
  ]);
  return { key, cert };
}

it('writes the request only after its guard admits it and releases the guard before the response', async () => {
  const admitted = deferred();
  const release = deferred();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(Buffer.concat(chunks).toString());
      await release.promise;
      response.end('ok');
    })().catch(() => response.destroy());
  });
  const endpoint = new URL(await listen(server));
  const signal = AbortSignal.timeout(4_000);
  const refusal = Error('Grant revoked');
  const post = () =>
    fetch(endpoint, {
      method: 'POST',
      body: 'search-query',
      headers: { 'content-length': String(Buffer.byteLength('search-query')) },
    });
  try {
    const denied = await runWithOwnedNativeFetch(
      endpoint,
      32,
      signal,
      post,
      async () => {
        throw refusal;
      },
    );
    expect(denied).toEqual({ ok: false, error: refusal });
    expect(requests).toEqual([]);
    const sending = runWithOwnedNativeFetch(
      endpoint,
      32,
      signal,
      post,
      async (active, write) => {
        await write(active);
        admitted.resolve();
      },
    );
    await admitted.promise;
    expect(await Promise.race([sending, setTimeout(25, 'waiting')])).toBe(
      'waiting',
    );
    release.resolve();
    const result = await sending;
    expect(result.ok).toBe(true);
    expect(requests).toEqual(['search-query']);
    if (result.ok) expect(await result.value.text()).toBe('ok');
  } finally {
    release.resolve();
    await closeServer(server);
  }
});

it('cancels and joins the actual socket while TLS has not negotiated', async () => {
  const clientHello = deferred();
  const peerClosed = deferred();
  let destroyPeer: (() => void) | undefined;
  const server = createTcpServer((socket) => {
    destroyPeer = () => socket.destroy();
    socket.on('error', () => {});
    socket.once('data', () => clientHello.resolve());
    socket.once('close', () => peerClosed.resolve());
  });
  const stop = new AbortController();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw Error('fixture_listener_missing');
  const endpoint = new URL(`https://127.0.0.1:${address.port}`);
  let clientClosed = false;
  fixture.onConnect = (socket) => {
    socket.once('close', () => {
      clientClosed = true;
    });
  };
  try {
    const operation = runWithOwnedNativeFetch(endpoint, 32, stop.signal, () =>
      fetch(endpoint, { method: 'POST', body: '{}' }),
    );
    await clientHello.promise;
    stop.abort();
    expect(await operation).toMatchObject({ ok: false });
    expect(clientClosed).toBe(true);
    // A ClientHello-only peer will never finish its handshake. An early
    // dispatcher receipt alone leaves this socket open until connect timeout.
    const promptlyClosed = await Promise.race([
      peerClosed.promise.then(() => true),
      setTimeout(1000, false, { ref: false }),
    ]);
    expect(promptlyClosed).toBe(true);
  } finally {
    fixture.onConnect = undefined;
    stop.abort();
    destroyPeer?.();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each(['handshake refusal', 'transport close'] as const)(
  'joins the owned TCP socket before reporting a failed TLS handshake (%s)',
  async (failure) => {
    const clientHello = deferred();
    const server = createTcpServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        clientHello.resolve();
        if (failure === 'handshake refusal')
          socket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('fixture_listener_missing');
    const endpoint = new URL(`https://127.0.0.1:${address.port}`);
    const owner = createOwnedModelTransport('tls-rejection-fixture');
    let clientClosed = false;
    fixture.onConnect = (socket) => {
      socket.once('close', () => {
        clientClosed = true;
      });
    };
    try {
      const sending = owner.fetchOwned(fetch, new Request(endpoint), {});
      void sending.catch(() => {});
      if (failure === 'transport close') {
        await clientHello.promise;
        void owner.close().catch(() => {});
      }
      if (failure === 'handshake refusal')
        await expect(sending).rejects.toMatchObject({
          cause: { code: 'ERR_SSL_WRONG_VERSION_NUMBER' },
        });
      else await expect(sending).rejects.toBeInstanceOf(Error);
      expect(clientClosed).toBe(true);
    } finally {
      fixture.onConnect = undefined;
      await owner.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

it('completes validated TLS after the first of two candidate addresses fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'allrice-owned-transport-'));
  const trusted = getCACertificates();
  const owner = createOwnedModelTransport('multi-address-fixture');
  const wrongName = createOwnedModelTransport('invalid-name-fixture', 1);
  const failures: string[] = [];
  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    const { key, cert } = await localCertificate(dir, 'localhost');
    setDefaultCACertificates([...trusted, cert]);
    server = createHttpsServer({ key, cert }, (_request, response) =>
      response.end('TLS ready'),
    );
    const endpoint = new URL(await listen(server));
    endpoint.protocol = 'https:';
    endpoint.hostname = 'localhost';
    // Only DNS is synthetic. Both attempts are real, and the test server
    // intentionally listens only on the second address.
    fixture.lookup = (_host, _options, callback) => {
      queueMicrotask(() =>
        callback(null, [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ]),
      );
    };
    fixture.onConnect = (socket) => {
      socket.on('connectionAttemptFailed', (ip) => failures.push(ip));
    };
    const response = await owner.fetchOwned(fetch, new Request(endpoint), {});
    expect(await response.text()).toBe('TLS ready');
    expect(failures).toEqual(['::1']);
    endpoint.hostname = 'other.localhost';
    await expect(
      owner.fetchOwned(fetch, new Request(endpoint), {}),
    ).rejects.toMatchObject({
      cause: { code: 'UND_ERR_MAX_ORIGINS_REACHED' },
    });
    await expect(
      wrongName.fetchOwned(fetch, new Request(endpoint), {}),
    ).rejects.toMatchObject({
      cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    });
    const corrected = await localCertificate(dir, 'other.localhost');
    server.setSecureContext(corrected);
    setDefaultCACertificates([...trusted, cert, corrected.cert]);
    await expect(
      (
        await wrongName.fetchOwned(
          fetch,
          new Request(endpoint, { signal: AbortSignal.timeout(1_000) }),
          {},
        )
      ).text(),
    ).resolves.toBe('TLS ready');
  } finally {
    fixture.lookup = undefined;
    fixture.onConnect = undefined;
    setDefaultCACertificates(trusted);
    await Promise.all([owner.close(), wrongName.close()]);
    if (server?.listening) await closeServer(server);
    await rm(dir, { force: true, recursive: true });
  }
});

it('does not replay a Search POST when the upstream responds with 421', async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests++;
    request.resume();
    request.once('end', () => response.writeHead(421).end('misdirected'));
  });
  const endpoint = new URL(await listen(server));
  try {
    const outcome = await runWithOwnedNativeFetch(
      endpoint,
      32,
      new AbortController().signal,
      async () =>
        (await fetch(endpoint, { method: 'POST', body: '{}' })).status,
    );
    expect(outcome).toEqual({ ok: true, value: 421 });
    expect(requests).toBe(1);
  } finally {
    await closeServer(server);
  }
});

it('fences the exact dispatcher and closes an outstanding real HTTP socket before releasing evidence', async () => {
  const accepted = deferred();
  const peerClosed = deferred();
  const server = createServer((request, response) => {
    request.socket.once('close', () => peerClosed.resolve());
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: still-open\n\n');
    accepted.resolve();
  });
  const origin = await listen(server);
  const owner = createOwnedModelTransport('exact-host');
  const signal = new AbortController().signal;
  try {
    await expect(
      owner.stoppedEvidence('exact-host', signal),
    ).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    const request = new Request(origin);
    const response = await owner.fetchOwned(fetch, request, {});
    await accepted.promise;
    await owner.close();
    await peerClosed.promise;
    await expect(
      owner.stoppedEvidence('other-host', signal),
    ).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await expect(owner.stoppedEvidence('exact-host', signal)).resolves.toMatch(
      /^undici-owner-stopped:exact-host:/,
    );
    expect(() => owner.fetchOwned(fetch, request, {})).toThrow();
    await response.body?.cancel().catch(() => {});
  } finally {
    await owner.close();
    await closeServer(server);
  }
});

it.each(['abort', 'oversize'])(
  'joins an isolated native POST before reporting %s',
  async (mode) => {
    const reached = deferred();
    const peerClosed = deferred();
    const server = createServer((request, response) => {
      request.socket.once('close', () => peerClosed.resolve());
      request.resume();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(mode === 'oversize' ? 'x'.repeat(128) : '{');
      reached.resolve();
    });
    const endpoint = new URL(await listen(server));
    const stop = new AbortController();
    try {
      const operation = runWithOwnedNativeFetch(
        endpoint,
        32,
        stop.signal,
        async () => {
          const response = await fetch(endpoint, {
            method: 'POST',
            body: '{}',
          });
          return response.json();
        },
      );
      await reached.promise;
      if (mode === 'abort') stop.abort();
      expect(await operation).toMatchObject({ ok: false });
      await peerClosed.promise;
    } finally {
      await closeServer(server);
    }
  },
);

function streamPost(
  owner: ReturnType<typeof createOwnedModelTransport>,
  origin: string,
  path: string,
  signal = AbortSignal.timeout(3_000),
) {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    redirect: 'manual',
    duplex: 'half',
    body: new Blob(['{}']).stream(),
    signal,
  };
  return owner.fetchOwned(fetch, new Request(origin + path, init), {});
}

function meteredPost(
  owner: ReturnType<typeof createOwnedModelTransport>,
  endpoint: string,
  {
    signal = AbortSignal.timeout(4_000),
    assertDispatchCurrent,
    ...checkpoints
  }: Partial<
    Pick<
      Parameters<typeof createMeteredTransport>[0],
      | 'withContextCurrent'
      | 'canDispatchModel'
      | 'observeModelDelivery'
      | 'firstWriteProof'
      | 'reuseModelDeliveryObservation'
      | 'waitForModelDelivery'
      | 'withFirstWritePreparation'
      | 'requireCompleteBody'
      | 'signal'
      | 'onFirstWriteFailure'
      | 'onFirstWriteRecovery'
    > &
      Pick<
        Parameters<typeof createMeteredTransport>[0]['provider'],
        'assertDispatchCurrent'
      >
  > = {},
) {
  const store = new FixtureStore();
  const borrowing = deferred();
  const meter = createMeteredTransport({
    binding: modelBinding(),
    callId: endpoint,
    ownerId: 'fixture',
    store,
    signal,
    ...checkpoints,
    async assertCurrent() {},
    async activate() {},
    provider: {
      classify: () => ({ kind: 'model', protocol: 'openai-chat-completions' }),
      async *stream() {},
      requireTransportProof: true,
      assertDispatchCurrent,
      fetchOwned(...args) {
        const sending = owner.fetchOwned(...args);
        borrowing.resolve();
        return sending;
      },
    },
  });
  return {
    store,
    borrowing: borrowing.promise,
    post: (signal?: AbortSignal, body = '{}') =>
      meter.run(() =>
        fetch(endpoint, {
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json' },
          signal,
        }),
      ),
    drain: meter.drain,
  };
}

it('keeps the connector failure when the owned lane also rejects cleanup', async () => {
  const server = createServer();
  const endpoint = await listen(server);
  await closeServer(server);
  const owner = createOwnedModelTransport('failed-first-write-join', 1);
  const uninstall = installScopedFetch();
  const failed = vi.fn();
  const cleanup = Error('fixture could not confirm the retired lane');
  const destroy = Client.prototype.destroy;
  const retire = vi
    .spyOn(Client.prototype, 'destroy')
    .mockImplementationOnce(async function (this: Client, ...args) {
      await destroy.apply(this, args);
      throw cleanup;
    });
  const call = meteredPost(owner, endpoint, {
    withContextCurrent: async (_signal, _authority, write) => write(),
    onFirstWriteFailure: failed,
  });
  try {
    await expect(call.post()).rejects.toMatchObject({
      name: 'TypeError',
      cause: { code: 'ECONNREFUSED' },
    });
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cause: expect.objectContaining({ code: 'ECONNREFUSED' }),
      }),
      expect.objectContaining({
        stage: 'socket-connect',
        enqueued: false,
        wroteBody: false,
        cleanup: [{ stage: 'write-join', error: cleanup }],
      }),
    );
    expect([...call.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'unknown' },
    ]);
    await expect(call.drain()).rejects.toMatchObject({
      code: 'LEDGER_UNAVAILABLE',
    });
  } finally {
    uninstall();
    retire.mockRestore();
    await owner.close().catch(() => {});
  }
});

it.each(['allowed', 'revoked'] as const)(
  'prepares the native first write before opening the writer and flushes no revoked body (%s)',
  async (outcome) => {
    const entered = deferred();
    const resume = deferred();
    const body: string[] = [];
    const server = createServer((request, response) => {
      request.on('data', (chunk: Buffer) => body.push(chunk.toString()));
      request.once('end', () => response.end('ok'));
    });
    const endpoint = await listen(server);
    const owner = createOwnedModelTransport('prepared-write', 1);
    const release = installScopedFetch();
    const denied = Error('fixture rejected before first byte');
    const failed = vi.fn();
    let revoked = false;
    const writer = vi.fn<
      NonNullable<
        Parameters<typeof createMeteredTransport>[0]['withContextCurrent']
      >
    >(async (_signal, _authority, dispatch) => {
      if (revoked) throw denied;
      await dispatch();
    });
    const call = meteredPost(owner, endpoint, {
      withContextCurrent: writer,
      onFirstWriteFailure: failed,
      async withFirstWritePreparation(signal, send) {
        entered.resolve();
        await resume.promise;
        signal.throwIfAborted();
        return send();
      },
    });
    try {
      const pending = call.post();
      void pending.catch(() => {});
      await Promise.race([entered.promise, pending]);
      expect(writer).not.toHaveBeenCalled();
      expect(body).toEqual([]);
      revoked = outcome === 'revoked';
      resume.resolve();
      if (revoked) {
        await expect(pending).rejects.toBe(denied);
        expect(body).toEqual([]);
        expect([...call.store.rows.values()]).toMatchObject([
          { dispatchObserved: false },
        ]);
        expect(failed).toHaveBeenCalledExactlyOnceWith(
          denied,
          expect.objectContaining({
            stage: 'authority',
            preparationEntered: true,
            enqueued: false,
            wroteBody: false,
            mayHaveDispatched: false,
          }),
        );
      } else {
        await expect((await pending).text()).resolves.toBe('ok');
        expect(body.join('')).toBe('{}');
        expect(failed).not.toHaveBeenCalled();
      }
      expect(writer).toHaveBeenCalledOnce();
    } finally {
      resume.resolve();
      try {
        await owner.close();
        await call.drain();
      } finally {
        release();
        await closeServer(server);
      }
    }
  },
);

it.each([
  'settled during rollback',
  'pending renewal',
  'overlapping renewal',
  'revoked while waiting',
  'login rotated while waiting',
  'credential rotated while waiting',
  'hard refusal',
] as const)(
  'joins first-write renewal outside the grant on one socket (%s)',
  async (mode) => {
    const bodies: string[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      bodies.push(Buffer.concat(chunks).toString());
      response.end('ok');
    });
    let connections = 0;
    let bytes = 0;
    fixture.onConnect = () => connections++;
    server.on('connection', (socket) => {
      socket.on('data', (chunk) => (bytes += chunk.byteLength));
    });
    const endpoint = await listen(server);
    const owner = createOwnedModelTransport('renewing-write', 1);
    const release = installScopedFetch();
    const revoked = new AbortController();
    const declined = deferred();
    const rollback = deferred();
    const waiting = deferred();
    const renewal = deferred();
    const reason = Error('fixture authority no longer current');
    let current = true;
    let login = 1;
    let credential = 1;
    let locked = false;
    let grants = 0;
    let loginChecks = 0;
    const observe = vi.fn(async (signal: AbortSignal) => {
      expect(locked).toBe(false);
      signal.throwIfAborted();
      if (current) return;
      if (mode === 'overlapping renewal' && observe.mock.calls.length === 2)
        return; // The next renewal has already fenced the settled proof.
      waiting.resolve();
      await renewal.promise;
      signal.throwIfAborted();
    });
    const call = meteredPost(owner, endpoint, {
      signal: AbortSignal.any([revoked.signal, AbortSignal.timeout(4_000)]),
      reuseModelDeliveryObservation: true,
      waitForModelDelivery: true,
      canDispatchModel: () => current,
      observeModelDelivery: observe,
      async assertDispatchCurrent() {
        const generation = credential;
        return {
          assertCurrent() {
            if (credential !== generation) throw reason;
          },
        };
      },
      async withContextCurrent(_signal, _authority, dispatch) {
        locked = true;
        try {
          if (++grants === 1) {
            if (mode === 'hard refusal') throw reason;
            current = false;
            await dispatch().catch(async (error: unknown) => {
              expect(error).toMatchObject({
                message: 'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
              });
              declined.resolve();
              await rollback.promise;
              throw error;
            });
            throw Error('Expired proof reached the first write');
          }
          expect(current).toBe(true);
          await dispatch(undefined, () => {
            expect(locked).toBe(true);
            if (login !== 1) throw reason;
            loginChecks++;
          });
        } finally {
          locked = false;
        }
      },
    });
    const pending = call.post();
    void pending.catch(() => {});
    try {
      if (mode !== 'hard refusal') {
        await Promise.race([declined.promise, pending]);
        expect(observe).toHaveBeenCalledOnce();
        expect(bytes).toBe(0);
        if (mode === 'settled during rollback') current = true;
        rollback.resolve();
        if (mode !== 'settled during rollback') {
          await Promise.race([waiting.promise, pending]);
          expect(grants).toBe(1);
          expect(bytes).toBe(0);
          if (mode === 'revoked while waiting') revoked.abort(reason);
          if (mode === 'login rotated while waiting') login++;
          if (mode === 'credential rotated while waiting') credential++;
          current = true;
          renewal.resolve();
        }
      }
      const successful =
        mode === 'settled during rollback' ||
        mode === 'pending renewal' ||
        mode === 'overlapping renewal';
      if (successful) {
        await expect((await pending).text()).resolves.toBe('ok');
        expect(bodies).toEqual(['{}']);
        expect(loginChecks).toBeGreaterThanOrEqual(2);
        expect(bytes).toBeGreaterThan(0);
      } else {
        await expect(pending).rejects.toBe(reason);
        expect(bodies).toEqual([]);
        expect(bytes).toBe(0);
        expect(loginChecks).toBe(0);
      }
      expect(grants).toBe(
        mode === 'hard refusal' || mode === 'revoked while waiting' ? 1 : 2,
      );
      expect(observe).toHaveBeenCalledTimes(
        mode === 'hard refusal' || mode === 'settled during rollback'
          ? 1
          : mode === 'overlapping renewal'
            ? 3
            : 2,
      );
      expect(connections).toBe(1);
      expect([...call.store.rows.values()]).toMatchObject([
        { dispatchObserved: successful },
      ]);
    } finally {
      fixture.onConnect = undefined;
      rollback.resolve();
      renewal.resolve();
      try {
        await owner.close();
        await call.drain();
      } finally {
        release();
        await closeServer(server);
      }
    }
  },
);

it.each([
  'expired before preparation',
  'changed during preparation',
  'changed with the grant held',
  'revoked at the socket',
] as const)('fences the first write for a proof %s', async (interleave) => {
  const posts: string[] = [];
  let bytes = 0;
  let connections = 0;
  fixture.onConnect = () => connections++;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    posts.push(Buffer.concat(chunks).toString());
    response.end('ok');
  });
  server.on('connection', (socket) => {
    socket.on('data', (value) => (bytes += value.byteLength));
  });
  const endpoint = await listen(server);
  const owner = createOwnedModelTransport('first-write-proof', 1);
  const release = installScopedFetch();
  const denied = new ModelGatewayError('AUTHORIZATION_DENIED');
  const failed = vi.fn();
  const recovered = vi.fn();
  let locked = false;
  let preparing = false;
  let revision = 0;
  let preparations = 0;
  let grants = 0;
  let loginChecks = 0;
  const firstWriteProof = vi.fn(async (active: AbortSignal) => {
    expect(locked).toBe(false);
    expect(preparing).toBe(false);
    const observed = revision;
    const expired =
      interleave === 'expired before preparation' &&
      firstWriteProof.mock.calls.length === 1;
    return () => {
      active.throwIfAborted();
      return {
        reason: expired
          ? ('proof_expired' as const)
          : observed !== revision
            ? ('proof_changed' as const)
            : undefined,
        ageMs: expired ? 950 : 20,
        remainingMs: expired ? 0 : 930,
        pending: false,
        changePending: false,
        poolWaitMs: 5,
      };
    };
  });
  const call = meteredPost(owner, endpoint, {
    reuseModelDeliveryObservation: true,
    waitForModelDelivery: true,
    firstWriteProof,
    onFirstWriteFailure: failed,
    onFirstWriteRecovery: recovered,
    async withFirstWritePreparation(_active, write, checkpoint) {
      preparing = true;
      try {
        if (++preparations === 1 && interleave === 'changed during preparation')
          revision++;
        checkpoint.assertProofCurrent?.();
        checkpoint.recordPinMs(7);
        await write();
      } finally {
        preparing = false;
      }
    },
    async withContextCurrent(_active, _authority, write) {
      locked = true;
      try {
        if (++grants === 1 && interleave === 'changed with the grant held')
          revision++;
        await write(undefined, () => {
          if (++loginChecks === 2 && interleave === 'revoked at the socket')
            throw denied;
        });
      } finally {
        locked = false;
      }
    },
  });
  try {
    const revoked = interleave === 'revoked at the socket';
    if (revoked) {
      await expect(call.post()).rejects.toBe(denied);
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        denied,
        expect.objectContaining({
          enqueued: true,
          wroteBody: false,
          mayHaveDispatched: false,
        }),
      );
      expect(recovered).not.toHaveBeenCalled();
      expect(bytes).toBe(0);
      expect(posts).toEqual([]);
    } else {
      await expect((await call.post()).text()).resolves.toBe('ok');
      expect(recovered).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          enqueued: true,
          wroteBody: true,
          retry: expect.objectContaining({
            count: 1,
            error: expect.objectContaining({
              code:
                interleave === 'expired before preparation'
                  ? 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED'
                  : 'D_ENTRY_FOLLOW_AUTHORITY_CHANGED',
            }),
          }),
          timing: expect.objectContaining({
            poolWaitMs: 5,
            pinMs: interleave === 'changed with the grant held' ? 14 : 7,
            preparationMs: expect.any(Number),
            dispatchLockMs: expect.any(Number),
            enqueueMs: expect.any(Number),
            wroteBodyMs: expect.any(Number),
          }),
        }),
      );
      expect(failed).not.toHaveBeenCalled();
      expect(posts).toEqual(['{}']);
    }
    expect(firstWriteProof).toHaveBeenCalledTimes(revoked ? 1 : 2);
    expect(preparations).toBe(
      interleave === 'changed during preparation' ||
        interleave === 'changed with the grant held'
        ? 2
        : 1,
    );
    expect(grants).toBe(interleave === 'changed with the grant held' ? 2 : 1);
    expect(connections).toBe(1);
    expect([...call.store.rows.values()]).toMatchObject([
      { dispatchObserved: !revoked, outcome: revoked ? 'failed' : 'closed' },
    ]);
  } finally {
    try {
      await owner.close();
      await call.drain();
    } finally {
      fixture.onConnect = undefined;
      release();
      await closeServer(server);
    }
  }
});

it('ends same-attempt recovery when 600 ms proofs and 500 ms preparation repeatedly miss the lease', async () => {
  const received = vi.fn();
  const server = createServer((_request, response) => {
    received();
    response.end('unexpected');
  });
  const endpoint = await listen(server);
  const owner = createOwnedModelTransport('first-write-stalled-proof', 1);
  const uninstall = installScopedFetch();
  let preparations = 0;
  let bytes = 0;
  server.on('connection', (socket) => {
    socket.on('data', (chunk) => (bytes += chunk.byteLength));
  });
  const dispatch = vi.fn(
    async (_active, _authority, write: () => Promise<void>) => write(),
  );
  const failed = vi.fn();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const call = meteredPost(owner, endpoint, {
    reuseModelDeliveryObservation: true,
    waitForModelDelivery: true,
    async firstWriteProof(signal) {
      const start = performance.now();
      await vi.advanceTimersByTimeAsync(600);
      signal.throwIfAborted();
      return () => {
        const ageMs = performance.now() - start;
        return {
          reason: ageMs >= 950 ? ('proof_expired' as const) : undefined,
          ageMs,
          remainingMs: Math.max(0, 950 - ageMs),
          pending: false,
          changePending: false,
        };
      };
    },
    async withFirstWritePreparation(_signal, write) {
      preparations++;
      await vi.advanceTimersByTimeAsync(500);
      await write();
    },
    withContextCurrent: dispatch,
    onFirstWriteFailure: failed,
  });
  try {
    await expect(call.post()).rejects.toMatchObject({
      code: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
    });
    expect(preparations).toBe(5);
    expect(performance.now()).toBe(6_100);
    expect(dispatch).not.toHaveBeenCalled();
    expect(bytes).toBe(0);
    expect(received).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect([...call.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'failed' },
    ]);
  } finally {
    vi.useRealTimers();
    try {
      await owner.close();
      await call.drain();
    } finally {
      uninstall();
      await closeServer(server);
    }
  }
});

it('does not retry a partial guarded upload after a successful proof renewal', async () => {
  const received: Buffer[] = [];
  const server = createServer((request) => {
    request.once('data', (chunk: Buffer) => {
      received.push(chunk);
      request.socket.destroy();
    });
  });
  let connections = 0;
  server.on('connection', () => connections++);
  const endpoint = await listen(server);
  const owner = createOwnedModelTransport('partial-guarded-write', 1);
  const release = installScopedFetch();
  let current = true;
  let grants = 0;
  const call = meteredPost(owner, endpoint, {
    requireCompleteBody: true,
    reuseModelDeliveryObservation: true,
    waitForModelDelivery: true,
    canDispatchModel: () => current,
    async observeModelDelivery(signal) {
      signal.throwIfAborted();
      current = true;
    },
    async withContextCurrent(_signal, _authority, dispatch) {
      if (++grants === 1) current = false;
      await dispatch();
    },
  });
  const body = JSON.stringify({ input: 'x'.repeat(512 * 1024) });
  try {
    await expect(call.post(undefined, body)).rejects.toBeInstanceOf(Error);
    expect(grants).toBe(2);
    expect(connections).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]!.byteLength).toBeGreaterThan(0);
    expect(received[0]!.byteLength).toBeLessThan(Buffer.byteLength(body));
    expect([...call.store.rows.values()]).toMatchObject([
      { dispatchObserved: true, outcome: 'failed' },
    ]);
  } finally {
    try {
      await owner.close();
      await call.drain();
    } finally {
      release();
      await closeServer(server);
    }
  }
});

it.each(['open source', 'buffered tail'] as const)(
  'holds full-upload authority until TCP closes after an early 413 (%s)',
  async (mode) => {
    const bytes: string[] = [];
    const server = createServer((request, response) => {
      request.on('data', (part: Buffer) => {
        bytes.push(part.toString());
        if (bytes.length === 1)
          response.writeHead(413, { 'content-length': 0 }).end();
      });
    });
    const endpoint = new URL(await listen(server));
    let clientClosed = false;
    let releaseFirstWrite: (() => void) | undefined;
    const issuedTail = vi.fn();
    fixture.onConnect = (socket) => {
      socket.once('close', () => {
        clientClosed = true;
      });
      if (mode !== 'buffered tail') return;
      const writev = socket._writev!;
      socket._writev = function (chunks, done) {
        const body = Buffer.concat(
          chunks.map(({ chunk }) => Buffer.from(chunk)),
        ).toString();
        if (body.includes('tail queued')) issuedTail();
        writev.call(this, chunks, (error) => {
          if (error || !body.includes('first')) return done(error);
          // Put the first bytes on TCP but keep its write callback outstanding.
          releaseFirstWrite = () => {
            releaseFirstWrite = undefined;
            done();
          };
        });
      };
    };
    const entered = vi.fn();
    try {
      const result = await runWithOwnedNativeFetch(
        endpoint,
        64,
        AbortSignal.timeout(3_000),
        () =>
          fetch(endpoint, {
            method: 'POST',
            duplex: 'half',
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(Buffer.from('first'));
                if (mode === 'buffered tail') {
                  controller.enqueue(Buffer.from('tail queued'));
                  controller.close();
                }
              },
            }),
          } as RequestInit & { duplex: 'half' }),
        async (active, write) => {
          entered();
          try {
            await write(active);
          } finally {
            expect(clientClosed).toBe(true);
          }
        },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'UNSUPPORTED_UPSTREAM' },
      });
      expect(entered).toHaveBeenCalledTimes(1);
      if (mode === 'buffered tail')
        expect(releaseFirstWrite).toBeTypeOf('function');
      releaseFirstWrite?.();
      expect(issuedTail).not.toHaveBeenCalled();
      expect(bytes).toEqual(['first']);
    } finally {
      releaseFirstWrite?.();
      fixture.onConnect = undefined;
      await closeServer(server);
    }
  },
);

it('closes a completed response with an unconfirmed upload before the lane serves another request', async () => {
  const requests: Net.Socket[] = [];
  const server = createServer((request, response) => {
    requests.push(request.socket);
    request.resume();
    request.once('end', () => response.end('complete'));
  });
  const origin = await listen(server);
  const owner = createOwnedModelTransport('late-complete-write', 1);
  const release = installScopedFetch();
  const writeCallbacks = deferred();
  let delayed = 0;
  let allowed = true;
  let firstSocketClosed = false;
  const wire = observeNativeClose(() => {
    if (!allowed) throw new Error('the previous request grant ended');
  }, true);
  fixture.onConnect = (socket) => {
    if (allowed)
      socket.once('close', () => {
        firstSocketClosed = true;
      });
    const write = socket.write;
    socket.write = (...args: unknown[]) => {
      const done = args.at(-1);
      if (allowed && typeof done === 'function') {
        delayed++;
        args[args.length - 1] = (error?: Error | null) => {
          void writeCallbacks.promise.then(() => done(error));
        };
      }
      return Reflect.apply(write, socket, args);
    };
  };
  try {
    const first = await wire.run(() => streamPost(owner, origin, '/first'));
    expect(await first.text()).toBe('complete');
    expect(delayed).toBeGreaterThan(0);
    allowed = false;
    expect(await (await streamPost(owner, origin, '/next')).text()).toBe(
      'complete',
    );
    expect(firstSocketClosed).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toBe(requests[0]);
    writeCallbacks.resolve();
    await wire.bodyCompleted;
  } finally {
    fixture.onConnect = undefined;
    writeCallbacks.resolve();
    wire.dispose();
    release();
    try {
      await owner.close();
    } finally {
      await closeServer(server);
    }
  }
});

it.each(['skipped', 'denied'] as const)(
  'rejects a full-upload receipt and joins TCP when the chunk terminator is %s',
  async (fault) => {
    const server = createServer((incoming) => incoming.resume());
    const endpoint = await listen(server);
    const owner = createOwnedModelTransport('terminator-rejected', 1);
    const release = installScopedFetch();
    let socket: Net.Socket | undefined;
    let clientClosed = false;
    let allowed = true;
    const firstWriteConfirmed = deferred();
    const payload = Buffer.from('first payload');
    fixture.onConnect = (client) => {
      socket = client;
      client.once('close', () => {
        clientClosed = true;
      });
      const write = client.write;
      client.write = (...args: unknown[]) => {
        const chunk = args[0];
        const done = args.at(-1);
        if (
          ArrayBuffer.isView(chunk) &&
          chunk.byteLength === payload.length &&
          typeof done === 'function'
        ) {
          args[args.length - 1] = (error?: Error | null) => {
            done(error);
            if (!error) firstWriteConfirmed.resolve();
          };
        }
        return Reflect.apply(write, client, args);
      };
    };
    const wire = observeNativeClose(() => {
      if (!allowed) throw new Error('Final write denied');
    }, true);
    const bodySent = channel('undici:request:bodySent');
    const stopTerminator = vi.fn(() => {
      if (fault === 'skipped') socket!.destroy();
      else allowed = false;
    });
    bodySent.subscribe(stopTerminator);
    try {
      let endUpload!: () => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          endUpload = () => controller.close();
        },
      });
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        body,
        duplex: 'half',
        signal: AbortSignal.timeout(3_000),
      };
      const request = new Request(endpoint, init);
      const pending = wire.run(() => owner.fetchOwned(fetch, request, {}));
      void pending.catch(() => {});
      // Make the previous write genuinely successful before Undici tries to end the body.
      await Promise.race([firstWriteConfirmed.promise, pending]);
      endUpload();
      await expect(wire.bodyCompleted).rejects.toThrow();
      await wire.abortRequestWrites();
      expect(clientClosed).toBe(true);
      expect(stopTerminator).toHaveBeenCalledTimes(1);
      expect(wire.wroteBody).toBe(true);
      await expect(pending).rejects.toThrow();
    } finally {
      fixture.onConnect = undefined;
      bodySent.unsubscribe(stopTerminator);
      wire.dispose();
      release();
      try {
        await owner.close();
      } finally {
        await closeServer(server);
      }
    }
  },
);

it.each(['cancel at sendHeaders', 'idle socket reset'] as const)(
  'records a known zero-byte failure and recovers on the next POST (%s)',
  async (fault) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      request.resume();
      request.once('end', () => response.end('complete'));
    });
    const origin = await listen(server);
    const owner = createOwnedModelTransport('model-zero-write', 1);
    const restore = installScopedFetch();
    const call = meteredPost(owner, origin + '/refused');
    const stop = new AbortController();
    let first: Net.Socket | undefined;
    fixture.onConnect = (socket) => {
      first ??= socket;
    };
    const failAt = channel(
      fault === 'idle socket reset'
        ? 'undici:request:create'
        : 'undici:client:sendHeaders',
    );
    const injected = vi.fn(() => {
      if (fault === 'idle socket reset') {
        first!.destroy(
          Object.assign(new Error('idle peer reset'), { code: 'ECONNRESET' }),
        );
      } else {
        stop.abort();
      }
    });
    try {
      await (await streamPost(owner, origin, '/warm')).text();
      failAt.subscribe(injected);
      try {
        await expect(call.post(stop.signal)).rejects.toThrow();
      } finally {
        failAt.unsubscribe(injected);
      }
      expect(injected).toHaveBeenCalledTimes(1);
      expect(requests).toEqual(['/warm']);
      expect([...call.store.rows.values()]).toMatchObject([
        {
          dispatchObserved: false,
          outcome: fault === 'idle socket reset' ? 'failed' : 'canceled',
          httpStatus: null,
        },
      ]);
      await expect(
        (await streamPost(owner, origin, '/replacement')).text(),
      ).resolves.toBe('complete');
      expect(requests).toEqual(['/warm', '/replacement']);
    } finally {
      fixture.onConnect = undefined;
      stop.abort();
      try {
        await owner.close();
        await call.drain();
      } finally {
        restore();
        await closeServer(server);
      }
    }
  },
);

it('keeps the first-write observer of a queued POST and settles a canceled waiter without dispatch', async () => {
  const finishFirst = deferred();
  const requests: { path: string; socket: Net.Socket }[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.once('end', () => {
      requests.push({ path: request.url!, socket: request.socket });
      if (request.url === '/held') {
        response.write('open');
        void finishFirst.promise.then(() => response.end(' finished'));
      } else response.end('completed');
    });
  });
  const origin = await listen(server);
  const owner = createOwnedModelTransport('model-queue', 1);
  const release = installScopedFetch();
  const held = meteredPost(owner, origin + '/held');
  const canceled = meteredPost(owner, origin + '/canceled');
  const write = vi.fn();
  const guarded = meteredPost(owner, origin + '/guarded', {
    async withContextCurrent(signal, _authority, dispatch) {
      signal.throwIfAborted();
      await dispatch(undefined, write);
    },
  });
  const stop = new AbortController();
  try {
    const first = await held.post();
    const second = canceled.post(stop.signal);
    void second.catch(() => {});
    await canceled.borrowing;
    const third = guarded.post();
    void third.catch(() => {});
    await guarded.borrowing;
    stop.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect([...canceled.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'canceled', httpStatus: null },
    ]);
    expect(
      [...canceled.store.slots.values()].map((slots) => slots.size),
    ).toEqual([0]);
    expect(requests.map(({ path }) => path)).toEqual(['/held']);
    expect(write).not.toHaveBeenCalled();
    finishFirst.resolve();
    await expect(first.text()).resolves.toBe('open finished');
    await expect((await third).text()).resolves.toBe('completed');
    expect(write).toHaveBeenCalled();
    expect([...guarded.store.rows.values()]).toMatchObject([
      { dispatchObserved: true, outcome: 'closed', httpStatus: 200 },
    ]);
    expect(requests.map(({ path }) => path)).toEqual(['/held', '/guarded']);
    expect(requests[1]!.socket).toBe(requests[0]!.socket);
  } finally {
    finishFirst.resolve();
    stop.abort();
    try {
      await owner.close();
      await Promise.all([held.drain(), canceled.drain(), guarded.drain()]);
    } finally {
      release();
      await closeServer(server);
    }
  }
});

async function tlsHandshakeFixture(onHello: (index: number) => void) {
  const peers: Net.Socket[] = [];
  const server = createTcpServer((socket) => {
    const index = peers.push(socket);
    socket.on('error', () => {});
    socket.once('data', () => onHello(index));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw Error('fixture_listener_missing');
  return {
    endpoint: `https://127.0.0.1:${address.port}`,
    peers,
    async close() {
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

it.each([false, true])(
  'joins the pre-TLS TCP before releasing a canceled metered slot (guarded=%s)',
  async (guarded) => {
    const hello = deferred();
    const peerClosed = deferred();
    const server = await tlsHandshakeFixture(() => hello.resolve());
    const owner = createOwnedModelTransport('model-tls-cancel', 1);
    const release = installScopedFetch();
    const stop = new AbortController();
    const guard = vi.fn(async () => {
      throw new Error('No HTTP request should reach the first-write guard');
    });
    const call = meteredPost(owner, server.endpoint, {
      withContextCurrent: guarded ? guard : undefined,
    });
    let closed = false;
    fixture.onConnect = (socket) =>
      socket.once('close', () => {
        closed = true;
      });
    const finishAttempt = call.store.finishAttempt.bind(call.store);
    vi.spyOn(call.store, 'finishAttempt').mockImplementation(
      async (receipt) => {
        expect(closed).toBe(true);
        await finishAttempt(receipt);
      },
    );
    try {
      const request = call.post(stop.signal);
      void request.catch(() => {});
      await Promise.race([hello.promise, request]);
      server.peers[0]!.once('close', () => peerClosed.resolve());
      stop.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      await peerClosed.promise;
      expect(guard).not.toHaveBeenCalled();
      expect(await owner.confirmClosed()).toBe(false);
      expect([...call.store.rows.values()]).toMatchObject([
        { dispatchObserved: false, outcome: 'canceled', httpStatus: null },
      ]);
      expect([...call.store.slots.values()].map((slots) => slots.size)).toEqual(
        [0],
      );
    } finally {
      fixture.onConnect = undefined;
      stop.abort();
      try {
        await owner.close();
        await call.drain();
      } finally {
        release();
        await server.close();
      }
    }
  },
);

it.each(['before socket write', 'after headers queued'] as const)(
  'refuses a first-write guard %s and only reconnects before any enqueue',
  async (mode) => {
    const received = vi.fn();
    const server = createServer((_request, response) => {
      received();
      response.end('unexpected');
    });
    const endpoint = await listen(server);
    const owner = createOwnedModelTransport('model-reconnect', 1);
    const release = installScopedFetch();
    const stop = new AbortController();
    const reconnect = deferred();
    const queuedHeaders = mode === 'after headers queued';
    let firstSocket: Net.Socket | undefined;
    let queuedBytes = 0;
    let connections = 0;
    let connectionsClosed = 0;
    let current = true;
    fixture.onConnect = (socket) => {
      socket.once('close', () => connectionsClosed++);
      firstSocket ??= socket;
      if (++connections !== 2) return;
      const emit = socket.emit;
      socket.emit = function (event: string | symbol, ...args: unknown[]) {
        if (event !== 'connect')
          return Reflect.apply(emit, this, [event, ...args]);
        // TCP has connected. Hold the connector callback before HTTP can write.
        reconnect.resolve();
        return true;
      };
    };
    const call = meteredPost(owner, endpoint, {
      canDispatchModel() {
        if (!current && firstSocket)
          queuedBytes = Math.max(queuedBytes, firstSocket.writableLength);
        return current;
      },
      async withContextCurrent(_signal, _authority, dispatch) {
        let checks = 0;
        await dispatch(undefined, () => {
          if (++checks === (queuedHeaders ? 2 : 1)) current = false;
        });
      },
    });
    const finish = call.store.finishAttempt.bind(call.store);
    vi.spyOn(call.store, 'finishAttempt').mockImplementation(
      async (receipt) => {
        expect(connectionsClosed).toBe(queuedHeaders ? 1 : 2);
        await finish(receipt);
      },
    );
    try {
      const pending = call.post(stop.signal);
      void pending.catch(() => {});
      if (queuedHeaders) {
        await expect(
          Promise.race([
            pending,
            reconnect.promise.then(() => {
              throw Error('Corked headers were queued before reconnect');
            }),
          ]),
        ).rejects.toMatchObject({ code: 'D_ENTRY_FOLLOW_AUTHORITY_PENDING' });
        expect(queuedBytes).toBeGreaterThan(0);
      } else {
        await Promise.race([reconnect.promise, pending]);
        stop.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(queuedBytes).toBe(0);
      }
      expect(received).not.toHaveBeenCalled();
      expect(connections).toBe(queuedHeaders ? 1 : 2);
      expect([...call.store.rows.values()]).toMatchObject([
        {
          dispatchObserved: false,
          outcome: queuedHeaders ? 'failed' : 'canceled',
          httpStatus: null,
        },
      ]);
    } finally {
      fixture.onConnect = undefined;
      stop.abort();
      try {
        await owner.close();
        await call.drain();
      } finally {
        release();
        await closeServer(server);
      }
    }
  },
);

it('retains the physical socket cap through handshake failure with queued fetches', async () => {
  const firstHello = deferred();
  const secondHello = deferred();
  const server = await tlsHandshakeFixture((index) =>
    (index === 1 ? firstHello : secondHello).resolve(),
  );
  const { endpoint, peers } = server;
  const owner = createOwnedModelTransport('tls-budget', 1);
  const sockets = new Set<Net.Socket>();
  let peak = 0;
  fixture.onConnect = (socket) => {
    sockets.add(socket);
    peak = Math.max(peak, sockets.size);
    socket.once('close', () => sockets.delete(socket));
  };
  const stop = new AbortController();
  try {
    const first = streamPost(owner, endpoint, '/first');
    void first.catch(() => {});
    await firstHello.promise;
    const second = streamPost(owner, endpoint, '/second', stop.signal);
    void second.catch(() => {});
    peers[0]!.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
    await expect(first).rejects.toMatchObject({
      cause: { code: 'ERR_SSL_WRONG_VERSION_NUMBER' },
    });
    await secondHello.promise;
    const third = streamPost(owner, endpoint, '/third', stop.signal);
    void third.catch(() => {});
    expect(await Promise.race([third, setTimeout(30, 'queued')])).toBe(
      'queued',
    );
    expect(peers).toHaveLength(2);
    expect(peak).toBe(1);
    stop.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    await expect(third).rejects.toMatchObject({ name: 'AbortError' });
    expect(sockets.size).toBe(0);
  } finally {
    fixture.onConnect = undefined;
    stop.abort();
    try {
      await owner.close();
    } finally {
      await server.close();
    }
  }
});

it.each(['headers', 'stream'] as const)(
  'aborts the reused POST during %s and leaves the next connection usable',
  async (phase) => {
    const requests: { path: string; socket: Net.Socket }[] = [];
    const accepted = deferred();
    const interruptedClosed = deferred();
    const server = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        const path = request.url!;
        requests.push({ path, socket: request.socket });
        if (path !== '/interrupted') {
          response.end('completed');
          return;
        }
        request.socket.once('close', () => interruptedClosed.resolve());
        if (phase === 'stream') {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: open\n\n');
        }
        accepted.resolve();
      });
    });
    const origin = await listen(server);
    const owner = createOwnedModelTransport('model-cancel', 1);
    const abort = new AbortController();
    try {
      await expect(
        (await streamPost(owner, origin, '/warm')).text(),
      ).resolves.toBe('completed');
      const pending = streamPost(owner, origin, '/interrupted', abort.signal);
      void pending.catch(() => {});
      await accepted.promise;
      if (phase === 'headers') {
        abort.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        const reader = (await pending).body!.getReader();
        expect((await reader.read()).done).toBe(false);
        abort.abort();
        await expect(reader.read()).rejects.toMatchObject({
          name: 'AbortError',
        });
        reader.releaseLock();
      }
      await interruptedClosed.promise;
      for (const path of ['/replacement', '/reused'])
        await expect(
          (await streamPost(owner, origin, path)).text(),
        ).resolves.toBe('completed');
      expect(requests.map(({ path }) => path)).toEqual([
        '/warm',
        '/interrupted',
        '/replacement',
        '/reused',
      ]);
      expect(requests[1]!.socket).toBe(requests[0]!.socket);
      expect(requests[2]!.socket).not.toBe(requests[0]!.socket);
      expect(requests[3]!.socket).toBe(requests[2]!.socket);
    } finally {
      abort.abort();
      await owner.close();
      await closeServer(server);
    }
  },
);

it.each(['native Fetch', 'metered Fetch', 'metered after renewal'] as const)(
  'cancels an EOF-delimited HTTPS POST once and joins the failed lane before reuse (%s)',
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'allrice-owned-transport-'));
    const trusted = getCACertificates();
    const owner = createOwnedModelTransport('eof-cancellation', 1);
    const release = installScopedFetch();
    const stop = new AbortController();
    const reason: Error =
      mode === 'native Fetch'
        ? runInNewContext('new Error("Cancel partial provider response")')
        : new Error('Cancel partial provider response');
    const posts: string[] = [];
    const peerClosed = [deferred(), deferred()];
    const sockets: Net.Socket[] = [];
    const closedSockets = new Set<Net.Socket>();
    const liveBeforeConnect: number[] = [];
    fixture.onConnect = (socket) => {
      liveBeforeConnect.push(sockets.length - closedSockets.size);
      sockets.push(socket);
      socket.once('close', () => closedSockets.add(socket));
    };
    const cancelRequest = vi.fn<(error?: Error) => void>();
    const dispatch = Client.prototype.dispatch;
    const observeDispatch = vi
      .spyOn(Client.prototype, 'dispatch')
      .mockImplementation(function (this: Client, options, handler) {
        if (options.path !== '/interrupted')
          return dispatch.call(this, options, handler);
        return dispatch.call(this, options, {
          ...handler,
          onConnect(cancel) {
            handler.onConnect?.((error) => {
              cancelRequest(error);
              cancel(error);
            });
          },
        });
      });
    const created = channel('undici:request:create');
    const completed = channel('undici:request:trailers');
    let firstRequest: object | undefined;
    const observeRequest = (message: unknown) => {
      firstRequest ??= (message as { request: object }).request;
    };
    const observeComplete = vi.fn();
    const onComplete = (message: unknown) => {
      if ((message as { request: object }).request === firstRequest)
        observeComplete();
    };
    created.subscribe(observeRequest);
    completed.subscribe(onComplete);
    let server: ReturnType<typeof createHttpsServer> | undefined;
    try {
      const credentials = await localCertificate(dir, 'localhost');
      setDefaultCACertificates([...trusted, credentials.cert]);
      server = createHttpsServer(credentials, (request, response) => {
        const closed = peerClosed[posts.length];
        posts.push(`${request.method} ${request.url}`);
        request.socket.once('close', () => closed?.resolve());
        request.resume();
        request.once('end', () => {
          if (request.url === '/replacement') {
            response.end('replacement complete');
            return;
          }
          response.useChunkedEncodingByDefault = false;
          response.writeHead(200, { connection: 'close' });
          response.write('partial body');
        });
      });
      const endpoint = new URL(await listen(server));
      endpoint.protocol = 'https:';
      endpoint.hostname = 'localhost';
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(4_000)]);
      let current = true;
      let grants = 0;
      const post =
        mode === 'native Fetch'
          ? undefined
          : meteredPost(owner, endpoint.origin + '/interrupted', {
              signal,
              ...(mode === 'metered after renewal' && {
                reuseModelDeliveryObservation: true,
                waitForModelDelivery: true,
                canDispatchModel: () => current,
                async observeModelDelivery(active) {
                  active.throwIfAborted();
                  current = true;
                },
                async withContextCurrent(_active, _authority, dispatch) {
                  if (++grants === 1) current = false;
                  await dispatch();
                },
              }),
            });
      const finishAttempt = post?.store.finishAttempt.bind(post.store);
      const receipt =
        post && finishAttempt
          ? vi
              .spyOn(post.store, 'finishAttempt')
              .mockImplementation((value) => {
                expect(closedSockets.has(sockets[0]!)).toBe(true);
                return finishAttempt(value);
              })
          : undefined;
      const response = await (post?.post() ??
        streamPost(owner, endpoint.origin, '/interrupted', signal));
      expect(response.headers.get('connection')).toBe('close');
      expect(response.headers.get('content-length')).toBeNull();
      expect(response.headers.get('transfer-encoding')).toBeNull();
      const reader = response.body!.getReader();
      expect(Buffer.from((await reader.read()).value!).toString()).toBe(
        'partial body',
      );
      const interrupted = expect(reader.read()).rejects.toBe(reason);
      // Queue the replacement while the only lane is occupied.
      const next = streamPost(owner, endpoint.origin, '/replacement');
      const replacement = next.then((value) => value.text());
      void replacement.catch(() => {});
      stop.abort(reason);
      const drained = post && Promise.all([post.drain(), post.drain()]);
      void drained?.catch(() => {});
      await interrupted;
      await drained;
      reader.releaseLock();
      await peerClosed[0]!.promise;
      expect(cancelRequest).toHaveBeenCalledTimes(1);
      expect(cancelRequest.mock.lastCall?.[0]).toBe(reason);
      expect(observeComplete).not.toHaveBeenCalled();
      if (mode === 'metered after renewal') expect(grants).toBe(2);
      if (post) {
        expect(receipt).toHaveBeenCalledTimes(1);
        expect([...post.store.rows.values()]).toEqual([
          expect.objectContaining({ outcome: 'canceled' }),
        ]);
        expect(
          [...post.store.slots.values()].flatMap((slots) => [...slots]),
        ).toEqual([]);
      }
      await expect(replacement).resolves.toBe('replacement complete');
      expect(posts).toEqual(['POST /interrupted', 'POST /replacement']);
      expect(liveBeforeConnect).toEqual([0, 0]);
      const closing = owner.close();
      expect(owner.close()).toBe(closing);
      await closing;
      expect(closedSockets.size).toBe(sockets.length);
      await peerClosed[1]!.promise;
      await expect(owner.confirmClosed()).resolves.toBe(true);
      const evidence = await owner.stoppedEvidence(
        'eof-cancellation',
        AbortSignal.timeout(1_000),
      );
      expect(evidence).toMatch(/^undici-owner-stopped:eof-cancellation:/);
      await expect(
        owner.stoppedEvidence('eof-cancellation', AbortSignal.timeout(1_000)),
      ).resolves.toBe(evidence);
    } finally {
      stop.abort(reason);
      fixture.onConnect = undefined;
      observeDispatch.mockRestore();
      created.unsubscribe(observeRequest);
      completed.unsubscribe(onComplete);
      release();
      setDefaultCACertificates(trusted);
      try {
        if (server?.listening) await closeServer(server);
      } finally {
        await rm(dir, { force: true, recursive: true });
        await owner.close();
      }
    }
  },
);

it('joins a bodyless response lane even when the caller aborts after EOF', async () => {
  const received = deferred();
  const reply = deferred();
  const server = createServer((request, response) => {
    request.resume();
    request.once('end', () => {
      received.resolve();
      void reply.promise.then(() => response.writeHead(204).end());
    });
  });
  const origin = await listen(server);
  const owner = createOwnedModelTransport('bodyless-settlement', 1);
  const release = installScopedFetch();
  const wire = observeNativeClose(() => {}, true);
  const stop = new AbortController();
  const stopWaiting = new AbortController();
  const trailers = channel('undici:request:trailers');
  const abortAfterTrailers = () => stopWaiting.abort();
  trailers.subscribe(abortAfterTrailers);
  const cleanupStarted = deferred();
  const allowCleanup = deferred();
  let closed = false;
  fixture.onConnect = (socket) => {
    socket.once('close', () => {
      closed = true;
    });
    const write = socket.write;
    socket.write = (...args: unknown[]) => {
      const done = args.at(-1);
      if (typeof done === 'function') {
        args[args.length - 1] = (error?: Error | null) => {
          void allowCleanup.promise.then(() => done(error));
        };
      }
      return Reflect.apply(write, socket, args);
    };
  };
  const destroy = Client.prototype.destroy;
  const retire = vi
    .spyOn(Client.prototype, 'destroy')
    .mockImplementationOnce(function (this: Client, ...args) {
      cleanupStarted.resolve();
      return allowCleanup.promise.then(() => destroy.apply(this, args));
    });
  try {
    const sending = wire.run(() =>
      streamPost(owner, origin, '/bodyless', stop.signal),
    );
    void sending.catch(() => {});
    await received.promise;
    const duringEof = wire.waitForSettlement(stopWaiting.signal);
    reply.resolve();
    const response = await sending;
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    await expect(
      Promise.race([
        cleanupStarted.promise.then(() => true),
        setTimeout(3_000, false, { ref: false }),
      ]),
    ).resolves.toBe(true);
    stop.abort();
    expect(stopWaiting.signal.aborted).toBe(true);
    const afterEof = wire.waitForSettlement(stop.signal);
    for (const settled of [duringEof, afterEof]) {
      await expect(
        Promise.race([settled, setTimeout(0, 'waiting')]),
      ).resolves.toBe('waiting');
    }
    expect(closed).toBe(false);
    allowCleanup.resolve();
    await expect(Promise.all([duringEof, afterEof])).resolves.toEqual([
      true,
      true,
    ]);
    expect(closed).toBe(true);
    await expect(wire.waitForSettlement(stop.signal)).resolves.toBe(true);
  } finally {
    reply.resolve();
    allowCleanup.resolve();
    retire.mockRestore();
    fixture.onConnect = undefined;
    trailers.unsubscribe(abortAfterTrailers);
    wire.dispose();
    release();
    try {
      await owner.close();
    } finally {
      await closeServer(server);
    }
  }
});

it.each(['reset at headers', 'premature EOF'] as const)(
  'fails a metered-style one-shot POST exactly once on %s',
  async (failure) => {
    const received: { path: string; socket: Net.Socket }[] = [];
    const cut = deferred();
    const server = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        const path = request.url!;
        received.push({ path, socket: request.socket });
        if (path !== '/fault') response.end('completed');
        else if (failure === 'reset at headers')
          request.socket.resetAndDestroy();
        else {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: partial\n\n');
          void cut.promise.then(() => request.socket.destroy());
        }
      });
    });
    const origin = await listen(server);
    const owner = createOwnedModelTransport('model-disconnect', 1);
    try {
      await (await streamPost(owner, origin, '/warm')).text();
      const pending = streamPost(owner, origin, '/fault');
      if (failure === 'reset at headers')
        await expect(pending).rejects.toThrow();
      else {
        const reader = (await pending).body!.getReader();
        const partial = await reader.read();
        expect(Buffer.from(partial.value!).toString()).toBe(
          'data: partial\n\n',
        );
        cut.resolve();
        await expect(reader.read()).rejects.toThrow();
        reader.releaseLock();
      }
      await expect(
        (await streamPost(owner, origin, '/next')).text(),
      ).resolves.toBe('completed');
      expect(received.map(({ path }) => path)).toEqual([
        '/warm',
        '/fault',
        '/next',
      ]);
      expect(received[1]!.socket).toBe(received[0]!.socket);
      expect(received[2]!.socket).not.toBe(received[0]!.socket);
    } finally {
      cut.resolve();
      await owner.close();
      await closeServer(server);
    }
  },
);
