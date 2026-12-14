import process from 'node:process';
import type * as Fs from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type * as OfficeToPdfModule from '@deepseek-ai/dsh-office-to-pdf';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  readdir: vi.fn(),
  plugin: vi.fn(),
  convert: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof Fs>()),
  readdir: ports.readdir,
}));
vi.mock('@deepseek-ai/dsh-office-to-pdf', async (original) => ({
  ...(await original<typeof OfficeToPdfModule>()),
  OfficeToPdf: class {},
  OfficeSourceKey: (value: string) => value,
}));
vi.mock('@deepseek-ai/cordis', () => ({
  Context: class {
    officeToPdf = { convert: ports.convert };
    plugin(plugin: unknown, config: unknown) {
      ports.plugin(plugin, config);
      return { await: async () => {}, dispose: async () => {} };
    }
  },
}));
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const providerSlot = Symbol.for('@allrice/office-runtime/preview-provider');
const host = globalThis as Record<symbol, unknown>;
const providerLimits = {
  maxCachedEntries: 32,
  maxCachedBytes: 256 * 1024 * 1024,
  maxConcurrentConversions: 4,
  maxBackgroundConversions: 1,
};
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  delete host[providerSlot];
  ports.readdir.mockResolvedValue([]);
  ports.convert.mockResolvedValue({ pdf: Uint8Array.of(1), missingFonts: [] });
});
afterEach(() => {
  delete host[providerSlot];
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.unstubAllEnvs();
});

async function open(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform });
  const { previewOfficePdf } = await import('./preview.js');
  const signal = new AbortController().signal;
  await previewOfficePdf({
    objectId: 'immutable-object',
    checksum: 'sha256:version',
    sizeBytes: 3,
    format: 'docx',
    signal,
    read: async () => Uint8Array.of(1, 2, 3),
  });
  return signal;
}

it('opens a DOCX with explicit Mac system and MobileAsset roots, retaining native limits and source cancellation', async () => {
  ports.readdir.mockResolvedValue([
    'com_apple_MobileAsset_Font7',
    'com_apple_MobileAsset_Font6',
    'com_apple_MobileAsset_Other',
    'com_apple_MobileAsset_Font7/../../private',
  ]);
  const signal = await open('darwin');
  expect(ports.readdir).toHaveBeenCalledExactlyOnceWith(
    '/System/Library/AssetsV2',
  );
  const config = ports.plugin.mock.calls[0]![1];
  expect(config).toEqual({
    ...providerLimits,
    fontDirectories: [
      '/System/Library/Fonts',
      '/Library/Fonts',
      '/System/Library/AssetsV2/com_apple_MobileAsset_Font6',
      '/System/Library/AssetsV2/com_apple_MobileAsset_Font7',
    ],
  });
  const [request, receivedSignal] = ports.convert.mock.calls[0]!;
  expect(receivedSignal).toBe(signal);
  expect(request).toMatchObject({
    extension: 'docx',
    priority: 'foreground',
    source: {
      key: 'allrice-object:immutable-object',
      version: 'sha256:version',
      bytes: 3,
    },
  });
  expect(await request.source.read(signal, 3)).toEqual({
    bytes: Uint8Array.of(1, 2, 3),
    version: 'sha256:version',
  });
  expect(JSON.stringify(config)).not.toMatch(
    /Group Containers|Office|Applications|Users/,
  );
});

it('keeps the Linux image Noto/DejaVu roots without discovering user or Office directories', async () => {
  await open('linux');
  expect(ports.readdir).not.toHaveBeenCalled();
  expect(ports.plugin.mock.calls[0]![1]).toEqual({
    ...providerLimits,
    fontDirectories: ['/usr/local/share/fonts', '/usr/share/fonts'],
  });
});

it('rejects a relative or unverified service font directory', async () => {
  const { officePreviewFontDirectories } =
    await import('./font-directories.js');
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_FONT_DIRECTORY', 'relative-fonts');
  await expect(officePreviewFontDirectories('darwin')).rejects.toThrow(
    'must be absolute',
  );
  const fixture = await mkdtemp(join(tmpdir(), 'office-fonts-unit-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(fixture, 'NotoSansCJKsc-Regular.otf'), 'invalid');
    await writeFile(join(fixture, 'LICENSE'), 'invalid');
    vi.stubEnv('ALLRICE_OFFICE_PREVIEW_FONT_DIRECTORY', fixture);
    await expect(officePreviewFontDirectories('darwin')).rejects.toThrow(
      'failed verification',
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

it.each([
  ['D:\\Windows Root', 'D:\\Windows Root\\Fonts'],
  [undefined, 'C:\\Windows\\Fonts'],
] as const)(
  'uses the inherited Windows system root (%s) without Office discovery',
  async (systemRoot, expected) => {
    vi.stubEnv('SYSTEMROOT', systemRoot);
    await open('win32');
    expect(ports.readdir).not.toHaveBeenCalled();
    expect(ports.plugin.mock.calls[0]![1]).toEqual({
      ...providerLimits,
      fontDirectories: [expected],
    });
  },
);

it.each(['ENOENT', 'EACCES', 'EPERM'])(
  'keeps safe Mac system fonts when optional MobileAsset roots are unavailable (%s)',
  async (code) => {
    ports.readdir.mockRejectedValue(
      Object.assign(Error('not present'), { code }),
    );
    await open('darwin');
    expect(ports.plugin.mock.calls[0]![1]).toEqual({
      ...providerLimits,
      fontDirectories: ['/System/Library/Fonts', '/Library/Fonts'],
    });
  },
);

it('shares one provider and default capacity across independent module loads', async () => {
  await open('linux');
  const state = host[providerSlot];
  vi.resetModules();
  await open('linux');
  expect(host[providerSlot]).toBe(state);
  expect(ports.plugin).toHaveBeenCalledOnce();
  expect(ports.convert).toHaveBeenCalledTimes(2);
});

it('warms the actual provider lane once, after returning to the caller', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_CACHE_DIR', 'off');
  const { warmOfficePreviewRuntime } = await import('./preview.js');
  const warm = warmOfficePreviewRuntime();
  expect(warmOfficePreviewRuntime()).toBe(warm);
  expect(ports.plugin).not.toHaveBeenCalled();
  await warm;
  expect(ports.plugin).toHaveBeenCalledOnce();
  expect(ports.convert).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ extension: 'docx', priority: 'background' }),
    expect.any(AbortSignal),
  );
});

it('fences publications that arrive after shutdown before the first use', async () => {
  const { scheduleOfficePreview, closeOfficePreviewRuntime } =
    await import('./preview.js');
  const directory = await mkdtemp(join(tmpdir(), 'office-preview-closing-'));
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_CACHE_DIR', directory);
  try {
    await closeOfficePreviewRuntime();
    scheduleOfficePreview({
      objectId: 'late-commit',
      checksum: 'sha256:version',
      sizeBytes: 3,
      format: 'docx',
      read: async () => Uint8Array.of(1, 2, 3),
    });
    await setImmediate();
    expect(ports.convert).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('detaches background rejection and aborts pending conversion on close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'office-preview-unit-'));
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_CACHE_DIR', directory);
  const { scheduleOfficePreview, closeOfficePreviewRuntime } =
    await import('./preview.js');
  const input = {
    objectId: 'committed',
    checksum: 'sha256:version',
    sizeBytes: 3,
    format: 'pptx' as const,
    read: vi.fn(async () => Uint8Array.of(1, 2, 3)),
  };
  try {
    ports.convert.mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'busy' }),
    );
    ports.convert.mockRejectedValueOnce(new Error('conversion failed'));
    expect(scheduleOfficePreview(input)).toBeUndefined();
    scheduleOfficePreview(input);
    expect(ports.convert).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ports.convert).toHaveBeenCalledTimes(2));

    ports.convert.mockImplementationOnce(
      (_request, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    scheduleOfficePreview(input);
    await vi.waitFor(() => expect(ports.convert).toHaveBeenCalledTimes(3));
    const signal = ports.convert.mock.calls[2]![1] as AbortSignal;
    expect(ports.convert.mock.calls[2]?.[0]).toMatchObject({
      priority: 'background',
    });
    await closeOfficePreviewRuntime();
    expect(signal.aborted).toBe(true);
    scheduleOfficePreview(input);
    await setImmediate();
    expect(ports.convert).toHaveBeenCalledTimes(3);
  } finally {
    await closeOfficePreviewRuntime();
    await rm(directory, { recursive: true, force: true });
  }
});
