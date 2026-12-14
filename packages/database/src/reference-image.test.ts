import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  inspectReferenceImage,
  referenceReadCapabilities,
} from './reference-image.ts';
import { prepareReferenceImageBytes } from './reference-image-read.ts';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC',
  'base64',
);
describe('server-owned image eligibility facts', () => {
  it('checks static WebP for a visual quote and blocks durable tool attachment writes', async () => {
    const webp = Buffer.from(
      'UklGRh4AAABXRUJQVlA4TBEAAAAvDIACAAdQ2sqUrP+BiOh/AAA=',
      'base64',
    );
    const fact = inspectReferenceImage(webp)!;
    expect(fact).toMatchObject({
      mediaType: 'image/webp',
      width: 13,
      height: 11,
      static: true,
    });
    const published = {
      publication: true,
      available: true,
      textReady: false,
      definition: { referenceImageFacts: fact },
      checksum: fact.checksum,
      sizeBytes: webp.length,
    };
    expect(referenceReadCapabilities(published).image).toBe(false);
    expect(
      referenceReadCapabilities({ ...published, quoteOriginal: true }).image,
    ).toBe(true);
    const save = vi.fn();
    await expect(
      prepareReferenceImageBytes(
        webp,
        'static.webp',
        { deadlineAt: Date.now() + 30_000, route: vi.fn(), save },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'REFERENCE_READ_UNSUPPORTED' });
    expect(save).not.toHaveBeenCalled();
    expect(inspectReferenceImage(webp.subarray(0, -1))).toBeNull();
    const animated = Buffer.concat([
      webp,
      Buffer.from('414e494d00000000', 'hex'),
    ]);
    animated.writeUInt32LE(animated.length - 8, 4);
    expect(inspectReferenceImage(animated)).toBeNull();
  });
  it('recognizes complete JPEG bytes and rejects truncated, concatenated and multi-picture containers', () => {
    const jpeg = readFileSync(
      new URL('./fixtures/reference-image.jpg', import.meta.url),
    );
    expect(inspectReferenceImage(jpeg)).toMatchObject({
      mediaType: 'image/jpeg',
      width: 1,
      height: 1,
      static: true,
    });
    const mpo = Buffer.from('ffe200064d504600', 'hex');
    for (const bytes of [
      jpeg.subarray(0, jpeg.length - 1),
      Buffer.concat([jpeg, jpeg]),
      Buffer.concat([jpeg.subarray(0, 2), mpo, jpeg.subarray(2)]),
    ])
      expect(inspectReferenceImage(bytes)).toBeNull();
  });
  it('requires complete static container metadata within dimensions, pixels and bytes', () => {
    const fact = inspectReferenceImage(png);
    expect(fact).toMatchObject({
      mediaType: 'image/png',
      width: 1,
      height: 1,
      static: true,
    });
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(8193, 16);
    const pixelLimit = Buffer.from(png);
    pixelLimit.writeUInt32BE(8192, 16);
    pixelLimit.writeUInt32BE(8192, 20);
    const animation = Buffer.alloc(20);
    animation.writeUInt32BE(8);
    animation.write('acTL', 4);
    for (const value of [
      Buffer.from('fake.png'),
      png.subarray(0, 30),
      png.subarray(0, png.length - 1),
      oversized,
      pixelLimit,
      Buffer.alloc(20 * 1024 * 1024 + 1),
      Buffer.concat([png.subarray(0, 33), animation, png.subarray(33)]),
    ])
      expect(inspectReferenceImage(value)).toBeNull();
  });
  it('never promotes unverified MIME, stale facts, revoked copies or legacy images', () => {
    const fact = inspectReferenceImage(png)!;
    const input = {
      publication: true,
      available: true,
      textReady: false,
      definition: { referenceImageFacts: fact },
      checksum: fact.checksum,
      sizeBytes: png.length,
    };
    expect(referenceReadCapabilities(input)).toEqual({
      text: false,
      image: true,
      archive: false,
    });
    for (const patch of [
      { definition: {} },
      { checksum: `sha256:${'a'.repeat(64)}` },
      { available: false },
      { publication: false },
      { sizeBytes: png.length + 1 },
    ])
      expect(referenceReadCapabilities({ ...input, ...patch }).image).toBe(
        false,
      );
    expect(
      referenceReadCapabilities({
        ...input,
        definition: {},
        publication: false,
        textReady: true,
      }).text,
    ).toBe(true);
    expect(
      referenceReadCapabilities({
        ...input,
        publication: false,
        bound: true,
        textReady: true,
      }),
    ).toEqual({
      text: false,
      image: true,
      archive: false,
    });
    expect(
      referenceReadCapabilities({
        ...input,
        publication: true,
        textReady: true,
      }),
    ).toEqual({
      text: false,
      image: true,
      archive: false,
    });
  });
});
