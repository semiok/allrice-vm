import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

export const u4BaselineHead = 'f9c7afb07b4a09e56d343abfc893ce6bae5c4c31';
export const u4CaptureIdentityKey = Symbol.for('allrice.dsh-upgrade.capture');

export async function digestCaptureFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function u4SourceIdentity(workspace, ref = 'HEAD') {
  const git = (...args) =>
    execFileSync('git', ['-C', workspace, ...args], {
      encoding: 'utf8',
    }).trim();
  return {
    head: git('rev-parse', ref),
    tree: git('rev-parse', ref + '^{tree}'),
  };
}

/** Fingerprint the package instance and entry paths selected by the capture's
 * own resolver. The same pinned package can exist in several installations. */
export async function u4ProfileInstallation(installation, profile) {
  const root = await realpath(installation);
  const require = createRequire(
    resolve(root, 'packages/dsh-web-composition/package.json'),
  );
  const dshManifest = require.resolve('@deepseek-ai/dsh/package.json');
  const native = createRequire(dshManifest);
  const cordisManifest = native.resolve('@deepseek-ai/cordis/package.json');
  const claim = async (file) => {
    const path = await realpath(file);
    return {
      path: relative(root, path),
      sha256: await digestCaptureFile(path),
    };
  };
  const worker = [
    'allrice-restricted',
    'technical-employee',
    'worker',
  ].includes(profile);
  const managed = profile !== 'upstream-default';
  const files = {
    lockfile: resolve(root, 'pnpm-lock.yaml'),
    distribution: resolve(root, 'apps/worker/dsh/distribution.json'),
    dshManifest,
    cordisManifest,
    cordisEntry: native.resolve('@deepseek-ai/cordis'),
    runtimeEntry: worker
      ? resolve(root, 'apps/worker/dsh/allrice-jsonrpc-implementation.mjs')
      : require.resolve('@deepseek-ai/dsh/profile-boot'),
    ...(worker && {
      profileConfig: resolve(
        root,
        'apps/worker/dsh/allrice-' +
          (profile === 'technical-employee' ? 'technical' : 'restricted') +
          '.cordis.yml',
      ),
    }),
    ...(!worker &&
      managed && {
        profileConfig: resolve(
          root,
          'packages/dsh-web-composition/cordis.patch.yml',
        ),
        profileManifest: resolve(
          root,
          'packages/dsh-web-composition/profiles/allrice-web/package.json',
        ),
        client: resolve(root, 'packages/dsh-web-composition/dist/client.js'),
      }),
  };
  const [dsh, cordis] = await Promise.all(
    [dshManifest, cordisManifest].map(async (path) =>
      JSON.parse(await readFile(path, 'utf8')),
    ),
  );
  assert(dsh.version && cordis.version, 'runtime package identity');
  return {
    dshVersion: dsh.version,
    cordisVersion: cordis.version,
    files: Object.fromEntries(
      await Promise.all(
        Object.entries(files).map(async ([name, path]) => [
          name,
          await claim(path),
        ]),
      ),
    ),
  };
}
