import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isCommittedBrandMediaExportDeliverable } from './export-record.ts';

const sha = (char: string) => `sha256:${char.repeat(64)}`;

function sampleRecord() {
  const sessionId = randomUUID();
  const articleId = randomUUID();
  const bodyObj = randomUUID();
  const bodyVer = randomUUID();
  const mdObj = randomUUID();
  const mdVer = randomUUID();
  const pngObj = randomUUID();
  const pngVer = randomUUID();
  const jpgObj = randomUUID();
  const jpgVer = randomUUID();
  const record = {
    receipt: {
      articleId,
      articleRevision: 3,
      sessionId,
      deliverable: {
        objectId: mdObj,
        versionId: mdVer,
        seriesId: mdVer,
        fileName: '品牌发布稿.md',
        format: 'markdown',
        mediaType: 'text/markdown',
        sizeBytes: 512,
        checksum: sha('a'),
        role: 'article',
      },
      images: [
        {
          objectId: pngObj,
          versionId: pngVer,
          seriesId: pngVer,
          fileName: '品牌发布稿-封面图.png',
          format: 'png',
          mediaType: 'image/png',
          sizeBytes: 2048,
          checksum: sha('b'),
          role: 'cover',
        },
        {
          objectId: jpgObj,
          versionId: jpgVer,
          seriesId: jpgVer,
          fileName: '品牌发布稿-配图1.jpg',
          format: 'jpeg',
          mediaType: 'image/jpeg',
          sizeBytes: 4096,
          checksum: sha('c'),
          role: 'image',
        },
      ],
    },
    frozenSources: {
      body: {
        objectId: bodyObj,
        versionId: bodyVer,
        checksum: sha('d'),
      },
      images: [],
      references: [],
      topicReferences: [],
    },
  };
  return {
    record,
    mdCandidate: {
      id: mdVer,
      object_id: mdObj,
      series_id: mdVer,
      session_id: sessionId,
      file_name: '品牌发布稿.md',
      format: 'markdown',
      media_type: 'text/markdown',
      size_bytes: '512',
      checksum: sha('a'),
    },
    pngCandidate: {
      id: pngVer,
      object_id: pngObj,
      series_id: pngVer,
      session_id: sessionId,
      file_name: '品牌发布稿-封面图.png',
      format: 'png',
      media_type: 'image/png',
      size_bytes: 2048,
      checksum: sha('b'),
    },
    jpgCandidate: {
      id: jpgVer,
      object_id: jpgObj,
      series_id: jpgVer,
      session_id: sessionId,
      file_name: '品牌发布稿-配图1.jpg',
      format: 'jpeg',
      media_type: 'image/jpeg',
      size_bytes: '4096',
      checksum: sha('c'),
    },
  };
}

describe('isCommittedBrandMediaExportDeliverable', () => {
  it('accepts exact markdown, cover png, and gallery jpeg deliverables from a committed export receipt', () => {
    const { record, mdCandidate, pngCandidate, jpgCandidate } = sampleRecord();
    expect(isCommittedBrandMediaExportDeliverable(record, mdCandidate)).toBe(
      true,
    );
    expect(isCommittedBrandMediaExportDeliverable(record, pngCandidate)).toBe(
      true,
    );
    expect(isCommittedBrandMediaExportDeliverable(record, jpgCandidate)).toBe(
      true,
    );
    expect(
      isCommittedBrandMediaExportDeliverable(record, {
        ...pngCandidate,
        id: pngCandidate.id.toUpperCase(),
        object_id: pngCandidate.object_id.toUpperCase(),
        series_id: pngCandidate.series_id.toUpperCase(),
        session_id: pngCandidate.session_id.toUpperCase(),
      }),
    ).toBe(true);
  });

  it('rejects non-export request records and tampered deliverable or object metadata', () => {
    const { record, mdCandidate, pngCandidate } = sampleRecord();
    expect(
      isCommittedBrandMediaExportDeliverable(
        { kind: 'article', article: { id: randomUUID() } },
        mdCandidate,
      ),
    ).toBe(false);
    expect(isCommittedBrandMediaExportDeliverable(null, mdCandidate)).toBe(
      false,
    );
    expect(
      isCommittedBrandMediaExportDeliverable(
        { ...record, extra: true },
        mdCandidate,
      ),
    ).toBe(false);

    for (const patch of [
      { id: randomUUID() },
      { object_id: randomUUID() },
      { series_id: randomUUID() },
      { session_id: randomUUID() },
      { file_name: '篡改名.png' },
      { format: 'jpeg' },
      { media_type: 'image/jpeg' },
      { size_bytes: 2049 },
      { size_bytes: 0 },
      { checksum: sha('f') },
    ]) {
      expect(
        isCommittedBrandMediaExportDeliverable(record, {
          ...pngCandidate,
          ...patch,
        }),
      ).toBe(false);
    }

    const swappedRoles = structuredClone(record);
    swappedRoles.receipt.deliverable.role = 'cover';
    expect(
      isCommittedBrandMediaExportDeliverable(swappedRoles, mdCandidate),
    ).toBe(false);

    const badImageRole = structuredClone(record);
    badImageRole.receipt.images[0]!.role = 'article';
    expect(
      isCommittedBrandMediaExportDeliverable(badImageRole, pngCandidate),
    ).toBe(false);
  });
});
