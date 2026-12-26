import {
  AccountGuestRuntimeSchema,
  HARDWARE_VIRTUALIZATION,
  SINGLE_COMPANY_NAMESPACES,
} from '@allrice/contracts/account-guest-runtime';
import { isDeepStrictEqual } from 'node:util';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { createRequire } from 'node:module';
import {
  MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS,
  NATIVE_JOURNAL_CONTRACT,
  materialsSciencePackRelease,
} from '@allrice/contracts';
import {
  deploymentProfile,
  platformAdminEmails,
  productionPortalConfiguration,
} from '@allrice/contracts/deployment';
import { z } from 'zod';
import { platformRepository } from './platform-repository-credential-contracts.ts';

export const releaseDigest = (bytes: string | Buffer) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const host = z.enum(['darwin-arm64', 'linux-arm64']);
const pathRule = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !path.includes('\\') &&
      ![...path].some((character) => character < ' ') &&
      path
        .split('/')
        .every(
          (part) => part && part !== '.' && part !== '..' && part !== '.git',
        ),
  );
const filesPath = 'checksums/files.json';
const nativeManifestPath = '.local/dsh-native-artifact.json';
const releaseFiles = new Set(['release.json', 'release.sig', filesPath]);

const file = z.strictObject({
  path: pathRule,
  kind: z.literal('file'),
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  checksum: digest,
  executable: z.boolean(),
});
const entries = z
  .array(
    z.discriminatedUnion('kind', [
      file,
      z.strictObject({ path: pathRule, kind: z.literal('directory') }),
      z.strictObject({
        path: pathRule,
        kind: z.literal('link'),
        target: z.string().min(1).max(1024),
      }),
    ]),
  )
  .min(1)
  .max(200_000);

export const ReleaseBundleManifestSchema = z.strictObject({
  version: z.literal(2),
  repository: z.literal(platformRepository.fullName),
  repositoryId: z.literal(platformRepository.id),
  sourceSha: sha,
  sourceTree: sha,
  target: host,
  webBuildId: z.string().min(1).max(200),
  runtimeGraphDigest: digest,
  nativeArtifactDigest: digest,
  dshNativeArtifactId: digest,
  guestManifestDigest: digest,
  migrationManifestDigest: digest,
  browserManifestDigest: digest,
  materialsScienceMediaDigest: digest.optional(),
  journalContract: z.strictObject({
    current: z.number().int().positive(),
    readsFrom: z.number().int().positive(),
  }),
  filesManifestDigest: digest,
});
export type ReleaseBundleManifest = z.infer<typeof ReleaseBundleManifestSchema>;

const portal = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('single'), origin: z.string() }),
  z.strictObject({
    mode: z.literal('split'),
    employeeOrigin: z.string(),
    adminOrigin: z.string(),
  }),
]);
const capability = z.enum([
  'materialsScience',
  'sidebarBrowser',
  'feishu',
  'composio',
  'github',
  'linear',
  'cloudRunner',
  'cloudMcp',
]);
export const InstallationConfigurationSchema = z.strictObject({
  version: z.literal(2),
  installationId: z.uuid(),
  accountGuestRuntime: AccountGuestRuntimeSchema.optional(),
  profile: z.enum(['cloud', 'onprem']),
  hostPlatform: host,
  portal,
  hostVmBudgetMiB: z.number().int().positive(),
  capabilities: z.array(capability).max(capability.options.length),
  administratorEmails: z
    .array(z.string().trim().toLowerCase().pipe(z.email()))
    .min(1)
    .max(50)
    .transform((emails) => [...new Set(emails)]),
});
function assertInstallationRuntime(installation: InstallationConfiguration) {
  if (
    installation.accountGuestRuntime === SINGLE_COMPANY_NAMESPACES &&
    installation.hostPlatform !== 'linux-arm64'
  )
    invalid('ACCOUNT_GUEST_RUNTIME');
}

const installationSeal = InstallationConfigurationSchema.extend({
  environment: z.literal('prod'),
  releaseManifestDigest: digest,
  hostConfigurationDigest: digest,
  materialsScienceMediaDigest: digest.optional(),
});
export type InstallationConfiguration = z.infer<
  typeof InstallationConfigurationSchema
>;

function invalid(code: string): never {
  throw Error('RELEASE_BUNDLE_' + code);
}

function isWithin(root: string, candidate: string) {
  return candidate.startsWith(root + sep);
}

function checkedLinkTarget(root: string, entry: string, target: string) {
  if (isAbsolute(target) || !isWithin(root, resolve(dirname(entry), target)))
    invalid('LINK');
  return resolve(dirname(entry), target);
}

async function boundedRead(path: string, limit: number) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit || (await realpath(path)) !== path)
      invalid('FILE');
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) invalid('CHANGED');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function fingerprint(path: string, signal?: AbortSignal) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || (await realpath(path)) !== path) invalid('FILE');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(256 * 1024);
    let bytes = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length);
      if (!bytesRead) break;
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await lstat(path, { bigint: true });
    if (
      BigInt(bytes) !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    )
      invalid('CHANGED');
    return {
      bytes,
      checksum: 'sha256:' + hash.digest('hex'),
      executable: (before.mode & 0o111n) !== 0n,
    };
  } finally {
    await handle.close();
  }
}

type Entries = z.infer<typeof entries>;

async function inventory(
  root: string,
  exclude: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Entries> {
  const result: Entries = [];
  async function walk(directory: string) {
    for (const item of (await readdir(directory, { withFileTypes: true })).sort(
      (a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1),
    )) {
      signal?.throwIfAborted();
      const full = join(directory, item.name);
      const path = pathRule.parse(relative(root, full));
      if (exclude.has(path)) continue;
      if (result.length >= 200_000) invalid('FILE_COUNT');
      if (item.isDirectory()) {
        result.push({ path, kind: 'directory' });
        await walk(full);
      } else if (item.isSymbolicLink()) {
        const target = await readlink(full);
        checkedLinkTarget(root, full, target);
        if (!isWithin(root, await realpath(full))) invalid('LINK');
        result.push({ path, kind: 'link', target });
      } else if (item.isFile()) {
        result.push({
          path,
          kind: 'file',
          ...(await fingerprint(full, signal)),
        });
      } else {
        invalid('FILE_TYPE');
      }
    }
  }
  await walk(root);
  return entries.parse(result);
}

function groups(measured: Entries) {
  const groups = {
    runtimeGraphDigest: (path: string) =>
      /^(?:apps|packages|node_modules)\//.test(path),
    nativeArtifactDigest: (path: string) => path.startsWith('native/'),
    guestManifestDigest: (path: string) => path.startsWith('guest/'),
    migrationManifestDigest: (path: string) =>
      path.startsWith('packages/database/migrations/'),
    browserManifestDigest: (path: string) => path.startsWith('browsers/'),
  };
  return Object.fromEntries(
    Object.entries(groups).map(([key, include]) => [
      key,
      releaseDigest(
        JSON.stringify(measured.filter(({ path }) => include(path))),
      ),
    ]),
  );
}

async function assertContents(
  root: string,
  measured: Entries,
  manifest: ReleaseBundleManifest,
) {
  const byPath = new Map(measured.map((entry) => [entry.path, entry]));
  const required = (path: string, executable = false) => {
    const item = byPath.get(path);
    if (
      item?.kind !== 'file' ||
      !item.bytes ||
      (executable && !item.executable)
    )
      invalid('REQUIRED_FILE: ' + path);
  };
  for (const path of [
    'apps/web/server.mjs',
    'apps/web/.next/BUILD_ID',
    'apps/worker/dist/index.js',
    'apps/worker/dist/d-entry-account-web/artifact.json',
    'apps/worker/dsh/distribution.json',
    nativeManifestPath,
    'packages/database/dist/migrate.js',
    'packages/database/dist/platform-content/sync-cli.js',
    'packages/database/dist/verify.js',
    'packages/database/dist/bootstrap-identity.js',
    'packages/database/dist/production-ops-db.js',
    'guest/oci/oci-layout',
    'guest/oci/index.json',
    'guest/volumes/empty-work.ext4',
    'skills/catalog.json',
  ])
    required(path);
  if (
    manifest.dshNativeArtifactId !==
    (await dshNativeId(root, manifest.sourceSha, manifest.sourceTree))
  )
    invalid('DSH_NATIVE_IDENTITY');
  for (const path of [
    'native/node/bin/node',
    'native/bin/msb',
    'native/bin/agentd',
  ])
    required(path, true);
  required(
    manifest.target === 'linux-arm64'
      ? 'native/lib/libkrunfw.so'
      : 'native/lib/libkrunfw.5.dylib',
  );
  if (
    !measured.some(
      ({ kind, path }) =>
        kind === 'file' &&
        /^guest\/volumes\/\.mount-probe\/[a-f0-9]{64}\/volume\.ext4$/.test(
          path,
        ),
    )
  )
    invalid('GUEST_MOUNT_PROBE_MISSING');
  if (
    !measured.some(
      ({ kind, path }) =>
        kind === 'file' &&
        /^guest\/runtime\/[a-f0-9]{64}\/runtime\.ext4$/.test(path),
    )
  )
    invalid('GUEST_RUNTIME_MISSING');
  if (
    !measured.some(
      ({ kind, path }) =>
        kind === 'file' &&
        /^guest\/cache\/[a-f0-9]{64}\/manifest\.json$/.test(path),
    )
  )
    invalid('GUEST_CACHE_MISSING');
  const migrations = measured.filter(
    ({ path, kind }) =>
      kind === 'file' &&
      /^packages\/database\/migrations\/[^/]+\.sql$/.test(path),
  );
  if (!migrations.length) invalid('MIGRATIONS_MISSING');
  if (
    (await boundedRead(join(root, 'apps/web/.next/BUILD_ID'), 1024))
      .toString()
      .trim() !== manifest.webBuildId
  )
    invalid('WEB_BUILD_ID');

  // Use the browser identities from the bundled Worker dependency, not the
  // machine's Chrome installation or a version supplied by the operator.
  const workerRequire = createRequire(join(root, 'apps/worker/package.json'));
  const playwright = workerRequire.resolve('playwright-core/package.json');
  if (!isWithin(root, await realpath(playwright))) invalid('PLAYWRIGHT');
  const catalog = z
    .object({
      browsers: z.array(
        z.object({ name: z.string(), revision: z.string().regex(/^\d+$/) }),
      ),
    })
    .parse(
      JSON.parse(
        await boundedRead(
          join(await realpath(dirname(playwright)), 'browsers.json'),
          64 * 1024,
        ).then((bytes) => bytes.toString()),
      ),
    );
  for (const [name, binary] of [
    [
      'chromium',
      manifest.target === 'linux-arm64'
        ? 'chrome'
        : 'Google Chrome for Testing',
    ],
    ['chromium-headless-shell', 'chrome-headless-shell'],
  ] as const) {
    const revision = catalog.browsers.find(
      (browser) => browser.name === name,
    )?.revision;
    if (
      !revision ||
      !measured.some(
        ({ path, kind, ...entry }) =>
          kind === 'file' &&
          'executable' in entry &&
          entry.executable &&
          path.startsWith(
            'browsers/' + name.replaceAll('-', '_') + '-' + revision + '/',
          ) &&
          basename(path) === binary,
      )
    )
      invalid('BROWSER_REVISION: ' + name);
  }
}

async function dshNativeId(
  root: string,
  sourceSha: string,
  sourceTree: string,
) {
  const artifact = z
    .object({
      artifactId: digest,
      content: z.record(z.string(), z.unknown()),
      source: z.object({ sha, tree: sha }),
    })
    .parse(
      JSON.parse(
        (
          await boundedRead(join(root, nativeManifestPath), 4 * 1024 ** 2)
        ).toString(),
      ),
    );
  if (
    artifact.source.sha !== sourceSha ||
    artifact.source.tree !== sourceTree ||
    releaseDigest(JSON.stringify(artifact.content)) !== artifact.artifactId
  )
    invalid('DSH_NATIVE_IDENTITY');
  return artifact.artifactId;
}

async function signedBytes(
  path: string,
  signature: string,
  publicKeyFile: string,
  limit: number,
) {
  const key = createPublicKey(
    await boundedRead(await realpath(publicKeyFile), 16 * 1024),
  );
  const [bytes, sig] = await Promise.all([
    boundedRead(path, limit),
    boundedRead(signature, 64),
  ]);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    sig.length !== 64 ||
    !verify(null, bytes, key, sig)
  )
    invalid('SIGNATURE');
  return bytes;
}

async function signBytes(
  body: unknown,
  output: string,
  signature: string,
  privateKeyFile: string,
  replace = false,
) {
  const path = await realpath(privateKeyFile);
  const info = await lstat(path);
  if (info.mode & 0o077 || info.uid !== process.getuid?.())
    invalid('SIGNING_KEY_MODE');
  const key = createPrivateKey(await boundedRead(path, 16 * 1024));
  if (key.asymmetricKeyType !== 'ed25519') invalid('SIGNING_KEY');
  const bytes = Buffer.from(JSON.stringify(body) + '\n');
  const signatureBytes = sign(null, bytes, key);
  for (const [path, content] of [
    [output, bytes],
    [signature, signatureBytes],
  ] as const) {
    if (!replace) {
      await writeFile(path, content, { flag: 'wx' });
      continue;
    }
    const staging = join(dirname(path), '.seal-' + randomUUID());
    try {
      await writeFile(staging, content, { flag: 'wx', mode: 0o600 });
      await rename(staging, path);
    } finally {
      await rm(staging, { force: true });
    }
  }
  return releaseDigest(bytes);
}

function currentHost() {
  return host.parse(process.platform + '-' + process.arch);
}

export async function sealReleaseBundle(input: {
  root: string;
  sourceSha: string;
  sourceTree: string;
  privateKeyFile: string;
  materialsScienceMediaDigest?: string;
}) {
  const root = await realpath(input.root);
  const measured = await inventory(root, releaseFiles);
  const encoded = JSON.stringify(measured);
  const manifest = ReleaseBundleManifestSchema.parse({
    version: 2,
    repository: platformRepository.fullName,
    repositoryId: platformRepository.id,
    sourceSha: input.sourceSha,
    sourceTree: input.sourceTree,
    target: currentHost(),
    webBuildId: (await boundedRead(join(root, 'apps/web/.next/BUILD_ID'), 1024))
      .toString()
      .trim(),
    filesManifestDigest: releaseDigest(encoded),
    journalContract: NATIVE_JOURNAL_CONTRACT,
    dshNativeArtifactId: await dshNativeId(
      root,
      input.sourceSha,
      input.sourceTree,
    ),
    materialsScienceMediaDigest: input.materialsScienceMediaDigest,
    ...groups(measured),
  });
  await assertContents(root, measured, manifest);
  await writeFile(join(root, filesPath), encoded, { flag: 'wx' });
  const manifestDigest = await signBytes(
    manifest,
    join(root, 'release.json'),
    join(root, 'release.sig'),
    input.privateKeyFile,
  );
  return { manifest, manifestDigest };
}

export async function verifyReleaseBundle(input: {
  root: string;
  publicKeyFile: string;
  signal?: AbortSignal;
}) {
  const root = await realpath(input.root);
  const bytes = await signedBytes(
    join(root, 'release.json'),
    join(root, 'release.sig'),
    input.publicKeyFile,
    64 * 1024,
  );
  const manifest = ReleaseBundleManifestSchema.parse(
    JSON.parse(bytes.toString()),
  );
  if (manifest.target !== currentHost()) invalid('TARGET');
  const encoded = await boundedRead(join(root, filesPath), 64 * 1024 ** 2);
  if (manifest.filesManifestDigest !== releaseDigest(encoded))
    invalid('MANIFEST_DIGEST');
  const declared = entries.parse(JSON.parse(encoded.toString()));
  const measured = await inventory(root, releaseFiles, input.signal);
  if (JSON.stringify(declared) !== JSON.stringify(measured))
    invalid('INVENTORY');
  for (const [key, value] of Object.entries(groups(measured)))
    if (manifest[key as keyof typeof manifest] !== value)
      invalid('GROUP_DIGEST');
  await assertContents(root, measured, manifest);
  return {
    root,
    manifest,
    manifestDigest: releaseDigest(bytes),
    files: new Map(
      measured.flatMap((entry) =>
        entry.kind === 'file' ? [[entry.path, entry] as const] : [],
      ),
    ),
  };
}

type VerifiedRelease = Awaited<ReturnType<typeof verifyReleaseBundle>>;

function retainedGuestDirectory(bundle: VerifiedRelease) {
  return join(
    dirname(dirname(bundle.root)),
    'guest-artifacts',
    bundle.manifest.guestManifestDigest.slice(7),
  );
}

async function verifyRetainedGuest(
  bundle: VerifiedRelease,
  signal?: AbortSignal,
) {
  const directory = retainedGuestDirectory(bundle);
  if ((await realpath(directory)) !== directory) invalid('GUEST_LOCATION');
  const retained = await inventory(directory, new Set(), signal);
  const placed = retained.map((entry) => ({
    ...entry,
    path: 'guest/' + entry.path,
  }));
  if (
    releaseDigest(JSON.stringify(placed)) !==
    bundle.manifest.guestManifestDigest
  )
    invalid('GUEST_DIGEST');
}

async function hostConfiguration(directory: string) {
  const bytes = await boundedRead(
    join(directory, 'person-vm-host.json'),
    1024 * 1024,
  );
  return {
    bytes,
    raw: z.record(z.string(), z.unknown()).parse(JSON.parse(bytes.toString())),
  };
}

function assertHostConfiguration(
  installation: InstallationConfiguration,
  raw: Record<string, unknown>,
  bundle: VerifiedRelease,
) {
  assertInstallationRuntime(installation);
  const hostConfig = z
    .object({
      disk: z.object({
        platform: z.enum(['macos', 'linux-luks-xfs']).optional(),
      }),
      lifecycle: z.object({ hostVmBudgetMiB: z.number().int().positive() }),
      web: z.object({ publicOrigin: z.string() }),
      native: z.object({
        binary: z.string(),
        libkrunfw: z.string(),
        agentd: z.string(),
        namespaceAgentd: z
          .strictObject({ binary: z.string(), checksum: digest })
          .optional(),
        artifactChecksums: z.object({
          binary: digest,
          libkrunfw: digest,
          agentd: digest,
        }),
        publicImageCache: z.object({
          directory: z.string(),
          manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
        accountLaunch: z.object({
          artifactRoot: z.string(),
          industryArtifactRoot: z.string().optional(),
          probeSha256: z.string().regex(/^[a-f0-9]{64}$/),
          workTemplate: z.object({
            path: z.string(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          }),
        }),
      }),
    })
    .parse(raw);
  const employeeOrigin =
    installation.portal.mode === 'single'
      ? installation.portal.origin
      : installation.portal.employeeOrigin;
  if (
    hostConfig.lifecycle.hostVmBudgetMiB !== installation.hostVmBudgetMiB ||
    hostConfig.web.publicOrigin !== employeeOrigin ||
    (hostConfig.disk.platform ?? 'macos') !==
      (installation.hostPlatform === 'linux-arm64' ? 'linux-luks-xfs' : 'macos')
  )
    invalid('HOST_CONFIGURATION');
  for (const [key, path] of [
    ['binary', 'native/bin/msb'],
    [
      'libkrunfw',
      installation.hostPlatform === 'linux-arm64'
        ? 'native/lib/libkrunfw.so'
        : 'native/lib/libkrunfw.5.dylib',
    ],
    ['agentd', 'native/bin/agentd'],
  ] as const) {
    if (
      hostConfig.native[key] !== join(bundle.root, path) ||
      hostConfig.native.artifactChecksums[key] !==
        bundle.files.get(path)?.checksum
    )
      invalid('NATIVE_CONFIGURATION');
  }
  const { publicImageCache, accountLaunch, namespaceAgentd } =
    hostConfig.native;
  if (installation.accountGuestRuntime === SINGLE_COMPANY_NAMESPACES) {
    const path = 'native/bin/allrice-namespace-agentd';
    const binary = bundle.files.get(path);
    if (
      !namespaceAgentd ||
      binary?.kind !== 'file' ||
      !binary.executable ||
      namespaceAgentd.binary !== join(bundle.root, path) ||
      namespaceAgentd.checksum !== binary.checksum
    )
      invalid('NAMESPACE_AGENTD_CONFIGURATION');
  } else if (namespaceAgentd) invalid('NAMESPACE_AGENTD_CONFIGURATION');
  const probe =
    'guest/volumes/.mount-probe/' + accountLaunch.probeSha256 + '/volume.ext4';
  const work = 'guest/volumes/empty-work.ext4';
  const imageCache = 'guest/cache/' + publicImageCache.manifestSha256;
  const retainedGuest = retainedGuestDirectory(bundle);
  if (
    accountLaunch.artifactRoot !== join(retainedGuest, 'volumes') ||
    accountLaunch.workTemplate.path !==
      join(retainedGuest, 'volumes/empty-work.ext4') ||
    bundle.files.get(work)?.checksum !==
      'sha256:' + accountLaunch.workTemplate.sha256 ||
    bundle.files.get(probe)?.checksum !==
      'sha256:' + accountLaunch.probeSha256 ||
    publicImageCache.directory !==
      join(retainedGuest, 'cache', publicImageCache.manifestSha256) ||
    bundle.files.get(imageCache + '/manifest.json')?.checksum !==
      'sha256:' + publicImageCache.manifestSha256
  )
    invalid('GUEST_CONFIGURATION');
}

export async function sealReleaseInstallation(input: {
  bundle: VerifiedRelease;
  directory: string;
  configuration: InstallationConfiguration;
  privateKeyFile: string;
}) {
  const directory = await realpath(input.directory);
  const { bytes, raw } = await hostConfiguration(directory);
  const installation = installationSeal.parse({
    ...InstallationConfigurationSchema.parse(input.configuration),
    environment: 'prod',
    releaseManifestDigest: input.bundle.manifestDigest,
    hostConfigurationDigest: releaseDigest(bytes),
    ...(input.configuration.capabilities.includes('materialsScience') && {
      materialsScienceMediaDigest:
        input.bundle.manifest.materialsScienceMediaDigest,
    }),
  });
  if (
    installation.hostPlatform !== input.bundle.manifest.target ||
    (installation.capabilities.includes('materialsScience') &&
      !installation.materialsScienceMediaDigest)
  )
    invalid('INSTALLATION_TARGET');
  assertHostConfiguration(installation, raw, input.bundle);
  return signBytes(
    installation,
    join(directory, 'installation.json'),
    join(directory, 'installation.sig'),
    input.privateKeyFile,
  );
}

export async function readInstalledRelease(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  signal?: AbortSignal,
) {
  const key = env.ALLRICE_RELEASE_PUBLIC_KEY_FILE;
  const instanceKey = env.ALLRICE_INSTALLATION_PUBLIC_KEY_FILE;
  const instance = env.ALLRICE_INSTALLATION_DIRECTORY;
  if (!key || !instanceKey || !instance) invalid('TRUST_ROOTS');
  const directory = await realpath(instance);
  const installation = installationSeal.parse(
    JSON.parse(
      (
        await signedBytes(
          join(directory, 'installation.json'),
          join(directory, 'installation.sig'),
          instanceKey,
          64 * 1024,
        )
      ).toString(),
    ),
  );
  const bundle = await verifyReleaseBundle({
    root,
    publicKeyFile: key,
    signal,
  });
  const configuredCapabilities = (env.ALLRICE_INSTALLATION_CAPABILITIES ?? '')
    .split(',')
    .filter(Boolean)
    .sort();
  if (
    installation.releaseManifestDigest !== bundle.manifestDigest ||
    installation.hostPlatform !== bundle.manifest.target ||
    installation.profile !== deploymentProfile(env) ||
    (installation.accountGuestRuntime ?? HARDWARE_VIRTUALIZATION) !==
      (env.ALLRICE_ACCOUNT_GUEST_RUNTIME ?? HARDWARE_VIRTUALIZATION) ||
    env.ALLRICE_MANAGED_BROWSER_DISABLE_CHROMIUM_SANDBOX === '1' ||
    JSON.stringify(installation.portal) !==
      JSON.stringify(productionPortalConfiguration(env)) ||
    JSON.stringify([...installation.capabilities].sort()) !==
      JSON.stringify(configuredCapabilities) ||
    JSON.stringify([...platformAdminEmails(env)].sort()) !==
      JSON.stringify([...installation.administratorEmails].sort()) ||
    (installation.capabilities.includes('sidebarBrowser') &&
      env.PLAYWRIGHT_BROWSERS_PATH !== join(bundle.root, 'browsers')) ||
    (installation.capabilities.includes('materialsScience') &&
      (!installation.materialsScienceMediaDigest ||
        installation.materialsScienceMediaDigest !==
          bundle.manifest.materialsScienceMediaDigest))
  )
    invalid('INSTALLATION_CONFIGURATION');
  const { bytes, raw } = await hostConfiguration(directory);
  if (installation.hostConfigurationDigest !== releaseDigest(bytes))
    invalid('HOST_DIGEST');
  assertHostConfiguration(installation, raw, bundle);
  await verifyRetainedGuest(bundle, signal);
  if (installation.materialsScienceMediaDigest) {
    const mediaRoot = env.ALLRICE_MATERIALS_MEDIA_ROOT;
    if (
      !mediaRoot ||
      basename(mediaRoot) !==
        installation.materialsScienceMediaDigest.slice(7) ||
      (raw.native as { accountLaunch?: { industryArtifactRoot?: string } })
        ?.accountLaunch?.industryArtifactRoot !== mediaRoot
    )
      invalid('MATERIALS_LOCATION');
    await readMaterialsScienceSeal(
      mediaRoot,
      key,
      installation.materialsScienceMediaDigest,
    );
  }
  const { employeePortSlots: rawSlots, ...configuration } = raw;
  const employeePortSlots = z
    .number()
    .int()
    .min(1)
    .max(MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS)
    .parse(rawSlots);
  return {
    ...bundle,
    installation,
    configuration,
    employeePortSlots,
  };
}

const mediaPaths = new Set(['media.json', 'media.sig']);
const materialManifest = z.strictObject({
  version: z.literal(1),
  packId: z.literal(materialsSciencePackRelease.packId),
  releaseDigest: z.literal(materialsSciencePackRelease.releaseDigest),
  files: z.array(file).length(materialsSciencePackRelease.volumes.length),
});

async function measureMaterials(root: string, signal?: AbortSignal) {
  const measured = await inventory(root, mediaPaths, signal);
  const expected = new Map(
    materialsSciencePackRelease.volumes.map((volume) => [
      join(volume.artifactId, volume.digest, 'volume.ext4'),
      { bytes: volume.bytes, checksum: 'sha256:' + volume.digest },
    ]),
  );
  const directories = new Set(
    [...expected.keys()].flatMap((name) => [
      dirname(name),
      dirname(dirname(name)),
    ]),
  );
  for (const entry of measured) {
    if (entry.kind === 'directory' && directories.has(entry.path)) continue;
    const shape = expected.get(entry.path);
    if (
      entry.kind !== 'file' ||
      !shape ||
      entry.executable ||
      entry.bytes !== shape.bytes ||
      entry.checksum !== shape.checksum
    )
      invalid('MATERIALS_VOLUME: ' + entry.path);
  }
  return materialManifest.parse({
    version: 1,
    packId: materialsSciencePackRelease.packId,
    releaseDigest: materialsSciencePackRelease.releaseDigest,
    files: measured.filter((entry) => entry.kind === 'file'),
  });
}

export async function sealMaterialsScienceMedia(
  directory: string,
  privateKeyFile: string,
) {
  const root = await realpath(directory);
  const measured = await measureMaterials(root);
  return signBytes(
    measured,
    join(root, 'media.json'),
    join(root, 'media.sig'),
    privateKeyFile,
  );
}

async function readMaterialsScienceSeal(
  directory: string,
  publicKeyFile: string,
  expectedDigest: string,
) {
  const root = await realpath(directory);
  const bytes = await signedBytes(
    join(root, 'media.json'),
    join(root, 'media.sig'),
    publicKeyFile,
    1024 * 1024,
  );
  if (releaseDigest(bytes) !== expectedDigest) invalid('MATERIALS_DIGEST');
  return materialManifest.parse(JSON.parse(bytes.toString()));
}

export async function verifyMaterialsScienceMedia(
  directory: string,
  publicKeyFile: string,
  expectedDigest: string,
  signal?: AbortSignal,
) {
  const root = await realpath(directory);
  const expected = await readMaterialsScienceSeal(
    root,
    publicKeyFile,
    expectedDigest,
  );
  if (
    JSON.stringify(expected) !==
    JSON.stringify(await measureMaterials(root, signal))
  )
    invalid('MATERIALS_INVENTORY');
  return expected;
}

const restorePath = z
  .string()
  .refine(
    (path) =>
      isAbsolute(path) &&
      resolve(path) === path &&
      path !== '/' &&
      !path.includes('\0'),
  );
const bareDigest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactRelocationProof = z.strictObject({
  descriptorSha256: bareDigest,
  descriptorContent: digest,
  candidateSha256: bareDigest.optional(),
  candidateContent: digest.optional(),
});

function normalizedRestoreContent(value: unknown): string {
  if (Array.isArray(value))
    return '[' + value.map(normalizedRestoreContent).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(
          ([key, item]) =>
            JSON.stringify(key) + ':' + normalizedRestoreContent(item),
        )
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

/** Prove exactly which sealed metadata changes when the same Guest release
 * and same runtime disk are mounted at a different installation root. */
export async function readRestoreArtifactProof(
  raw: Awaited<ReturnType<typeof readInstalledRelease>>['configuration'],
) {
  const layout = restoreHostLayout(raw);
  const native = raw.native as {
    readonlyDshDirectory: { sealedManifestSha256: string };
    readonlyDshRuntimeDisk?: { candidateSha256: string };
  };
  const descriptor = await boundedRead(layout.descriptorPath, 1024 * 1024);
  const descriptorSha256 = releaseDigest(descriptor).slice(7);
  if (descriptorSha256 !== native.readonlyDshDirectory.sealedManifestSha256)
    invalid('RESTORE_DESCRIPTOR_CHECKSUM');
  const { hostDirectory, descriptorPath, ...content } = JSON.parse(
    descriptor.toString(),
  );
  if (
    hostDirectory !== layout.dshDirectory ||
    (descriptorPath !== undefined && descriptorPath !== layout.descriptorPath)
  )
    invalid('RESTORE_DESCRIPTOR_LOCATION');
  const proof = {
    descriptorSha256,
    descriptorContent: releaseDigest(normalizedRestoreContent(content)),
  };
  if (!layout.runtimeDisk) return artifactRelocationProof.parse(proof);
  const candidate = await boundedRead(
    layout.runtimeDisk.candidatePath,
    1024 * 1024,
  );
  const candidateSha256 = releaseDigest(candidate).slice(7);
  if (candidateSha256 !== native.readonlyDshRuntimeDisk?.candidateSha256)
    invalid('RESTORE_RUNTIME_CANDIDATE_CHECKSUM');
  const { source, ...candidateFields } = JSON.parse(candidate.toString());
  const { descriptorSha256: sourceDigest, ...sourceFields } = source;
  if (sourceDigest !== descriptorSha256)
    invalid('RESTORE_RUNTIME_SOURCE_CHECKSUM');
  return artifactRelocationProof.parse({
    ...proof,
    candidateSha256,
    candidateContent: releaseDigest(
      normalizedRestoreContent({ ...candidateFields, source: sourceFields }),
    ),
  });
}

export const RestoreHostLayoutSchema = z.strictObject({
  diskRoot: restorePath,
  descriptorPath: restorePath,
  dshDirectory: restorePath,
  controlsHost: restorePath,
  artifactRoot: restorePath,
  industryRoot: restorePath,
  artifactProof: artifactRelocationProof.optional(),
  microsandbox: z
    .strictObject({
      binary: restorePath,
      libkrunfw: restorePath,
      agentd: restorePath,
      socketRoot: restorePath,
      rootDiskGiB: z.number().int().positive(),
    })
    .optional(),
  runtimeDisk: z
    .strictObject({ diskPath: restorePath, candidatePath: restorePath })
    .optional(),
});
export type RestoreHostLayout = z.infer<typeof RestoreHostLayoutSchema>;

export function restoreHostLayout(
  raw: Awaited<ReturnType<typeof readInstalledRelease>>['configuration'],
) {
  const { disk, native } = raw as {
    disk: { root: string };
    native: {
      binary: string;
      libkrunfw: string;
      agentd: string;
      socketRoot: string;
      rootDiskGiB: number;
      readonlyDshDirectory: { descriptorPath: string; hostDirectory: string };
      readonlyCommandMemoryDirectory: { hostDirectory: string };
      accountLaunch: { artifactRoot: string; industryArtifactRoot?: string };
      readonlyDshRuntimeDisk?: { diskPath: string; candidatePath: string };
    };
  };
  const runtime = native.readonlyDshRuntimeDisk;
  return RestoreHostLayoutSchema.parse({
    diskRoot: disk.root,
    descriptorPath: native.readonlyDshDirectory.descriptorPath,
    dshDirectory: native.readonlyDshDirectory.hostDirectory,
    controlsHost: native.readonlyCommandMemoryDirectory.hostDirectory,
    artifactRoot: native.accountLaunch.artifactRoot,
    microsandbox: {
      binary: native.binary,
      libkrunfw: native.libkrunfw,
      agentd: native.agentd,
      socketRoot: native.socketRoot,
      rootDiskGiB: native.rootDiskGiB,
    },
    industryRoot:
      native.accountLaunch.industryArtifactRoot ??
      native.accountLaunch.artifactRoot,
    ...(runtime && {
      runtimeDisk: {
        diskPath: runtime.diskPath,
        candidatePath: runtime.candidatePath,
      },
    }),
  });
}

const backupReceipt = z.strictObject({
  version: z.literal(2),
  kind: z.literal('allrice-backup'),
  operationId: z.uuid(),
  installationId: z.uuid(),
  accountGuestRuntime: AccountGuestRuntimeSchema.optional(),
  releaseDigest: digest,
  host: host,
  workerUid: z.number().int().positive(),
  runtimeGid: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  payload: digest,
  keys: digest,
  layout: RestoreHostLayoutSchema.optional(),
  wake: z.strictObject({ count: z.number().int().nonnegative(), digest }),
});
const restoreTarget = z.strictObject({
  installationId: z.uuid(),
  hostIdentity: digest,
  instanceKey: digest,
});
const BackupReceiptSchema = z.discriminatedUnion('sourceRetired', [
  backupReceipt.extend({ sourceRetired: z.literal(false) }),
  backupReceipt.extend({
    sourceRetired: z.literal(true),
    restoreTarget,
  }),
]);

export async function sealBackupReceipt(
  directory: string,
  privateKeyFile: string,
  retirementPath?: string,
) {
  const root = await realpath(directory);
  const snapshot = await boundedRead(join(root, 'snapshot.json'), 64 * 1024);
  const receipt = BackupReceiptSchema.parse(JSON.parse(snapshot.toString()));
  if (receipt.sourceRetired) {
    if (!retirementPath || basename(retirementPath) !== 'retired.json')
      invalid('RETIREMENT_REQUIRED');
    const file = await lstat(retirementPath);
    if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077)
      invalid('RETIREMENT_REQUIRED');
    const retired = z
      .object({
        operationId: z.uuid(),
        manifestDigest: digest,
        snapshotDigest: digest,
        restoreTarget,
        staging: z.string(),
      })
      .parse(
        JSON.parse((await boundedRead(retirementPath, 64 * 1024)).toString()),
      );
    if (
      retired.operationId !== receipt.operationId ||
      retired.manifestDigest !== receipt.releaseDigest ||
      retired.snapshotDigest !== releaseDigest(snapshot) ||
      retired.staging !== root ||
      JSON.stringify(retired.restoreTarget) !==
        JSON.stringify(receipt.restoreTarget)
    )
      invalid('RETIREMENT_REQUIRED');
  }
  for (const [path, checksum] of [
    ['data.age', receipt.payload],
    ['keys.age', receipt.keys],
  ] as const)
    if ((await fingerprint(join(root, path))).checksum !== checksum)
      invalid('BACKUP_FILE');
  await signBytes(
    receipt,
    join(root, 'backup.json'),
    join(root, 'backup.sig'),
    privateKeyFile,
    receipt.sourceRetired,
  );
  return receipt;
}

async function readBackupReceipt(directory: string, publicKeyFile: string) {
  const root = await realpath(directory);
  const signed = await signedBytes(
    join(root, 'backup.json'),
    join(root, 'backup.sig'),
    publicKeyFile,
    64 * 1024,
  );
  const receipt = BackupReceiptSchema.parse(JSON.parse(signed.toString()));
  for (const [path, checksum] of [
    ['data.age', receipt.payload],
    ['keys.age', receipt.keys],
  ] as const)
    if ((await fingerprint(join(root, path))).checksum !== checksum)
      invalid('BACKUP_FILE');
  return { receipt, digest: releaseDigest(signed) };
}

export async function verifyBackupReceipt(
  directory: string,
  publicKeyFile: string,
) {
  return (await readBackupReceipt(directory, publicKeyFile)).receipt;
}

const disasterRestoreGrant = z.strictObject({
  version: z.literal(1),
  kind: z.literal('allrice-disaster-restore'),
  backupDigest: digest,
  sourceInstallationId: z.uuid(),
  restoreTarget,
  // The disaster authority has fenced the source installation's ability to
  // write, including reboot/failover. Reference the operator's durable record.
  sourceFenceReference: z.string().min(1).max(512).trim(),
  sourceLayout: RestoreHostLayoutSchema.optional(),
});

export async function sealDisasterRestoreGrant(
  directory: string,
  privateKeyFile: string,
) {
  const root = await realpath(directory);
  const value = disasterRestoreGrant.parse(
    JSON.parse(
      (
        await boundedRead(join(root, 'authorization.json'), 64 * 1024)
      ).toString(),
    ),
  );
  return {
    digest: await signBytes(
      value,
      join(root, 'restore.json'),
      join(root, 'restore.sig'),
      privateKeyFile,
    ),
  };
}

export async function authorizeBackupRestore(
  directory: string,
  sourceKey: string,
  grant?: string,
  recoveryKey?: string,
) {
  const { receipt, digest } = await readBackupReceipt(directory, sourceKey);
  if (receipt.accountGuestRuntime === SINGLE_COMPANY_NAMESPACES)
    throw Error('OPS_ACCOUNT_NAMESPACE_DISASTER_RECOVERY_UNAVAILABLE');
  if (receipt.sourceRetired) {
    if (grant) invalid('RESTORE_AUTHORITY_CONFLICT');
    return {
      receipt,
      digest,
      restoreTarget: receipt.restoreTarget,
      layout: receipt.layout,
    };
  }
  if (!grant || !recoveryKey) invalid('DISASTER_RESTORE_AUTHORITY_REQUIRED');
  const [source, recovery] = await Promise.all(
    [sourceKey, recoveryKey].map(async (file) =>
      createPublicKey(await boundedRead(await realpath(file), 16 * 1024)),
    ),
  );
  if (source!.equals(recovery!)) invalid('DISASTER_RESTORE_AUTHORITY_REQUIRED');
  const root = await realpath(grant);
  const authority = disasterRestoreGrant.parse(
    JSON.parse(
      (
        await signedBytes(
          join(root, 'restore.json'),
          join(root, 'restore.sig'),
          recoveryKey,
          64 * 1024,
        )
      ).toString(),
    ),
  );
  if (
    authority.backupDigest !== digest ||
    authority.sourceInstallationId !== receipt.installationId ||
    (authority.sourceLayout &&
      receipt.layout &&
      !isDeepStrictEqual(authority.sourceLayout, receipt.layout))
  )
    invalid('DISASTER_RESTORE_AUTHORITY_MISMATCH');
  return {
    receipt,
    digest,
    restoreTarget: authority.restoreTarget,
    layout: receipt.layout ?? authority.sourceLayout,
    authorization: authority,
  };
}
