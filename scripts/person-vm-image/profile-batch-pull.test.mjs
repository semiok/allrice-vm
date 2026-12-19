import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  checkGuestProfileProof,
  identifyProfileArchive,
  packProfileArchive,
  parseGuestProfileProof,
  unpackProfileArchive,
} from './profile-archive.mjs';
import {
  copyProfileArchive,
  ProfileCopyFailure,
  pullProfileArchive,
} from './profile-transport.mjs';

let scratch;
let source;
let output;
let archive;

const digest = (data) => createHash('sha256').update(data).digest('hex');

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'employee-profile-pull-'));
  source = join(scratch, 'source');
  output = join(scratch, 'output');
  archive = join(scratch, 'profile.bundle');
  await Promise.all(
    [source, output].map((path) =>
      mkdir(join(path, 'plugins'), { recursive: true }),
    ),
  );
});

afterEach(async () => {
  await rm(scratch, { force: true, recursive: true });
});

async function seed() {
  const inputs = [
    ['entry.js', Buffer.from('export const idea = "科研";\n')],
    ['entry.js.map', Buffer.from('{"version":3,"mappings":"AAAA"}\n')],
  ];
  const files = [];
  for (const [reference, data] of inputs) {
    const path =
      'plugins/' +
      digest(reference) +
      (reference.endsWith('.map') ? '.map' : '.js');
    files.push({ reference, path, bytes: data.length, sha256: digest(data) });
    await writeFile(join(source, path), data);
  }
  const graph = { entries: [{ url: files[0].reference }], batches: [] };
  const manifest = JSON.stringify({ graph, files }, null, 2) + '\n';
  await writeFile(join(source, 'profile-code.json'), manifest);
  return { files, graph, manifest };
}

it('returns the original manifest, graph, JavaScript and source-map bytes from one archive', async () => {
  const { files, graph, manifest } = await seed();
  const receipt = await packProfileArchive(source, archive);
  expect(receipt.members).toBe(files.length + 1);
  expect(await identifyProfileArchive(archive)).toEqual({
    bytes: receipt.bytes,
    sha256: receipt.sha256,
  });
  await unpackProfileArchive(archive, output, receipt);
  const republished = await readFile(join(output, 'profile-code.json'), 'utf8');
  expect(republished).toBe(manifest);
  expect(JSON.parse(republished).graph).toEqual(graph);
  for (const member of files) {
    const bytes = await readFile(join(output, member.path));
    expect(bytes).toEqual(await readFile(join(source, member.path)));
    expect(digest(bytes)).toBe(member.sha256);
  }
});

it('round-trips the larger source map emitted by the RC.4 profile batch', async () => {
  const { files, graph } = await seed();
  const map = files[1];
  const bytes = Buffer.alloc(20_984_977, 0x61);
  map.bytes = bytes.length;
  map.sha256 = digest(bytes);
  await writeFile(join(source, map.path), bytes);
  await writeFile(
    join(source, 'profile-code.json'),
    JSON.stringify({ files, graph }),
  );

  const receipt = await packProfileArchive(source, archive);
  await unpackProfileArchive(archive, output, receipt);
  const unpacked = await readFile(join(output, map.path));
  expect(unpacked.length).toBe(bytes.length);
  expect(digest(unpacked)).toBe(map.sha256);
});

it.each([
  ['JavaScript member', 0, 16 * 1024 ** 2],
  ['source map', 1, 21 * 1024 ** 2],
])(
  'rejects an oversized %s before creating the archive',
  async (_name, index, limit) => {
    const { files, graph } = await seed();
    files[index].bytes = limit + 1;
    await writeFile(
      join(source, 'profile-code.json'),
      JSON.stringify({ files, graph }),
    );

    await expect(packProfileArchive(source, archive)).rejects.toThrow(
      'profile member',
    );
    await expect(readFile(archive)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it.each([
  ['partial', 'archive size'],
  ['extra bytes', 'archive members'],
  ['member integrity', 'member checksum'],
  ['archive integrity', 'archive checksum'],
  ['nonzero padding', 'padding'],
])(
  'keeps a %s archive from publishing a profile manifest',
  async (failure, error) => {
    await seed();
    const receipt = await packProfileArchive(source, archive);
    const original = await readFile(archive);
    switch (failure) {
      case 'partial':
        await writeFile(archive, original.subarray(0, -1));
        break;
      case 'extra bytes': {
        const extra = Buffer.concat([original, Buffer.alloc(1024, 1)]);
        await writeFile(archive, extra);
        receipt.bytes = extra.length;
        receipt.sha256 = digest(extra);
        break;
      }
      case 'member integrity':
        original[original.indexOf('AAAA')] ^= 1;
        await writeFile(archive, original);
        receipt.sha256 = digest(original);
        break;
      case 'archive integrity':
        receipt.sha256 = '0'.repeat(64);
        break;
      case 'nonzero padding':
        original[original.length - 1] ^= 1;
        await writeFile(archive, original);
        receipt.sha256 = digest(original);
        break;
    }
    await expect(
      unpackProfileArchive(archive, output, receipt),
    ).rejects.toThrow(error);
    await expect(
      readFile(join(output, 'profile-code.json')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

it.each(['duplicate', 'unexpected path', 'newline'])(
  'rejects a %s in the collector membership',
  async (failure) => {
    const { files, graph } = await seed();
    if (failure === 'duplicate') files.push(files[0]);
    if (failure === 'unexpected path') files[0].path = 'unlisted.js';
    if (failure === 'newline') files[0].path += '\n';
    await writeFile(
      join(source, 'profile-code.json'),
      JSON.stringify({ files, graph }),
    );
    await expect(packProfileArchive(source, archive)).rejects.toThrow(
      'profile member',
    );
    await expect(readFile(archive)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('rejects malformed inventory without exposing its contents', async () => {
  const { manifest } = await seed();
  const receipt = await packProfileArchive(source, archive);
  const bundle = await readFile(archive);
  const position = bundle.indexOf(manifest);
  expect(position).toBeGreaterThan(0);
  bundle.write('secret-invalid-fixture', position);
  await writeFile(archive, bundle);

  const failure = await unpackProfileArchive(archive, output, receipt).catch(
    (error) => error,
  );
  expect(failure).toMatchObject({ reason: 'inventory syntax' });
  expect(failure.stack).not.toContain('secret-invalid-fixture');
  expect(failure.cause).toBeUndefined();
  await expect(
    readFile(join(output, 'profile-code.json')),
  ).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

const receipt = {
  bytes: 1024,
  members: 2,
  sha256: 'a'.repeat(64),
  bootId: '009e54fb-ee3d-4f75-b631-5404ba2f08be',
};
const phase = async (_name, operation) =>
  operation(globalThis.AbortSignal.timeout(5000));
const fault = (category) => new ProfileCopyFailure({ category });

it('rejects a pack receipt from a boot other than the collector boot', () => {
  const collected = parseGuestProfileProof(
    JSON.stringify({ bootId: receipt.bootId }),
  );
  const restarted = {
    ...receipt,
    bootId: '3dc56fb3-66fa-4486-afdc-7dc507c4ddda',
  };
  expect(() =>
    parseGuestProfileProof(JSON.stringify(restarted), collected.bootId),
  ).toThrow('guest boot');
  expect(() =>
    parseGuestProfileProof(JSON.stringify(receipt), collected.bootId),
  ).not.toThrow();
});

function copyFixture(program, destination, signal, args = []) {
  return copyProfileArchive({
    executable: process.execPath,
    args: ['-e', program, destination, ...args],
    env: {},
    signal,
    destination,
    expectedBytes: receipt.bytes,
  });
}

it.each(['timeout', 'transient'])(
  'retries a joined %s only once after proving the same archive',
  async (category) => {
    const first = join(scratch, 'pull-1', 'profile-1.part');
    const second = join(scratch, 'pull-2', 'profile-2.part');
    const copy = vi
      .fn()
      .mockImplementationOnce(async (path) => {
        await writeFile(path, 'partial');
        throw fault(category);
      })
      .mockImplementationOnce((path) =>
        writeFile(path, Buffer.alloc(receipt.bytes)),
      );
    const currentSnapshot = vi.fn(async () => {
      expect(await readFile(first, 'utf8')).toBe('partial');
      return receipt;
    });
    await expect(
      pullProfileArchive({ scratch, receipt, phase, copy, currentSnapshot }),
    ).resolves.toBe(second);
    expect(currentSnapshot).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls.map(([path]) => path)).toEqual([first, second]);
    expect(await readFile(first, 'utf8')).toBe('partial');
  },
);

it.each([
  [
    'guest disappears',
    async () => {
      throw Error('sandbox no longer running');
    },
  ],
  [
    'guest restarts',
    async () => ({
      ...receipt,
      bootId: '3dc56fb3-66fa-4486-afdc-7dc507c4ddda',
    }),
  ],
])('refuses the retry when the %s', async (_reason, currentSnapshot) => {
  const copy = vi.fn().mockRejectedValue(fault('transient'));
  await expect(
    pullProfileArchive({ scratch, receipt, phase, copy, currentSnapshot }),
  ).rejects.toMatchObject({
    errors: [
      expect.objectContaining({
        transport: expect.objectContaining({ category: 'transient' }),
      }),
      expect.any(Error),
    ],
  });
  expect(copy).toHaveBeenCalledTimes(1);
});

it('refuses to retry a short archive even when the transfer exits successfully', async () => {
  const copy = vi.fn((path, signal) =>
    copyFixture(
      "require('node:fs').writeFileSync(process.argv[1], 'partial')",
      path,
      signal,
    ),
  );
  const currentSnapshot = vi.fn();
  await expect(
    pullProfileArchive({ scratch, receipt, phase, copy, currentSnapshot }),
  ).rejects.toMatchObject({
    transport: { category: 'length', exitCode: 0, bytes: 7 },
  });
  expect(copy).toHaveBeenCalledTimes(1);
  expect(currentSnapshot).not.toHaveBeenCalled();
});

it('caps writes to the copy tool temporary file at the claimed size', async () => {
  const part = join(scratch, 'over-limit.part');
  await expect(
    copyFixture(
      "const path = require('node:path'); const temp = path.join(path.dirname(process.argv[1]), '.msb-copy-' + process.pid + '-0'); require('node:fs').writeFileSync(temp, Buffer.alloc(2048));",
      part,
      globalThis.AbortSignal.timeout(5000),
    ),
  ).rejects.toMatchObject({
    transport: {
      category: 'length',
      bytes: receipt.bytes,
      acceptedArchiveBytes: 0,
    },
  });
  const files = await readdir(scratch);
  const temporary = files.find((path) => path.startsWith('.msb-copy-'));
  expect(temporary).toBeDefined();
  expect((await readFile(join(scratch, temporary))).length).toBe(receipt.bytes);
  expect(await readFile(part, 'utf8')).toBe('');
});

it('preserves the pack checksum category at the Host', () => {
  expect(() => checkGuestProfileProof({ error: 'member checksum' })).toThrow(
    'member checksum',
  );
});

it('preserves both attempts when a second transport failure exhausts the retry', async () => {
  const errors = [fault('transient'), fault('timeout')];
  const copy = vi
    .fn()
    .mockRejectedValueOnce(errors[0])
    .mockRejectedValueOnce(errors[1]);
  const currentSnapshot = vi.fn(async () => receipt);
  await expect(
    pullProfileArchive({ scratch, receipt, phase, copy, currentSnapshot }),
  ).rejects.toMatchObject({ errors });
  expect(copy).toHaveBeenCalledTimes(2);
  expect(currentSnapshot).toHaveBeenCalledTimes(1);
});

it('joins the timed-out copy child before reporting its outcome', async () => {
  const started = join(scratch, 'pid');
  const abort = new globalThis.AbortController();
  const result = copyFixture(
    "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);",
    join(scratch, 'timeout.part'),
    abort.signal,
    [started],
  );
  // Keep an early spawn failure observed while waiting for the child's PID.
  const stopped = result.catch((error) => error);
  try {
    const pid = await vi.waitFor(
      async () => {
        const pid = Number(await readFile(started, 'utf8'));
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        return pid;
      },
      { timeout: 3000 },
    );
    abort.abort(new globalThis.DOMException('copy deadline', 'TimeoutError'));
    expect(await stopped).toMatchObject({
      transport: { category: 'timeout', exitSignal: 'SIGKILL' },
    });
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  } finally {
    abort.abort();
    await stopped;
  }
});

it.each([
  'connection reset by peer',
  'reader closed before response',
  'filesystem read stream closed before terminal response',
  'filesystem stream closed before bulk acceptance',
  'filesystem stream client closed',
  'read id range: timed out before relay sent bytes',
  'read ready frame: unexpected end of stream',
])(
  'classifies %s without including raw stderr in the receipt',
  async (reason) => {
    const error = await copyFixture(
      'console.error(process.argv[2]); process.exitCode = 1;',
      join(scratch, 'failure.part'),
      globalThis.AbortSignal.timeout(5000),
      [reason + ' (private-path-fixture)'],
    ).catch((error) => error);
    expect(error).toMatchObject({
      transport: {
        category: 'transient',
        exitCode: 1,
        bytes: null,
        acceptedArchiveBytes: 0,
      },
    });
    expect(JSON.stringify(error)).not.toContain('private-path-fixture');
    expect(error.message).not.toContain('private-path-fixture');
  },
);

it.each([
  [{ bootId: receipt.bootId, sha256: receipt.sha256 }, 'receipt'],
  [{ bootId: receipt.bootId, bytes: receipt.bytes }, 'receipt'],
  [{ ...receipt, bytes: String(receipt.bytes) }, 'receipt'],
  [{ ...receipt, sha256: null }, 'receipt'],
  [{ ...receipt, sha256: 'b'.repeat(64) }, 'archive changed'],
])('labels an invalid retry proof as %j', async (proof, reason) => {
  const first = fault('transient');
  const copy = vi.fn().mockRejectedValue(first);
  await expect(
    pullProfileArchive({
      scratch,
      receipt,
      phase,
      copy,
      currentSnapshot: async () => proof,
    }),
  ).rejects.toMatchObject({
    errors: [first, expect.objectContaining({ reason })],
  });
  expect(copy).toHaveBeenCalledTimes(1);
});
