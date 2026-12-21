import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import {
  closeDatabase,
  getDatabase,
  getDiagnosticsDatabase,
  registerDatabaseCloseHook,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { retryModelConnectionRead } from '@allrice/model-gateway';
import { deferredPromptFact } from '../../native-web/prompt-observation.js';
import {
  AccountAuthorityReadDeadline,
  awaitAccountAuthorityRead,
  awaitAccountVmShortRead,
} from './authority-read.js';

it('spends one elapsed budget across transient row-lock retries', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
  const busy = Object.assign(Error('fixture lock timed out'), {
    code: '55P03',
  });
  const read = vi.fn(async (active: AbortSignal) => {
    active.throwIfAborted();
    if (read.mock.calls.length === 3) now.mockReturnValue(15_001);
    throw busy;
  });
  try {
    await expect(
      awaitAccountAuthorityRead(new AbortController().signal, read),
    ).rejects.toBeInstanceOf(AccountAuthorityReadDeadline);
    expect(read).toHaveBeenCalledTimes(3);
    expect(new Set(read.mock.calls.map(([active]) => active)).size).toBe(1);
  } finally {
    now.mockRestore();
  }
});

it('keeps a joined publication receipt that settles after its read budget', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
  try {
    await expect(
      awaitAccountAuthorityRead(
        new AbortController().signal,
        async (active) => {
          active.throwIfAborted();
          now.mockReturnValue(15_001);
          return 'published';
        },
      ),
    ).resolves.toBe('published');
  } finally {
    now.mockRestore();
  }
});

it('shares one reconnect across the gateway and Worker authorization readers', async () => {
  const signal = new AbortController().signal;
  const closed = Object.assign(Error('terminated'), {
    code: 'CONNECTION_CLOSED',
  });
  const read = vi.fn().mockRejectedValue(closed);
  const run = () =>
    retryModelConnectionRead(signal, () =>
      awaitAccountAuthorityRead(signal, read),
    );
  await expect(run()).rejects.toBe(closed);
  expect(read).toHaveBeenCalledTimes(2);
  read
    .mockClear()
    .mockRejectedValueOnce(closed)
    .mockResolvedValueOnce('current');
  await expect(run()).resolves.toBe('current');
  expect(read).toHaveBeenCalledTimes(2);
});

it('leaves a full short-read queue without adding a retry outside the pool', async () => {
  const busy = Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
    code: '53300',
  });
  const read = vi.fn().mockRejectedValueOnce(busy).mockResolvedValueOnce(true);
  await expect(
    awaitAccountVmShortRead(new AbortController().signal, read),
  ).rejects.toBe(busy);
  expect(read).toHaveBeenCalledOnce();
});

it('retires a failed dial, cancels a new handshake, and fences reads while closing', async () => {
  const owner = new AbortController();
  const sockets = new Set<Socket>();
  // A reader can retire with FIN. The fixture must close its writable half
  // after EOF so the socket's close event reflects that retirement.
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  const onClose = deferredPromptFact<void>();
  const finishClose = deferredPromptFact<void>();
  let unregister: (() => boolean) | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No test port');
    const stopped = once(server, 'close');
    server.close();
    await stopped;
    vi.stubEnv(
      'DATABASE_URL',
      `postgresql://fixture@127.0.0.1:${address.port}/fixture`,
    );
    const read = getDatabase().shortRead;
    if (!read) throw Error('Missing short-read port');
    const callback = vi.fn(async () => true);
    await expect(read(owner.signal, callback)).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });

    server.listen(address.port, '127.0.0.1');
    await once(server, 'listening');
    const connected = once(server, 'connection');
    const cancelled = Error('caller left during authentication');
    const pending = expect(read(owner.signal, callback)).rejects.toBe(
      cancelled,
    );
    const [socket] = await connected;
    await once(socket, 'data');
    const closed = new Promise<void>((resolve) =>
      socket.once('close', resolve),
    );
    owner.abort(cancelled);
    await Promise.all([pending, closed]);
    expect(callback).not.toHaveBeenCalled();

    unregister = registerDatabaseCloseHook(async () => {
      onClose.resolve();
      await finishClose.promise;
    });
    const closing = closeDatabase();
    try {
      await onClose.promise;
      expect(() => getDiagnosticsDatabase()).toThrow(
        'DATABASE_DIAGNOSTICS_CLOSED',
      );
      await expect(
        read(new AbortController().signal, callback),
      ).rejects.toThrow('DATABASE_SHORT_READS_CLOSED');
      expect(callback).not.toHaveBeenCalled();
    } finally {
      finishClose.resolve();
      await closing;
    }
  } finally {
    owner.abort();
    unregister?.();
    for (const socket of sockets) socket.destroy();
    await closeDatabase();
    if (server.listening) {
      const stopped = once(server, 'close');
      server.close();
      await stopped;
    }
    vi.unstubAllEnvs();
  }
}, 12_000);
