import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import {
  readReleasedProfileAssets,
  readStartupProfileAssetUrls,
} from '../../apps/web/lib/d-entry/released-profile-assets.ts';
import { stageDshProfileAssets } from './stage-dsh-profile-assets.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const head = '1'.repeat(40);
const application = 'plugins/' + '2'.repeat(64) + '.js';
const artifact = 'apps/worker/dist/d-entry-web';
const next = 'apps/web/.next';
const moduleId = '@fixture/client.js-app';
const reference = `plugins/??${moduleId}/client.js&rev=build`;
const singleReference = `plugins/??${moduleId}/client.js&rev=single`;
const single = 'plugins/' + '3'.repeat(64) + '.js';
const script = (body, rev) =>
  body + `\n//# sourceMappingURL=??${moduleId}/client.js.map&rev=${rev}\n`;
const paths = {
  'managed/employee-web-entry.js': 'export const runtime = 1;',
  'managed/employee-web-entry.css': '.entry {color: black}',
  'managed/employee-account-entry.js': 'export const accountRuntime = 1;',
  'managed/employee-account-entry.css': '.account {color: black}',
  'managed/account-startup.js': 'export const accountDependency = 1;',
  'managed/chunk-startup.js': 'export const dependency = 1;',
  'managed/lazy-language.js': 'export const language = 1;',
  'managed/entry.js.map': '{"privateSource":true}',
  'native/index.html': '<div>Do not publish HTML</div>',
  'native/assets/index-unused.js': 'export const unused = 1;',
  'native/assets/vendor-aaaaaaaa.css':
    "@font-face {src:url('./fonts/native-AbCd.woff2')}",
  'native/assets/fonts/native-AbCd.woff2': 'test font payload',
  'guest/worker.js': '/* not a browser artifact */',
};

async function fixture(op) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'dsh-profile-assets-')),
  );
  try {
    await mkdir(join(root, next, 'static'), { recursive: true });
    await mkdir(join(root, next, 'server'), { recursive: true });
    const build = async (body, singleton = body, account = false) => {
      const source = account
        ? 'apps/worker/dist/d-entry-account-web'
        : artifact;
      const files = [];
      for (const [path, contents] of Object.entries({
        ...paths,
        [application]: script(body, 'build'),
        [single]: script(singleton, 'single'),
      })) {
        const filename = join(root, source, path);
        await mkdir(dirname(filename), { recursive: true });
        await writeFile(filename, contents);
        files.push({
          path,
          bytes: Buffer.byteLength(contents),
          sha256: digest(contents),
        });
      }
      const kernel = JSON.stringify({
        outputs: {
          '../fixture/managed/employee-web-entry.js': {
            imports: [
              {
                path: '../fixture/managed/chunk-startup.js',
                kind: 'import-statement',
              },
              {
                path: '../fixture/managed/lazy-language.js',
                kind: 'dynamic-import',
              },
            ],
          },
          '../fixture/managed/chunk-startup.js': { imports: [] },
          '../fixture/managed/employee-account-entry.js': {
            imports: [
              {
                path: '../fixture/managed/account-startup.js',
                kind: 'import-statement',
              },
            ],
          },
          '../fixture/managed/account-startup.js': { imports: [] },
          '../fixture/managed/lazy-language.js': { imports: [] },
        },
      });
      await writeFile(join(root, source, 'kernel-inputs.json'), kernel);
      const manifest = JSON.stringify({
        status: 'code-artifacts-only',
        source: { head, dirty: false },
        nativeRelease: { name: '@deepseek-ai/dsh-web-frontend' },
        ...(account && {
          profileRestrictions: [{ id: 'terminal-controller', disabled: true }],
        }),
        files,
        diagnostics: [
          {
            path: 'kernel-inputs.json',
            bytes: Buffer.byteLength(kernel),
            sha256: digest(kernel),
          },
        ],
        profile: {
          graph: {
            entries: [{ id: moduleId, rev: 'single', url: singleReference }],
            batches: [
              {
                url: reference,
                rev: 'build',
                phase: 'application',
                entries: [moduleId],
              },
            ],
          },
          files: [
            { ...files.find((item) => item.path === application), reference },
            {
              ...files.find((item) => item.path === single),
              reference: singleReference,
            },
          ],
        },
      });
      await writeFile(join(root, source, 'artifact.json'), manifest);
      return digest(manifest);
    };
    await op(root, build);
  } finally {
    await rm(root, { recursive: true });
  }
}

test('stages both sealed profiles without using the employee stamp for an account document', async () => {
  await fixture(async (root, build) => {
    const employee = await build('employee');
    const account = await build('account', 'account', true);
    await stageDshProfileAssets(root, head, true);
    await stageDshProfileAssets(root, head, true);
    const entrypoint = join(root, 'apps/web/server.mjs');
    await expect(
      readReleasedProfileAssets(employee, entrypoint),
    ).resolves.toMatchObject({
      root: '/_next/static/dsh-profile/' + employee + '/',
    });
    await expect(
      readReleasedProfileAssets(account, entrypoint, 'account'),
    ).resolves.toMatchObject({
      root: '/_next/static/dsh-profile/' + account + '/',
    });
    await expect(
      readReleasedProfileAssets(employee, entrypoint, 'account'),
    ).resolves.toBeUndefined();
    await expect(
      readReleasedProfileAssets(account, entrypoint),
    ).resolves.toBeUndefined();
    const packet = 'bundles/' + digest(script('account', 'build')) + '.js';
    expect(await readStartupProfileAssetUrls(entrypoint, 'account')).toEqual(
      [
        packet,
        'managed/employee-account-entry.js',
        'managed/account-startup.js',
        'managed/employee-account-entry.css',
        'native/assets/vendor-aaaaaaaa.css',
      ].map((path) => '/_next/static/dsh-profile/' + account + '/' + path),
    );
    expect(
      (await readdir(join(root, next, 'static/dsh-profile'))).sort(),
    ).toEqual([employee, account].sort());
    const accountIndexPath = join(
      root,
      next,
      'server/dsh-account-profile.json',
    );
    const accountIndex = JSON.parse(await readFile(accountIndexPath, 'utf8'));
    await writeFile(
      accountIndexPath,
      JSON.stringify({
        ...accountIndex,
        startup: [packet, 'managed/employee-web-entry.js'],
      }),
    );
    await expect(
      readStartupProfileAssetUrls(entrypoint, 'account'),
    ).resolves.toEqual([]);
    await expect(
      readReleasedProfileAssets(account, entrypoint, 'account'),
    ).resolves.toMatchObject({
      root: '/_next/static/dsh-profile/' + account + '/',
      startup: [],
    });
  });
});
test('stages sealed JS and CSS under immutable paths and changes the URL on new bytes', async () => {
  await fixture(async (root, build) => {
    const body = 'globalThis.application = 1;';
    const first = await build(body);
    await stageDshProfileAssets(root, head);
    await stageDshProfileAssets(root, head);
    const directory = join(root, next, 'static/dsh-profile', first);
    expect(await readdir(directory)).toEqual(['bundles', 'managed', 'native']);
    expect(await readdir(join(directory, 'native'))).toEqual(['assets']);
    expect(
      await readFile(join(directory, 'native/assets/index-unused.js'), 'utf8'),
    ).toBe(paths['native/assets/index-unused.js']);
    expect(
      await readFile(
        join(directory, 'native/assets/fonts/native-AbCd.woff2'),
        'utf8',
      ),
    ).toBe('test font payload');
    expect(await readdir(join(directory, 'managed'))).toEqual([
      'account-startup.js',
      'chunk-startup.js',
      'employee-account-entry.css',
      'employee-account-entry.js',
      'employee-web-entry.css',
      'employee-web-entry.js',
      'lazy-language.js',
    ]);
    const bytes = script(body, 'build');
    const bundle = 'bundles/' + digest(bytes) + '.js';
    expect(await readFile(join(directory, bundle), 'utf8')).toBe(bytes);
    expect(
      JSON.parse(
        await readFile(join(root, next, 'server/dsh-profile.json'), 'utf8'),
      ),
    ).toMatchObject({
      stamp: first,
      paths: expect.arrayContaining([bundle]),
      bundles: [
        {
          reference,
          revision: 'build',
          sha256: digest(bytes),
          layout: {
            phase: 'application',
            byteLength: Buffer.byteLength(bytes),
            entries: [
              {
                id: moduleId,
                offset: 0,
                length: Buffer.byteLength(body + '\n'),
              },
            ],
          },
        },
      ],
    });
    const entrypoint = join(root, 'apps/web/server.mjs');
    const released = await readReleasedProfileAssets(first, entrypoint);
    expect(released.root).toBe('/_next/static/dsh-profile/' + first + '/');
    expect(await readStartupProfileAssetUrls(entrypoint)).toEqual(
      [
        bundle,
        'managed/employee-web-entry.js',
        'managed/chunk-startup.js',
        'managed/employee-web-entry.css',
        'native/assets/vendor-aaaaaaaa.css',
      ].map((path) => released.root + path),
    );
    await expect(
      readReleasedProfileAssets('0'.repeat(64), entrypoint),
    ).resolves.toBeUndefined();
    await fixture(async (newRoot, newBuild) => {
      const second = await newBuild('globalThis.application = 2;');
      await stageDshProfileAssets(newRoot, head);
      const upgraded = await readReleasedProfileAssets(
        second,
        join(newRoot, 'apps/web/server.mjs'),
      );
      expect(upgraded.root).not.toBe(released.root);
    });
    expect(await readFile(join(directory, bundle), 'utf8')).toBe(bytes);
  });
});

test.each(['js', 'css'])(
  'refuses a manifest without the account entry %s',
  async (extension) => {
    await fixture(async (root, build) => {
      await build('trusted');
      const pathname = join(root, artifact, 'artifact.json');
      const manifest = JSON.parse(await readFile(pathname, 'utf8'));
      const missing = 'managed/employee-account-entry.' + extension;
      manifest.files = manifest.files.filter(({ path }) => path !== missing);
      await writeFile(pathname, JSON.stringify(manifest));
      await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
        'Employee Web public entry is missing',
      );
      expect(await readdir(join(root, next, 'static/dsh-profile'))).toEqual([]);
    });
  },
);

test('does not publish an existing stamped directory with extra files', async () => {
  await fixture(async (root, build) => {
    const stamp = await build('trusted');
    await stageDshProfileAssets(root, head);
    await writeFile(
      join(root, next, 'static/dsh-profile', stamp, 'unexpected.html'),
      'private',
    );
    await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
      /untrusted.*inventory/i,
    );
  });
});

test('refuses symlinks and mismatched bytes before publishing', async () => {
  await fixture(async (root, build) => {
    const path = join(root, artifact, application);
    await build('trusted');
    await writeFile(path, 'untrusted');
    await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
      /differs from the seal/,
    );
    expect(await readdir(join(root, next, 'static/dsh-profile'))).toEqual([]);
    await rm(path);
    const alias = join(root, 'other.js');
    await writeFile(alias, 'trusted');
    await symlink(alias, path);
    await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
      /Untrusted/,
    );
    expect(await readdir(join(root, next, 'server'))).toEqual([]);
  });
});

test('refuses an aggregate that does not match the individually sealed registration', async () => {
  await fixture(async (root, build) => {
    await build('first factory', 'other factory');
    await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
      /batch differs from sealed module registrations/,
    );
    expect(await readdir(join(root, next, 'static/dsh-profile'))).toEqual([]);
    expect(await readdir(join(root, next, 'server'))).toEqual([]);
  });
});

test('rejects an altered startup graph even when its target assets are sealed', async () => {
  await fixture(async (root, build) => {
    await build('trusted');
    const kernel = join(root, artifact, 'kernel-inputs.json');
    const metadata = JSON.parse(await readFile(kernel, 'utf8'));
    metadata.outputs['../fixture/managed/employee-web-entry.js'].imports = [
      {
        path: '../fixture/managed/account-startup.js',
        kind: 'import-statement',
      },
    ];
    await writeFile(kernel, JSON.stringify(metadata));
    await expect(stageDshProfileAssets(root, head)).rejects.toThrow(
      'Employee Web startup graph differs from the seal',
    );
    expect(await readdir(join(root, next, 'static/dsh-profile'))).toEqual([]);
  });
});
