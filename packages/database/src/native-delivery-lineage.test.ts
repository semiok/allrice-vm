import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CapturedDEntryDeliveryFile } from './d-entry-native-delivery.ts';
import { capturedScienceRevision } from './native-delivery-lineage.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH2QAAAAASUVORK5CYII=',
  'base64',
);

function file(
  path: string,
  format: CapturedDEntryDeliveryFile['format'],
  mediaType: string,
  bytes: Buffer,
): CapturedDEntryDeliveryFile {
  const id = randomUUID();
  return {
    path,
    format,
    bytes,
    prefix: 'delivery-prefix',
    requestId: id,
    object: {
      id,
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      ownerId: randomUUID(),
      mediaType,
      checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
      key: 'exports/' + id,
    },
  };
}

describe('native science delivery lineage', () => {
  const declaration = {
    seriesId: randomUUID(),
    parentVersionId: randomUUID(),
    replacesFeedbackIds: [randomUUID()],
  };
  const manifest = file(
    '/work/manifest.json',
    'json',
    'application/json',
    Buffer.from(JSON.stringify(declaration)),
  );

  it('binds the sole visual main file and the exact manifest object', () => {
    const figure = file('/work/revised.png', 'png', 'image/png', png);
    expect(capturedScienceRevision([manifest, figure])).toEqual({
      target: figure,
      manifest,
      provenance: {
        ...declaration,
        manifestObjectId: manifest.object.id,
        manifestChecksum: manifest.object.checksum,
      },
    });
  });

  it('rejects a document, archive, corrupt image, or ambiguous batch as the visual main file', () => {
    const figure = file('/work/revised.png', 'png', 'image/png', png);
    const archive = file(
      '/work/report.zip',
      'zip',
      'application/zip',
      Buffer.from('PK'),
    );
    const word = file(
      '/work/report.docx',
      'docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      Buffer.from('report'),
    );
    for (const offer of [
      [manifest, archive],
      [manifest, word],
      [manifest, figure, archive],
      [manifest, { ...figure, bytes: archive.bytes }],
    ]) {
      expect(() => capturedScienceRevision(offer)).toThrow(
        'invalid_annotation_state',
      );
    }
  });
});
