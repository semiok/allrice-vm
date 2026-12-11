import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReferenceRevision, WorkbenchFile } from '@allrice/contracts';
import type * as Database from '@allrice/database';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  deliverables: vi.fn(),
  catalog: vi.fn(),
}));

vi.mock('../../../../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  readWorkbenchDeliverables: ports.deliverables,
  readWorkbenchFileCatalog: ports.catalog,
}));

import { GET } from './route';

const workspaceId = randomUUID();
const organizationId = randomUUID();
const viewerId = randomUUID();
const checksumA = `sha256:${'a'.repeat(64)}` as const;
const checksumB = `sha256:${'b'.repeat(64)}` as const;
const now = '2026-12-10T10:00:00.000Z';

function makeContext() {
  return {
    actor: { type: 'user' as const, id: viewerId },
    organizationId,
    workspaceId,
    sessionId: randomUUID(),
    memberships: [],
  };
}

function makeReference(
  overrides: Partial<ReferenceRevision> = {},
): ReferenceRevision {
  return {
    sourceId: randomUUID(),
    revisionId: randomUUID(),
    revision: 1,
    ownership: {
      scope: 'personal',
      organizationId,
      ownerId: viewerId,
    },
    fileName: 'sample.md',
    purpose: '',
    checksum: checksumA,
    manifestDigest: checksumA,
    sizeBytes: 128,
    mediaType: 'text/markdown',
    status: 'active',
    processing: 'ready',
    failure: null,
    fullTextReady: true,
    readCapabilities: { text: true, image: false, archive: false },
    canReference: true,
    canMaintain: false,
    canRetryProcessing: false,
    createdAt: now,
    origin: null,
    ...overrides,
  };
}

function makeFile(overrides: Partial<WorkbenchFile> = {}): WorkbenchFile {
  return {
    objectId: randomUUID(),
    workspaceId,
    fileName: 'deliverable.md',
    mediaType: 'text/markdown',
    checksum: checksumA,
    sizeBytes: 1024,
    createdAt: now,
    ownedByMe: true,
    canMaintain: true,
    revision: 1,
    sharing: {
      scope: 'personal',
      departmentIds: [],
      departmentNames: [],
    },
    category: 'artifact',
    sessionIds: [randomUUID()],
    artifact: {
      id: randomUUID(),
      sessionId: randomUUID(),
      version: 1,
    },
    isReference: false,
    reference: null,
    ...overrides,
  };
}

describe('GET /api/v1/workbench/files quotableFileIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ports.context.mockResolvedValue(makeContext());
  });

  it('includes text, static PNG/JPEG, Office/PDF docs and ZIP archives while excluding unsupported/archived/oversized files in deliverables view', async () => {
    const md = makeFile({ fileName: 'export.md', mediaType: 'text/markdown' });
    const png = makeFile({
      fileName: 'cover.png',
      mediaType: 'image/png',
      sizeBytes: 256_000,
    });
    const jpeg = makeFile({
      fileName: 'photo.jpg',
      mediaType: 'image/jpeg',
      sizeBytes: 256_000,
    });
    const pdf = makeFile({
      fileName: 'deck.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 1_000_000,
    });
    const docx = makeFile({
      fileName: 'brief.docx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 500_000,
    });
    const xlsx = makeFile({
      fileName: 'sheet.xlsx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 500_000,
    });
    const pptx = makeFile({
      fileName: 'slides.pptx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      sizeBytes: 500_000,
    });
    const zip = makeFile({
      fileName: 'bundle.zip',
      mediaType: 'application/zip',
      sizeBytes: 5_000_000,
    });
    const companyTemplate = makeFile({
      fileName: 'template.bin',
      mediaType: 'application/octet-stream',
      reference: makeReference({
        mediaType: 'application/octet-stream',
        processing: 'unsupported',
        companyTemplate: {
          assetId: randomUUID(),
          revisionId: randomUUID(),
          digest: checksumA,
        },
      }),
    });
    const stalePng = makeFile({
      fileName: 'rebuilt.png',
      mediaType: 'image/png',
      checksum: checksumB,
      reference: makeReference({
        checksum: checksumA,
        status: 'archived',
        processing: 'unsupported',
      }),
    });

    const webp = makeFile({
      fileName: 'unsupported.webp',
      mediaType: 'image/webp',
      sizeBytes: 4096,
    });
    const mp4 = makeFile({
      fileName: 'clip.mp4',
      mediaType: 'video/mp4',
      sizeBytes: 4096,
    });
    const binary = makeFile({
      fileName: 'blob.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: 4096,
    });
    const oversizedPng = makeFile({
      fileName: 'huge.png',
      mediaType: 'image/png',
      sizeBytes: 20 * 1024 * 1024 + 1,
    });
    const archivedPng = makeFile({
      fileName: 'archived.png',
      mediaType: 'image/png',
      reference: makeReference({
        mediaType: 'image/png',
        status: 'archived',
        processing: 'ready',
      }),
    });
    const unsupportedRef = makeFile({
      fileName: 'bad-png.png',
      mediaType: 'image/png',
      reference: makeReference({
        mediaType: 'image/png',
        processing: 'unsupported',
        canReference: false,
        readCapabilities: { text: false, image: false, archive: false },
      }),
    });
    const failedRef = makeFile({
      fileName: 'failed.pdf',
      mediaType: 'application/pdf',
      reference: makeReference({
        mediaType: 'application/pdf',
        processing: 'failed',
        canReference: false,
        readCapabilities: { text: false, image: false, archive: false },
      }),
    });
    const uploadingRef = makeFile({
      fileName: 'uploading.pdf',
      mediaType: 'application/pdf',
      reference: makeReference({
        mediaType: 'application/pdf',
        processing: 'uploading',
        canReference: false,
        readCapabilities: { text: false, image: false, archive: false },
      }),
    });

    const files = [
      md,
      png,
      jpeg,
      pdf,
      docx,
      xlsx,
      pptx,
      zip,
      companyTemplate,
      stalePng,
      webp,
      mp4,
      binary,
      oversizedPng,
      archivedPng,
      unsupportedRef,
      failedRef,
      uploadingRef,
    ];
    ports.deliverables.mockResolvedValue({
      viewerId,
      files,
      employees: [],
      nextCursor: null,
    });

    const response = await GET(
      new Request(
        `https://allrice.test/api/v1/workbench/files?view=deliverables&workspaceId=${workspaceId}`,
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { quotableFileIds: string[] };
    expect(body.quotableFileIds).toEqual([
      md.objectId,
      png.objectId,
      jpeg.objectId,
      pdf.objectId,
      docx.objectId,
      xlsx.objectId,
      pptx.objectId,
      zip.objectId,
      companyTemplate.objectId,
      stalePng.objectId,
    ]);
  });

  it('applies the same shared quotableFileIds projection on the default catalog view', async () => {
    const png = makeFile({
      fileName: 'diagram.png',
      mediaType: 'image/png',
      sizeBytes: 64_000,
    });
    const pdf = makeFile({
      fileName: 'manual.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 512_000,
    });
    const webp = makeFile({
      fileName: 'avatar.webp',
      mediaType: 'image/webp',
      sizeBytes: 12_000,
    });

    ports.catalog.mockResolvedValue({
      files: [png, pdf, webp],
      truncated: false,
      options: {
        writable: true,
        maintenanceLevel: 'personal',
        departmentId: null,
        departments: [],
      },
    });

    const response = await GET(
      new Request(
        `https://allrice.test/api/v1/workbench/files?workspaceId=${workspaceId}`,
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { quotableFileIds: string[] };
    expect(body.quotableFileIds).toEqual([png.objectId, pdf.objectId]);
  });

  it('returns 401 when unauthenticated', async () => {
    ports.context.mockResolvedValue(null);
    const response = await GET(
      new Request(
        `https://allrice.test/api/v1/workbench/files?view=deliverables&workspaceId=${workspaceId}`,
      ),
    );
    expect(response.status).toBe(401);
    expect(ports.deliverables).not.toHaveBeenCalled();
  });
});
