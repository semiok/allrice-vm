import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Database from '@allrice/database';
const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  workspace: vi.fn(),
  preferences: vi.fn(),
  projection: vi.fn(),
  directory: vi.fn(),
}));
vi.mock('../../../../lib/identity/session', () => ({
  getRequestContext: mocks.context,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  getEmployeeWorkspace: mocks.workspace,
  getUserPreferences: mocks.preferences,
  assertEmployeeHubProjection: mocks.projection,
  readDEntryEmployeeDirectory: mocks.directory,
}));
import { GET } from './route';
describe('workspace viewer identity for layout preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.preferences.mockResolvedValue({
      streamingOutput: false,
      appearance: 'dark',
      updatedAt: null,
    });
    mocks.workspace.mockResolvedValue({
      workspaceId: 'workspace',
      canAdminister: false,
      organizationId: 'organization',
      employees: [],
    });
  });
  it('uses the authenticated user, never a request-provided preference identity, and is uncacheable', async () => {
    const context = {
      actor: { type: 'user', id: 'authenticated-user' },
      sessionId: randomUUID(),
      organizationId: 'organization',
      memberships: [],
    };
    mocks.context.mockResolvedValue(context);
    const response = await GET(
      new Request(
        'https://allrice.test/api/v1/workspace?viewerId=someone-else&instanceId=ignored',
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      workspace: {
        workspaceId: 'workspace',
        organizationId: 'organization',
        viewerId: 'authenticated-user',
        loginSessionId: context.sessionId,
        canAdminister: false,
        employees: [],
        // The saved appearance reaches the workspace page as stored.
        preferences: {
          streamingOutput: false,
          appearance: 'dark',
          updatedAt: null,
        },
      },
    });
    expect(mocks.workspace).toHaveBeenCalledWith(context, undefined);
    expect(mocks.projection).toHaveBeenCalledWith(context, 'workspace', []);
  });
  it('does not create a shared identity for non-user actors and still rejects missing authentication', async () => {
    mocks.context.mockResolvedValue({
      actor: { type: 'agent', id: 'agent' },
      memberships: [],
    });
    expect(
      (
        await (
          await GET(new Request('https://allrice.test/api/v1/workspace'))
        ).json()
      ).workspace.viewerId,
    ).toBeNull();
    mocks.context.mockResolvedValue(null);
    expect(
      (await GET(new Request('https://allrice.test/api/v1/workspace'))).status,
    ).toBe(401);
  });
});

it('enforces the expected viewer and any pinned login while retaining older restore reads', async () => {
  const viewerId = randomUUID();
  const organizationId = randomUUID();
  const sessionId = randomUUID();
  const selection = {
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const context = { actor: { type: 'user', id: viewerId }, sessionId };
  const directory = {
    workspaceId: selection.workspaceId,
    organizationId,
    viewerId,
    employees: [],
    sessions: [],
  };
  mocks.context.mockResolvedValue(context);
  mocks.directory.mockResolvedValue(directory);
  const query = new URLSearchParams({ ...selection, entry: '4.0' });
  const request = (expected: string | undefined, viewer = viewerId) =>
    new Request('https://allrice.test/api/v1/workspace?' + query, {
      headers: {
        'x-allrice-expected-viewer-id': viewer,
        ...(expected && { 'x-allrice-expected-session-id': expected }),
      },
    });
  expect((await GET(request(randomUUID()))).status).toBe(401);
  expect((await GET(request(sessionId, randomUUID()))).status).toBe(403);
  expect(mocks.directory).not.toHaveBeenCalled();

  const matching = request(sessionId);
  const response = await GET(matching);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual(directory);
  expect(mocks.directory).toHaveBeenCalledWith(
    context,
    selection,
    matching.signal,
  );
  const olderBundle = await GET(request(undefined));
  expect(olderBundle.status).toBe(200);
  expect(await olderBundle.json()).toEqual(directory);
  expect((await GET(request(undefined, randomUUID()))).status).toBe(403);
});
