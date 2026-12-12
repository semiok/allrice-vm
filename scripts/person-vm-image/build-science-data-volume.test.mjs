import { createHash } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  buildScienceDataVolume,
  stageScienceData,
} from './build-science-data-volume.mjs';

const hash = (data) => createHash('sha256').update(data).digest('hex');
const asset = {
  path: 'fonts/test.otf',
  sha256: hash('abc'),
  origin: 'upstream',
  license: 'OFL-1.1',
  version: '1',
};
const license = { ...asset, path: 'LICENSE', sha256: hash('text') };
let root;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'science-data-'));
  mkdirSync(join(root, 'fonts'));
  writeFileSync(join(root, asset.path), 'abc');
  writeFileSync(join(root, 'LICENSE'), 'text');
  writeFileSync(join(root, 'not-listed'), 'omit');
});
afterEach(() => {
  for (const tree of readdirSync(root).filter((name) =>
    name.startsWith('stage'),
  )) {
    chmodSync(join(root, tree), 0o700);
    if (readdirSync(join(root, tree)).includes('fonts'))
      chmodSync(join(root, tree, 'fonts'), 0o700);
  }
  rmSync(root, { recursive: true, force: true });
});
function stage(files, name = 'stage') {
  const manifest = join(root, 'assets.json');
  writeFileSync(manifest, JSON.stringify({ files }));
  return stageScienceData(manifest, join(root, name));
}

it('stages only reviewed assets with fixed permissions and a sorted content digest', async () => {
  const result = await stage([asset, license]);
  expect(result).toEqual({
    files: [
      { ...license, bytes: 4 },
      { ...asset, bytes: 3 },
    ],
    treeSha256: hash(
      JSON.stringify([
        ['LICENSE', 4, license.sha256],
        [asset.path, 3, asset.sha256],
      ]),
    ),
  });
  expect(await stage([license, asset], 'stage2/')).toEqual(result);
  expect(readdirSync(join(root, 'stage')).sort()).toEqual(['LICENSE', 'fonts']);
  for (const path of ['', 'fonts', asset.path, 'LICENSE']) {
    const stat = lstatSync(join(root, 'stage', path));
    expect(stat.mode & 0o777).toBe(stat.isDirectory() ? 0o555 : 0o444);
  }
});
it.each([
  '../LICENSE',
  '/LICENSE',
  'fonts/../LICENSE',
  'fonts/test.otf verify',
  'fonts//test.otf',
])('rejects ambiguous path %s', async (path) => {
  await expect(stage([{ ...asset, path }])).rejects.toThrow(
    'Invalid data asset',
  );
});
it('rejects symlinked directories', async () => {
  symlinkSync(join(root, 'fonts'), join(root, 'alias'));
  await expect(stage([{ ...asset, path: 'alias/test.otf' }])).rejects.toThrow(
    'regular source',
  );
});
it('rejects hard links', async () => {
  linkSync(join(root, asset.path), join(root, 'alias'));
  await expect(stage([asset])).rejects.toThrow('regular source');
});
it('rejects missing provenance, changed bytes and duplicate paths', async () => {
  await expect(stage([{ ...asset, origin: '' }])).rejects.toThrow('provenance');
  await expect(
    stage([{ ...asset, sha256: license.sha256 }], 'stage2'),
  ).rejects.toThrow('hash mismatch');
  await expect(stage([asset, asset], 'stage3')).rejects.toMatchObject({
    code: 'EEXIST',
  });
});
it('refuses to publish outside Linux arm64 or with an invalid size', async () => {
  await expect(
    buildScienceDataVolume(join(root, 'assets.json'), join(root, 'output'), 0),
  ).rejects.toThrow(
    process.platform === 'linux' &&
      process.arch === 'arm64' &&
      process.getuid() === 0
      ? 'image size'
      : 'Linux/arm64',
  );
});
