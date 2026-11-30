import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const layout = '@deepseek-ai/dsh-client-ui-layout';
const directory = 'patches/dsh-custom';
const files = ['package.json', 'lib/index.js', 'lib/client.js'];
const dsh = /^@deepseek-ai\/dsh(?:[-@]|$)/;

/** @param {unknown} condition @param {string} message @returns {asserts condition} */
function assert(condition, message) {
  if (!condition) throw Error('DSH controlled patch: ' + message);
}

/** @param {string} path */
async function readRegular(path) {
  assert((await lstat(path)).isFile(), 'expected a regular file: ' + path);
  return readFile(path);
}

/** @param {string} root */
async function readLedger(root) {
  const path = join(root, directory);
  const inventory = await readdir(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!inventory) return null;
  assert((await lstat(path)).isDirectory(), 'invalid patch directory');
  assert(
    inventory.sort().join(',') === 'README.md,manifest.json',
    'unexpected patch directory contents',
  );
  const ledger = JSON.parse(
    (await readRegular(join(path, 'manifest.json'))).toString('utf8'),
  );
  assert(
    ledger.schemaVersion === 2 &&
      Array.isArray(ledger.patches) &&
      ledger.patches.length === 0,
    'DSH patch ledger must be empty',
  );
  return ledger;
}

/**
 * Check the workspace and lock snapshots even if a patch declaration was
 * removed without regenerating the references.
 * @typedef {Record<string, Record<string, Record<string, string | {version: string}>>>} DependencyRows
 * @param {{
 *   root: string,
 *   workspace: {patchedDependencies?: Record<string, string>},
 *   lock: {
 *     patchedDependencies?: Record<string, unknown>,
 *     importers?: DependencyRows,
 *     snapshots?: DependencyRows
 *   }
 * }} input
 */
export async function verifyDshControlledPatch({ root, workspace, lock }) {
  const ledger = await readLedger(root);
  for (const [label, entries] of [
    ['workspace', workspace.patchedDependencies],
    ['lockfile', lock.patchedDependencies],
  ]) {
    for (const target of Object.keys(entries ?? {}))
      assert(
        !dsh.test(target),
        label + ' patches ' + target + ' without approval',
      );
  }
  const patched = (/** @type {string} */ version) =>
    typeof version === 'string' && version.includes('(patch_hash=');
  for (const key of Object.keys(lock.snapshots ?? {}))
    assert(
      !dsh.test(key) || !patched(key),
      'patched DSH lock snapshot: ' + key,
    );
  for (const [label, rows] of [
    ['importer', lock.importers],
    ['snapshot', lock.snapshots],
  ])
    for (const row of Object.values(rows ?? {}))
      for (const section of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ])
        for (const [name, value] of Object.entries(row[section] ?? {}))
          assert(
            !dsh.test(name) ||
              !patched(typeof value === 'object' ? value.version : value),
            'patched DSH ' + label + ' reference: ' + name,
          );
  return ledger;
}

/** @param {string} root @param {string} version */
export async function verifyStockDshLayout(root, version) {
  const ledger = await readLedger(root);
  assert(
    ledger?.target === layout + '@' + version,
    'review stock layout bytes before changing the DSH generation',
  );
  const require = createRequire(
    join(root, 'packages/dsh-web-composition/package.json'),
  );
  const base = dirname(require.resolve(layout + '/package.json'));
  for (const path of files) {
    const sha = createHash('sha256')
      .update(await readRegular(join(base, path)))
      .digest('hex');
    assert(
      sha === ledger.files?.[path],
      'installed stock layout bytes changed: ' + path,
    );
  }
}

const entry =
  process.argv[1] && (await realpath(process.argv[1]).catch(() => null));
if (fileURLToPath(import.meta.url) === entry) {
  const root = resolve(import.meta.dirname, '..');
  const { parse } = await import('yaml');
  const ledger = await verifyDshControlledPatch({
    root,
    workspace: parse(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')),
    lock: parse(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')),
  });
  assert(ledger, 'retired layout patch manifest is missing');
}
