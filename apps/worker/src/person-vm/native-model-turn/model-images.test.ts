import { Context } from '@deepseek-ai/cordis';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { modelBinding } from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  createProductionModelImages,
  prepareVisualReference,
} from './model-images.js';

it('scopes in-memory references to their model stream and honors the native target', async () => {
  const call = modelBinding();
  const other = modelBinding();
  const signal = new AbortController().signal;
  const bytes = await sharp({
    create: { width: 2800, height: 2500, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer();
  const raster = await prepareVisualReference(call, bytes, 'image/png', signal);
  expect(raster.ref.width).toBeLessThanOrEqual(2048);
  expect(raster.ref.width).toBeGreaterThan(2000);
  expect(raster.ref.width / raster.ref.height).toBeCloseTo(2800 / 2500, 2);
  const fallback = vi.fn(async () => {
    throw Error('unknown native attachment');
  });
  const images = createProductionModelImages(fallback);
  const context = new Context();
  try {
    await context.plugin(images.plugin).await();
    const store = context.attachments;
    async function* operation(): AsyncIterable<StreamChunk> {
      const target = {
        width: 320,
        height: 320,
        maxImageBytes: 8192,
        imageTargetBytes: 4096,
      };
      const result = await store.readImageRequest(raster.ref, target, signal);
      expect(result.width).toBeLessThanOrEqual(target.width);
      expect(result.height).toBeLessThanOrEqual(target.height);
      expect(result.data.byteLength).toBeLessThanOrEqual(target.maxImageBytes);
      expect(await sharp(result.data).metadata()).toMatchObject({
        width: result.width,
        height: result.height,
      });
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
    const ownedStream = images.stream(call, signal, operation, [raster]);
    const unrelatedStream = images.stream(other, signal, operation);
    const [active, unrelated] = await Promise.allSettled([
      ownedStream[Symbol.asyncIterator]().next(),
      unrelatedStream[Symbol.asyncIterator]().next(),
    ]);
    expect(active).toMatchObject({
      status: 'fulfilled',
      value: { value: { type: 'finish' } },
    });
    expect(unrelated).toMatchObject({
      status: 'rejected',
      reason: new Error('unknown native attachment'),
    });
    expect(fallback).toHaveBeenCalledExactlyOnceWith(
      other,
      raster.ref,
      expect.any(Object),
      signal,
    );
  } finally {
    await context.fiber.dispose();
  }
});

it('refuses a raster above the original intrinsic dimension ceiling', async () => {
  const png = await sharp({
    create: { width: 8193, height: 1, channels: 3, background: 'black' },
  })
    .png()
    .toBuffer();
  await expect(
    prepareVisualReference(
      modelBinding(),
      png,
      'image/png',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'REFERENCE_VISUAL_LIMIT' });
});
