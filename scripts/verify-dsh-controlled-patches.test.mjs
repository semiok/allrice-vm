import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { DSH_INSTALLED_DISTRIBUTION } from '../packages/contracts/src/dsh-distribution.generated.ts';
import {
  verifyDshControlledPatch,
  verifyStockDshLayout,
} from './verify-dsh-controlled-patches.mjs';

const repository = resolve(import.meta.dirname, '..');
const directory = 'patches/dsh-custom';
const layout = '@deepseek-ai/dsh-client-ui-layout';
const { version } = DSH_INSTALLED_DISTRIBUTION;
const target = `${layout}@${version}`;

async function withFixture(check) {
  const root = await mkdtemp(join(tmpdir(), 'allrice-dsh-patch-'));
  try {
    await mkdir(join(root, directory), { recursive: true });
    for (const file of ['README.md', 'manifest.json'])
      await writeFile(
        join(root, directory, file),
        await readFile(join(repository, directory, file)),
      );
    const lock = parse(
      await readFile(join(repository, 'pnpm-lock.yaml'), 'utf8'),
    );
    const workspace = parse(
      await readFile(join(repository, 'pnpm-workspace.yaml'), 'utf8'),
    );
    await check({ root, workspace, lock });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('admits the stock layout and rejects an unexpected controlled patch file', async () => {
  await withFixture(async (input) => {
    const ledger = await verifyDshControlledPatch(input);
    expect(ledger.target).toBe(target);
    expect(ledger.patches).toEqual([]);
    await verifyStockDshLayout(repository, version);
    await expect(
      verifyStockDshLayout(repository, '0.0.0-replay-fixture'),
    ).rejects.toThrow('review stock layout bytes');
    await writeFile(join(input.root, directory, 'layout.patch'), 'unexpected');
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'unexpected patch directory contents',
    );
  });
});

it('rejects DSH patch declarations and stale patched graph references', async () => {
  await withFixture(async (input) => {
    input.workspace.patchedDependencies[target] = 'patches/layout.patch';
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'without approval',
    );
    delete input.workspace.patchedDependencies[target];
    input.lock.snapshots[target + '(patch_hash=obsolete)'] = {};
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'patched DSH lock snapshot',
    );
    delete input.lock.snapshots[target + '(patch_hash=obsolete)'];
    const web = Object.keys(input.lock.snapshots).find((key) =>
      key.startsWith(`@deepseek-ai/dsh-web-app@${version}`),
    );
    const dependencies = input.lock.snapshots[web].dependencies;
    dependencies[layout] += '(patch_hash=obsolete)';
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'patched DSH snapshot reference',
    );
    dependencies[layout] = dependencies[layout].replace(
      '(patch_hash=obsolete)',
      '',
    );
    input.lock.importers['packages/dsh-web-composition'].devDependencies[
      layout
    ].version += '(patch_hash=obsolete)';
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'patched DSH importer reference',
    );
  });
});
