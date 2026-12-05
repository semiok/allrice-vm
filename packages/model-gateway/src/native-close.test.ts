import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Agent } from 'undici';
import { closeServer, deferred, listen } from './gateway.fixture.ts';
import {
  installNativeCloseObserver,
  observeNativeClose,
} from './native-close.ts';

it('joins the complete native HTTP body while the response is still pending', async () => {
  const uninstall = installNativeCloseObserver();
  const received = vi.fn();
  let reply!: () => void;
  const ready = new Promise<void>((resolve) => {
    reply = resolve;
  });
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    received(Buffer.concat(chunks).toString());
    await ready;
    outgoing.end('answer');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(active) {
      controller = active;
    },
  });
  const wire = observeNativeClose(() => {}, true);
  const dispatcher = new Agent({ allowH2: false });
  const stop = new AbortController();
  const options = {
    method: 'POST',
    duplex: 'half',
    body,
    dispatcher,
    signal: stop.signal,
  } as const;
  try {
    const sending = wire.run(() => fetch(endpoint, options));
    void sending.catch(() => {});
    let complete = false;
    void wire.bodyCompleted.then(
      () => {
        complete = true;
      },
      () => {},
    );
    controller.enqueue(new TextEncoder().encode('first'));
    await wire.bodyWritten;
    expect(complete).toBe(false);
    controller.enqueue(new TextEncoder().encode('second'));
    controller.close();
    await wire.bodyCompleted;
    await expect.poll(() => received.mock.calls[0]?.[0]).toBe('firstsecond');
    reply();
    expect(await (await sending).text()).toBe('answer');
  } finally {
    reply();
    stop.abort();
    await wire.abortRequestWrites();
    await dispatcher.destroy();
    uninstall();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([false, true])(
  'joins the supplied dispatcher write proof after response EOF (socket reused=%s)',
  async (reused) => {
    const nextReceived = deferred();
    const finishNext = deferred();
    const peers: Socket[] = [];
    const server = createServer((incoming, outgoing) => {
      peers.push(incoming.socket);
      incoming.resume();
      incoming.once('end', () => {
        if (incoming.url === '/next') {
          nextReceived.resolve();
          void finishNext.promise.then(() => outgoing.end('next complete'));
        } else {
          outgoing.writeHead(413).end();
        }
      });
    });
    const endpoint = await listen(server);
    const writeCallbacks = deferred();
    let delayed = false;
    let closed = false;
    let holdProof = true;
    let observing = false;
    const sendHeaders = channel('undici:client:sendHeaders');
    const delayWriteProof = (message: unknown) => {
      if (observing) return;
      observing = true;
      const { socket } = message as { socket: Socket };
      socket.once('close', () => {
        closed = true;
      });
      const write = socket.write;
      socket.write = (...args: unknown[]) => {
        const done = args.at(-1);
        if (holdProof && typeof done === 'function') {
          delayed = true;
          args[args.length - 1] = (error?: Error | null) => {
            void writeCallbacks.promise.then(() => done(error));
          };
        }
        return Reflect.apply(write, socket, args);
      };
    };
    sendHeaders.subscribe(delayWriteProof);
    const uninstall = installNativeCloseObserver();
    const assertFirstWrite = vi.fn();
    const wire = observeNativeClose(assertFirstWrite, true);
    const dispatcher = new Agent({ allowH2: false, connections: 1 });
    const stop = new AbortController();
    let uploadSettled = false;
    const markUploadSettled = () => {
      uploadSettled = true;
    };
    void wire.bodyCompleted.then(markUploadSettled, markUploadSettled);
    try {
      const options = {
        method: 'POST',
        duplex: 'half',
        body: new Blob(['complete']).stream(),
        dispatcher,
        signal: stop.signal,
      } as const;
      const response = await wire.run(() => fetch(endpoint, options));
      expect(response.status).toBe(413);
      expect(await response.text()).toBe('');
      expect(delayed).toBe(true);
      expect(closed).toBe(false);
      expect(uploadSettled).toBe(false);
      if (reused) {
        holdProof = false;
        const assertions = assertFirstWrite.mock.calls.length;
        const nextInit = {
          method: 'POST',
          body: 'next',
          dispatcher,
          signal: AbortSignal.timeout(3_000),
        } as const;
        const next = fetch(endpoint + '/next', nextInit);
        void next.catch(() => {});
        await Promise.race([nextReceived.promise, next]);
        expect(peers).toHaveLength(2);
        expect(peers[1]).toBe(peers[0]);
        expect(assertFirstWrite).toHaveBeenCalledTimes(assertions);
        stop.abort();
        const joined = wire.abortRequestWrites();
        await expect(
          Promise.race([joined, setTimeout(0, 'waiting')]),
        ).resolves.toBe('waiting');
        finishNext.resolve();
        expect(await (await next).text()).toBe('next complete');
        writeCallbacks.resolve();
        await joined;
        await wire.bodyCompleted;
        expect(closed).toBe(false);
      } else {
        stop.abort();
        await wire.abortRequestWrites();
        expect(closed).toBe(true);
      }
    } finally {
      stop.abort();
      finishNext.resolve();
      writeCallbacks.resolve();
      wire.dispose();
      uninstall();
      sendHeaders.unsubscribe(delayWriteProof);
      await dispatcher.destroy();
      await closeServer(server);
    }
  },
);
