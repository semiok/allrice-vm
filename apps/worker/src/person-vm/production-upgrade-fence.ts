import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { PersonVmError, readLinuxProcesses } from '@allrice/person-vm';
import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import { verifyNamespaceGuestAbsent } from '@allrice/person-vm/namespace-runtime';

const execute = promisify(execFile);

/** Read both address families. A wildcard bind alone is insufficient on
 * Darwin: the kernel may also accept a listener on a specific address. */
async function listenerCount(port: number, signal: AbortSignal) {
  if (process.platform === 'darwin') {
    const { stdout, stderr } = await execute(
      '/usr/sbin/netstat',
      ['-an', '-p', 'tcp'],
      { signal, timeout: 3000, env: { LC_ALL: 'C' } },
    );
    if (stderr || !stdout.includes('Local Address'))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return stdout.split('\n').filter((line) => {
      const [protocol, , , local, , state] = line.trim().split(/\s+/);
      return (
        /^tcp[46]*$/.test(protocol ?? '') &&
        state === 'LISTEN' &&
        local?.endsWith('.' + port)
      );
    }).length;
  }
  if (process.platform === 'linux') {
    const rows = await Promise.all(
      ['/proc/net/tcp', '/proc/net/tcp6'].map((path) =>
        readFile(path, { encoding: 'utf8', signal }),
      ),
    );
    if (rows.some((text) => !text.includes('local_address')))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return rows
      .flatMap((text) => text.split('\n').slice(1))
      .filter((line) => {
        const [, local, , state] = line.trim().split(/\s+/);
        return (
          state === '0A' && parseInt(local?.split(':')[1] ?? '', 16) === port
        );
      }).length;
  }
  throw new PersonVmError('CLEANUP_INCOMPLETE');
}

type OfflineVm = { vmId: string; nativeBinary: string };
export interface UpgradeFence {
  assertPreviousOwnerGone(
    diskRoot: string,
    signal: AbortSignal,
    offlineVm?: OfflineVm,
  ): Promise<void>;
  listenerCount(port: number, signal: AbortSignal): Promise<number>;
}

async function assertNoLinuxWorker(
  diskRoot: string,
  signal: AbortSignal,
  offlineVm?: OfflineVm,
) {
  if (offlineVm && singleCompanyAccountGuest())
    await verifyNamespaceGuestAbsent(offlineVm.vmId, signal);
  const expectedRoot = await realpath(diskRoot);
  for (const row of await readLinuxProcesses(signal, { environment: true })) {
    if (!row.live || row.pid === process.pid) continue;
    const binary = basename(
      (row.executable ?? '').replace(/ \(deleted\)$/, ''),
    );
    if (
      offlineVm &&
      ['msb', basename(offlineVm.nativeBinary)].includes(binary)
    ) {
      const index = row.argv.indexOf('--name');
      const name = index >= 0 ? row.argv[index + 1] : undefined;
      if (
        !row.argv.includes('machine') ||
        !name ||
        !/^allrice-[a-f0-9-]{36}(-web)?$/.test(name) ||
        [`allrice-${offlineVm.vmId}`, `allrice-${offlineVm.vmId}-web`].includes(
          name,
        )
      )
        throw new PersonVmError('ACTIVITY_UNKNOWN');
    }
    if (!/^node(?:js)?$/.test(binary)) continue;
    const worker = row.argv.find((arg) =>
      arg.endsWith('/apps/worker/dist/index.js'),
    );
    if (!worker) continue;
    // The managed Linux service UID is dedicated. Its other Worker, if
    // present, cannot be treated as a disjoint release at the same root.
    const config = row.environment?.find((arg) =>
      arg.startsWith('ALLRICE_INSTALLATION_DIRECTORY='),
    );
    if (!config) throw new PersonVmError('ACTIVITY_UNKNOWN');
    const instance = config.slice(config.indexOf('=') + 1);
    if (!isAbsolute(instance)) throw new PersonVmError('ACTIVITY_UNKNOWN');
    const current = await readWorkerDiskRoot(
      join(instance, 'person-vm-host.json'),
      signal,
    );
    if (current === expectedRoot) throw new PersonVmError('LEASE_CONFLICT');
  }
}

/** Supported M1 launches use an absolute Worker entrypoint. Another such
 * process may still own the old runtime even when its gateway is already gone. */
async function assertNoDarwinWorker(
  diskRoot: string,
  signal: AbortSignal,
  offlineVm?: { vmId: string; nativeBinary: string },
) {
  if (process.platform !== 'darwin')
    throw new PersonVmError('ACTIVITY_UNKNOWN');
  const { stdout, stderr } = await execute(
    '/bin/ps',
    ['-axww', '-o', 'uid=,pid=,ucomm=,command='],
    { signal, timeout: 3000, env: { LC_ALL: 'C' } },
  );
  const ourUid = process.getuid?.();
  const processes = stdout
    .trim()
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line));
  if (
    stderr ||
    ourUid === undefined ||
    processes.some((entry) => !entry) ||
    !processes.some((entry) => Number(entry?.[2]) === process.pid)
  )
    throw new PersonVmError('ACTIVITY_UNKNOWN');

  const current = await realpath(diskRoot);
  const legacy = join(homedir(), 'allrice-dev-releases') + '/';
  for (const entry of processes) {
    if (!entry) continue;
    const command = entry[4] ?? '';
    const executable = entry[3];
    if (
      offlineVm &&
      (executable === 'msb' || executable === basename(offlineVm.nativeBinary))
    ) {
      // The pinned macOS runtime is `msb machine --name <sandbox>`.
      // Only a positively identified, different AllRice VM can be ignored.
      const name =
        /\smachine\s+--name\s+(allrice-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}(-web)?)(\s|$)/.exec(
          command,
        )?.[1];
      if (
        !name ||
        name === `allrice-${offlineVm.vmId}` ||
        name === `allrice-${offlineVm.vmId}-web`
      )
        throw new PersonVmError('ACTIVITY_UNKNOWN');
    }
    if (
      Number(entry[1]) !== ourUid ||
      Number(entry[2]) === process.pid ||
      !/^node(?:js)?$/i.test(entry[3] ?? '')
    )
      continue;
    const release = /(?:^|\s)(\S+)\/apps\/worker\/dist\/index\.js(?:\s|$)/.exec(
      command,
    )?.[1];
    if (!release || release.startsWith(legacy)) continue;
    const other = await darwinWorkerDiskRoot(release, signal);
    if (other === current) throw new PersonVmError('LEASE_CONFLICT');
  }
  signal.throwIfAborted();
}

async function readWorkerDiskRoot(configPath: string, signal: AbortSignal) {
  return parseWorkerDiskRoot(
    await readFile(configPath, { signal, encoding: 'utf8' }),
  );
}

async function parseWorkerDiskRoot(contents: string) {
  const config = JSON.parse(contents);
  if (typeof config?.disk?.root !== 'string' || !isAbsolute(config.disk.root))
    throw new PersonVmError('ACTIVITY_UNKNOWN');
  return await realpath(config.disk.root);
}

async function darwinWorkerDiskRoot(release: string, signal: AbortSignal) {
  if (!isAbsolute(release)) throw new PersonVmError('ACTIVITY_UNKNOWN');
  const releases = dirname(release);
  const digest = basename(release);
  if (basename(releases) === 'releases' && /^[a-f0-9]{64}$/.test(digest))
    return readWorkerDiskRoot(
      join(dirname(releases), 'instances', digest, 'person-vm-host.json'),
      signal,
    );

  const path = join(release, '.local/person-vm-host.json');
  let contents: string;
  try {
    // Only a missing config file permits the fallback. A missing disk root
    // in an existing configuration leaves the other Worker unclassified.
    contents = await readFile(path, { signal, encoding: 'utf8' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    const manifest = JSON.parse(
      await readFile(join(release, '.local/dev-build-identity.json'), {
        signal,
        encoding: 'utf8',
      }),
    );
    if (
      !Array.isArray(manifest?.files) ||
      manifest.files.some(
        (file: unknown) =>
          !file ||
          typeof file !== 'object' ||
          !('path' in file) ||
          typeof file.path !== 'string' ||
          file.path === '.local/person-vm-host.json',
      )
    )
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    return undefined; // a sealed legacy Worker with no VM Host
  }
  return parseWorkerDiskRoot(contents);
}

const upgradeFence: UpgradeFence = {
  async assertPreviousOwnerGone(diskRoot, signal, offlineVm) {
    try {
      if (process.platform === 'linux')
        await assertNoLinuxWorker(diskRoot, signal, offlineVm);
      else await assertNoDarwinWorker(diskRoot, signal, offlineVm);
      signal.throwIfAborted();
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof PersonVmError) throw cause;
      throw new PersonVmError('ACTIVITY_UNKNOWN', { cause });
    }
  },
  listenerCount,
};
export const assertNoPreviousWorker = upgradeFence.assertPreviousOwnerGone;

export async function assertExclusiveGatewayListener(
  port: number,
  signal: AbortSignal,
) {
  if ((await upgradeFence.listenerCount(port, signal)) !== 1)
    throw new PersonVmError('LEASE_CONFLICT');
  signal.throwIfAborted();
}

/** While the caller owns the physical VM lease, prove the previous host no
 * longer admits work at its exact gateway port. No request is served. */
export async function withPreviousGatewayFenced<T>(
  address: string,
  ports: readonly number[],
  signal: AbortSignal,
  stop: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const [port] = ports;
  if (
    ports.length !== 1 ||
    !port ||
    !Number.isInteger(port) ||
    port > 65535 ||
    port < 1
  )
    throw new PersonVmError('EGRESS_BINDING_INVALID');

  const guard = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      guard.once('error', reject);
      guard.listen({ host: address, port, exclusive: true }, resolve);
    }).catch((error: unknown) => {
      throw new PersonVmError('LEASE_CONFLICT', { cause: error });
    });
    await assertExclusiveGatewayListener(port, signal);
    return await stop();
  } finally {
    if (guard.listening)
      await new Promise<void>((resolve, reject) =>
        guard.close((error) => (error ? reject(error) : resolve())),
      );
  }
}
