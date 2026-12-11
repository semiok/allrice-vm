import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeReferenceShortId } from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { DataAccessError } from '@allrice/database';

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  locate: vi.fn(),
  resolveWorkspaceId: vi.fn(),
  getAuthorizedReferenceFile: vi.fn(),
  getObject: vi.fn(),
}));

vi.mock('../../../lib/identity/session', () => ({
  bindRequestContext: () => mocks.authenticate,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  locateReferencePublicationRevision: mocks.locate,
  resolveWorkspaceId: mocks.resolveWorkspaceId,
  getAuthorizedReferenceFile: mocks.getAuthorizedReferenceFile,
}));
vi.mock('../../../lib/storage/runtime', () => ({
  getStorageAdapter: () => ({ get: mocks.getObject }),
}));

import { GET } from './route';

const orgA = randomUUID();
const orgB = randomUUID();
const wsA = randomUUID();
const wsB = randomUUID();
const userId = randomUUID();
const sourceId = randomUUID();
const revisionId = randomUUID();
const shortId = encodeReferenceShortId(revisionId);

const contextA = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user' as const, id: userId },
  organizationId: orgA,
  workspaceId: wsA,
  memberships: [],
  authenticatedAt: new Date().toISOString(),
};
const contextB = {
  ...contextA,
  organizationId: orgB,
  workspaceId: null,
};

const fileRecord = {
  sourceId,
  fileName: '品牌规范 2026.pdf',
  object: {
    key: 'refs/brand.pdf',
    mediaType: 'application/pdf',
    sizeBytes: 12,
  },
};

function bytesStream(text: string) {
  const cancel = vi.fn(async () => {});
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
    cancel,
  });
  return { stream, cancel };
}

describe('GET /r/[id] reference short link and authenticated download', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authenticate.mockResolvedValue(contextA);
    mocks.locate.mockResolvedValue({ organizationId: orgA, sourceId });
    mocks.resolveWorkspaceId.mockResolvedValue(wsA);
    mocks.getAuthorizedReferenceFile.mockResolvedValue(fileRecord);
  });

  it('redirects unauthenticated callers to /login with next=/r/[id]', async () => {
    mocks.authenticate.mockResolvedValue(null);
    const response = await GET(
      new Request(`https://allrice.test/r/${shortId}?download=1`),
      { params: Promise.resolve({ id: shortId }) },
    );
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      `/login?next=${encodeURIComponent(`/r/${shortId}`)}`,
    );
  });

  it('keeps 307 redirect to /chatflow with publication metadata when download is omitted', async () => {
    const response = await GET(
      new Request(`https://allrice.test/r/${shortId}`),
      { params: Promise.resolve({ id: shortId }) },
    );
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      '/chatflow?' +
        new URLSearchParams({
          organizationId: orgA,
          workspaceId: wsA,
          referenceSource: sourceId,
          referenceRevision: revisionId,
        }),
    );
    expect(mocks.getObject).not.toHaveBeenCalled();
  });

  it('streams the authorized reference file on ?download=1 for both same-org and cross-org members', async () => {
    mocks.locate.mockResolvedValue({ organizationId: orgB, sourceId });
    mocks.authenticate
      .mockResolvedValueOnce(contextA)
      .mockResolvedValueOnce(contextB);
    mocks.resolveWorkspaceId.mockResolvedValue(wsB);
    const { stream } = bytesStream('hello-bytes!');
    mocks.getObject.mockResolvedValue(stream);

    const response = await GET(
      new Request(`https://allrice.test/r/${shortId}?download=1`),
      { params: Promise.resolve({ id: shortId }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-length')).toBe('12');
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('品牌规范 2026.pdf')}`,
    );
    expect(await response.text()).toBe('hello-bytes!');
    expect(mocks.authenticate).toHaveBeenNthCalledWith(2, {
      organizationId: orgB,
      workspaceId: null,
    });
    expect(mocks.getAuthorizedReferenceFile).toHaveBeenCalledTimes(2);
  });

  it('cancels the stream and fails closed with 404 if authorization is revoked mid-read', async () => {
    const { stream, cancel } = bytesStream('secret-bytes');
    mocks.getObject.mockResolvedValue(stream);
    mocks.getAuthorizedReferenceFile
      .mockResolvedValueOnce(fileRecord)
      .mockRejectedValueOnce(new DataAccessError('authorization_denied'));

    const response = await GET(
      new Request(`https://allrice.test/r/${shortId}?download=1`),
      { params: Promise.resolve({ id: shortId }) },
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(cancel).toHaveBeenCalledOnce();
    expect(await response.text()).not.toContain('secret-bytes');
  });
});
