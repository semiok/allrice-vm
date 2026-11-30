import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@allrice/contracts';
import * as database from '@allrice/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET } from './route';

const ports = vi.hoisted(() => ({
  authenticate: vi.fn(),
  read: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../../../../../lib/identity/session', () => ({
  getRequestContext: ports.authenticate,
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof database>()),
  createDEntryTaskQueue: () => ({ read: ports.read, cancel: ports.cancel }),
}));

const context: RequestContext = {
  actor: { type: 'user', id: randomUUID() },
  sessionId: randomUUID(),
  requestId: randomUUID(),
  workspaceId: randomUUID(),
  organizationId: randomUUID(),
  authenticatedAt: '2026-11-30T00:00:00.000Z',
  memberships: [],
};

function request(
  query = '',
  method = 'GET',
  overrides: Record<string, string> = {},
) {
  return new Request(
    'https://staff.example/api/v1/me/native-task-queue' + query,
    {
      method,
      headers: {
        origin: 'https://staff.example',
        'x-allrice-expected-viewer-id': context.actor.id,
        'x-allrice-expected-session-id': context.sessionId,
        'x-allrice-expected-organization-id': context.organizationId,
        'x-allrice-expected-workspace-id': context.workspaceId ?? '',
        ...overrides,
      },
    },
  );
}

describe('current account queue HTTP adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    ports.authenticate.mockResolvedValue(context);
  });

  it('passes only the authenticated scope, cursor and thread to the read query', async () => {
    const thread = randomUUID();
    ports.read.mockResolvedValue({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
    });
    const response = await GET(
      request('?after=123&threadId=' + thread + '&personId=' + randomUUID()),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(ports.read).toHaveBeenCalledExactlyOnceWith(context, '123', thread);
    expect(await response.json()).toEqual({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
    });
  });

  it('rejects stale login scope, invalid cursor and cross-origin mutation without touching tasks', async () => {
    expect(
      (
        await GET(
          request('', 'GET', { 'x-allrice-expected-session-id': randomUUID() }),
        )
      ).status,
    ).toBe(409);
    expect((await GET(request('?after=9223372036854775808'))).status).toBe(400);
    expect(
      (
        await DELETE(
          request('?id=' + randomUUID(), 'DELETE', {
            origin: 'https://other.example',
          }),
        )
      ).status,
    ).toBe(403);
    ports.authenticate.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.cancel).not.toHaveBeenCalled();
  });

  it('reports a lost cancel race without pretending the task was removed', async () => {
    const id = randomUUID();
    ports.cancel.mockResolvedValueOnce('already_started');
    const response = await DELETE(request('?id=' + id, 'DELETE'));
    expect(await response.json()).toEqual({ outcome: 'already_started' });
    expect(ports.cancel).toHaveBeenCalledExactlyOnceWith(context, id);
    ports.cancel.mockRejectedValueOnce(
      new database.DataAccessError('not_found'),
    );
    expect((await DELETE(request('?id=' + id, 'DELETE'))).status).toBe(404);
  });
});
