import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assertNoPreviousWorker } from './production-upgrade-fence.js';

const io = vi.hoisted(() => ({ ps: vi.fn(), read: vi.fn() }));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: io.ps,
  }),
}));
vi.mock('node:fs/promises', () => ({
  readFile: io.read,
  realpath: async (path: string) => path,
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const root = '/test/disks';
const offlineVm = {
  vmId: 'c05220a3-b74b-48cb-8203-f1defae21828',
  nativeBinary: '/test/runtime/msb',
};
const signal = () => new AbortController().signal;
function ps(...processes: string[]) {
  const uid = process.getuid!();
  io.ps.mockResolvedValue({
    stderr: '',
    stdout: [
      `${uid} ${process.pid} node /node /test/current/apps/worker/dist/index.js`,
      ...processes.map(
        (command, index) => `${uid} ${index + 60000} ${command}`,
      ),
    ].join('\n'),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
});

it('proves absence with another exact AllRice VM still running', async () => {
  ps(
    'msb /test/runtime/msb machine --name allrice-a05220a3-b74b-48cb-8203-f1defae21828 --sandbox-id other',
  );
  await expect(
    assertNoPreviousWorker(root, signal(), offlineVm),
  ).resolves.toBeUndefined();
});

it.each(['', '-web'])(
  'rejects a live predecessor machine with name suffix %j',
  async (suffix) => {
    ps(
      `msb /test/runtime/msb machine --name allrice-${offlineVm.vmId}${suffix} --sandbox-id previous`,
    );
    await expect(
      assertNoPreviousWorker(root, signal(), offlineVm),
    ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
  },
);

it('rejects unidentifiable runtime processes and an incomplete census', async () => {
  ps('msb /test/runtime/msb machine --sandbox-id unknown');
  await expect(
    assertNoPreviousWorker(root, signal(), offlineVm),
  ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
  io.ps.mockResolvedValue({ stdout: '', stderr: '' });
  await expect(
    assertNoPreviousWorker(root, signal(), offlineVm),
  ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
});

it('rejects another Worker using the same disk root even with no native process', async () => {
  ps('node /node /test/previous/apps/worker/dist/index.js');
  io.read.mockResolvedValue(JSON.stringify({ disk: { root } }));
  await expect(
    assertNoPreviousWorker(root, signal(), offlineVm),
  ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
});
