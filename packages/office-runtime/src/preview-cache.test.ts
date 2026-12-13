import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OfficeToPdfResult } from '@deepseek-ai/dsh-office-to-pdf';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  configuredOfficePreviewCache,
  OfficePreviewCache,
  officePreviewCacheKey,
} from './preview-cache.ts';
import { officePreviewFontKey } from './font-directories.ts';

const source = {
  objectId: 'tenant-object-one',
  checksum: 'sha256:version-one',
  format: 'docx',
};
const key = (object = source) =>
  officePreviewCacheKey(object, 'engine-one', 'font-roots-one');
const pdf = (text: string): OfficeToPdfResult => ({
  pdf: Buffer.from(`%PDF-1.7\n${text}\n%%EOF\n`),
  missingFonts: [text],
  cacheKey: 'dsh-content-key' as OfficeToPdfResult['cacheKey'],
  generation: 'dsh-generation' as OfficeToPdfResult['generation'],
});
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'office-preview-cache-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it('binds disk identity to the object, version, format, engine and fonts', () => {
  const original = key();
  for (const different of [
    key({ ...source, objectId: 'tenant-object-two' }),
    key({ ...source, checksum: 'sha256:version-two' }),
    key({ ...source, format: 'pptx' }),
    officePreviewCacheKey(source, 'engine-two', 'font-roots-one'),
    officePreviewCacheKey(source, 'engine-one', 'font-roots-two'),
  ]) {
    expect(different).toMatch(/^[a-f0-9]{64}$/u);
    expect(different).not.toBe(original);
  }
});

it('invalidates a replaced font within the same configured root on restart', async () => {
  const font = join(directory, 'synthetic.ttf');
  await writeFile(font, 'font version one');
  const before = await officePreviewFontKey([directory]);
  await writeFile(font, 'font version two');
  const changed = new Date('2025-10-01');
  await utimes(font, changed, changed);
  expect(await officePreviewFontKey([directory])).not.toBe(before);
});

it('serves the complete private pair across independent cache instances', async () => {
  const writer = new OfficePreviewCache(directory, 10_000, 3);
  const reader = new OfficePreviewCache(directory, 10_000, 3);
  const stored = pdf('missing font name');
  const expected = pdf('missing font name');
  writer.write(key(), stored);
  stored.pdf.fill(0); // A caller cannot change the cache writer's copy.
  await writer.whenIdle();
  expect(await reader.read(key())).toEqual(expected);
  expect(
    await reader.read(key({ ...source, checksum: 'revised' })),
  ).toBeUndefined();
  const base = join(directory, key(), key());
  expect((await stat(base + '.pdf')).mode & 0o777).toBe(0o600);
  expect((await stat(base + '.meta.json')).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(base + '.meta.json', 'utf8'))).toMatchObject(
    {
      cachedAt: expect.any(Number),
      byteLength: expected.pdf.length,
      missingFonts: expected.missingFonts,
    },
  );
});

it('silently misses damaged or symlinked data and can replace the damaged pair', async () => {
  const cache = new OfficePreviewCache(directory, 10_000, 3);
  const stored = pdf('original');
  const path = join(directory, key(), key() + '.pdf');
  cache.write(key(), stored);
  await cache.whenIdle();
  await writeFile(path, pdf('corrupt!').pdf); // Same byte length and PDF markers.
  expect(await cache.read(key())).toBeUndefined();
  cache.write(key(), stored);
  await cache.whenIdle();
  expect(await cache.read(key())).toEqual(stored);

  await rm(path);
  const unrelated = join(directory, 'untouched');
  await writeFile(unrelated, stored.pdf);
  await symlink(unrelated, path);
  expect(await cache.read(key())).toBeUndefined();
  expect(await readFile(unrelated)).toEqual(stored.pdf);
  expect(await cache.read('../untouched')).toBeUndefined();
});

it('publishes one coherent pair when independent writers race', async () => {
  const first = new OfficePreviewCache(directory, 10_000, 2);
  const second = new OfficePreviewCache(directory, 10_000, 2);
  const alternatives = [pdf('first'), pdf('second')];
  first.write(key(), alternatives[0]!);
  second.write(key(), alternatives[1]!);
  await Promise.all([first.whenIdle(), second.whenIdle()]);
  expect(alternatives).toContainEqual(await first.read(key()));
  expect(await readdir(directory)).toEqual([key()]);
});

it.each(['bytes', 'entries'])(
  'evicts the least recently used entry by %s',
  async (limit) => {
    const keys = ['one', 'two', 'three'].map((objectId) =>
      key({ ...source, objectId }),
    );
    const byteLimit = limit === 'bytes' ? 570 : 10_000;
    const cache = new OfficePreviewCache(
      directory,
      byteLimit,
      limit === 'entries' ? 2 : 10,
    );
    for (const key of keys.slice(0, 2)) {
      cache.write(key, pdf('sample'));
      await cache.whenIdle();
    }
    const past = new Date('2020-01-01');
    for (const key of keys.slice(0, 2))
      await utimes(join(directory, key, key + '.pdf'), past, past);
    expect(await cache.read(keys[0]!)).toBeDefined();
    cache.write(keys[2]!, pdf('sample'));
    await cache.whenIdle();
    expect(await cache.read(keys[0]!)).toBeDefined();
    expect(await cache.read(keys[1]!)).toBeUndefined();
    expect(await cache.read(keys[2]!)).toBeDefined();
  },
);

it('honors explicit off and refuses a non-directory cache path as a soft miss', async () => {
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_CACHE_DIR', 'off');
  expect(configuredOfficePreviewCache()).toBeUndefined();
  const unavailable = join(directory, 'file');
  await writeFile(unavailable, 'different file');
  await chmod(unavailable, 0o600);
  vi.stubEnv('ALLRICE_OFFICE_PREVIEW_CACHE_DIR', unavailable);
  const cache = configuredOfficePreviewCache()!;
  cache.write(key(), pdf('sample'));
  await cache.whenIdle();
  expect(await cache.read(key())).toBeUndefined();
  expect(await readFile(unavailable, 'utf8')).toBe('different file');
});

it('leaves unrelated directories outside LRU and rejects a writable shared root', async () => {
  const unrelated = join(directory, 'a'.repeat(64));
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'keep'), 'other cache');
  const cache = new OfficePreviewCache(directory, 10_000, 1);
  cache.write(key(), pdf('sample'));
  await cache.whenIdle();
  expect(await cache.read(key())).toBeDefined();
  expect(await readFile(join(unrelated, 'keep'), 'utf8')).toBe('other cache');

  await chmod(directory, 0o770);
  expect(await cache.read(key())).toBeUndefined();
});
