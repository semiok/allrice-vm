import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import {
  authenticatePlatformSession,
  closeDatabase,
  closeDiagnosticsDatabase,
} from '@allrice/database';
import { createThreadTrajectoryHttp } from './http.js';

vi.mock('@allrice/database', async (load) => ({
  ...(await load<typeof import('@allrice/database')>()),
  authenticatePlatformSession: vi.fn(),
  closeDatabase: vi.fn(),
  closeDiagnosticsDatabase: vi.fn(),
  getDiagnosticsDatabase: vi.fn(),
}));

it('retires the diagnostics pool before joining an in-flight trajectory request', async () => {
  let markStarted!: () => void;
  let endQuery!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const query = new Promise<never>((_, reject) => {
    endQuery = () => reject(Error('fixture diagnostics connection ended'));
  });
  vi.mocked(authenticatePlatformSession).mockImplementation(() => {
    markStarted();
    return query;
  });
  vi.mocked(closeDiagnosticsDatabase).mockResolvedValue(undefined);
  const source = vi.fn(async () => undefined);
  const handle = createThreadTrajectoryHttp(
    source,
    new AbortController().signal,
  );
  const server = createServer((req, res) => void handle(req, res, false));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('No test endpoint');
    const request = () =>
      fetch(`http://127.0.0.1:${address.port}/internal/thread-trajectory`, {
        headers: {
          authorization: 'Bearer fixture-diagnostic-session',
          'x-allrice-thread-diagnostic': 'a'.repeat(64),
        },
      });
    const active = request();
    await started;
    const closing = handle.close();
    expect(handle.close()).toBe(closing);
    expect(closeDiagnosticsDatabase).toHaveBeenCalledOnce();
    await expect(
      Promise.race([
        closing.then(() => 'closed'),
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]),
    ).resolves.toBe('pending');
    endQuery();
    await closing;
    expect((await active).status).toBe(503);
    expect((await request()).status).toBe(503);
    expect(authenticatePlatformSession).toHaveBeenCalledOnce();
    expect(closeDatabase).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
  } finally {
    endQuery();
    await handle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
