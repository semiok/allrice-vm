import { createLinkedAbortSignal } from '@allrice/person-vm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import AttachmentStore, {
  AttachmentId,
  ImageVariantId,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type ImageRequestTarget,
  type RequestImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment';
import {
  prepareImageFile,
  requestImageVariantId,
} from '@deepseek-ai/dsh-attachment-local';
import sharp from 'sharp';
import {
  referenceImageMediaTypes,
  referenceImagePolicy,
} from '@allrice/contracts';
import { inspectReferenceImage } from '@allrice/database';
import { z } from 'zod';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  ModelGatewayError,
  maxModelInputBytes,
  type ModelCallBinding,
  type ModelVisualReference,
  type DshGatewayStreamScope,
} from '@allrice/model-gateway';

export const visualReferenceDimension = 2048;
const visualReferenceBytes = Math.floor(maxModelInputBytes / 6);
const imageLimits: ImageAttachmentLimits = {
  maxImageBytes: referenceImagePolicy.maximumBytes,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: referenceImagePolicy.maximumPixels,
  maxImageDimension: referenceImagePolicy.maximumDimension,
  mediaTypes: [...referenceImageMediaTypes, 'image/gif'],
};

async function prepareRaster(
  data: Uint8Array,
  mediaType: ImageAttachmentRef['mediaType'],
  maxDimension: number,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ModelVisualReference> {
  for (const side of [
    maxDimension,
    Math.max(1, Math.floor(maxDimension / 2)),
  ]) {
    signal.throwIfAborted();
    const prepared = await prepareImageFile({ data, mediaType }, imageLimits, {
      maxDimension: side,
      maxPixels: side * side,
      maxBytes,
    });
    signal.throwIfAborted();
    if (prepared.ref.bytes <= maxBytes) return prepared;
  }
  throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
}

export async function prepareVisualReference(
  binding: ModelCallBinding,
  data: Buffer,
  expectedType: string | undefined,
  signal: AbortSignal,
): Promise<ModelVisualReference> {
  const facts = inspectReferenceImage(data, false);
  if (
    !facts ||
    (expectedType !== undefined && facts.mediaType !== expectedType)
  )
    throw new ModelGatewayError('REFERENCE_VISUAL_INVALID');
  if (
    facts.width > imageLimits.maxImageDimension ||
    facts.height > imageLimits.maxImageDimension ||
    facts.width * facts.height > imageLimits.maxImagePixels
  )
    throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
  try {
    const raster = await prepareRaster(
      data,
      facts.mediaType,
      visualReferenceDimension,
      visualReferenceBytes,
      signal,
    );
    // A Host-only identity minted for this attempt. The publication object ID
    // and native Guest attachment namespace never participate in lookup.
    const id = createHash('sha256')
      .update(binding.native.callId)
      .update(randomUUID())
      .update(raster.ref.attachmentId)
      .digest('hex');
    return {
      data: raster.data,
      ref: { ...raster.ref, attachmentId: AttachmentId('sha256:' + id) },
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ModelGatewayError) throw error;
    throw new ModelGatewayError('REFERENCE_VISUAL_INVALID', { cause: error });
  }
}

async function readVisualReference(
  image: ModelVisualReference,
  target: ImageRequestTarget,
  signal: AbortSignal,
): Promise<RequestImageAttachment> {
  const { ref, data } = image;
  const maxBytes = Math.min(target.maxImageBytes, ref.bytes);
  const preferredBytes = Math.min(target.imageTargetBytes, maxBytes);
  const scale = Math.min(
    1,
    target.width / ref.width,
    target.height / ref.height,
  );
  const raster =
    scale === 1 && ref.bytes <= preferredBytes
      ? image
      : await prepareRaster(
          data,
          ref.mediaType,
          Math.max(1, Math.floor(Math.max(ref.width, ref.height) * scale)),
          preferredBytes,
          signal,
        ).catch((error: unknown) => {
          signal.throwIfAborted();
          if (
            preferredBytes === maxBytes ||
            !(error instanceof ModelGatewayError) ||
            error.code !== 'REFERENCE_VISUAL_LIMIT'
          )
            throw error;
          return prepareRaster(
            data,
            ref.mediaType,
            Math.max(1, Math.floor(Math.max(ref.width, ref.height) * scale)),
            maxBytes,
            signal,
          );
        });
  const { width, height, mediaType, bytes } = raster.ref;
  if (width > target.width || height > target.height)
    throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
  const { hasAlpha } = await sharp(raster.data).metadata();
  signal.throwIfAborted();
  return {
    attachment: ref,
    data: raster.data,
    width,
    height,
    mediaType,
    bytes,
    hasAlpha,
    variantId: requestImageVariantId(ref, target, {
      minShrinkFactor: 1.1,
      byteHeadroom: 0.95,
    }),
    depth: 'uchar',
    space: 'srgb',
  };
}

export type ReadProductionModelImage = (
  binding: ModelCallBinding,
  ref: ImageAttachmentRef,
  target: ImageRequestTarget | null,
  signal: AbortSignal,
) => Promise<RequestImageAttachment | StoredImageAttachment>;

/** PiAi reads a Host-prepared image in this stream's scope, or resolves an
 * ordinary native attachment against the Guest session's durable proof. */
export function createProductionModelImages(read: ReadProductionModelImage): {
  plugin: new (ctx: Context) => AttachmentStore;
  stream: DshGatewayStreamScope;
} {
  const operations = new AsyncLocalStorage<{
    binding: ModelCallBinding;
    signal: AbortSignal;
    visualReferences: readonly ModelVisualReference[] | undefined;
  }>();
  async function readCurrent(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget | null,
    caller?: AbortSignal,
  ) {
    const current = operations.getStore();
    if (!current) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    using activeLink = caller
      ? createLinkedAbortSignal([caller, current.signal])
      : undefined;
    const active = activeLink?.signal ?? current.signal;
    active.throwIfAborted();
    const visual = current.visualReferences?.find(
      (image) => image.ref.attachmentId === ref.attachmentId,
    );
    if (visual) {
      if (!sameImage(visual.ref, ref))
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      return target ? readVisualReference(visual, target, active) : visual;
    }
    const result = await read(current.binding, ref, target, active);
    active.throwIfAborted();
    return result;
  }
  class NativeModelImageStore extends AttachmentStore {
    readonly imageLimits = imageLimits;
    async validateImage(): Promise<void> {
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    }
    async saveImage(): Promise<ImageAttachmentRef> {
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    }
    async readImage(ref: ImageAttachmentRef, signal?: AbortSignal) {
      const result = await readCurrent(ref, null, signal);
      if (!('ref' in result)) throw new ModelGatewayError('PROVIDER_FAILED');
      return result;
    }
    override async readImageRequest(
      ref: ImageAttachmentRef,
      target: ImageRequestTarget,
      signal?: AbortSignal,
    ) {
      const result = await readCurrent(ref, target, signal);
      if (!('variantId' in result))
        throw new ModelGatewayError('PROVIDER_FAILED');
      return result;
    }
  }

  return {
    plugin: NativeModelImageStore,
    stream(
      binding: ModelCallBinding,
      signal: AbortSignal,
      operation: () => AsyncIterable<StreamChunk>,
      visualReferences?: readonly ModelVisualReference[],
    ): AsyncIterable<StreamChunk> {
      return {
        [Symbol.asyncIterator]() {
          const scope = { binding, signal, visualReferences };
          const iterator = operations.run(scope, () =>
            operation()[Symbol.asyncIterator](),
          );
          return {
            next: () => operations.run(scope, () => iterator.next()),
            return: () =>
              operations.run(scope, async () =>
                iterator.return
                  ? iterator.return()
                  : { done: true as const, value: undefined },
              ),
          };
        },
      };
    },
  };
}

const imageSize = z
  .number()
  .int()
  .positive()
  .max(20 * 1024 * 1024);
const dimension = z.number().int().positive().max(8192);
const imageWire = z.object({
  attachment: z.unknown(),
  data: z.string(),
  variantId: z.string().min(1).max(256),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  bytes: imageSize,
  width: dimension,
  height: dimension,
  depth: z.literal('uchar'),
  space: z.literal('srgb'),
  hasAlpha: z.boolean(),
});

function sameImage(actual: unknown, ref: ImageAttachmentRef) {
  if (!actual || typeof actual !== 'object') return false;
  const value = actual as Record<string, unknown>;
  return (
    ['attachmentId', 'bytes', 'mediaType', 'width', 'height'] as const
  ).every((key) => value[key] === ref[key]);
}

function decode(data: string, size: number) {
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length !== size || buffer.toString('base64') !== data)
    throw new ModelGatewayError('PROVIDER_FAILED');
  return buffer;
}

export function decodeProductionModelImage(
  text: string | null,
  ref: ImageAttachmentRef,
  target: ImageRequestTarget | null,
): StoredImageAttachment | RequestImageAttachment {
  if (!text) throw new ModelGatewayError('AUTHORIZATION_DENIED');
  const parsed: unknown = JSON.parse(text);
  if (!target) {
    const original = z
      .object({ ref: z.unknown(), data: z.string() })
      .parse(parsed);
    if (
      !sameImage(original.ref, ref) ||
      !imageSize.safeParse(ref.bytes).success
    )
      throw new ModelGatewayError('PROVIDER_FAILED');
    return { ref, data: decode(original.data, ref.bytes) };
  }
  const image = imageWire.parse(parsed);
  if (
    !sameImage(image.attachment, ref) ||
    image.bytes > target.maxImageBytes ||
    image.width > Math.min(target.width, ref.width) ||
    image.height > Math.min(target.height, ref.height)
  )
    throw new ModelGatewayError('PROVIDER_FAILED');
  return {
    ...image,
    attachment: ref,
    variantId: ImageVariantId(image.variantId),
    data: decode(image.data, image.bytes),
  };
}
