import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { Agent } from 'undici';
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
  const options = { method: 'POST', duplex: 'half', body, dispatcher } as const;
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
    await wire.abortRequestWrites();
    await dispatcher.destroy();
    uninstall();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
