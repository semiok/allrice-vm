import {
  isFileArchiveContainer,
  openReferenceArchive,
  FileArchiveError,
} from '@allrice/file-archives';
import { createHash } from 'node:crypto';
import {
  ReferenceImageFactsSchema,
  ReferenceArchiveFactsSchema,
  referenceImagePolicy,
  type ReferenceImageFacts,
} from '@allrice/contracts';

function isReferenceWebp(bytes: Buffer) {
  return (
    bytes.length >= 12 &&
    bytes.readUInt32BE(0) === 0x52494646 && // RIFF
    bytes.readUInt32BE(8) === 0x57454250 // WEBP
  );
}

function webpDimensions(bytes: Buffer) {
  if (bytes.readUInt32LE(4) !== bytes.length - 8) return;
  let canvas: { width: number; height: number } | undefined;
  let frame: typeof canvas;
  for (let at = 12; at < bytes.length;) {
    const data = at + 8;
    if (data > bytes.length) return;
    const size = bytes.readUInt32LE(at + 4);
    const next = data + size + (size % 2);
    if (next > bytes.length) return;
    const kind = bytes.toString('latin1', at, at + 4);
    if (kind === 'ANIM' || kind === 'ANMF') return;
    if (kind === 'VP8X') {
      if (at !== 12 || size !== 10 || bytes[data]! & 0x02) return;
      canvas = {
        width: bytes.readUIntLE(data + 4, 3) + 1,
        height: bytes.readUIntLE(data + 7, 3) + 1,
      };
    } else if (kind === 'VP8 ') {
      if (
        frame ||
        size <= 10 ||
        bytes[data]! & 1 ||
        bytes.readUIntBE(data + 3, 3) !== 0x9d012a
      )
        return;
      frame = {
        width: bytes.readUInt16LE(data + 6) & 0x3fff,
        height: bytes.readUInt16LE(data + 8) & 0x3fff,
      };
    } else if (kind === 'VP8L') {
      if (frame || size <= 5 || bytes[data] !== 0x2f) return;
      const header = bytes.readUInt32LE(data + 1);
      if (header >>> 29) return;
      frame = {
        width: (header & 0x3fff) + 1,
        height: ((header >>> 14) & 0x3fff) + 1,
      };
    }
    at = next;
  }
  if (
    canvas &&
    (canvas.width !== frame?.width || canvas.height !== frame.height)
  )
    return;
  return frame;
}

/** Bounded container inspection only. The public DSH store owns full decode,
 * normalization and durable image identity at the actual tool read. */
export function inspectReferenceImage(
  bytes: Buffer,
  enforceLimits = true,
): ReferenceImageFacts | null {
  if (
    !bytes.length ||
    (enforceLimits && bytes.length > referenceImagePolicy.maximumBytes)
  )
    return null;
  let mediaType: ReferenceImageFacts['mediaType'],
    width = 0,
    height = 0;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    mediaType = 'image/png';
    if (
      bytes.length < 33 ||
      bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('ascii', 12, 16) !== 'IHDR'
    )
      return null;
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
    let end = false,
      hasImageData = false;
    for (let at = 8; at < bytes.length;) {
      if (at + 12 > bytes.length) return null;
      const size = bytes.readUInt32BE(at),
        kind = bytes.toString('ascii', at + 4, at + 8);
      if (
        size > bytes.length - at - 12 ||
        kind === 'acTL' ||
        kind === 'fcTL' ||
        kind === 'fdAT'
      )
        return null;
      if (kind === 'IDAT') hasImageData = true;
      if (kind === 'IHDR' && at !== 8) return null;
      at += size + 12;
      if (kind === 'IEND') {
        end = size === 0 && at === bytes.length;
        break;
      }
    }
    if (!end || !hasImageData) return null;
  } else if (bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8) {
    mediaType = 'image/jpeg';
    let scan = false,
      inScan = false,
      ended = false;
    for (let at = 2; at < bytes.length;) {
      if (inScan) {
        while (at < bytes.length && bytes[at] !== 0xff) at++;
      }
      if (bytes[at++] !== 0xff) return null;
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++];
      if (marker === undefined) return null;
      if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)))
        continue;
      if (marker === 0xd9) {
        ended = at === bytes.length;
        break;
      }
      if (marker === 0 || marker === 0xd8) return null;
      inScan = false;
      if (at + 2 > bytes.length) return null;
      const size = bytes.readUInt16BE(at);
      if (size < 2 || size > bytes.length - at) return null;
      if (
        marker === 0xe2 &&
        bytes.toString('ascii', at + 2, at + 6) === 'MPF\0'
      )
        return null;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (size < 8 || width || height) return null;
        height = bytes.readUInt16BE(at + 3);
        width = bytes.readUInt16BE(at + 5);
      }
      at += size;
      if (marker === 0xda) {
        scan = true;
        inScan = true;
      }
    }
    if (!scan || !ended) return null;
  } else if (isReferenceWebp(bytes)) {
    const dimensions = webpDimensions(bytes);
    if (!dimensions) return null;
    mediaType = 'image/webp';
    ({ width, height } = dimensions);
  } else return null;
  if (
    !width ||
    !height ||
    (enforceLimits &&
      (width > referenceImagePolicy.maximumDimension ||
        height > referenceImagePolicy.maximumDimension ||
        width * height > referenceImagePolicy.maximumPixels))
  )
    return null;
  return {
    checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    mediaType,
    width,
    height,
    static: true,
  };
}

export function referenceReadCapabilities(input: {
  publication: boolean;
  bound?: boolean;
  available: boolean;
  textReady: boolean;
  quoteOriginal?: boolean;
  definition: unknown;
  checksum: string;
  sizeBytes: number;
}) {
  const definition = input.definition as {
    referenceImageFacts?: unknown;
    referenceArchiveFacts?: unknown;
  } | null;
  const fact = ReferenceImageFactsSchema.safeParse(
    definition?.referenceImageFacts,
  );
  const validImageFacts =
    fact.success &&
    fact.data.checksum === input.checksum &&
    fact.data.sizeBytes === input.sizeBytes &&
    input.sizeBytes <= referenceImagePolicy.maximumBytes &&
    fact.data.width <= referenceImagePolicy.maximumDimension &&
    fact.data.height <= referenceImagePolicy.maximumDimension &&
    fact.data.width * fact.data.height <= referenceImagePolicy.maximumPixels;
  // The Broker image capability uses the durable PNG/JPEG attachment path.
  const image =
    (input.publication || !!input.bound) &&
    input.available &&
    validImageFacts &&
    (fact.data.mediaType !== 'image/webp' ||
      (input.publication && input.quoteOriginal === true));
  const archiveFact = ReferenceArchiveFactsSchema.safeParse(
    definition?.referenceArchiveFacts,
  );
  const validArchiveFacts =
    archiveFact.success &&
    archiveFact.data.checksum === input.checksum &&
    archiveFact.data.sizeBytes === input.sizeBytes;
  const archive =
    (input.publication || !!input.bound) &&
    input.available &&
    validArchiveFacts;
  return {
    text:
      input.available &&
      input.textReady &&
      !validImageFacts &&
      !validArchiveFacts,
    image,
    archive,
  };
}

export async function inspectReferenceArchive(bytes: Buffer) {
  if (!isFileArchiveContainer(bytes)) return null;
  try {
    const archive = await openReferenceArchive(bytes);
    archive.close();
    return ReferenceArchiveFactsSchema.parse({
      checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length,
      mediaType: 'application/zip',
    });
  } catch (error) {
    if (error instanceof FileArchiveError) return null;
    throw error;
  }
}
