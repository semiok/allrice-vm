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
import { expect, it, vi } from 'vitest';
import {
  closeServer,
  deferred,
  FixtureStore,
  listen,
  modelBinding,
} from './gateway.fixture.ts';
import { createOwnedModelTransport } from './owned-transport.ts';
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
  const keyPath = join(dir, 'fixture-key.pem');
  const certPath = join(dir, 'fixture-cert.pem');
  const trusted = getCACertificates();
  const owner = createOwnedModelTransport('multi-address-fixture');
  const wrongName = createOwnedModelTransport('invalid-name-fixture', 1);
  const failures: string[] = [];
  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    await promisify(execFile)('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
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
    await promisify(execFile)('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=other.localhost',
      '-addext',
      'subjectAltName=DNS:other.localhost',
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ]);
    const [correctedKey, correctedCertificate] = await Promise.all([
      readFile(keyPath, 'utf8'),
      readFile(certPath, 'utf8'),
    ]);
    server.setSecureContext({ key: correctedKey, cert: correctedCertificate });
    setDefaultCACertificates([...trusted, cert, correctedCertificate]);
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
  checkpoints: Pick<
    Parameters<typeof createMeteredTransport>[0],
    'withContextCurrent' | 'canDispatchModel' | 'withFirstWritePreparation'
  > = {},
) {
  const store = new FixtureStore();
  const borrowing = deferred();
  const meter = createMeteredTransport({
    binding: modelBinding(),
    callId: endpoint,
    ownerId: 'fixture',
    store,
    signal: AbortSignal.timeout(4_000),
    ...checkpoints,
    async assertCurrent() {},
    async activate() {},
    provider: {
      classify: () => ({ kind: 'model', protocol: 'openai-chat-completions' }),
      async *stream() {},
      requireTransportProof: true,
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
    post: (signal?: AbortSignal) =>
      meter.run(() =>
        fetch(endpoint, {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'application/json' },
          signal,
        }),
      ),
    drain: meter.drain,
  };
}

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
      } else {
        await expect((await pending).text()).resolves.toBe('ok');
        expect(body.join('')).toBe('{}');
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

it('cancels a proven zero-byte reconnect before the connector is ready', async () => {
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
  let connections = 0;
  let connectionsClosed = 0;
  let current = true;
  fixture.onConnect = (socket) => {
    socket.once('close', () => connectionsClosed++);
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
    canDispatchModel: () => current,
    async withContextCurrent(_signal, _authority, dispatch) {
      let checks = 0;
      await dispatch(undefined, () => {
        if (++checks === 2) current = false;
      });
    },
  });
  const finish = call.store.finishAttempt.bind(call.store);
  vi.spyOn(call.store, 'finishAttempt').mockImplementation(async (receipt) => {
    expect(connectionsClosed).toBe(2);
    await finish(receipt);
  });
  try {
    const pending = call.post(stop.signal);
    void pending.catch(() => {});
    await Promise.race([reconnect.promise, pending]);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(received).not.toHaveBeenCalled();
    expect(connections).toBe(2);
    expect([...call.store.rows.values()]).toMatchObject([
      { dispatchObserved: false, outcome: 'canceled', httpStatus: null },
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
});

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
