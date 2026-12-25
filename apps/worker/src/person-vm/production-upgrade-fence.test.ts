import type * as ChildProcess from 'node:child_process';
import type * as PersonVm from '@allrice/person-vm';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  assertNoPreviousWorker,
  withPreviousGatewayFenced,
} from './production-upgrade-fence.js';

const census = vi.hoisted(() => ({
  darwin: '',
  linux: vi.fn(),
}));
vi.mock('@allrice/person-vm', async (original) => ({
  ...(await original<typeof PersonVm>()),
  readLinuxProcesses: census.linux,
}));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcess>();
  const { promisify } = await import('node:util');
  const execute = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(
      (...args: unknown[]) => Reflect.apply(actual.execFile, undefined, args),
      {
        [promisify.custom](
          file: string,
          args: string[],
          options: { signal: AbortSignal },
        ) {
          if (file === '/bin/ps')
            return Promise.resolve({ stdout: census.darwin, stderr: '' });
          return execute(file, args, options);
        },
      },
    ),
  };
});

const platform = process.platform;
const roots: string[] = [];
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform });
  census.darwin = '';
  census.linux.mockReset();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function ownerFixture(target: 'darwin' | 'linux') {
  Object.defineProperty(process, 'platform', { value: target });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'allrice-owner-')));
  roots.push(root);
  const digest = 'a'.repeat(64);
  const config = join(root, 'instances', digest);
  const disk = join(root, 'disks');
  const entry = join(root, 'releases', digest, 'apps/worker/dist/index.js');
  await mkdir(config, { recursive: true });
  await mkdir(disk);
  await writeFile(
    join(config, 'person-vm-host.json'),
    JSON.stringify({ disk: { root: disk } }),
  );
  return { disk, config, entry };
}

it('recognizes a live Linux Worker across removal of its executable', async () => {
  const { disk, config, entry } = await ownerFixture('linux');
  census.linux.mockResolvedValue([
    {
      live: true,
      pid: process.pid + 1,
      executable: '/fixture/native/node/bin/node (deleted)',
      argv: ['node', entry],
      environment: ['ALLRICE_INSTALLATION_DIRECTORY=' + config],
    },
  ]);
  const signal = new AbortController().signal;
  await expect(assertNoPreviousWorker(disk, signal)).rejects.toMatchObject({
    code: 'LEASE_CONFLICT',
  });
  await expect(
    assertNoPreviousWorker(disk + '-missing', signal),
  ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
});

it('keeps a live Linux sandbox fenced after its executable is removed', async () => {
  const { disk } = await ownerFixture('linux');
  const vmId = '00000000-0000-4000-8000-000000000001';
  census.linux.mockResolvedValue([
    {
      live: true,
      pid: process.pid + 1,
      executable: '/fixture/native/msb-linux-aarch64 (deleted)',
      argv: ['msb-linux-aarch64', 'machine', '--name', 'allrice-' + vmId],
    },
  ]);
  await expect(
    assertNoPreviousWorker(disk, new AbortController().signal, {
      vmId,
      nativeBinary: '/current/native/msb-linux-aarch64',
    }),
  ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
});

it('reads the V2 macOS owner at its installed configuration and fails closed if it disappears', async () => {
  const { disk, config, entry } = await ownerFixture('darwin');
  const uid = process.getuid?.();
  census.darwin = `${uid} ${process.pid} node node fixture.js\n${uid} ${process.pid + 1} node node ${entry}\n`;
  const signal = new AbortController().signal;
  await expect(assertNoPreviousWorker(disk, signal)).rejects.toMatchObject({
    code: 'LEASE_CONFLICT',
  });
  await rm(join(config, 'person-vm-host.json'));
  await expect(assertNoPreviousWorker(disk, signal)).rejects.toMatchObject({
    code: 'ACTIVITY_UNKNOWN',
  });
});

async function listen(server: Server, host: string, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
  return (server.address() as AddressInfo).port;
}

function close(server: Server) {
  return new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

it.each(['127.0.0.1', '::1'])(
  'leaves an older %s gateway untouched and reserves its port through the joined stop',
  async (host) => {
    const previous = createServer();
    const port = await listen(previous, host);
    const signal = new AbortController().signal;
    const stop = vi.fn(async () => 'stopped');
    try {
      await expect(
        withPreviousGatewayFenced(host, [port], signal, stop),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(previous.listening).toBe(true);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await close(previous);
    }
    const race = createServer();
    await expect(
      withPreviousGatewayFenced(host, [port], signal, async () => {
        try {
          await expect(listen(race, host, port)).rejects.toMatchObject({
            code: 'EADDRINUSE',
          });
        } finally {
          if (race.listening) await close(race);
        }
        return stop();
      }),
    ).resolves.toBe('stopped');
    expect(stop).toHaveBeenCalledOnce();
    const reopened = createServer();
    try {
      expect(await listen(reopened, host, port)).toBe(port);
    } finally {
      if (reopened.listening) await close(reopened);
    }
  },
);

it('detects an older gateway on another listen address', async () => {
  const previous = createServer();
  const port = await listen(previous, '127.0.0.1');
  const stop = vi.fn(async () => 'stopped');
  try {
    await expect(
      withPreviousGatewayFenced(
        '::1',
        [port],
        new AbortController().signal,
        stop,
      ),
    ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    expect(stop).not.toHaveBeenCalled();
  } finally {
    await close(previous);
  }
});
