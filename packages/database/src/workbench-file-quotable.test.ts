import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  REFERENCE_UPLOAD_MAX_BYTES,
  referenceImagePolicy,
} from '@allrice/contracts';
import { referenceArchivePolicy } from '@allrice/file-archives';
import {
  isQuotableReferenceSource,
  isWorkbenchFileQuotable,
  quotableWorkbenchFileIds,
  type QuotableWorkbenchFileInput,
} from './workbench-file-quotable.ts';

const checksum = `sha256:${'a'.repeat(64)}` as const;
const staleChecksum = `sha256:${'b'.repeat(64)}` as const;

const makeFile = (
  patch: Partial<QuotableWorkbenchFileInput & { objectId: string }> = {},
) => ({
  objectId: randomUUID(),
  mediaType: 'text/markdown',
  sizeBytes: 128,
  checksum,
  reference: null,
  ...patch,
});

const makeReference = (
  patch: Partial<NonNullable<QuotableWorkbenchFileInput['reference']>> = {},
): NonNullable<QuotableWorkbenchFileInput['reference']> => ({
  sourceId: randomUUID(),
  revisionId: randomUUID(),
  revision: 1,
  ownership: {
    scope: 'personal',
    organizationId: randomUUID(),
    ownerId: randomUUID(),
  },
  fileName: 'sample',
  purpose: '',
  checksum,
  sizeBytes: 128,
  mediaType: 'text/markdown',
  status: 'active',
  processing: 'saved',
  failure: null,
  canMaintain: true,
  createdAt: new Date().toISOString(),
  origin: null,
  ...patch,
});

describe('isQuotableReferenceSource', () => {
  it.each([
    { mediaType: 'text/plain', sizeBytes: 1 },
    { mediaType: 'text/markdown', sizeBytes: 2_000_000 },
    { mediaType: 'application/json', sizeBytes: 1024 },
    { mediaType: 'text/csv', sizeBytes: 512 },
    { mediaType: 'application/pdf', sizeBytes: 20 * 1024 * 1024 },
    {
      mediaType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 20 * 1024 * 1024,
    },
    {
      mediaType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 4096,
    },
    {
      mediaType:
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      sizeBytes: 8192,
    },
    { mediaType: 'image/png', sizeBytes: referenceImagePolicy.maximumBytes },
    { mediaType: 'image/jpeg', sizeBytes: 1024 },
    {
      mediaType: 'application/zip',
      sizeBytes: referenceArchivePolicy.maximumBytes,
    },
  ])('accepts supported source $mediaType ($sizeBytes bytes)', (source) => {
    expect(isQuotableReferenceSource(source)).toBe(true);
  });

  it.each([
    { mediaType: 'text/markdown', sizeBytes: 0 },
    { mediaType: 'text/markdown', sizeBytes: -1 },
    { mediaType: 'text/markdown', sizeBytes: Number.NaN },
    { mediaType: 'text/plain', sizeBytes: 2_000_001 },
    { mediaType: 'application/pdf', sizeBytes: 20 * 1024 * 1024 + 1 },
    {
      mediaType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 20 * 1024 * 1024 + 1,
    },
    { mediaType: 'image/png', sizeBytes: 0 },
    {
      mediaType: 'image/png',
      sizeBytes: referenceImagePolicy.maximumBytes + 1,
    },
    {
      mediaType: 'image/jpeg',
      sizeBytes: referenceImagePolicy.maximumBytes + 1,
    },
    { mediaType: 'application/zip', sizeBytes: 0 },
    {
      mediaType: 'application/zip',
      sizeBytes: REFERENCE_UPLOAD_MAX_BYTES + 1,
    },
    { mediaType: 'image/webp', sizeBytes: 1024 },
    { mediaType: 'image/gif', sizeBytes: 1024 },
    { mediaType: 'image/svg+xml', sizeBytes: 1024 },
    { mediaType: 'video/mp4', sizeBytes: 1024 },
    { mediaType: 'audio/mpeg', sizeBytes: 1024 },
    { mediaType: 'application/octet-stream', sizeBytes: 1024 },
  ])(
    'rejects unsupported or oversized source $mediaType ($sizeBytes bytes)',
    (source) => {
      expect(isQuotableReferenceSource(source)).toBe(false);
    },
  );
});

describe('isWorkbenchFileQuotable & quotableWorkbenchFileIds', () => {
  it('preserves companyTemplate, archived, ready, unsupported/failed/uploading, and stale checksum rules', () => {
    expect(
      isWorkbenchFileQuotable(
        makeFile({
          mediaType: 'application/octet-stream',
          reference: makeReference({
            companyTemplate: {
              assetId: randomUUID(),
              revisionId: randomUUID(),
              digest: checksum,
            },
            processing: 'unsupported',
          }),
        }),
      ),
    ).toBe(true);

    expect(
      isWorkbenchFileQuotable(
        makeFile({
          mediaType: 'image/png',
          reference: makeReference({ status: 'archived', processing: 'ready' }),
        }),
      ),
    ).toBe(false);

    expect(
      isWorkbenchFileQuotable(
        makeFile({
          mediaType: 'application/octet-stream',
          reference: makeReference({ processing: 'ready' }),
        }),
      ),
    ).toBe(true);

    for (const processing of ['unsupported', 'failed', 'uploading'] as const) {
      expect(
        isWorkbenchFileQuotable(
          makeFile({
            mediaType: 'image/png',
            reference: makeReference({ processing }),
          }),
        ),
      ).toBe(false);
    }

    expect(
      isWorkbenchFileQuotable(
        makeFile({
          mediaType: 'image/png',
          reference: makeReference({ processing: 'saved' }),
        }),
      ),
    ).toBe(true);

    // A stale reference for an older checksum does not block quoting a newer PNG/PDF.
    expect(
      isWorkbenchFileQuotable(
        makeFile({
          mediaType: 'image/png',
          reference: makeReference({
            checksum: staleChecksum,
            processing: 'unsupported',
          }),
        }),
      ),
    ).toBe(true);
  });

  it('keeps ?mention=1 semantics unchanged for text/document/zip mentions', () => {
    expect(
      isWorkbenchFileQuotable(makeFile({ mediaType: 'text/html' }), {
        mention: true,
      }),
    ).toBe(true);
    expect(
      isWorkbenchFileQuotable(makeFile({ mediaType: 'application/zip' }), {
        mention: true,
      }),
    ).toBe(true);
    expect(
      isWorkbenchFileQuotable(makeFile({ mediaType: 'image/png' }), {
        mention: true,
      }),
    ).toBe(false);
    expect(
      isWorkbenchFileQuotable(
        makeFile({ mediaType: 'application/zip', sizeBytes: -1 }),
        { mention: true },
      ),
    ).toBe(false);
    expect(
      isWorkbenchFileQuotable(
        makeFile({ mediaType: 'application/zip', sizeBytes: Number.NaN }),
        { mention: true },
      ),
    ).toBe(false);
  });

  it('filters quotableWorkbenchFileIds accurately across mixed deliverables', () => {
    const md = makeFile({ mediaType: 'text/markdown' });
    const png = makeFile({ mediaType: 'image/png', sizeBytes: 4096 });
    const pdf = makeFile({ mediaType: 'application/pdf', sizeBytes: 8192 });
    const webp = makeFile({ mediaType: 'image/webp', sizeBytes: 2048 });
    const bin = makeFile({
      mediaType: 'application/octet-stream',
      sizeBytes: 512,
    });
    expect(quotableWorkbenchFileIds([md, png, pdf, webp, bin])).toEqual([
      md.objectId,
      png.objectId,
      pdf.objectId,
    ]);
  });
});
