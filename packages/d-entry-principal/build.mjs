import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  readFile,
  writeFile,
  rm,
  mkdir,
  cp,
  mkdtemp,
  readdir,
  realpath,
  symlink,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve, relative, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { DSH_INSTALLED_DISTRIBUTION } from '@allrice/contracts';
import { build } from 'esbuild';
import {
  WorkspaceAnalyzer,
  WorkspaceCaches,
  FaceModelEmitter,
  writePackageArtifacts,
} from '@deepseek-ai/dsh-typert-generator';

const root = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(root, '../..');
const lib = resolve(root, 'lib');
const require = createRequire(import.meta.url);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(
  await readFile(resolve(root, 'package.json'), 'utf8'),
);
const dshVersion = DSH_INSTALLED_DISTRIBUTION.version;

// The native analyzer recognizes Remote identity from a registered
// protocol source project. These are the exact published declaration bytes,
// used only as build inputs; no native runtime/model/descriptor is authored.
const protocolDeclarations = {
  'index.d.ts':
    'abf601e00ec87db68c29b6f13064fc2cc9b5d24632c7d14062751709a0a5a33e',
  'json-value.d.ts':
    '8ed772e71505e86dcd7ca8ed89e60ed6907ec08152e2ca1ae204d12efe68ad40',
  'owned-value.d.ts':
    'fc1763edadf02c8c00d175d3c2e7784cc89e265c472e53026948544b8b914fe5',
  'principal.d.ts':
    '4a26eb780cc38714756c025724db3fc583b161ed17cb078ef32fdcc626cbbcd2',
  'remote-access.d.ts':
    '3a23e3f2c56778a5685c972ffb57c112b200c757ab923e9619b0d3d7f5ade776',
  'remote-error.d.ts':
    '343df344f7e7d9dcd0196a5b3b2912e8f3d0ee8c02e9623ce7e52b27ae0ba4f0',
  'remote-info.d.ts':
    '7f6772ade81733c5b2ddfb249a6632b2699a7d1c213a6dd69aad2df7fbc38e7a',
  'types.d.ts':
    '2b6ced0127d3c009be75be3cd5ad9b349f068327ce57a54cfc9b781b805ad4f6',
};
const valuesDeclarations = {
  'browser-user-agent.d.ts':
    '01e2be1a05a82e63be72558f6b48dbb0fdf5c312280440c112299607d957d556',
  'index.d.ts':
    'c95abf05090f64815228d3d84c255cb13819bedfc17ed7647769e8d2f2496034',
  'partial-json.d.ts':
    'd078e55e06f901888dfcca04a77c5169a60abc1b3f5794c387b885c72ad9f6ef',
};

/** Build-only input adapter, shared with its direct tests. The CLI always uses
 * the installed public package exports; optional paths permit isolated
 * corruption fixtures without ever changing an installed dependency.
 * @template T
 * @param {(options: import('@deepseek-ai/dsh-typert-generator').WorkspaceAnalyzerOptions) => T | Promise<T>} consume
 * @param {string} protocol
 * @param {string} values
 * @returns {Promise<T>}
 */
export async function withPrincipalGeneratorInput(
  consume,
  protocol = dirname(
    require.resolve('@deepseek-ai/dsh-typert-protocol/package.json'),
  ),
  values = dirname(
    require.resolve('@deepseek-ai/dsh-util-values/package.json'),
  ),
) {
  const createdScratch = await mkdtemp(
    join(tmpdir(), 'allrice-principal-typert-'),
  );
  try {
    const scratch = await realpath(createdScratch);
    const nativeRoot = join(scratch, 'packages/d-entry-principal');
    const contractsRoot = join(scratch, 'packages/contracts');
    const protocolRoot = join(scratch, 'packages/protocol');
    const valuesRoot = join(scratch, 'packages/values');
    const sourcePackages = [
      [root, nativeRoot],
      [join(workspace, 'packages/contracts'), contractsRoot],
    ];
    for (const [originalRoot, stagedRoot] of sourcePackages) {
      await cp(join(originalRoot, 'src'), join(stagedRoot, 'src'), {
        recursive: true,
        filter: (path) => !path.endsWith('.test.ts'),
      });
      await cp(
        join(originalRoot, 'package.json'),
        join(stagedRoot, 'package.json'),
      );
      if (stagedRoot === contractsRoot) {
        const path = join(stagedRoot, 'package.json');
        const contracts = JSON.parse(await readFile(path, 'utf8'));
        // The public analyzer maps lib/types to src, but not this owned
        // package's dist directory. Point only its temporary type entries at
        // the same real source exports already selected by authoring paths.
        for (const [subpath, entry] of [
          ['.', 'index'],
          ['./native-runtime', 'native-runtime'],
        ]) {
          if (contracts.exports[subpath].types !== `./dist/${entry}.d.ts`)
            throw Error('PRINCIPAL_CONTRACTS_EXPORTS_CHANGED');
          contracts.exports[subpath].types = `./src/${entry}.ts`;
        }
        await writeFile(path, JSON.stringify(contracts));
      }
      await symlink(
        join(originalRoot, 'node_modules'),
        join(stagedRoot, 'node_modules'),
        'dir',
      );
    }
    for (const input of [
      {
        name: '@deepseek-ai/dsh-typert-protocol',
        originalRoot: protocol,
        stagedRoot: protocolRoot,
        hash: '978d6b734b254549b5f01772763432f02a5ab33bfa1a50313effe6d62d9c2d50',
        declarations: protocolDeclarations,
        label: 'PROTOCOL',
      },
      {
        name: '@deepseek-ai/dsh-util-values',
        originalRoot: values,
        stagedRoot: valuesRoot,
        hash: 'ffee977600f33ded8c9c672f2675a084b6696a820a5795848d42e58c2fd026a3',
        declarations: valuesDeclarations,
        label: 'VALUES',
      },
    ]) {
      const originalManifest = await readFile(
        join(input.originalRoot, 'package.json'),
      );
      const metadata = JSON.parse(originalManifest.toString());
      if (
        metadata.name !== input.name ||
        metadata.version !== dshVersion ||
        digest(originalManifest) !== input.hash
      )
        throw Error(`PRINCIPAL_${input.label}_PACKAGE_CHANGED`);
      const declared = join(input.originalRoot, 'lib/types');
      const names = (await readdir(declared))
        .filter((name) => name.endsWith('.d.ts'))
        .sort();
      if (names.join(',') !== Object.keys(input.declarations).sort().join(','))
        throw Error(`PRINCIPAL_${input.label}_DECLARATIONS_CHANGED`);
      const source = join(input.stagedRoot, 'src');
      await mkdir(source, { recursive: true });
      await writeFile(join(input.stagedRoot, 'package.json'), originalManifest);
      for (const name of names) {
        const bytes = await readFile(join(declared, name));
        if (digest(bytes) !== input.declarations[name])
          throw Error(`PRINCIPAL_${input.label}_DECLARATIONS_CHANGED`);
        const target = join(source, name.replace(/\.d\.ts$/, '.ts'));
        await writeFile(target, bytes);
        if (digest(await readFile(target)) !== input.declarations[name])
          throw Error(`PRINCIPAL_${input.label}_COPY_CHANGED`);
      }
      await symlink(
        dirname(dirname(input.originalRoot)),
        join(input.stagedRoot, 'node_modules'),
        'dir',
      );
    }
    await symlink(
      join(workspace, 'node_modules'),
      join(scratch, 'node_modules'),
      'dir',
    );
    // The analyzer checks each source project with rootDir fixed to the analyzer root.
    // Keep the real principal/contracts graph within that root, preserving the
    // existing aliases' targets and every original strict compiler option.
    const original = new WorkspaceCaches().config(join(root, 'tsconfig.json'))
      .parsed.options;
    const paths = Object.fromEntries(
      Object.entries(original.paths ?? {}).map(([name, targets]) => [
        name,
        targets.map((target) => {
          const absolute = resolve(original.baseUrl ?? workspace, target);
          const sourcePackage = sourcePackages.find(
            ([originalRoot]) =>
              absolute === originalRoot ||
              absolute.startsWith(`${originalRoot}${sep}`),
          );
          return sourcePackage
            ? resolve(sourcePackage[1], relative(sourcePackage[0], absolute))
            : absolute;
        }),
      ]),
    );
    const config = {
      extends: join(root, 'tsconfig.json'),
      compilerOptions: {
        paths: {
          ...paths,
          '@deepseek-ai/dsh-typert-protocol': [
            join(protocolRoot, 'src/index.ts'),
          ],
          '@deepseek-ai/dsh-util-values': [join(valuesRoot, 'src/index.ts')],
        },
      },
      include: ['src/**/*.ts'],
    };
    for (const [originalRoot, packageRoot] of [
      ...sourcePackages,
      [root, protocolRoot],
      [root, valuesRoot],
    ])
      await writeFile(
        join(packageRoot, 'tsconfig.json'),
        JSON.stringify({
          ...config,
          extends: join(originalRoot, 'tsconfig.json'),
        }),
      );
    await writeFile(
      join(scratch, 'tsconfig.host.json'),
      JSON.stringify({
        ...config,
        include: [],
        files: [],
        references: [nativeRoot, contractsRoot, protocolRoot, valuesRoot].map(
          (path) => ({ path }),
        ),
      }),
    );
    return await consume({
      root: scratch,
      faces: ['host'],
      packages: [manifest.name],
      checkDiagnostics: true,
      rejectBuildOutputs: true,
    });
  } finally {
    // Remove only this created directory. fs.rm does not follow its symlinks.
    await rm(createdScratch, { recursive: true, force: true });
  }
}

/** @param {string} directory
 * @param {Readonly<Record<string, string>>} expectedGenerated
 * @param {readonly {specifier: string, version: string, sha256: string}[]} modules
 */
export async function sealPrincipalArtifacts(
  directory,
  expectedGenerated,
  modules,
) {
  const files = [];
  for (const path of [
    'host.js',
    'types.js',
    'policy.js',
    'artifacts.js',
    'typert.host.js',
    'typert.host.d.ts',
    'typert.remote-client.js',
    'typert.remote-client.d.ts',
    'typert.remote-client.d.ts.map',
    'types/host.d.ts',
    'types/types.d.ts',
    'types/policy.d.ts',
  ]) {
    const bytes = await readFile(resolve(directory, path));
    const expected = expectedGenerated[path];
    if (
      path.startsWith('typert.') &&
      (expected === undefined || !bytes.equals(Buffer.from(expected)))
    )
      throw Error(`PRINCIPAL_GENERATED_OUTPUT_CHANGED: ${path}`);
    files.push({ path, sha256: digest(bytes) });
  }
  await writeFile(
    resolve(directory, 'current-principal.manifest.json'),
    `${JSON.stringify({ schema: 1, package: manifest.name, version: manifest.version, dshVersion, files, modules }, null, 2)}\n`,
  );
}

export async function compilePrincipalHost() {
  // Source, contracts, Zod and both generated contributions are one closure.
  // Only public guest DSH/Cordis exports stay external so class/service identity
  // is the actual Host's identity, resolved from its trusted CLI, not this tree.
  const output = await build({
    absWorkingDir: root,
    entryPoints: ['src/host.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    write: false,
    metafile: true,
    external: ['@deepseek-ai/*', 'node:*'],
    tsconfig: 'tsconfig.json',
  });
  const compiled = output.outputFiles[0];
  if (!compiled) throw Error('PRINCIPAL_HOST_BUILD_MISSING');
  const publicImports = [
    ...new Set(
      Object.values(output.metafile.outputs).flatMap((file) =>
        file.imports
          .filter((entry) => entry.external && !entry.path.startsWith('node:'))
          .map((entry) => entry.path),
      ),
    ),
  ].sort();
  const modules = [];
  for (const specifier of publicImports) {
    if (
      !specifier.startsWith('@deepseek-ai/') ||
      specifier.includes('/src/') ||
      specifier.endsWith('/internal')
    )
      throw Error('PRINCIPAL_PRIVATE_IMPORT');
    const packageName = specifier.split('/').slice(0, 2).join('/');
    const version = JSON.parse(
      await readFile(require.resolve(`${packageName}/package.json`), 'utf8'),
    ).version;
    if (
      (packageName === '@deepseek-ai/cordis' &&
        version !== DSH_INSTALLED_DISTRIBUTION.cordisVersion) ||
      (packageName.startsWith('@deepseek-ai/dsh-') && version !== dshVersion)
    )
      throw Error('PRINCIPAL_MODULE_VERSION');
    modules.push({
      specifier,
      version,
      sha256: digest(await readFile(require.resolve(specifier))),
    });
  }
  const source = `import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
export const name = 'allrice-current-principal';
export const inject = ['connection', 'remoteAccess', 'typertGateway', 'typert', 'sessionController'];
const expected = ${JSON.stringify(modules)};
export async function apply(ctx, config) {
  const resolve = createRequire(config.moduleBase);
  const modules = new Map();
  for (const entry of expected) {
    const name = entry.specifier.split('/').slice(0, 2).join('/');
    const manifest = JSON.parse(await readFile(resolve.resolve(name + '/package.json'), 'utf8'));
    const path = resolve.resolve(entry.specifier);
    const hash = createHash('sha256').update(await readFile(path)).digest('hex');
    if (manifest.version !== entry.version || hash !== entry.sha256) throw Error('PRINCIPAL_GUEST_ARTIFACT_MISMATCH');
    modules.set(entry.specifier, await import(pathToFileURL(path).href));
  }
  const module = { exports: {} };
  const require = (name) => {
    if (name.startsWith('node:')) return resolve(name);
    if (!modules.has(name)) throw Error('PRINCIPAL_UNSEALED_IMPORT');
    return modules.get(name);
  };
  ((require, module, exports) => {
${compiled.text}
  })(require, module, module.exports);
  if (typeof module.exports.apply !== 'function') throw Error('PRINCIPAL_PLUGIN_MISSING');
  return module.exports.apply(ctx, config);
}
`;
  return { source, modules };
}

async function buildPrincipal() {
  // A partial generation/build is never a prepared artifact: remove the old
  // receipt first and only publish the new receipt after all outputs validate.
  await rm(resolve(lib, 'current-principal.manifest.json'), { force: true });
  await mkdir(lib, { recursive: true });
  const { generated, expectedGenerated } = await withPrincipalGeneratorInput(
    (options) => {
      const analysis = new WorkspaceAnalyzer(options).analyze();
      const host = analysis.faces.find((face) => face.face === 'host');
      if (!host) throw Error('PRINCIPAL_HOST_MODEL_MISSING');
      const generated = new FaceModelEmitter(host).emit(manifest.name);
      if (!generated.remote) throw Error('PRINCIPAL_REMOTE_MODEL_MISSING');
      // Keep the emitter's immutable strings before running any output writers.
      const expectedGenerated = Object.freeze({
        'typert.host.js': generated.js,
        'typert.host.d.ts': generated.dts,
        'typert.remote-client.js': generated.remote.js,
        'typert.remote-client.d.ts': generated.remote.dts,
        'typert.remote-client.d.ts.map': generated.remote.dtsMap,
      });
      return { generated, expectedGenerated };
    },
  );
  writePackageArtifacts(root, [
    { ...generated, packageRoot: relative(workspace, root) },
  ]);
  await writeFile(
    resolve(lib, 'artifacts.js'),
    "export { TYPERT } from './typert.host.js';\nexport { TYPERT_REMOTE } from './typert.remote-client.js';\n",
  );
  await build({
    absWorkingDir: root,
    entryPoints: { types: 'src/types.ts', policy: 'src/policy.ts' },
    outdir: 'lib',
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['@deepseek-ai/*'],
  });

  const { source, modules } = await compilePrincipalHost();
  await writeFile(resolve(lib, 'host.js'), source);
  const declarations = spawnSync(
    process.execPath,
    [
      require.resolve('typescript/bin/tsc'),
      '-p',
      resolve(root, 'tsconfig.build.json'),
    ],
    { stdio: 'inherit' },
  );
  if (declarations.status !== 0) throw Error('PRINCIPAL_DECLARATIONS_FAILED');
  await sealPrincipalArtifacts(lib, expectedGenerated, modules);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await buildPrincipal();
