import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { sidebarBrowserWorkerPath } from '@allrice/contracts';
import { readAuthenticatedStreamSession } from '@allrice/database';
import type * as Database from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { createSidebarBrowserWorkerSocket } from './sidebar-socket.js';

vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  readAuthenticatedStreamSession: vi.fn(),
}));

it('closes admission and joins an unfinished sidebar handshake', async () => {
  vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
  let finishAuthentication!: (context: null) => void;
  const authentication = new Promise<null>((resolve) => {
    finishAuthentication = resolve;
  });
  const authenticate = vi.mocked(readAuthenticatedStreamSession);
  authenticate.mockReturnValueOnce(authentication);
  const query = new URLSearchParams({
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    id: randomUUID(),
    fence: '1',
  });
  const request = {
    method: 'GET',
    url: `${sidebarBrowserWorkerPath}?${query}`,
    headers: {
      upgrade: 'websocket',
      authorization: 'Bearer synthetic-browser-session',
    },
  } as IncomingMessage;
  const gateway = createSidebarBrowserWorkerSocket();
  const socket = new PassThrough();
  const handshake = gateway.upgrade(request, socket, Buffer.alloc(0));
  try {
    expect(authenticate).toHaveBeenCalledOnce();
    const drained = vi.fn();
    const closing = gateway.close();
    const receipt = closing.then(drained);
    await setImmediate();
    expect(socket.destroyed).toBe(true);
    expect(drained).not.toHaveBeenCalled();

    const late = new PassThrough();
    await gateway.upgrade(request, late, Buffer.alloc(0));
    expect(late.destroyed).toBe(true);
    expect(authenticate).toHaveBeenCalledOnce();

    finishAuthentication(null);
    await handshake;
    await receipt;
    expect(drained).toHaveBeenCalledOnce();
    expect(gateway.close()).toBe(closing);
  } finally {
    finishAuthentication(null);
    await gateway.close();
    vi.unstubAllEnvs();
  }
});
