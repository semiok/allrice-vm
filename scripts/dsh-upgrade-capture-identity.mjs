import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const workerBuildRoot = 'apps/worker/';
const workerGuestLoader =
  workerBuildRoot + 'dist/native-web/account-guest-artifacts.js';
const workerEntry = workerBuildRoot + 'dist/index.js';
const workerWebLoader = workerBuildRoot + 'dist/d-entry/released-profile.js';
const principalLoader = workerBuildRoot + 'dist/d-entry/principal-artifact.js';
const workerProfile = (profile) =>
  ['allrice-restricted', 'technical-employee', 'worker'].includes(profile);

/** Read the exact staged bytes with the production loader, including the
 * package exports it resolves outside the Worker output directory. */
export async function u4WorkerStage(workspace, check = () => {}) {
  const claim = (file, contents) => {
    const path = relative(workspace, file);
    check(path, contents);
    return {
      path,
      sha256: createHash('sha256').update(contents).digest('hex'),
    };
  };
  const at = (path) => resolve(workspace, path);
  const claims = [];
  for (const path of [
    workerGuestLoader,
    workerEntry,
    workerWebLoader,
    principalLoader,
  ])
    claims.push(claim(at(path), await readFile(at(path), 'utf8')));
  const { readStageAAccountGuestFiles, readNativeOwnerModules } = await import(
    pathToFileURL(at(workerGuestLoader)).href
  );
  const staged = await readStageAAccountGuestFiles(
    '/account-guest',
    (url, bytes) => claims.push(claim(fileURLToPath(url), bytes)),
  );
  for (const [name, path] of [
    ['allrice-native-web-owner.mjs', 'guest-native-web-owner.mjs'],
    ...(await readNativeOwnerModules('/account-guest', true)).map(
      ({ path }) => {
        const name = relative('/account-guest', path);
        return [name, name];
      },
    ),
  ]) {
    const built = await readFile(at(workerBuildRoot + 'dist/' + path), 'utf8');
    assert.equal(
      built,
      await readFile(at(workerBuildRoot + 'dsh/' + name), 'utf8'),
      'released native owner member differs from Git source: ' + path,
    );
    claims.push(claim(at(workerBuildRoot + 'dist/' + path), built));
  }
  return {
    inputs: claims.sort((left, right) =>
      left.path.localeCompare(right.path, 'en'),
    ),
    stagedSha256: createHash('sha256')
      .update(JSON.stringify(staged))
      .digest('hex'),
  };
}

/** Emit to memory under the production TypeScript configuration. A build
 * receipt for another file cannot attest to the account modules launch reads. */
export async function verifyU4WorkerStage(workspace) {
  const load = createRequire(resolve(workspace, 'package.json'));
  const ts = load('typescript');
  const config = resolve(workspace, workerBuildRoot, 'tsconfig.build.json');
  const build = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        );
      },
    },
  );
  assert(
    build && build.errors.length === 0,
    'Worker production TS configuration',
  );
  const program = ts.createProgram(build.fileNames, build.options);
  return u4WorkerStage(workspace, (path, contents) => {
    if (!path.startsWith(workerBuildRoot + 'dist/') || !path.endsWith('.js'))
      return;
    const source = resolve(
      workspace,
      path.replace('/dist/', '/src/').replace(/\.js$/u, '.ts'),
    );
    const input = program.getSourceFile(source);
    assert(input, 'Worker build source for ' + path);
    let emitted;
    const output = program.emit(input, (file, data) => {
      if (relative(workspace, file) === path) emitted = data;
    });
    assert(
      !output.emitSkipped && emitted === contents,
      'Worker output does not match independent source emit: ' + path,
    );
  });
}

export function u4ReleaseProfileRoles(profile) {
  if (profile === 'upstream-default') return [];
  return workerProfile(profile)
    ? ['worker']
    : [
        'principal',
        profile === 'web-client' ? 'web-client' : 'account-web',
        'guest',
        'person-vm',
      ];
}

export function u4ProfileArtifactIdentity(profile, claims, stage) {
  const roles = u4ReleaseProfileRoles(profile);
  return {
    ...Object.fromEntries(roles.map((role) => [role, claims[role]])),
    ...(roles.length &&
      profile !== 'web-client' && {
        workerStage: createHash('sha256')
          .update(JSON.stringify(stage))
          .digest('hex'),
      }),
  };
}

export async function readU4ReleasedWebStage(workspace, seal) {
  const { readReleasedGuestProfile } = await import(
    pathToFileURL(resolve(workspace, workerWebLoader)).href
  );
  const { readDEntryPrincipalHostArtifact } = await import(
    pathToFileURL(resolve(workspace, principalLoader)).href
  );
  const [files, principal] = await Promise.all([
    readReleasedGuestProfile(seal, globalThis.AbortSignal.timeout(15_000)),
    readDEntryPrincipalHostArtifact(),
  ]);
  return { files, principal };
}

export function u4WebStageIdentity(files, principal) {
  const sha256 = (data) => createHash('sha256').update(data).digest('hex');
  return {
    profileSha256: sha256(JSON.stringify(files)),
    principalSha256: sha256(principal),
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
  const worker = workerProfile(profile);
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
