import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import {
  OfficeKit,
  OfficeKitError,
  OfficeSourceKey,
  type OfficeExtension,
  type OfficeKitPriority,
  type OfficeKitResult,
} from '@deepseek-ai/dsh-office-kit';
import {
  officePreviewFontDirectories,
  officePreviewFontKey,
} from './font-directories.ts';
import {
  configuredOfficePreviewCache,
  officePreviewCacheKey,
} from './preview-cache.ts';
import { previewWarmupDocument } from './preview-warmup-document.ts';

const providerSlot = Symbol.for('@allrice/office-runtime/preview-provider');
const maxInputBytes = 50 * 1024 * 1024;
const backgroundBudgetMs = 75_000;

type PreviewInput = {
  objectId: string;
  checksum: string;
  sizeBytes: number;
  format: OfficeExtension;
  read: (signal: AbortSignal, maximum: number) => Promise<Uint8Array>;
  signal?: AbortSignal;
  priority?: OfficeKitPriority;
};

type PreviewRuntime = {
  readonly lifetime: AbortController;
  readonly cache: ReturnType<typeof configuredOfficePreviewCache>;
  readonly scheduled: Set<Promise<void>>;
  fonts?: Promise<string[]>;
  cacheIdentity?: Promise<
    { engineVersion: string; fontDirsKey: string } | undefined
  >;
  provider?: Promise<{ service: OfficeKit; dispose: () => Promise<void> }>;
  warmup?: Promise<void>;
  closing?: Promise<void>;
};

const host = globalThis as typeof globalThis & {
  [providerSlot]?: PreviewRuntime;
};

function runtime() {
  return (host[providerSlot] ??= {
    lifetime: new AbortController(),
    cache: configuredOfficePreviewCache(),
    scheduled: new Set(),
  });
}

function fontDirectories(state: PreviewRuntime) {
  return (state.fonts ??= officePreviewFontDirectories().catch((error) => {
    state.fonts = undefined;
    throw error;
  }));
}

async function persistentIdentity(state: PreviewRuntime) {
  const require = createRequire(import.meta.url);
  const fromProvider = createRequire(
    require.resolve('@deepseek-ai/dsh-office-kit'),
  );
  const provider = require('@deepseek-ai/dsh-office-kit/package.json');
  const kit = fromProvider('@deepseek-ai/libreoffice-kit/package.json');
  return {
    engineVersion: JSON.stringify([
      provider.version,
      kit.version,
      process.platform,
      process.arch,
    ]),
    fontDirsKey: await officePreviewFontKey(await fontDirectories(state)),
  };
}

function cacheIdentity(state: PreviewRuntime) {
  if (state.cache)
    return (state.cacheIdentity ??= persistentIdentity(state).catch(() => {
      state.cacheIdentity = undefined;
      return undefined;
    }));
}

function provider(state: PreviewRuntime) {
  return (state.provider ??= (async () => {
    const fonts = await fontDirectories(state);
    state.lifetime.signal.throwIfAborted();
    const context = new Context();
    const plugin = context.plugin(OfficeKit, {
      fontDirectories: fonts,
      maxCachedEntries: 32,
      maxCachedBytes: 256 * 1024 * 1024,
      maxConcurrentConversions: 4,
      maxBackgroundConversions: 1,
    });
    try {
      await plugin.await();
    } catch (error) {
      await plugin.dispose().catch(() => {});
      throw error;
    }
    return { service: context.officeKit, dispose: plugin.dispose };
  })().catch((error) => {
    state.provider = undefined;
    throw error;
  }));
}

/** Call only with an authorized, immutable object and its registered checksum.
 * The disk cache may fulfill the read while the caller's final authorization
 * is still required. DSH owns conversion queues and independent cancellation. */
export async function previewOfficePdf(
  input: PreviewInput,
): Promise<OfficeKitResult> {
  const state = runtime();
  state.lifetime.signal.throwIfAborted();
  input.signal?.throwIfAborted();
  if (input.sizeBytes > maxInputBytes)
    throw new OfficeKitError(
      'input-too-large',
      'The Office source exceeds maxInputBytes.',
    );

  const identity = await cacheIdentity(state);
  const key =
    identity &&
    officePreviewCacheKey(input, identity.engineVersion, identity.fontDirsKey);
  const cached = key && (await state.cache?.read(key, input.signal));
  input.signal?.throwIfAborted();
  state.lifetime.signal.throwIfAborted();
  if (cached) return cached;

  const { service } = await provider(state);
  const result = await service.convert(
    {
      extension: input.format,
      priority: input.priority ?? 'foreground',
      source: {
        key: OfficeSourceKey(`allrice-object:${input.objectId}`),
        version: input.checksum,
        bytes: input.sizeBytes,
        read: async (signal, maximum) => ({
          bytes: await input.read(signal, maximum),
          version: input.checksum,
        }),
      },
    },
    input.signal,
  );
  if (key) state.cache?.write(key, result);
  return result;
}

/** Schedule a real, tiny conversion in DSH's background lane. Cordis plugin
 * construction alone does not initialize the Kit converter or font snapshot. */
export function warmOfficePreviewRuntime(): Promise<void> {
  if (
    process.env.NODE_ENV === 'test' ||
    process.env.ALLRICE_OFFICE_PREVIEW_WARMUP === 'off'
  )
    return Promise.resolve();
  const state = runtime();
  return (state.warmup ??= (async () => {
    const signal = AbortSignal.any([
      state.lifetime.signal,
      AbortSignal.timeout(backgroundBudgetMs),
    ]);
    await setImmediate(undefined, { signal });
    void cacheIdentity(state);
    const { service } = await provider(state);
    const bytes = Buffer.from(previewWarmupDocument, 'base64');
    await service.convert(
      {
        extension: 'docx',
        priority: 'background',
        source: {
          key: OfficeSourceKey('allrice-preview-warmup'),
          version: '1',
          bytes: bytes.length,
          read: async () => ({ bytes, version: '1' }),
        },
      },
      signal,
    );
  })().catch((error) => {
    if (!state.lifetime.signal.aborted)
      console.warn('[office-preview] warmup failed', {
        code: error instanceof OfficeKitError ? error.code : 'unavailable',
      });
  }));
}

/** Only for a publication that has already committed. No source bytes are
 * retained in the speculative queue and saturation is invisible to callers. */
export function scheduleOfficePreview(
  input: Omit<PreviewInput, 'priority' | 'signal'>,
) {
  const state = runtime();
  if (
    !state.cache ||
    state.lifetime.signal.aborted ||
    input.sizeBytes > maxInputBytes ||
    state.scheduled.size >= 8
  )
    return;
  const task = (async () => {
    const signal = AbortSignal.any([
      state.lifetime.signal,
      AbortSignal.timeout(backgroundBudgetMs),
    ]);
    await setImmediate(undefined, { signal });
    await previewOfficePdf({ ...input, priority: 'background', signal });
  })()
    .catch(() => {})
    .finally(() => state.scheduled.delete(task));
  state.scheduled.add(task);
}

export function closeOfficePreviewRuntime() {
  const state = runtime();
  return (state.closing ??= (async () => {
    state.lifetime.abort();
    const [disposed] = await Promise.allSettled([
      state.provider
        ?.catch(() => undefined)
        .then((instance) => instance?.dispose()),
      state.warmup,
      ...state.scheduled,
    ]);
    await state.cache?.whenIdle();
    if (disposed.status === 'rejected') throw disposed.reason;
  })());
}
