import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageName = '@deepseek-ai/dsh-client-ui-layout';
const directory = 'patches/dsh-custom';
const patchPath = directory + '/layout-no-sidebar.patch';
const ledgerName = 'manifest.json';
const files = ['package.json', 'lib/index.js', 'lib/client.js'];
/** @param {Uint8Array} bytes */
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha256 = /^[a-f0-9]{64}$/;

/** @param {unknown} valid @param {string} message @returns {asserts valid} */
function assert(valid, message) {
  if (!valid) throw Error('DSH controlled patch: ' + message);
}

/** @param {string} path */
async function regularFile(path) {
  assert((await lstat(path)).isFile(), 'expected a regular file: ' + path);
  return readFile(path);
}

/**
 * @typedef {{schemaVersion: number, target: string, path: string, sha256: string, files: Record<string, string>}} PatchLedger
 * @typedef {Record<string, Record<string, Record<string, string | {version: string}>>>} DependencyRows
 */

/**
 * Also used by postinstall, independent of dev dependencies and node_modules.
 * @param {string} root
 * @param {string} version
 * @returns {Promise<PatchLedger | null>}
 */
export async function readDshControlledPatch(root, version) {
  const folder = join(root, directory);
  const stat = await lstat(folder).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return null;
  assert(stat.isDirectory(), 'invalid patch directory');
  const inventory = (await readdir(folder)).sort();
  assert(
    JSON.stringify(inventory) ===
      JSON.stringify(['README.md', 'layout-no-sidebar.patch', ledgerName]),
    'unexpected patch directory contents',
  );
  const ledger = JSON.parse(
    (await regularFile(join(folder, ledgerName))).toString('utf8'),
  );
  assert(
    ledger.schemaVersion === 1 &&
      ledger.target === packageName + '@0.2.1-rc.2' &&
      ledger.target === packageName + '@' + version &&
      ledger.path === patchPath,
    'review or retire the patch before changing the DSH generation',
  );
  const patch = await regularFile(join(root, patchPath));
  assert(
    sha256.test(ledger.sha256) && hash(patch) === ledger.sha256,
    'patch SHA-256 does not match its review manifest',
  );
  assert(
    JSON.stringify(Object.keys(ledger.files ?? {}).sort()) ===
      JSON.stringify([...files].sort()) &&
      files.every((path) => sha256.test(ledger.files[path])),
    'invalid installed-file inventory',
  );
  return ledger;
}

/**
 * Validate the exact reviewed patch through the pnpm settings and lock graph.
 * @param {{
 *   root: string,
 *   version: string,
 *   workspace: {patchedDependencies?: Record<string, string>},
 *   lock: {
 *     patchedDependencies?: Record<string, {path: string, hash: string}>,
 *     packages?: Record<string, unknown>,
 *     importers?: DependencyRows,
 *     snapshots?: DependencyRows,
 *   },
 * }} input
 */
export async function verifyDshControlledPatch({
  root,
  version,
  workspace,
  lock,
}) {
  const ledger = await readDshControlledPatch(root, version);
  for (const [label, entries] of [
    ['workspace', workspace.patchedDependencies],
    ['lockfile', lock.patchedDependencies],
  ]) {
    for (const target of Object.keys(entries ?? {}))
      if (/^@deepseek-ai\/dsh(?:[-@]|$)/.test(target))
        assert(
          target === ledger?.target,
          label + ' patches ' + target + ' without approval',
        );
  }
  if (!ledger) return null;
  const prefix = ledger.target + '(patch_hash=' + ledger.sha256 + ')';
  const snapshots = Object.keys(lock.snapshots ?? {}).filter(
    (key) => key === ledger.target || key.startsWith(ledger.target + '('),
  );
  assert(
    workspace.patchedDependencies?.[ledger.target] === ledger.path &&
      lock.patchedDependencies?.[ledger.target]?.path === ledger.path &&
      lock.patchedDependencies?.[ledger.target]?.hash === ledger.sha256 &&
      lock.packages?.[ledger.target] &&
      snapshots.length > 0 &&
      snapshots.every((key) => key.startsWith(prefix)),
    'manifest, pnpm registration, lock hash or layout snapshots disagree',
  );
  for (const group of [lock.importers, lock.snapshots])
    for (const row of Object.values(group ?? {}))
      for (const section of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ]) {
        const entry = row[section]?.[packageName];
        if (entry !== undefined)
          assert(
            String(
              typeof entry === 'object' ? entry.version : entry,
            ).startsWith(prefix.slice(packageName.length + 1)),
            'an importer or transitive dependency bypasses the reviewed layout snapshot',
          );
      }
  return ledger;
}

/**
 * The release consumes exactly the authorized pnpm-patched bytes, once.
 * @param {string} root
 * @param {PatchLedger | null} ledger
 */
export async function readPatchedDshLayout(root, ledger) {
  assert(ledger, 'layout override requires the reviewed patch manifest');
  const composition = join(root, 'packages/dsh-web-composition/package.json');
  const require = createRequire(composition);
  const base = dirname(require.resolve(packageName + '/package.json'));
  /** @type {Record<string, Buffer>} */
  const content = {};
  for (const path of files) {
    const bytes = await regularFile(join(base, path));
    assert(
      hash(bytes) === ledger.files[path],
      'installed layout bytes changed: ' + path,
    );
    content[path] = bytes;
  }
  const metadata = content['package.json'];
  assert(
    metadata &&
      JSON.parse(metadata.toString('utf8')).version ===
        ledger.target.split('@').at(-1),
    'installed layout version changed',
  );
  return content;
}

const entry =
  process.argv[1] && (await realpath(process.argv[1]).catch(() => null));
if (fileURLToPath(import.meta.url) === entry) {
  const root = resolve(import.meta.dirname, '..');
  const { version } = JSON.parse(
    await readFile(join(root, 'apps/worker/dsh/upstream.json'), 'utf8'),
  );
  const { parse } = await import('yaml');
  const ledger = await verifyDshControlledPatch({
    root,
    version,
    workspace: parse(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')),
    lock: parse(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')),
  });
  assert(ledger, 'approved layout patch manifest is missing');
}
