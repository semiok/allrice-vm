import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  repositoryMaterialDigest,
  repositoryDependencyDigest,
  repositoryGitTree,
  validateRepositoryArchive,
  repositoryDigest,
  readRepositoryArchive,
} from '@allrice/database';
import {
  RepositoryCiReceiptSchema,
  repositorySourceLimits,
  RepositoryBaselineSchema,
  RepositoryVerificationSchema,
  repairProfileId,
} from '@allrice/database/technical-contracts';
import {
  readRepositoryGitMaterial,
  ciMaterialDigest,
  repositoryGitMaterialLimits,
} from './repository-git-material.mjs';

import { readDevReleaseSha } from './repository-baseline-dev.ts';

it('registers a baseline against the matching 4.0 Web and Worker release', async () => {
  const sourceSha = 'a'.repeat(40);
  const replies = new Map([
    ['http://127.0.0.1:3311/api/health/ready', 'web'],
    ['http://127.0.0.1:3312/health/ready', 'worker'],
  ]);
  const reply = async (
    url: string | URL | Request,
    differentWorker: boolean,
    repository = 'semiok/allrice-vm',
    repositoryId = 1469490636,
  ) => {
    const service = replies.get(String(url));
    return Response.json({
      status: 'ready',
      identity: {
        sourceSha,
        sourceTree: 'b'.repeat(40),
        service,
        mode: 'production',
        environment: 'dev',
        repository,
        repositoryId,
        manifestDigest:
          'sha256:' +
          (differentWorker && service === 'worker' ? 'd' : 'c').repeat(64),
      },
    });
  };
  await expect(readDevReleaseSha((url) => reply(url, false))).resolves.toBe(
    sourceSha,
  );
  await expect(readDevReleaseSha((url) => reply(url, true))).rejects.toThrow(
    'REPOSITORY_DEV_IDENTITY_MISMATCH',
  );
  await expect(
    readDevReleaseSha((url) => reply(url, false, 'semiok/allrice')),
  ).rejects.toThrow('REPOSITORY_DEV_IDENTITY_UNAVAILABLE');
  await expect(
    readDevReleaseSha((url) =>
      reply(url, false, 'semiok/allrice-vm', 1323769790),
    ),
  ).rejects.toThrow('REPOSITORY_DEV_IDENTITY_UNAVAILABLE');
  await expect(
    readDevReleaseSha(async () => Response.json({ status: 'ready' })),
  ).rejects.toThrow('REPOSITORY_DEV_IDENTITY_UNAVAILABLE');
});

describe('immutable CI material capture and final production inventory', () => {
  it('keeps CI files/fileBytes aligned with the frozen 64 MB repair profile while enforcing the decoupled 128 MB CI total bound', () => {
    expect(repositoryGitMaterialLimits.files).toBe(
      repositorySourceLimits.files,
    );
    expect(repositoryGitMaterialLimits.fileBytes).toBe(
      repositorySourceLimits.fileBytes,
    );
    expect(repositoryGitMaterialLimits.totalBytes).toBe(128_000_000);
    expect(repositoryGitMaterialLimits.totalBytes).toBeGreaterThanOrEqual(
      repositorySourceLimits.totalBytes,
    );
    expect(repositorySourceLimits.files).toBe(8192);
    expect(repositorySourceLimits.fileBytes).toBe(2_000_000);
    expect(repositorySourceLimits.totalBytes).toBe(64_000_000);
    expect(repositorySourceLimits.jsonBytes).toBe(96_000_000);
    expect(repositorySourceLimits.archiveBytes).toBe(48_000_000);
    const root = mkdtempSync(join(tmpdir(), 'allrice-ci-source-bound-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'user.name', 'Fixture');
      git('config', 'user.email', 'fixture@example.test');
      const chunk = Buffer.alloc(repositorySourceLimits.fileBytes, 'x');
      const count = repositorySourceLimits.totalBytes / chunk.length;
      const ciCount = repositoryGitMaterialLimits.totalBytes / chunk.length;
      expect(Number.isInteger(count)).toBe(true);
      expect(Number.isInteger(ciCount)).toBe(true);
      const lock = Buffer.from('lockfileVersion: 9\n');
      writeFileSync(join(root, 'pnpm-lock.yaml'), lock);
      for (let i = 0; i < count; i++)
        writeFileSync(
          join(root, `source-${i}.txt`),
          i === 0 ? chunk.subarray(lock.length) : chunk,
        );
      git('add', '.');
      git('commit', '-qm', 'exact frozen repair source limit');
      const archive = readRepositoryGitMaterial(root, git('rev-parse', 'HEAD'));
      expect(archive.files).toHaveLength(count + 1);
      expect(archive.files.reduce((n, f) => n + f.sizeBytes, 0)).toBe(
        repositorySourceLimits.totalBytes,
      );
      expect(validateRepositoryArchive(archive).files).toHaveLength(count + 1);
      expect(ciMaterialDigest(archive.files)).toBe(
        repositoryMaterialDigest(archive.files),
      );
      expect(repositoryGitTree(archive)).toBe(git('rev-parse', 'HEAD^{tree}'));
      expect(Buffer.byteLength(JSON.stringify(archive))).toBeLessThan(
        repositorySourceLimits.jsonBytes,
      );
      const packed = gzipSync(Buffer.from(JSON.stringify(archive)));
      const baseline = RepositoryBaselineSchema.parse({
        version: 1,
        id: randomUUID(),
        repositoryId: 'semiok/allrice-vm',
        sourceSha: git('rev-parse', 'HEAD'),
        gitTree: git('rev-parse', 'HEAD^{tree}'),
        sourceDigest: repositoryMaterialDigest(archive.files),
        rootLockChecksum: archive.files.find(
          (f) => f.path === 'pnpm-lock.yaml',
        )!.checksum,
        dependencyConfigurationDigest: repositoryDependencyDigest(
          archive.files,
        ),
        archiveChecksum: repositoryDigest(packed),
        archiveBytes: packed.length,
        fileCount: archive.files.length,
        sourceBytes: repositorySourceLimits.totalBytes,
        observedDevSha: '3'.repeat(40),
        registeredAt: new Date().toISOString(),
        materializer: 'git-tracked-json-gzip-v1',
        profileId: repairProfileId,
        dependencyMode: 'runtime_builtins_only',
        monorepoDependenciesInstalled: false,
      });
      expect(readRepositoryArchive(packed, baseline).files).toHaveLength(
        count + 1,
      );
      expect(
        RepositoryBaselineSchema.safeParse({
          ...baseline,
          repositoryId: 'semiok/allrice',
        }).success,
      ).toBe(false);
      expect(
        RepositoryBaselineSchema.safeParse({
          ...baseline,
          sourceBytes: repositorySourceLimits.totalBytes + 1,
        }).success,
      ).toBe(false);
      for (const report of RepositoryVerificationSchema.options) {
        expect(
          report.shape.sourceBytes.safeParse(repositorySourceLimits.totalBytes)
            .success,
        ).toBe(true);
        expect(
          report.shape.sourceBytes.safeParse(
            repositorySourceLimits.totalBytes + 1,
          ).success,
        ).toBe(false);
      }
      writeFileSync(join(root, 'over-sandbox.txt'), 'x');
      git('add', '.');
      git('commit', '-qm', 'one byte over frozen repair source limit');
      const overSandbox = readRepositoryGitMaterial(
        root,
        git('rev-parse', 'HEAD'),
      );
      expect(overSandbox.files.reduce((n, f) => n + f.sizeBytes, 0)).toBe(
        repositorySourceLimits.totalBytes + 1,
      );
      expect(() => validateRepositoryArchive(overSandbox)).toThrow(
        'REPOSITORY_SOURCE_CHANGED',
      );
      rmSync(join(root, 'over-sandbox.txt'));
      for (let i = count; i < ciCount; i++)
        writeFileSync(join(root, `source-${i}.txt`), chunk);
      git('add', '-A');
      git('commit', '-qm', 'exact CI source limit');
      const ciArchive = readRepositoryGitMaterial(
        root,
        git('rev-parse', 'HEAD'),
      );
      expect(ciArchive.files).toHaveLength(ciCount + 1);
      expect(ciArchive.files.reduce((n, f) => n + f.sizeBytes, 0)).toBe(
        repositoryGitMaterialLimits.totalBytes,
      );
      expect(ciMaterialDigest(ciArchive.files)).toBe(
        repositoryMaterialDigest(ciArchive.files),
      );
      expect(() => validateRepositoryArchive(ciArchive)).toThrow(
        'REPOSITORY_SOURCE_CHANGED',
      );
      writeFileSync(join(root, 'overflow.txt'), 'x');
      git('add', '.');
      git('commit', '-qm', 'one byte over CI source limit');
      expect(() =>
        readRepositoryGitMaterial(root, git('rev-parse', 'HEAD')),
      ).toThrow('REPOSITORY_SOURCE_LIMIT');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
  it('retains all 4,097 and 8,192 tracked blobs with long UTF-8 paths and rejects the 8,193rd blob', () => {
    const root = mkdtempSync(join(tmpdir(), 'allrice-ci-file-bound-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'user.name', 'Fixture');
      git('config', 'user.email', 'fixture@example.test');
      const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: root,
        input: 'x',
        encoding: 'utf8',
      }).trim();
      const prefix = [
        '中'.repeat(60),
        '文'.repeat(60),
        '源'.repeat(60),
        '码'.repeat(48),
      ].join('/');
      const path = (i: number) => `${prefix}/${String(i).padStart(5, '0')}.ts`;
      expect(path(0)).toHaveLength(240);
      for (const count of [4097, 8192, 8193]) {
        git('read-tree', '--empty');
        execFileSync('git', ['update-index', '--index-info'], {
          cwd: root,
          input:
            `100644 ${oid}\tpnpm-lock.yaml\n` +
            Array.from(
              { length: count - 1 },
              (_, i) => `${i === 0 ? '100755' : '100644'} ${oid}\t${path(i)}\n`,
            ).join(''),
        });
        const tree = git('write-tree');
        const sha = git('commit-tree', tree, '-m', 'complete long-path tree');
        if (count === 8193) {
          expect(() => readRepositoryGitMaterial(root, sha)).toThrow(
            'REPOSITORY_SOURCE_LIMIT',
          );
          continue;
        }
        expect(
          execFileSync('git', ['ls-tree', '-lr', '-z', sha], {
            cwd: root,
            maxBuffer: 8_000_000,
          }).length,
        ).toBeGreaterThan(2_000_000);
        const archive = readRepositoryGitMaterial(root, sha);
        expect(archive.files).toHaveLength(count);
        expect(validateRepositoryArchive(archive).files).toHaveLength(count);
        expect(archive.files.find((f) => f.path === path(0))?.mode).toBe(
          '100755',
        );
        expect(archive.files.every((f) => f.contentBase64 === 'eA==')).toBe(
          true,
        );
        expect(ciMaterialDigest(archive.files)).toBe(
          repositoryMaterialDigest(archive.files),
        );
        expect(repositoryGitTree(archive)).toBe(tree);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
  it('binds the original CI checkout and requires complete production outputs only for validate', () => {
    const root = mkdtempSync(join(tmpdir(), 'allrice-ci-receipt-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const file = (name: string, bytes: string) => {
      mkdirSync(resolve(root, name, '..'), { recursive: true });
      writeFileSync(join(root, name), bytes);
    };
    try {
      git('init', '-q');
      git('config', 'user.name', 'Fixture');
      git('config', 'user.email', 'fixture@example.test');
      file(
        'package.json',
        JSON.stringify({
          scripts: { build: 'pnpm -r --if-present run build' },
        }),
      );
      file('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n');
      file('pnpm-lock.yaml', 'lockfileVersion: 9\n');
      file('.github/workflows/ci.yml', 'name: CI\n');
      file(
        'packages/contracts/package.json',
        JSON.stringify({
          name: '@allrice/contracts',
          scripts: { build: 'tsc -p tsconfig.build.json' },
        }),
      );
      const principal = 'packages/d-entry-principal';
      const history = 'packages/dsh-native-history-source';
      const manifest = 'lib/current-principal.manifest.json';
      file(
        `${principal}/package.json`,
        JSON.stringify({
          name: '@allrice/d-entry-principal',
          scripts: { build: 'node build.mjs' },
          exports: {
            './host': {
              types: './lib/types/host.d.ts',
              default: './lib/host.js',
            },
            './artifact': `./${manifest}`,
          },
        }),
      );
      file(
        `${history}/package.json`,
        JSON.stringify({
          name: '@allrice/dsh-native-history-source',
          scripts: { build: 'node build.mjs' },
          exports: { './remote': './lib/typert.remote-client.js' },
        }),
      );
      file(
        'apps/web/package.json',
        JSON.stringify({
          name: '@allrice/web',
          scripts: { build: 'next build' },
        }),
      );
      file(
        'apps/rice-bridge/package.json',
        JSON.stringify({
          name: '@allrice/rice-bridge',
          scripts: { build: 'tsc -p tsconfig.build.json' },
        }),
      );
      git('add', '.');
      git('commit', '-qm', 'fixture');
      const sha = git('rev-parse', 'HEAD'),
        archive = readRepositoryGitMaterial(root, sha);
      expect(ciMaterialDigest(archive.files)).toBe(
        repositoryMaterialDigest(archive.files),
      );
      expect(repositoryGitTree(archive)).toBe(git('rev-parse', 'HEAD^{tree}'));
      const script = resolve('scripts/acceptance/platform/repository-ci.mjs');
      const receiptPath = join(root, 'receipt.json');
      const run = (
        mode: 'capture' | 'finish',
        eventName = 'pull_request',
        job = 'validate',
        options: string[] = [],
      ) =>
        execFileSync(
          process.execPath,
          [
            script,
            mode,
            '--capture=' + join(root, 'capture.json'),
            '--output=' +
              join(root, mode === 'capture' ? 'capture.json' : 'receipt.json'),
            ...options,
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              GITHUB_REPOSITORY: 'semiok/allrice-vm',
              GITHUB_REPOSITORY_ID: '1469490636',
              GITHUB_RUN_ID: '123',
              GITHUB_RUN_ATTEMPT: '2',
              GITHUB_JOB: job,
              GITHUB_EVENT_NAME: eventName,
              GITHUB_EVENT_PATH: join(root, 'event.json'),
              RUNNER_OS: 'Linux',
              RUNNER_ARCH: 'X64',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
      file(
        'event.json',
        JSON.stringify({
          pull_request: {
            number: 312,
            head: { sha: 'a'.repeat(40) },
            base: { sha: 'b'.repeat(40) },
          },
        }),
      );
      run('capture');
      const capture = JSON.parse(
        readFileSync(join(root, 'capture.json'), 'utf8'),
      );
      expect(capture.dependencyConfigurationDigest).toBe(
        repositoryDependencyDigest(archive.files),
      );
      expect(
        capture.packages.map(({ name }: { name: string }) => name),
      ).toEqual([
        '@allrice/contracts',
        '@allrice/d-entry-principal',
        '@allrice/dsh-native-history-source',
        '@allrice/web',
      ]);
      const readReceipt = () =>
        RepositoryCiReceiptSchema.parse(
          JSON.parse(readFileSync(receiptPath, 'utf8')),
        );
      for (const job of [
        'compose-smoke',
        'developer-bootstrap',
        'tenant-workbench-browser',
      ]) {
        run('finish', 'pull_request', job);
        expect(readReceipt()).toMatchObject({
          job,
          checkoutSha: sha,
          build: null,
        });
        rmSync(receiptPath);
      }
      const rejectBuild = (reason: string) => {
        expect(() => run('finish')).toThrow(reason);
        expect(existsSync(receiptPath)).toBe(false);
      };
      rejectBuild('ENOENT');
      file(
        'packages/contracts/dist/index.js',
        'export const compiled = true;\n',
      );
      file(`${principal}/dist/decoy.js`, 'unrelated output');
      rejectBuild(`${principal}/lib`);
      mkdirSync(join(root, principal, 'lib'));
      rejectBuild(`CI_BUILD_OUTPUT_MISSING: ${principal}/lib`);
      file(`${principal}/${manifest}`, '');
      file(`${principal}/lib/host.js`, 'host');
      file(`${principal}/lib/types/host.d.ts`, 'declaration');
      rejectBuild(`CI_BUILD_EXPORT_MISSING: ${principal}/${manifest}`);
      file(`${principal}/${manifest}`, '{}');
      file(`${principal}/lib/host.js.map`, 'map');
      file(`${history}/dist/typert.remote-client.js`, 'decoy remote');
      rejectBuild(`${history}/lib`);
      symlinkSync(join(root, history, 'dist'), join(root, history, 'lib'));
      rejectBuild('CI_BUILD_SYMLINK');
      rmSync(join(root, history, 'lib'));
      file(`${history}/lib/typert.remote-client.js`, 'remote');
      file('apps/web/dist/index.js', 'decoy web');
      rejectBuild('apps/web/.next');
      file('apps/web/.next/BUILD_ID', 'build');
      file('apps/web/.next/cache/entry', 'ignored cache');
      run('finish');
      const receipt = readReceipt();
      expect(receipt).toMatchObject({
        checkoutSha: sha,
        headSha: 'a'.repeat(40),
        runAttempt: 2,
        build: {
          packages: [
            { name: '@allrice/contracts', fileCount: 1 },
            { name: '@allrice/d-entry-principal', fileCount: 4, sizeBytes: 20 },
            {
              name: '@allrice/dsh-native-history-source',
              fileCount: 1,
              sizeBytes: 6,
            },
            { name: '@allrice/web', fileCount: 1, sizeBytes: 5 },
          ],
        },
      });
      rmSync(receiptPath);
      file(`${history}/lib/typert.remote-client.js`, 'Remote');
      run('finish');
      const changed = readReceipt().build!.packages;
      const original = receipt.build!.packages;
      expect(
        changed
          .filter((pkg, i) => pkg.outputDigest !== original[i]!.outputDigest)
          .map((pkg) => pkg.path),
      ).toEqual([history]);
      rmSync(receiptPath);
      run('finish', 'pull_request', 'ci-build-inputs');
      const proof = JSON.parse(readFileSync(receiptPath, 'utf8'));
      rmSync(receiptPath);
      file('build.json', JSON.stringify(proof));
      rmSync(join(root, 'apps/web/.next'), { recursive: true });
      const buildReceipt = '--build-receipt=' + join(root, 'build.json');
      run('finish', 'pull_request', 'validate', [buildReceipt]);
      expect(readReceipt()).toMatchObject({
        job: 'validate',
        build: proof.build,
      });
      rmSync(receiptPath);
      for (const invalid of [
        { ...proof, runAttempt: 1 },
        { ...proof, checkoutTree: 'f'.repeat(40) },
        { ...proof, build: { ...proof.build, packages: [] } },
      ]) {
        file('build.json', JSON.stringify(invalid));
        expect(() =>
          run('finish', 'pull_request', 'validate', [buildReceipt]),
        ).toThrow('CI_BUILD_PROVENANCE_MISMATCH');
        expect(existsSync(receiptPath)).toBe(false);
      }
      file('apps/web/.next/BUILD_ID', 'build');
      run('finish', 'pull_request', 'tenant-workbench-mixed');
      const webProof = JSON.parse(readFileSync(receiptPath, 'utf8'));
      rmSync(receiptPath);
      file('build.json', JSON.stringify(webProof));
      const webBuild = '--build-job=tenant-workbench-mixed';
      expect(() =>
        run('finish', 'pull_request', 'validate', [buildReceipt]),
      ).toThrow('CI_BUILD_PROVENANCE_MISMATCH');
      run('finish', 'pull_request', 'validate', [buildReceipt, webBuild]);
      expect(readReceipt().build).toEqual(proof.build);
      rmSync(receiptPath);
      for (const eventName of ['push', 'schedule']) {
        file('event.json', '{}');
        run('finish', eventName);
        const observation = JSON.parse(
          readFileSync(join(root, 'receipt.json'), 'utf8'),
        );
        expect(observation).toMatchObject({
          scope:
            eventName === 'schedule'
              ? 'allrice.repository-nightly-ci.v1'
              : 'allrice.repository-ci.v1',
          event: eventName,
          checkoutSha: sha,
          headSha: null,
          baseSha: null,
        });
        expect(RepositoryCiReceiptSchema.safeParse(observation).success).toBe(
          eventName === 'push',
        );
        rmSync(receiptPath);
      }
      file('package.json', JSON.stringify({ scripts: { build: 'different' } }));
      rejectBuild('CI_TRACKED_SOURCE_CHANGED');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
