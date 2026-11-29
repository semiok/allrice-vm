import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  readDshControlledPatch,
  verifyDshControlledPatch,
} from './verify-dsh-controlled-patches.mjs';

const repository = resolve(import.meta.dirname, '..');
const directory = 'patches/dsh-custom';

async function withFixture(check) {
  const root = await mkdtemp(join(tmpdir(), 'allrice-dsh-patch-'));
  try {
    await mkdir(join(root, directory), { recursive: true });
    for (const file of [
      'README.md',
      'manifest.json',
      'layout-no-sidebar.patch',
    ])
      await writeFile(
        join(root, directory, file),
        await readFile(join(repository, directory, file)),
      );
    const version = JSON.parse(
      await readFile(join(repository, 'apps/worker/dsh/upstream.json'), 'utf8'),
    ).version;
    const lock = parse(
      await readFile(join(repository, 'pnpm-lock.yaml'), 'utf8'),
    );
    const workspace = parse(
      await readFile(join(repository, 'pnpm-workspace.yaml'), 'utf8'),
    );
    await check({ root, version, workspace, lock });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('pins the pnpm patch and refuses a changed patch file or DSH generation', async () => {
  await withFixture(async (input) => {
    const ledger = await verifyDshControlledPatch(input);
    expect(ledger.target).toBe('@deepseek-ai/dsh-client-ui-layout@0.2.1-rc.2');
    await expect(
      readDshControlledPatch(input.root, '0.2.1-rc.3'),
    ).rejects.toThrow('review or retire the patch');
    await writeFile(join(input.root, ledger.path), 'unreviewed patch drift\n', {
      flag: 'a',
    });
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'patch SHA-256',
    );
  });
});

it('refuses unpatched transitive layout bytes and other DSH patch targets', async () => {
  await withFixture(async (input) => {
    const ledger = await verifyDshControlledPatch(input);
    input.lock.importers['packages/dsh-web-composition'].devDependencies[
      '@deepseek-ai/dsh-client-ui-layout'
    ].version = input.version;
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'bypasses the reviewed layout snapshot',
    );
    input.workspace.patchedDependencies['@deepseek-ai/dsh-session@0.2.1-rc.2'] =
      ledger.path;
    await expect(verifyDshControlledPatch(input)).rejects.toThrow(
      'without approval',
    );
  });
});
