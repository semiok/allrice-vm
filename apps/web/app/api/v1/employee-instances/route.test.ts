import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from './route';
import { GET as getInstance } from './[id]/route';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  history: vi.fn(),
  instance: vi.fn(),
}));
vi.mock('../../../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  listHistoricalEmployeeInstances: ports.history,
  getEmployeeInstanceForHistory: ports.instance,
}));

const context = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user', id: randomUUID() },
  organizationId: randomUUID(),
  workspaceId: randomUUID(),
  memberships: [],
  authenticatedAt: '2026-12-18T00:00:00Z',
} satisfies RequestContext;
const url = 'https://allrice.test/api/v1/employee-instances?view=history';
const sessionHeader = 'x-allrice-expected-session-id';
const history = { instances: [], restorableInstances: [], nextBeforeId: null };

beforeEach(() => {
  vi.resetAllMocks();
  ports.context.mockResolvedValue(context);
  ports.history.mockResolvedValue(history);
});

it('rejects a different login session for the same viewer before reading history', async () => {
  const response = await GET(
    new Request(url, { headers: { [sessionHeader]: randomUUID() } }),
  );

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    error: { code: 'AUTHENTICATION_REQUIRED' },
  });
  expect(ports.history).not.toHaveBeenCalled();
});

it('refuses historical employee reads for a different expected viewer', async () => {
  const response = await GET(
    new Request(url, {
      headers: {
        [sessionHeader]: context.sessionId,
        'x-allrice-expected-viewer-id': randomUUID(),
      },
    }),
  );

  expect(response.status).toBe(403);
  expect(ports.history).not.toHaveBeenCalled();
});

it.each([true, false])(
  'binds a single employee read to the expected login (matches: %s)',
  async (matches) => {
    const id = randomUUID();
    ports.instance.mockResolvedValue({ id });
    const response = await getInstance(
      new Request('https://allrice.test/api/v1/employee-instances/' + id, {
        headers: {
          [sessionHeader]: matches ? context.sessionId : randomUUID(),
        },
      }),
      { params: Promise.resolve({ id }) },
    );

    expect(response.status).toBe(matches ? 200 : 401);
    if (!matches) {
      expect(ports.instance).not.toHaveBeenCalled();
      return;
    }
    expect(ports.instance).toHaveBeenCalledExactlyOnceWith(context, id);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ instance: { id } });
  },
);

it.each([true, false])(
  'reads the requested history page under the authenticated context (expected session sent: %s)',
  async (bound) => {
    const cursor = randomUUID();
    const workspaceId = randomUUID();
    const request = new Request(
      `${url}&workspaceId=${workspaceId}&beforeId=${cursor}`,
      {
        headers: bound ? { [sessionHeader]: context.sessionId } : undefined,
      },
    );
    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual(history);
    expect(ports.history).toHaveBeenCalledExactlyOnceWith(
      context,
      workspaceId,
      cursor,
    );
  },
);
