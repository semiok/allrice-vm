import { readFile, readdir, readlink } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { readLinuxProcesses } from './linux-process-proof.ts';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  readdir: vi.fn(),
  readlink: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

function census(command: string, privilegedUids = '0\t0\t0') {
  const uid = 1201;
  const sudo = process.pid + 1;
  vi.spyOn(process, 'getuid').mockReturnValue(uid);
  const listProcesses: (directory: string) => Promise<string[]> = readdir;
  vi.mocked(listProcesses).mockResolvedValue([
    String(process.pid),
    String(sudo),
  ]);
  vi.mocked(readlink).mockImplementation(async (path) => {
    if (String(path).includes('/' + sudo + '/'))
      throw Object.assign(Error('ptrace denied'), { code: 'EACCES' });
    return '/usr/bin/node';
  });
  vi.mocked(readFile).mockImplementation(async (path) => {
    const value = String(path);
    const [pid, file] = value.split('/').slice(-2);
    const elevated = pid === String(sudo);
    switch (file) {
      case 'boot_id':
        return 'linux-fixture-boot';
      case 'status':
        return elevated
          ? `Uid:\t1201\t${privilegedUids}\n`
          : 'Uid:\t1201\t1201\t1201\t1201\n';
      case 'stat':
        return (
          pid +
          ' (fixture) ' +
          ['S', '1', ...Array(17).fill('0'), '42'].join(' ')
        );
      case 'cmdline':
        return elevated
          ? command
          : '/usr/bin/node\0/app/apps/worker/dist/index.js\0';
      case 'environ':
        if (elevated)
          throw Object.assign(Error('ptrace denied'), { code: 'EACCES' });
        return 'ALLRICE_ACCOUNT_PG_READER_OWNER=fixture\0';
      case 'cgroup':
        return '0::/fixture';
      default:
        throw Error('unexpected procfs request');
    }
  });
  return sudo;
}

it.each([
  ['setuid', '0\t0\t0'],
  ['PERM_USER', '1201\t0\t1201'],
])('reads a census during sudo %s', async (_state, uids) => {
  const sudo = census(
    '/usr/bin/sudo\0-n\0--\0/usr/local/libexec/allrice-storage-linux\0inventory\0',
    uids,
  );
  const found = await readLinuxProcesses(AbortSignal.timeout(1_000), {
    environment: true,
  });
  expect(found).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        pid: process.pid,
        executable: '/usr/bin/node',
      }),
      expect.objectContaining({
        pid: sudo,
        uid: 1201,
        executable: undefined,
        environment: undefined,
      }),
    ]),
  );
  expect(readlink).not.toHaveBeenCalledWith('/proc/' + sudo + '/exe');
});

it('still requires privileged procfs evidence for a different setuid invocation', async () => {
  census(
    '/usr/bin/sudo\0-n\0--\0/usr/bin/node\0/app/apps/worker/dist/index.js\0',
  );
  await expect(
    readLinuxProcesses(AbortSignal.timeout(1_000), { environment: true }),
  ).rejects.toMatchObject({ code: 'EACCES' });
});

it('requires procfs evidence when storage argv has no privileged UID', async () => {
  census(
    '/usr/bin/sudo\0-n\0--\0/usr/local/libexec/allrice-storage-linux\0inventory\0',
    '1201\t1201\t1201',
  );
  await expect(
    readLinuxProcesses(AbortSignal.timeout(1_000), { environment: true }),
  ).rejects.toMatchObject({ code: 'EACCES' });
});
