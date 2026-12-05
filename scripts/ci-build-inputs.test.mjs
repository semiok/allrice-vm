import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { parse } from 'yaml';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./ci-build-inputs.sh', import.meta.url));
const recompress = fileURLToPath(
  new URL('./ci/recompress-build-inputs.py', import.meta.url),
);
const token =
  'e30.' +
  Buffer.from(
    JSON.stringify({
      scp: 'Actions.Results:run-backend:consumer-job',
    }),
  ).toString('base64url') +
  '.local-fixture';
const workspaceName = 'ci-build-inputs-2';
const storeName = 'ci-build-store-2';
const digest = (data) => createHash('sha256').update(data).digest('hex');
const identity = {
  GITHUB_REPOSITORY_ID: '1469490636',
  GITHUB_RUN_ID: '7001',
  GITHUB_RUN_ATTEMPT: '2',
  RUNNER_OS: 'Linux',
  RUNNER_ARCH: 'X64',
};
let root;
let ca;

beforeAll(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'ci-restore-'));
  ca = join(root, 'certificate.pem');
  await exec('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    join(root, 'key.pem'),
    '-out',
    ca,
  ]);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function zip(packed, filename, files) {
  await exec('python3', [
    '-c',
    'import sys, zipfile\nfrom pathlib import Path\n' +
      'with zipfile.ZipFile(sys.argv[2], "w") as archive:\n' +
      '    for name in sys.argv[3:]: archive.write(Path(sys.argv[1]) / name, name)\n',
    packed,
    filename,
    ...files,
  ]);
  return readFile(filename);
}

async function setup(onTestFinished, options = {}) {
  const temp = await mkdtemp(join(root, 'case-'));
  const checkout = join(temp, 'checkout');
  const packed = join(temp, 'pack');
  const storeBase = join(temp, 'store');
  const store = join(storeBase, 'v10');
  const runner = join(temp, 'runner');
  const modules = join(checkout, 'node_modules');
  const env = { ...process.env, ...identity, npm_config_store_dir: storeBase };
  await Promise.all([
    mkdir(modules, { recursive: true }),
    mkdir(join(checkout, 'packages/d-entry-principal/lib'), {
      recursive: true,
    }),
    mkdir(join(checkout, 'packages/dsh-native-history-source/lib'), {
      recursive: true,
    }),
    mkdir(join(store, 'files'), { recursive: true }),
    mkdir(join(store, 'index'), { recursive: true }),
    mkdir(runner),
  ]);
  await Promise.all([
    writeFile(
      join(checkout, 'package.json'),
      '{"packageManager":"pnpm@10.33.3"}\n',
    ),
    writeFile(
      join(modules, '.modules.yaml'),
      JSON.stringify({ storeDir: store }),
    ),
    writeFile(join(modules, 'workspace-proof'), 'new workspace'),
    writeFile(join(store, 'files/store-proof'), 'new store'),
    exec('git', ['init', '-q', checkout]),
  ]);
  await Promise.all([
    symlink('workspace-proof', join(modules, 'relative-proof')),
    link(join(modules, 'workspace-proof'), join(modules, 'hardlinked-proof')),
    options.configure?.(checkout, modules, store),
  ]);
  await exec(
    'git',
    [
      '-c',
      'user.name=CI fixture',
      '-c',
      'user.email=ci-fixture@example.invalid',
      'commit',
      '-qm',
      'fixture',
      '--allow-empty',
    ],
    { cwd: checkout },
  );
  await exec('bash', [script, 'pack'], {
    cwd: checkout,
    env: { ...env, CI_BUILD_INPUTS_DIR: packed },
  });
  const upload = (await options.editPack?.(packed)) ?? packed;
  // The normal restore creates these from the producer's archives.
  await Promise.all([
    rm(modules, { recursive: true }),
    rm(store, { recursive: true }),
  ]);

  const payload = {
    [workspaceName]: await zip(upload, join(temp, 'workspace.zip'), [
      'workspace.tar.zst',
      'workspace.sha256',
      'identity',
      ...(options.extraMembers ?? []),
    ]),
    [storeName]: await zip(upload, join(temp, 'store.zip'), [
      'store.tar.zst',
      'store.sha256',
    ]),
  };
  options.editZip?.(payload);
  const history = [];
  const server = createServer(
    {
      key: await readFile(join(root, 'key.pem')),
      cert: await readFile(ca),
    },
    async (request, response) => {
      try {
        const method = request.url.split('?')[0].split('/').at(-1);
        const parts = [];
        if (request.method === 'POST') {
          for await (const part of request) parts.push(part);
        }
        const body =
          parts.length > 0 ? JSON.parse(Buffer.concat(parts).toString()) : {};
        const namesById = { 1001: workspaceName, 1002: storeName };
        const name =
          body.name_filter ?? namesById[body.id_filter] ?? body.name ?? method;
        const call = {
          method,
          name,
          body,
          url: request.url,
          authorization: request.headers.authorization,
        };
        history.push(call);
        if (options.intercept?.(call, response, payload, history)) return;
        if (method === 'ListArtifacts') {
          const artifact = {
            workflow_run_backend_id: 'run-backend',
            workflow_job_run_backend_id: 'producer-job',
            database_id: name === storeName ? '1002' : '1001',
            name,
            size: String(payload[name].length),
            digest: 'sha256:' + digest(payload[name]),
            ...(typeof options.metadata === 'function'
              ? options.metadata(call, history)
              : options.metadata),
          };
          response.end(JSON.stringify({ artifacts: [artifact] }));
        } else if (method === 'GetSignedArtifactURL') {
          response.end(
            JSON.stringify({
              signed_url:
                'https://127.0.0.1:' +
                server.address().port +
                '/' +
                name +
                '?sig=fixture-signature-' +
                history.length +
                (options.expiredFirstUrl && history.length === 2
                  ? '&se=2000-01-01T00%3A00%3A00Z'
                  : ''),
            }),
          );
        } else {
          response.setHeader('Content-Length', payload[name].length);
          response.end(payload[name]);
        }
      } catch (error) {
        response.statusCode = 500;
        response.end(error.name);
      }
    },
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  const args = [
    '-c',
    [
      'set -euo pipefail',
      'stage=$(mktemp -d "$RUNNER_TEMP/allrice-ci-inputs.XXXXXXXX")',
      'trap \'bash "$1" clean-restore "$stage"\' EXIT',
      "trap 'exit 143' TERM",
      'bash "$1" prepare-restore "$stage"',
      'bash "$1" publish-restore "$stage"',
    ].join('\n'),
    '--',
    script,
  ];
  const launch = {
    cwd: checkout,
    env: {
      ...env,
      RUNNER_TEMP: runner,
      ACTIONS_RESULTS_URL: 'https://127.0.0.1:' + server.address().port + '/',
      ACTIONS_RUNTIME_TOKEN: token,
      CURL_CA_BUNDLE: ca,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      CI_BUILD_RESTORE_STORE: String(options.store === true),
      CI_BUILD_WORKSPACE_ARTIFACT_ID: '1001',
      CI_BUILD_STORE_ARTIFACT_ID: options.store ? '1002' : '',
      ...options.restoreEnv,
    },
  };
  return {
    temp,
    args,
    launch,
    history,
    runner,
    modules,
    store,
    run: () => exec('bash', args, launch),
  };
}

async function shim(fixture, command, body) {
  const { stdout } = await exec('which', [command]);
  const bin = join(fixture.temp, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, command), '#!/usr/bin/env bash\n' + body, {
    mode: 0o700,
  });
  fixture.launch.env.PATH = bin + ':' + fixture.launch.env.PATH;
  fixture.launch.env.CI_TEST_REAL_COMMAND = stdout.trim();
  fixture.launch.env.CI_TEST_WITNESS = join(fixture.temp, 'witness');
}

function closeShortRead(call, response, payload, history) {
  if (call.method !== workspaceName || history.length !== 3) return false;
  response.setHeader('Content-Length', payload[workspaceName].length);
  response.end(payload[workspaceName].subarray(0, 32));
  return true;
}

function distantRepeat() {
  // Repeated data beyond the original zstd window produces a smaller candidate.
  const block = randomBytes(2 * 1024 * 1024);
  return Buffer.concat([block, block]);
}

test.concurrent(
  'recompresses and restores both exact tar streams from the same run and attempt',
  async ({ onTestFinished }) => {
    const repeated = distantRepeat();
    const f = await setup(onTestFinished, {
      store: true,
      configure: (_checkout, modules, store) =>
        Promise.all([
          writeFile(join(modules, 'repeated'), repeated),
          writeFile(join(store, 'files/repeated'), repeated),
        ]),
      async editPack(packed) {
        const upload = packed + '-upload';
        const identityPath = join(packed, 'identity');
        const originalIdentity = await readFile(identityPath);
        const archives = ['workspace.tar.zst', 'store.tar.zst'];
        async function unpackedDigest(path) {
          const { stdout } = await exec('zstd', ['-dc', '--', path], {
            encoding: 'buffer',
            maxBuffer: 8 * 1024 * 1024,
          });
          return digest(stdout);
        }
        const before = await Promise.all(
          archives.map(async (name) => {
            const path = join(packed, name);
            return {
              bytes: (await stat(path)).size,
              compressed: digest(await readFile(path)),
              tar: await unpackedDigest(path),
            };
          }),
        );
        await exec('python3', [recompress, packed, upload]);
        expect(await readFile(join(upload, 'identity'))).toEqual(
          originalIdentity,
        );
        for (const [index, name] of archives.entries()) {
          const published = join(upload, name);
          expect((await stat(published)).size).toBeLessThan(
            before[index].bytes,
          );
          expect(await unpackedDigest(published)).toBe(before[index].tar);
          expect(digest(await readFile(join(packed, name)))).toBe(
            before[index].compressed,
          );
        }
        return upload;
      },
    });
    const result = await f.run();
    expect(await readFile(join(f.modules, 'workspace-proof'), 'utf8')).toBe(
      'new workspace',
    );
    expect(await readlink(join(f.modules, 'relative-proof'))).toBe(
      'workspace-proof',
    );
    expect(await readFile(join(f.modules, 'hardlinked-proof'), 'utf8')).toBe(
      'new workspace',
    );
    expect(await readFile(join(f.store, 'files/store-proof'), 'utf8')).toBe(
      'new store',
    );
    expect(digest(await readFile(join(f.modules, 'repeated')))).toBe(
      digest(repeated),
    );
    expect(digest(await readFile(join(f.store, 'files/repeated')))).toBe(
      digest(repeated),
    );
    expect(await readdir(f.runner)).toEqual([]);
    expect(
      result.stdout.match(/verified ZIP SHA-256 and member CRCs/g),
    ).toHaveLength(2);
    expect(f.history.map(({ method, name }) => [method, name])).toEqual([
      ['ListArtifacts', workspaceName],
      ['GetSignedArtifactURL', workspaceName],
      [workspaceName, workspaceName],
      ['ListArtifacts', storeName],
      ['GetSignedArtifactURL', storeName],
      [storeName, storeName],
    ]);
    for (const call of f.history) {
      expect(call.authorization).toBe(
        call.method === call.name ? undefined : 'Bearer ' + token,
      );
      if (call.method === 'ListArtifacts') {
        expect(call.body).toEqual({
          workflow_run_backend_id: 'run-backend',
          workflow_job_run_backend_id: 'consumer-job',
          id_filter: call.name === storeName ? '1002' : '1001',
        });
      }
      if (call.method === 'GetSignedArtifactURL') {
        expect(call.body).toEqual({
          workflow_run_backend_id: 'run-backend',
          workflow_job_run_backend_id: 'producer-job',
          name: call.name,
        });
      }
    }
  },
);

test.concurrent.for([
  [
    'an identity from another attempt',
    'store: original SHA-256 manifest does not match',
  ],
  ['an invalid zstd stream', 'store.tar.zst: zstd decode exited'],
])(
  'leaves the packed inputs available for retry when the store has %s',
  async ([problem, diagnostic], { onTestFinished }) => {
    await setup(onTestFinished, {
      configure: (_checkout, modules) =>
        writeFile(join(modules, 'repeated'), distantRepeat()),
      async editPack(packed) {
        const upload = packed + '-upload';
        const store = join(packed, 'store.tar.zst');
        const manifest = join(packed, 'store.sha256');
        const original = await readFile(store);
        const originalManifest = await readFile(manifest);
        const identity = await readFile(join(packed, 'identity'), 'utf8');
        if (problem === 'an identity from another attempt') {
          const priorIdentity = identity.replace(/\n7001\n2\n/, '\n7001\n1\n');
          expect(priorIdentity).not.toBe(identity);
          await writeFile(
            manifest,
            `${digest(original)}  store.tar.zst\n${digest(priorIdentity)}  identity\n`,
          );
        } else {
          const corrupt = Buffer.from('invalid zstd stream');
          await writeFile(store, corrupt);
          await writeFile(
            manifest,
            `${digest(corrupt)}  store.tar.zst\n${digest(identity)}  identity\n`,
          );
        }
        const names = (await readdir(packed)).sort();
        const before = await Promise.all(
          names.map(async (name) => digest(await readFile(join(packed, name)))),
        );
        await expect(
          exec('python3', [recompress, packed, upload]),
        ).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(diagnostic),
        });
        await expect(stat(upload)).rejects.toHaveProperty('code', 'ENOENT');
        expect((await readdir(packed)).sort()).toEqual(names);
        expect(
          await Promise.all(
            names.map(async (name) =>
              digest(await readFile(join(packed, name))),
            ),
          ),
        ).toEqual(before);
        await writeFile(store, original);
        await writeFile(manifest, originalManifest);
        await exec('python3', [recompress, packed, upload]);
        expect((await readdir(upload)).sort()).toEqual(names);
        return upload;
      },
    });
  },
);

test.concurrent(
  'leaves both directories intact when the final publication rename fails',
  async ({ onTestFinished }) => {
    await setup(onTestFinished, {
      async editPack(packed) {
        const upload = packed + '-upload';
        await mkdir(upload);
        const marker = join(upload, 'previous-output');
        await writeFile(marker, 'previous output');
        const names = (await readdir(packed)).sort();
        const before = await Promise.all(
          names.map((name) => readFile(join(packed, name))),
        );
        await expect(
          exec('python3', [recompress, packed, upload]),
        ).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('Build input recompression failed:'),
        });
        expect(await readdir(upload)).toEqual(['previous-output']);
        expect(await readFile(marker, 'utf8')).toBe('previous output');
        expect((await readdir(packed)).sort()).toEqual(names);
        expect(
          await Promise.all(names.map((name) => readFile(join(packed, name)))),
        ).toEqual(before);
      },
    });
  },
);

test.concurrent(
  'retries a ListArtifacts connection drop without opting into the CAS',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, {
      intercept(call, response, _payload, history) {
        if (call.method !== 'ListArtifacts' || history.length !== 1)
          return false;
        response.destroy();
        return true;
      },
    });
    const result = await f.run();
    expect(result.stderr).toMatch(/ListArtifacts: curl exit (52|55|56)/);
    expect(f.history.map(({ method }) => method)).toEqual([
      'ListArtifacts',
      'ListArtifacts',
      'GetSignedArtifactURL',
      workspaceName,
    ]);
    expect(f.history.slice(0, 2).map(({ body }) => body.id_filter)).toEqual([
      '1001',
      '1001',
    ]);
    expect(await readdir(f.runner)).toEqual([]);
  },
);

test.concurrent(
  'retries a short read using a new signed URL and fresh download',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, { intercept: closeShortRead });
    const result = await f.run();
    // Some TLS backends report a truncated HTTP body as a receive error.
    expect(result.stderr).toMatch(/Download: curl exit (?:18|56):/);
    const downloads = f.history.filter(
      ({ method }) => method === workspaceName,
    );
    expect(downloads).toHaveLength(2);
    expect(f.history[3].body).toEqual({
      workflow_run_backend_id: 'run-backend',
      workflow_job_run_backend_id: 'consumer-job',
      id_filter: '1001',
    });
    expect(downloads[0].url).not.toBe(downloads[1].url);
    expect(result.stderr + result.stdout).not.toContain('fixture-signature');
    expect(await readFile(join(f.modules, 'workspace-proof'), 'utf8')).toBe(
      'new workspace',
    );
  },
);

test.concurrent(
  'refuses changed metadata for the producer artifact during retry',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, {
      intercept: closeShortRead,
      metadata: (_call, history) =>
        history.length === 4 ? { digest: 'sha256:' + '0'.repeat(64) } : {},
    });
    await expect(f.run()).rejects.toMatchObject({
      stderr: expect.stringContaining('pinned artifact identity changed'),
    });
    expect(f.history).toHaveLength(4);
    await expect(
      readFile(join(f.modules, 'workspace-proof')),
    ).rejects.toHaveProperty('code', 'ENOENT');
  },
);

test.concurrent(
  'renews a download URL that is explicitly expired',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, {
      expiredFirstUrl: true,
      intercept(call, response) {
        if (call.method !== workspaceName || !call.url.includes('&se='))
          return false;
        response.writeHead(403).end();
        return true;
      },
    });
    const result = await f.run();
    expect(result.stderr).toContain('Download: HTTP 403: signed URL expired');
    expect(
      f.history.filter(({ method }) => method === 'GetSignedArtifactURL'),
    ).toHaveLength(2);
  },
);

for (const code of [35, 56]) {
  test.concurrent(
    'preserves and retries a curl reset with exit ' + code,
    { timeout: 15_000 },
    async ({ onTestFinished }) => {
      const f = await setup(onTestFinished);
      await shim(
        f,
        'curl',
        [
          'if [[ " $* " == *" --speed-time "* && ! -e "$CI_TEST_WITNESS" ]]; then',
          '  touch "$CI_TEST_WITNESS"',
          `  printf '%s\\n' '${code === 56 ? '302' : '000'}'`,
          `  printf '%s\\n' 'curl: (${code}) Connection reset by peer' >&2`,
          `  exit ${code}`,
          'fi',
          'exec "$CI_TEST_REAL_COMMAND" "$@"',
        ].join('\n'),
      );
      const result = await f.run();
      expect(result.stderr).toContain('Download: curl exit ' + code);
      expect(result.stderr).toContain('Connection reset by peer');
      expect(
        f.history.filter(({ method }) => method === 'GetSignedArtifactURL'),
      ).toHaveLength(2);
    },
  );
}

test.concurrent(
  'keeps both transient failures and exhausts exactly one retry',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, {
      intercept(_call, response, _payload, history) {
        response.writeHead(history.length === 1 ? 503 : 504);
        response.end('fixture-private-service-response');
        return true;
      },
    });
    await expect(f.run()).rejects.toMatchObject({
      stderr: expect.stringMatching(
        /1\/2 failed: ListArtifacts: HTTP 503[\s\S]*2\/2 failed: ListArtifacts: HTTP 504/,
      ),
    });
    expect(f.history).toHaveLength(2);
    expect(await readdir(f.runner)).toEqual([]);
  },
);

test.concurrent(
  'honors Retry-After beyond the jitter when it fits the remaining budget',
  { timeout: 20_000 },
  async ({ onTestFinished }) => {
    const received = [];
    const f = await setup(onTestFinished, {
      intercept(call, response) {
        if (call.method !== 'ListArtifacts') return false;
        received.push(performance.now());
        if (received.length !== 1) return false;
        response.writeHead(429, { 'Retry-After': '6' }).end();
        return true;
      },
    });
    await expect(f.run()).resolves.toMatchObject({
      stderr: expect.stringContaining('ListArtifacts: HTTP 429'),
    });
    expect(received).toHaveLength(2);
    expect(received[1] - received[0]).toBeGreaterThanOrEqual(5950);
  },
);

test.concurrent(
  'does not retry a local write failure even after receiving a 503',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished);
    await shim(
      f,
      'curl',
      [
        'if [[ " $* " == *" --speed-time "* ]]; then',
        "  printf '%s\\n' 503",
        "  printf '%s\\n' 'curl: (23) Failed writing output to destination' >&2",
        '  exit 23',
        'fi',
        'exec "$CI_TEST_REAL_COMMAND" "$@"',
      ].join('\n'),
    );
    await expect(f.run()).rejects.toMatchObject({
      stderr: expect.stringContaining(
        'curl exit 23: curl: (23) Failed writing output to destination (HTTP 503)',
      ),
    });
    expect(f.history.map(({ method }) => method)).toEqual([
      'ListArtifacts',
      'GetSignedArtifactURL',
    ]);
  },
);

for (const [label, options, error, requests] of [
  [
    'missing workspace upload ID',
    { restoreEnv: { CI_BUILD_WORKSPACE_ARTIFACT_ID: '' } },
    /Missing or invalid producer output CI_BUILD_WORKSPACE_ARTIFACT_ID/,
    0,
  ],
  [
    'missing requested store upload ID',
    { store: true, restoreEnv: { CI_BUILD_STORE_ARTIFACT_ID: '' } },
    /Missing or invalid producer output CI_BUILD_STORE_ARTIFACT_ID/,
    0,
  ],
  [
    'a different ID for the requested artifact name on the first lookup',
    { metadata: { database_id: '1003' } },
    /artifact ID differs from the producer output/,
    1,
  ],
  [
    'the pinned ID with a previous attempt name',
    { metadata: { name: 'ci-build-inputs-1' } },
    /invalid artifact identity/,
    1,
  ],
  [
    'foreign run metadata',
    { metadata: { workflow_run_backend_id: 'foreign-run' } },
    /invalid artifact identity/,
    1,
  ],
  [
    'store metadata from a different producer job',
    {
      store: true,
      metadata: ({ name }) =>
        name === storeName
          ? { workflow_job_run_backend_id: 'foreign-producer-job' }
          : {},
    },
    /workspace and store have different producer jobs/,
    4,
  ],
  [
    'outer digest mismatch',
    { metadata: { digest: 'sha256:' + '0'.repeat(64) } },
    /Outer ZIP SHA-256/,
    3,
  ],
  [
    'ZIP byte count mismatch',
    { metadata: { size: '999999' } },
    /ZIP byte count/,
    3,
  ],
  [
    'extra ZIP member',
    {
      extraMembers: ['store.sha256'],
    },
    /Unexpected ZIP member names/,
    3,
  ],
  [
    'CRC mismatch',
    {
      editZip(payload) {
        const file = payload[workspaceName];
        // Flip one byte of the first stored member, leaving its recorded CRC unchanged.
        const start = 30 + file.readUInt16LE(26) + file.readUInt16LE(28);
        file[start] ^= 1;
      },
    },
    /Bad CRC-32/,
    3,
  ],
  [
    'another run and attempt in the producer identity',
    {
      async editPack(packed) {
        const path = join(packed, 'identity');
        await writeFile(
          path,
          (await readFile(path, 'utf8')).replace(/\n7001\n2\n/, '\n6200\n1\n'),
        );
      },
    },
    /identity differs/,
    3,
  ],
  [
    'bad workspace archive digest under a valid outer ZIP',
    {
      async editPack(packed) {
        await writeFile(
          join(packed, 'workspace.sha256'),
          '0'.repeat(64) + '  workspace.tar.zst\n',
        );
      },
    },
    /workspace inner SHA-256/,
    3,
  ],
  [
    'CAS digest from another attempt',
    {
      store: true,
      async editPack(packed) {
        const oldIdentity = (
          await readFile(join(packed, 'identity'), 'utf8')
        ).replace(/\n7001\n2\n/, '\n7001\n1\n');
        const path = join(packed, 'store.sha256');
        const [line] = (await readFile(path, 'utf8')).split('\n');
        await writeFile(
          path,
          line + '\n' + digest(oldIdentity) + '  identity\n',
        );
      },
    },
    /store inner SHA-256/,
    6,
  ],
  [
    'an absolute symlink inside an otherwise verified workspace',
    {
      async configure(_checkout, modules, store) {
        await symlink(store, join(modules, 'unexpected-link'));
      },
    },
    /Tar symbolic link leaves its allowed roots/,
    3,
  ],
  [
    'unrelated HTTP status',
    {
      intercept(_call, response) {
        response.writeHead(403);
        response.end('fixture-private-service-response');
        return true;
      },
    },
    /ListArtifacts: HTTP 403/,
    1,
  ],
  [
    'a permanent 5xx status',
    {
      intercept(_call, response) {
        response.writeHead(501).end();
        return true;
      },
    },
    /ListArtifacts: HTTP 501/,
    1,
  ],
]) {
  test.concurrent(
    'fails closed before extraction on ' + label,
    { timeout: 15_000 },
    async ({ onTestFinished }) => {
      const f = await setup(onTestFinished, options);
      await expect(f.run()).rejects.toMatchObject({
        stderr: expect.stringMatching(error),
      });
      expect(f.history).toHaveLength(requests);
      await expect(
        readFile(join(f.modules, 'workspace-proof')),
      ).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readdir(f.runner)).toEqual([]);
    },
  );
}

async function interruptRestore(f, started) {
  const child = spawn('bash', f.args, {
    ...f.launch,
    detached: true,
    stdio: 'ignore',
  });
  const ended = new Promise((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', reject);
  });
  try {
    await Promise.race([
      started,
      ended.then(() => {
        throw Error('Restore exited before the observed stage');
      }),
    ]);
    process.kill(-child.pid, 'SIGTERM');
    expect(await ended).toBe(143);
    expect(await readdir(f.runner)).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      process.kill(-child.pid, 'SIGKILL');
  }
}

test(
  'cleans private staging when the action signals during transport',
  { timeout: 12_000 },
  async ({ onTestFinished }) => {
    let requestStarted;
    const requested = new Promise((resolve) => {
      requestStarted = resolve;
    });
    const f = await setup(onTestFinished, {
      intercept() {
        requestStarted();
        return true;
      },
    });
    await interruptRestore(f, requested);
  },
);

test(
  'preserves existing outputs when the action signals during CAS extraction',
  { timeout: 15_000 },
  async ({ onTestFinished }) => {
    const f = await setup(onTestFinished, { store: true });
    await mkdir(f.modules);
    await writeFile(join(f.modules, 'workspace-proof'), 'original workspace');
    await shim(
      f,
      'zstd',
      [
        'if [[ "$1" == -dc && "$3" == */store.tar.zst ]]; then',
        '  touch "$CI_TEST_WITNESS"',
        '  exec sleep 30',
        'fi',
        'exec "$CI_TEST_REAL_COMMAND" "$@"',
      ].join('\n'),
    );
    await interruptRestore(
      f,
      vi.waitFor(() => readFile(f.launch.env.CI_TEST_WITNESS), {
        timeout: 10_000,
      }),
    );
    expect(await readFile(join(f.modules, 'workspace-proof'), 'utf8')).toBe(
      'original workspace',
    );
    expect(
      (await readdir(f.launch.cwd)).filter((name) =>
        name.startsWith('.allrice-ci-inputs.'),
      ),
    ).toEqual([]);
    await expect(readdir(f.store)).rejects.toHaveProperty('code', 'ENOENT');
  },
);

test('every CI restore uses the IDs output by its producer uploads', async () => {
  const { jobs } = parse(
    await readFile(
      new URL('../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    ),
  );
  const producer = jobs['ci-build-inputs'];
  expect(producer.outputs).toMatchObject({
    'workspace-artifact-id':
      '${{ steps.workspace-upload.outputs.artifact-id }}',
    'store-artifact-id': '${{ steps.store-upload.outputs.artifact-id }}',
  });
  const uploads = producer.steps.filter(
    (step) => step.uses === 'actions/upload-artifact@v4',
  );
  const publication = producer.steps.find((step) =>
    step.run?.startsWith('python3 scripts/ci/recompress-build-inputs.py '),
  );
  const uploadRoot = '${{ runner.temp }}/allrice-ci-upload';
  expect(publication?.env.CI_BUILD_UPLOAD_DIR).toBe(uploadRoot);
  for (const upload of uploads) {
    expect(producer.steps.indexOf(upload)).toBeGreaterThan(
      producer.steps.indexOf(publication),
    );
  }
  expect(uploads).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'workspace-upload',
        with: expect.objectContaining({
          name: 'ci-build-inputs-${{ github.run_attempt }}',
          path: ['workspace.tar.zst', 'workspace.sha256', 'identity']
            .map((name) => uploadRoot + '/' + name + '\n')
            .join(''),
        }),
      }),
      expect.objectContaining({
        id: 'store-upload',
        with: expect.objectContaining({
          name: 'ci-build-store-${{ github.run_attempt }}',
          path: ['store.tar.zst', 'store.sha256']
            .map((name) => uploadRoot + '/' + name + '\n')
            .join(''),
        }),
      }),
    ]),
  );
  const consumers = Object.values(jobs).flatMap((job) =>
    (job.steps ?? [])
      .filter((step) => step.uses === './.github/actions/restore-build-inputs')
      .map((step) => ({ step, needs: job.needs })),
  );
  expect(consumers.length).toBeGreaterThan(0);
  for (const { step, needs } of consumers) {
    expect(needs).toContain('ci-build-inputs');
    expect(step.with['workspace-artifact-id']).toBe(
      '${{ needs.ci-build-inputs.outputs.workspace-artifact-id }}',
    );
    if (step.with.store && step.with.store !== 'false') {
      expect(step.with['store-artifact-id']).toBe(
        '${{ needs.ci-build-inputs.outputs.store-artifact-id }}',
      );
    }
  }
});

test.each([
  ['a timeout', null, '137'],
  ['the runner SIGINT', 'SIGINT', 'SIGTERM'],
])(
  'the composite isolates credentials and cleans staging after %s',
  async (_label, interrupt, exit) => {
    const definition = parse(
      await readFile(
        new URL(
          '../.github/actions/restore-build-inputs/action.yml',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    const action = Object.getPrototypeOf(async function () {}).constructor(
      'process',
      'require',
      'core',
      definition.runs.steps.at(-1).with.script,
    );
    const runtime = {
      PATH: '/usr/bin',
      RUNNER_TEMP: root,
      CI_BUILD_RESTORE_STORE: 'true',
      CI_BUILD_WORKSPACE_ARTIFACT_ID: '1001',
      CI_BUILD_STORE_ARTIFACT_ID: '1002',
      ACTIONS_RESULTS_URL: 'https://actions.example.invalid/',
      ACTIONS_RUNTIME_TOKEN: 'fixture-runtime-token',
      GITHUB_TOKEN: 'fixture-repository-token',
      'INPUT_GITHUB-TOKEN': 'fixture-input-token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-oidc-token',
    };
    const fakeProcess = Object.assign(new EventEmitter(), { env: runtime });
    const require = createRequire(import.meta.url);
    const calls = [];
    const warning = vi.fn();
    const kill = vi.fn();
    const run = action(
      fakeProcess,
      (name) => {
        if (name !== 'node:child_process') return require(name);
        return {
          spawn(program, args, options) {
            calls.push({ program, args, env: options.env });
            const child = new EventEmitter();
            if (program === 'timeout') {
              child.kill = kill.mockImplementation((signal) => {
                child.emit('close', null, signal);
              });
              globalThis.queueMicrotask(() => {
                if (interrupt) fakeProcess.emit(interrupt, interrupt);
                else child.emit('close', 137, null);
              });
            } else {
              rm(args.at(-1), { recursive: true }).then(
                () => child.emit('close', 0, null),
                (error) => {
                  child.emit('error', error);
                  child.emit('close', 1, null);
                },
              );
            }
            return child;
          },
        };
      },
      { warning },
    );
    await expect(run).rejects.toThrow('timeout exited with ' + exit);
    const stage = calls[0].args.at(-1);
    expect(calls).toEqual([
      {
        program: 'timeout',
        args: [
          '--kill-after=5s',
          '7m',
          'bash',
          'scripts/ci-build-inputs.sh',
          'prepare-restore',
          stage,
        ],
        env: {
          PATH: runtime.PATH,
          ACTIONS_RESULTS_URL: runtime.ACTIONS_RESULTS_URL,
          ACTIONS_RUNTIME_TOKEN: runtime.ACTIONS_RUNTIME_TOKEN,
          CI_BUILD_RESTORE_STORE: 'true',
          CI_BUILD_WORKSPACE_ARTIFACT_ID: '1001',
          CI_BUILD_STORE_ARTIFACT_ID: '1002',
        },
      },
      {
        program: 'bash',
        args: ['scripts/ci-build-inputs.sh', 'clean-restore', stage],
        env: { PATH: runtime.PATH },
      },
    ]);
    if (interrupt) expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    else expect(kill).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(fakeProcess.eventNames()).toEqual([]);
    expect(await readdir(root)).not.toContain(stage.split('/').at(-1));
  },
);

for (const [rollbackFails, title] of [
  [false, 'restores the recorded backup without testing its existence'],
  [true, 'retains the original if the rollback rename also fails'],
]) {
  test(title, { timeout: 15_000 }, async ({ onTestFinished }) => {
    const f = await setup(onTestFinished);
    await mkdir(f.modules);
    await writeFile(join(f.modules, 'workspace-proof'), 'original workspace');
    await shim(
      f,
      'python3',
      `if [[ "$#" == 5 && "$1" == - && "$2" == */.allrice-ci-inputs.* ]]; then
      shift
      exec "$CI_TEST_REAL_COMMAND" -c '
import errno
import os
from pathlib import Path
import sys

rename = Path.rename
lstat = os.lstat
def fail_workspace_rename(self, destination):
    failing_parents = ${rollbackFails ? '{"content", "previous"}' : '{"content"}'}
    if self.name == "node_modules" and self.parent.name in failing_parents:
        raise OSError(errno.EIO, "fixture publication or rollback I/O error")
    return rename(self, destination)
def fail_backup_stat(path, *args, **kwargs):
    if str(path).endswith("/previous/node_modules"):
        raise OSError(errno.EIO, "fixture backup stat I/O error")
    return lstat(path, *args, **kwargs)
Path.rename = fail_workspace_rename
os.lstat = fail_backup_stat
exec(compile(sys.stdin.read(), "publication fixture", "exec"))
' "$@"
    fi
    exec "$CI_TEST_REAL_COMMAND" "$@"`,
    );
    await expect(f.run()).rejects.toMatchObject({
      stderr: expect.stringMatching(
        rollbackFails
          ? /Could not restore.*fixture publication or rollback I\/O error[\s\S]*retained recovery directories/
          : /fixture publication or rollback I\/O error/,
      ),
    });
    const [staging] = (await readdir(f.launch.cwd)).filter((name) =>
      name.startsWith('.allrice-ci-inputs.'),
    );
    const proof = rollbackFails
      ? join(f.launch.cwd, staging, 'previous/node_modules/workspace-proof')
      : join(f.modules, 'workspace-proof');
    expect(await readFile(proof, 'utf8')).toBe('original workspace');
    if (!rollbackFails) expect(staging).toBeUndefined();
    expect(await readdir(f.runner)).toEqual([]);
  });
}
