import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  readDEntrySidebarBrowserStatus,
  clearSidebarBrowserLogins,
  readDEntrySidebarBrowser,
} from '@allrice/database';
import type * as Database from '@allrice/database';
import { GET, POST } from './route';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  browserControlEnabled: () => true,
  requireDEntryNativeIdentity: async (_context: unknown, selection: unknown) =>
    selection,
  readDEntrySidebarBrowserStatus: vi.fn(),
  clearSidebarBrowserLogins: vi.fn(async () => []),
  readDEntrySidebarBrowser: vi.fn(async () => null),
}));
vi.mock('../../../../../lib/identity/session', () => ({
  bindRequestContext: () => async () => ({
    sessionId: 'login',
    actor: { type: 'user', id: 'person' },
  }),
}));

const url = new URL('https://workbench.test/api/v1/d-entry/sidebar-browser');
for (const key of [
  'organizationId',
  'workspaceId',
  'employeeInstanceId',
  'threadId',
])
  url.searchParams.set(key, randomUUID());

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'dev');
  vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
  vi.mocked(readDEntrySidebarBrowserStatus).mockResolvedValue({
    availability: 'available',
    view: null,
  });
  return () => vi.unstubAllEnvs();
});

it('requires both the installed sidebar capability and the deployment flag in a private installation', async () => {
  vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
  vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp');
  expect((await GET(new Request(url))).status).toBe(404);
  expect(readDEntrySidebarBrowserStatus).not.toHaveBeenCalled();

  vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'sidebarBrowser');
  expect((await GET(new Request(url))).status).toBe(200);

  vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '0');
  expect((await GET(new Request(url))).status).toBe(404);
  expect(readDEntrySidebarBrowserStatus).toHaveBeenCalledOnce();
});

it('hides sidebar status from an employee without a current browser capability', async () => {
  vi.mocked(readDEntrySidebarBrowserStatus).mockResolvedValue({
    availability: 'denied',
    view: null,
  });
  expect((await GET(new Request(url))).status).toBe(404);
  expect(readDEntrySidebarBrowser).not.toHaveBeenCalled();
});

it('hides a direct browser view after its binding loses authority', async () => {
  const target = new URL(url);
  target.searchParams.set('id', randomUUID());
  target.searchParams.set('fence', '3');
  vi.mocked(readDEntrySidebarBrowser).mockResolvedValueOnce(null);
  expect((await GET(new Request(target))).status).toBe(404);
  expect(readDEntrySidebarBrowser).toHaveBeenCalledWith(
    expect.anything(),
    'login',
    expect.objectContaining({ id: target.searchParams.get('id'), fence: 3 }),
  );
});

it('keeps a provisional browser entry hidden until its default grant exists', async () => {
  vi.mocked(readDEntrySidebarBrowserStatus)
    .mockResolvedValueOnce({ availability: 'unavailable', view: null })
    .mockResolvedValueOnce({ availability: 'available', view: null });
  expect((await GET(new Request(url))).status).toBe(503);
  expect((await GET(new Request(url))).status).toBe(200);
  expect(readDEntrySidebarBrowserStatus).toHaveBeenCalledTimes(2);
  expect(readDEntrySidebarBrowser).not.toHaveBeenCalled();
});

function posted(chunks: string[]) {
  const encoder = new TextEncoder();
  const request: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: { origin: url.origin, 'content-type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    duplex: 'half',
  };
  return POST(new Request(url, request));
}

it('accepts a bounded login deletion stream even after browser access ends', async () => {
  vi.mocked(readDEntrySidebarBrowserStatus).mockResolvedValue({
    availability: 'denied',
    view: null,
  });
  expect((await posted(['{"origin":', 'null}'])).status).toBe(200);
  expect(clearSidebarBrowserLogins).toHaveBeenCalledWith(
    { sessionId: 'login', actor: { type: 'user', id: 'person' } },
    null,
  );
});

it('rejects a stream over 1024 UTF-8 bytes before writing', async () => {
  expect((await posted(['{"origin":"', '字'.repeat(350), '"}'])).status).toBe(
    400,
  );
  expect(clearSidebarBrowserLogins).not.toHaveBeenCalled();
});
