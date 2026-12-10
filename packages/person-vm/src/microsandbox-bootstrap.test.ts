import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as syncFs from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type * as Filesystem from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonVmError } from './contract.ts';
import {
  bootstrapPersonVm,
  type PersonVmMemoryGuestPlan,
  type PersonVmStartingScope,
} from './guest-bootstrap.ts';
import {
  bootstrapMicrosandbox,
  stageAccountWebFiles,
} from './microsandbox-bootstrap.ts';
import { harness } from './test-support.ts';

const nodeRequire = createRequire(import.meta.url);

vi.mock('node:fs/promises', async (original) => {
  const filesystem = await original<typeof Filesystem>();
  return { ...filesystem, rm: vi.fn(filesystem.rm) };
});

const probeId = 'job_ethernet';
const plan = {
  files: [
    { path: '/work/init.cjs', contents: '', mode: 0o600 },
    { path: '/work/launcher', contents: '', mode: 0o700 },
  ],
  initialize: { executable: 'node', args: ['/work/init.cjs'] },
  launcher: '/work/launcher',
  env: {},
} satisfies PersonVmMemoryGuestPlan;
function row(address: string, prefix = 30, internal = false) {
  return { address, cidr: address + '/' + prefix, internal };
}
const finished = JSON.stringify({ code: 0, success: true, timed_out: false });
const stopped = JSON.stringify({ code: -1, success: false, timed_out: false });
function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'microsandbox-bootstrap-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function fixture(data: string = JSON.stringify([row('172.16.0.6')])) {
  const binding = {
    vmId: randomUUID(),
    instanceId: randomUUID(),
    personId: randomUUID(),
    organizationId: randomUUID(),
    leaseEpoch: 1,
  };
  const name = `allrice-${binding.vmId}`;
  const scope = {
    binding,
    signal: new AbortController().signal,
    assertCurrent: vi.fn(async () => {}),
  };
  const waitProbe = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted();
    return finished;
  });
  const readProbe = vi.fn(async () =>
    JSON.stringify({ id: probeId, d: data, s: 'stdout', e: null }),
  );
  const command = vi.fn(async (args: string[], signal: AbortSignal) => {
    if (args[0] === 'cp') {
      expect(args[2]).toContain(name + ':/work/');
      return '';
    }
    expect(args[1]).toBe(name);
    if (args[0] === 'exec') {
      if (!args.at(-1)?.includes('networkInterfaces()')) return 'job_init';
      expect(args.slice(0, -1)).toEqual([
        'exec',
        name,
        '--detach',
        '--no-stdin',
        '--no-tty',
        '--',
        '/usr/local/bin/node',
        '-e',
      ]);
      expect(args.at(-1)).toContain('interfaces.eth0');
      return probeId;
    }
    if (args[0] === 'wait')
      return args[3] === probeId ? waitProbe(signal) : finished;
    if (args[0] === 'logs') {
      expect(args.slice(2)).toEqual([
        '--job',
        probeId,
        '--source',
        'stdout',
        '--json',
      ]);
      return readProbe();
    }
    if (args[0] === 'kill') {
      expect(args.slice(2)).toEqual(['--job', probeId]);
      expect(signal.aborted).toBe(false);
      return '';
    }
    throw Error('unexpected native verb');
  });
  const bootstrap = (starting: PersonVmStartingScope = scope) =>
    bootstrapMicrosandbox({
      scope: starting,
      plan,
      stagingRoot: root,
      name,
      cleanupTimeoutMs: 2000,
      command,
    });
  return { bootstrap, binding, scope, command, waitProbe, readProbe };
}

it('labels a failed auth artifact read without retaining guest command output', async () => {
  const f = fixture();
  const native = await f.bootstrap();
  f.command.mockRejectedValueOnce(
    new PersonVmError('PROVIDER_FAILED', {
      cause: Error('synthetic private native command output'),
    }),
  );
  await expect(
    native.readNativeWebAuth!({
      dshHome: '/work/dsh',
      origin: 'http://127.0.0.1:32179/',
      nonce: randomUUID(),
      timeoutMs: 3000,
    }),
  ).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
    message: 'PROVIDER_FAILED',
    cause: 'AUTH_ARTIFACT_READ_FAILED',
  });
});

it.each([
  { initialize: 75, verify: 0, exit: 75, revoke: false },
  { initialize: 0, verify: 24, exit: 24, revoke: false },
  { initialize: 0, verify: 0, exit: 0, revoke: false },
  { initialize: 0, verify: 0, exit: 0, revoke: true },
])(
  'requires the actual shell sequence and an independent mkdir fence ($initialize, $verify, revoked=$revoke)',
  async ({ initialize, verify, exit, revoke }) => {
    const { scope, binding } = fixture();
    const controls = '/opt/allrice/command-memory/' + 'a'.repeat(64);
    const state = '/run/allrice-command-memory';
    const config = state + '/config.json';
    const initializer = join(root, 'test initializer.cjs');
    await writeFile(
      initializer,
      `process.exit(process.argv[2] === 'config file.json' ? ${initialize} : 99);`,
    );
    let status: number | null = null;
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === 'exec') {
        const initializerJob = args.indexOf('allrice-initialize-dsh-disk');
        if (initializerJob === -1) return 'prepare';
        const result = spawnSync(
          '/bin/sh',
          [
            '-c',
            args[initializerJob - 1]!,
            args[initializerJob]!,
            process.execPath,
            initializer,
            'config file.json',
            `console.log('verifier ran'); process.exit(${verify});`,
          ],
          { encoding: 'utf8' },
        );
        expect(result.error).toBeUndefined();
        expect(result.stdout).toBe(initialize === 0 ? 'verifier ran\n' : '');
        expect(result.status).toBe(exit);
        status = result.status;
        return 'initialize-and-verify';
      }
      if (args[0] === 'wait' && args[3] === 'initialize-and-verify')
        return JSON.stringify({
          code: status,
          success: status === 0,
          timed_out: false,
        });
      if (args[0] === 'wait') {
        if (revoke)
          scope.assertCurrent.mockRejectedValueOnce(
            new PersonVmError('LEASE_LOST'),
          );
        return finished;
      }
      if (args[0] === 'cp') return '';
      throw Error('unexpected native verb');
    });

    const bootstrap = bootstrapMicrosandbox({
      scope,
      name: 'allrice-' + binding.vmId,
      plan: {
        files: [
          { path: config, contents: '{}', mode: 0o600 },
          { path: '/work/owner/profile.json', contents: '{}', mode: 0o600 },
        ],
        initialize: {
          executable: 'node',
          args: [controls + '/initialize.cjs', config],
        },
        launcher: controls + '/launch-dsh.sh',
        env: {
          BASH_ENV: controls + '/bash-env.sh',
          ALLRICE_MEMORY_RECEIPT_WRITER: controls + '/command-observer.cjs',
          ALLRICE_MEMORY_RECEIPT_DIRECTORY: state + '/receipts',
          ALLRICE_MEMORY_RECEIPT_NODE: '/usr/local/bin/node',
        },
      },
      readonlyCommandMemoryDirectory: controls,
      dshSandbox: {
        guestDirectory: '/opt/allrice/dsh/' + 'b'.repeat(64),
        sha256: 'c'.repeat(64),
        cliSha256: 'd'.repeat(64),
      },
      stagingRoot: root,
      cleanupTimeoutMs: 2000,
      command,
    });
    if (revoke) {
      await expect(bootstrap).rejects.toMatchObject({ code: 'LEASE_LOST' });
      expect(command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
      ]);
      return;
    }
    if (exit === 0)
      await expect(bootstrap).resolves.toHaveProperty(
        'launch',
        expect.any(Function),
      );
    else
      await expect(bootstrap).rejects.toMatchObject({
        code: 'PROVIDER_FAILED',
      });
    expect(command.mock.calls.map(([args]) => args[0])).toEqual([
      'exec',
      'wait',
      'exec',
      'wait',
      'cp',
      'cp',
      'exec',
      'wait',
    ]);
    expect(command.mock.calls[2]?.[0].slice(-4)).toEqual([
      '/bin/mkdir',
      '-p',
      '--',
      '/work/owner',
    ]);
    expect(command.mock.calls.at(-1)?.[0][3]).toBe('initialize-and-verify');
  },
);

it.each(['10.4.1.10', '172.16.0.6', '192.168.4.2'])(
  'returns exactly one current private assigned guest IPv4 %s after native wait and logs',
  async (address) => {
    const f = fixture(JSON.stringify([row(address)]));
    const native = await f.bootstrap();
    expect(f.waitProbe).not.toHaveBeenCalled();
    await expect(native.readNativeWebGuestAddress!()).resolves.toBe(address);
    expect(f.waitProbe).toHaveBeenCalledTimes(1);
    expect(f.readProbe).toHaveBeenCalledTimes(1);
    expect(f.command.mock.calls.slice(-3).map(([args]) => args[0])).toEqual([
      'exec',
      'wait',
      'logs',
    ]);
  },
);

it.each([
  ['no eth0 address', '[]'],
  ['malformed reply', 'bad-json'],
  [
    'multiple eth0 addresses',
    JSON.stringify([row('10.0.0.2'), row('10.0.0.6')]),
  ],
  ['gateway', JSON.stringify([row('172.16.0.5')])],
  ['wrong subnet', JSON.stringify([row('172.16.0.6', 24)])],
  ['wildcard', JSON.stringify([row('0.0.0.0')])],
  ['loopback', JSON.stringify([row('127.0.0.2')])],
  ['internal flag', JSON.stringify([row('172.16.0.6', 30, true)])],
  ['nonprivate IPv4', JSON.stringify([row('100.64.0.2')])],
  ['IPv6', JSON.stringify([row('fd00::2')])],
])('fails closed for %s', async (_label, data) => {
  const native = await fixture(data).bootstrap();
  await expect(native.readNativeWebGuestAddress!()).rejects.toMatchObject({
    code: 'PROVIDER_FAILED',
  });
});

it('withholds the address when the binding changes during the native read', async () => {
  const f = fixture();
  const native = await f.bootstrap();
  const originalRead = f.readProbe.getMockImplementation()!;
  f.readProbe.mockImplementationOnce(async () => {
    f.scope.assertCurrent.mockRejectedValue(new PersonVmError('LEASE_LOST'));
    return originalRead();
  });
  await expect(native.readNativeWebGuestAddress!()).rejects.toMatchObject({
    code: 'LEASE_LOST',
  });
  expect(f.waitProbe).toHaveBeenCalledTimes(1);
  expect(f.command.mock.calls.some(([args]) => args[0] === 'kill')).toBe(false);
});

it('joins the exact probe on scope retirement before the startup lease can close', async () => {
  const f = fixture(),
    entered = latch(),
    cleanupEntered = latch(),
    releaseCleanup = latch();
  f.waitProbe
    .mockImplementationOnce(
      (active) =>
        new Promise((_resolve, reject) => {
          active.addEventListener('abort', () => reject(active.reason), {
            once: true,
          });
          entered.release();
        }),
    )
    .mockImplementationOnce(async (active) => {
      expect(active.aborted).toBe(false);
      cleanupEntered.release();
      await releaseCleanup.promise;
      return stopped;
    });
  let settled = false;
  const outcome = bootstrapPersonVm({
    binding: f.binding,
    signal: f.scope.signal,
    assertCurrent: f.scope.assertCurrent,
    native: { bootstrap: f.bootstrap },
    runtime: {
      ...harness().runtime,
      memoryGuestPlan: async () => plan,
      async start(_binding, _signal, scope) {
        void scope.readNativeWebGuestAddress!().catch(() => {});
        await entered.promise;
      },
    },
  }).finally(() => {
    settled = true;
  });
  const error = expect(outcome).rejects.toMatchObject({
    code: 'CLEANUP_INCOMPLETE',
  });
  try {
    await cleanupEntered.promise;
    expect(settled).toBe(false);
    expect(f.readProbe).not.toHaveBeenCalled();
    expect(f.command.mock.calls.slice(-2).map(([args]) => args[0])).toEqual([
      'kill',
      'wait',
    ]);
  } finally {
    releaseCleanup.release();
  }
  await error;
});

it('keeps an unjoined hot stage classified as unsafe if the local directory cannot be removed', async () => {
  const f = fixture();
  const waitError = Error('original native wait failed');
  const joinError = Error('exact job exit unknown');
  const directoryError = Error('local stage removal failed');
  const native = f.command.getMockImplementation()!;
  let waited = false;
  f.command.mockImplementation(async (args, signal) => {
    if (args[0] === 'wait') {
      expect(args[3]).toBe('job_init');
      if (waited) throw joinError;
      waited = true;
      throw waitError;
    }
    if (args[0] === 'kill') {
      expect(args[3]).toBe('job_init');
      return '';
    }
    return native(args, signal);
  });
  vi.mocked(rm).mockRejectedValueOnce(directoryError);
  const employeeInstanceId = randomUUID();
  await expect(
    bootstrapMicrosandbox({
      scope: f.scope,
      plan,
      stagingRoot: root,
      name: `allrice-${f.binding.vmId}`,
      cleanupTimeoutMs: 2000,
      command: f.command,
      employee: {
        employeeInstanceId,
        files: [
          {
            path: `/work/.allrice/employees/${employeeInstanceId}/dsh/profile.json`,
            contents: '{}',
            mode: 0o600,
          },
        ],
      },
    }),
  ).rejects.toMatchObject({
    code: 'CLEANUP_INCOMPLETE',
    cause: {
      errors: [
        {
          code: 'CLEANUP_INCOMPLETE',
          cause: { errors: [waitError, joinError] },
        },
        directoryError,
      ],
    },
  });
  expect(f.command.mock.calls.map(([args]) => args[0])).toEqual([
    'exec',
    'wait',
    'kill',
    'wait',
  ]);
});

describe('stageAccountWebFiles verify-then-bundle protocol', () => {
  const privateRoot = '/var/lib/allrice/host-private';
  const dshRoot = `${privateRoot}/dsh`;
  const guestRoots: string[] = [];

  afterEach(() => {
    for (const dir of guestRoots.splice(0)) {
      syncFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createGuestStageHarness(
    options: {
      uidOverrides?: Map<string, number>;
      modeOverrides?: Map<string, number>;
      maxReadChunk?: number;
      maxWriteChunk?: number;
      onCopy?: (input: {
        localPath: string;
        guestDest: string;
        hostDest: string;
      }) => void;
      onExecArgs?: (input: {
        execIndex: number;
        script: string;
        scriptArgs: string[];
      }) => string[] | undefined;
      onBeforeExec?: (input: {
        execIndex: number;
        script: string;
        scriptArgs: string[];
      }) => 'skip-ok' | 'skip-fail' | undefined;
      onWriteSync?: (guestPath: string, writeIndex: number) => void;
      onBeforeRename?: (fromGuest: string, toGuest: string) => void;
      onUnlink?: (guestPath: string, execIndex: number) => void;
      onRmdir?: (guestPath: string, execIndex: number) => void;
      onWait?: (input: {
        jobId: string;
        execIndex: number;
        recorded: { code: number; timedOut: boolean; error?: unknown };
      }) => Promise<string> | undefined;
      onKill?: (jobId: string, execIndex: number) => void;
    } = {},
  ) {
    const guestRoot = syncFs.realpathSync(
      syncFs.mkdtempSync(join(tmpdir(), 'stage-account-guest-')),
    );
    guestRoots.push(guestRoot);
    const toHost = (guestPath: string) =>
      guestPath === '/' ? guestRoot : join(guestRoot, guestPath.slice(1));
    const toGuest = (hostPath: string) => {
      if (hostPath === guestRoot) return '/';
      if (hostPath.startsWith(guestRoot + '/'))
        return hostPath.slice(guestRoot.length);
      return hostPath;
    };

    for (const dir of ['/var', '/var/lib', '/var/lib/allrice', privateRoot]) {
      syncFs.mkdirSync(toHost(dir), { mode: 0o755 });
      syncFs.chmodSync(toHost(dir), dir === privateRoot ? 0o700 : 0o755);
    }

    const myUid = process.getuid!();
    const uidOverrides = options.uidOverrides ?? new Map<string, number>();
    const modeOverrides = options.modeOverrides ?? new Map<string, number>();
    const fdPaths = new Map<number, string>();
    let writeCounter = 0;
    let currentExecForFs = 0;

    const normalizeStat = <T extends syncFs.Stats | syncFs.BigIntStats>(
      stat: T,
      guestPath: string,
    ): T => {
      if (typeof stat.uid === 'bigint') {
        const big = stat as syncFs.BigIntStats;
        if (uidOverrides.has(guestPath))
          big.uid = BigInt(uidOverrides.get(guestPath)!);
        else if (big.uid === BigInt(myUid)) big.uid = 0n;
        if (modeOverrides.has(guestPath))
          big.mode =
            (big.mode & ~0o7777n) | BigInt(modeOverrides.get(guestPath)!);
      } else {
        const num = stat as syncFs.Stats;
        if (uidOverrides.has(guestPath)) num.uid = uidOverrides.get(guestPath)!;
        else if (num.uid === myUid) num.uid = 0;
        if (modeOverrides.has(guestPath))
          num.mode = (num.mode & ~0o7777) | modeOverrides.get(guestPath)!;
      }
      return stat;
    };

    const guestFs = {
      constants: syncFs.constants,
      mkdirSync: (p: string, opts?: syncFs.MakeDirectoryOptions) =>
        syncFs.mkdirSync(toHost(p), opts),
      chmodSync: (p: string, mode: syncFs.Mode) =>
        syncFs.chmodSync(toHost(p), mode),
      lstatSync: (p: string, opts?: { bigint?: boolean }) =>
        opts?.bigint
          ? normalizeStat(syncFs.lstatSync(toHost(p), { bigint: true }), p)
          : normalizeStat(syncFs.lstatSync(toHost(p)), p),
      realpathSync: (p: string) => toGuest(syncFs.realpathSync(toHost(p))),
      readdirSync: (p: string) => syncFs.readdirSync(toHost(p)),
      openSync: (p: string, flags: number, mode?: syncFs.Mode) => {
        const fd =
          mode === undefined
            ? syncFs.openSync(toHost(p), flags)
            : syncFs.openSync(toHost(p), flags, mode);
        fdPaths.set(fd, p);
        return fd;
      },
      fstatSync: (fd: number, opts?: { bigint?: boolean }) => {
        const p = fdPaths.get(fd) ?? '';
        return opts?.bigint
          ? normalizeStat(syncFs.fstatSync(fd, { bigint: true }), p)
          : normalizeStat(syncFs.fstatSync(fd), p);
      },
      readSync: (
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: syncFs.ReadPosition | null,
      ) => {
        const capped =
          options.maxReadChunk !== undefined
            ? Math.min(length, options.maxReadChunk)
            : length;
        return syncFs.readSync(fd, buffer, offset, capped, position);
      },
      readFileSync: (fdOrPath: number | string, enc?: BufferEncoding) => {
        if (typeof fdOrPath === 'number') {
          return enc === undefined
            ? syncFs.readFileSync(fdOrPath)
            : syncFs.readFileSync(fdOrPath, enc);
        }
        return enc === undefined
          ? syncFs.readFileSync(toHost(fdOrPath))
          : syncFs.readFileSync(toHost(fdOrPath), enc);
      },
      fchmodSync: (fd: number, mode: syncFs.Mode) =>
        syncFs.fchmodSync(fd, mode),
      ftruncateSync: (fd: number, len?: number) =>
        syncFs.ftruncateSync(fd, len),
      writeSync: (
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset = 0,
        length?: number,
      ) => {
        options.onWriteSync?.(fdPaths.get(fd) ?? '', ++writeCounter);
        const targetLen = length ?? buffer.byteLength - offset;
        const capped =
          options.maxWriteChunk !== undefined
            ? Math.min(targetLen, options.maxWriteChunk)
            : targetLen;
        return syncFs.writeSync(fd, buffer, offset, capped);
      },
      renameSync: (from: string, to: string) => {
        options.onBeforeRename?.(from, to);
        syncFs.renameSync(toHost(from), toHost(to));
      },
      closeSync: (fd: number) => {
        fdPaths.delete(fd);
        syncFs.closeSync(fd);
      },
      unlinkSync: (p: string) => {
        options.onUnlink?.(p, currentExecForFs);
        syncFs.unlinkSync(toHost(p));
      },
      rmdirSync: (p: string) => {
        options.onRmdir?.(p, currentExecForFs);
        syncFs.rmdirSync(toHost(p));
      },
    };

    const binding = {
      vmId: randomUUID(),
      instanceId: randomUUID(),
      personId: randomUUID(),
      organizationId: randomUUID(),
      leaseEpoch: 1,
    };
    const name = `allrice-${binding.vmId}`;
    const abortController = new AbortController();
    const scope: PersonVmStartingScope = {
      binding,
      signal: abortController.signal,
      assertCurrent: vi.fn(async () => {}),
    };

    let execIndex = 0;
    const jobs = new Map<
      string,
      { execIndex: number; code: number; timedOut: boolean; error?: unknown }
    >();
    const cpCalls: { localPath: string; guestDest: string }[] = [];
    const execErrors: unknown[] = [];

    const command = vi.fn(async (args: string[], signal: AbortSignal) => {
      signal.throwIfAborted();
      if (args[0] === 'cp') {
        const localPath = args[1]!;
        const target = args[2]!;
        expect(target.startsWith(`${name}:`)).toBe(true);
        const guestDest = target.slice(name.length + 1);
        const hostDest = toHost(guestDest);
        cpCalls.push({ localPath, guestDest });
        if (options.onCopy) {
          options.onCopy({ localPath, guestDest, hostDest });
        } else {
          const stat = syncFs.statSync(localPath);
          syncFs.copyFileSync(localPath, hostDest);
          syncFs.chmodSync(hostDest, stat.mode & 0o777);
        }
        return '';
      }
      if (args[0] === 'exec') {
        const eIndex = args.indexOf('-e');
        expect(eIndex).toBeGreaterThan(-1);
        const script = args[eIndex + 1]!;
        const currentExec = ++execIndex;
        currentExecForFs = currentExec;
        let scriptArgs = args.slice(eIndex + 2);
        const overrideArgs = options.onExecArgs?.({
          execIndex: currentExec,
          script,
          scriptArgs,
        });
        if (overrideArgs) scriptArgs = overrideArgs;
        const jobId = `stage-job-${currentExec}`;
        const decision = options.onBeforeExec?.({
          execIndex: currentExec,
          script,
          scriptArgs,
        });
        if (decision === 'skip-ok') {
          jobs.set(jobId, { execIndex: currentExec, code: 0, timedOut: false });
          return jobId;
        }
        if (decision === 'skip-fail') {
          jobs.set(jobId, { execIndex: currentExec, code: 1, timedOut: false });
          return jobId;
        }
        try {
          runInNewContext(script, {
            require: (id: string) =>
              id === 'node:fs' ? guestFs : nodeRequire(id),
            Buffer,
            process: { argv: ['node', ...scriptArgs] },
          });
          jobs.set(jobId, {
            execIndex: currentExec,
            code: 0,
            timedOut: false,
          });
        } catch (error) {
          execErrors.push(error);
          jobs.set(jobId, {
            execIndex: currentExec,
            code: 1,
            timedOut: false,
            error,
          });
        }
        return jobId;
      }
      if (args[0] === 'wait') {
        const jobId = args[3]!;
        const job = jobs.get(jobId)!;
        if (options.onWait) {
          const custom = options.onWait({
            jobId,
            execIndex: job.execIndex,
            recorded: job,
          });
          if (custom) return custom;
        }
        return JSON.stringify({
          code: job.code,
          success: job.code === 0,
          timed_out: job.timedOut,
        });
      }
      if (args[0] === 'kill') {
        const jobId = args[3]!;
        const job = jobs.get(jobId);
        if (job) {
          options.onKill?.(jobId, job.execIndex);
          job.code = 137;
        }
        return '';
      }
      throw Error(`unexpected command: ${args.join(' ')}`);
    });

    const listPrivateEntries = () => syncFs.readdirSync(toHost(privateRoot));
    const listHostStagingEntries = async () =>
      (await readdir(root)).filter((entry) => entry.startsWith('account-web-'));

    return {
      guestRoot,
      toHost,
      uidOverrides,
      modeOverrides,
      abortController,
      scope,
      name,
      command,
      cpCalls,
      execErrors,
      listPrivateEntries,
      listHostStagingEntries,
    };
  }

  it('stages 57 files in 1 msb cp after verifying parent chain, publishes fresh 0600 inodes (even over 0400/0644 files), and leaves zero residue', async () => {
    const h = createGuestStageHarness();
    syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
    const existingWide = `${dshRoot}/file-00.json`;
    const existingReadOnly = `${dshRoot}/file-01.json`;
    syncFs.writeFileSync(
      h.toHost(existingWide),
      'previous-much-longer-content-that-must-be-replaced-atomically',
      { mode: 0o644 },
    );
    syncFs.writeFileSync(h.toHost(existingReadOnly), 'readonly-old', {
      mode: 0o400,
    });
    const oldWideIno = syncFs.lstatSync(h.toHost(existingWide)).ino;
    const oldRoIno = syncFs.lstatSync(h.toHost(existingReadOnly)).ino;

    const files = Array.from({ length: 57 }, (_, index) => {
      const subdir =
        index === 0 || index === 1
          ? ''
          : index % 3 === 0
            ? '/native-web'
            : index % 3 === 1
              ? '/skills/sub'
              : '/agents';
      const content =
        index === 1
          ? ''
          : index === 2
            ? JSON.stringify({ title: '中文测试🚀', index })
            : JSON.stringify({ index, token: `payload-${index}` });
      return {
        path: `${dshRoot}${subdir}/file-${String(index).padStart(2, '0')}.json`,
        contents: content,
        mode: 0o600 as const,
      };
    });

    const recorded: unknown[] = [];
    await stageAccountWebFiles({
      scope: h.scope,
      name: h.name,
      command: h.command,
      cleanupTimeoutMs: 2_000,
      stagingRoot: root,
      files,
      onStartupTiming: (event) => recorded.push(event),
    });

    expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
      'exec',
      'wait',
      'cp',
      'exec',
      'wait',
    ]);
    expect(h.cpCalls).toHaveLength(1);
    expect(h.cpCalls[0]!.guestDest).toMatch(
      /^\/var\/lib\/allrice\/host-private\/\.stage-dir-[a-f0-9]{32}\/\.stage-[a-f0-9]{32}\.json$/,
    );

    // Newly created subdirectories must be exact 0700.
    for (const dir of [
      `${dshRoot}/native-web`,
      `${dshRoot}/skills`,
      `${dshRoot}/skills/sub`,
      `${dshRoot}/agents`,
    ]) {
      expect(syncFs.lstatSync(h.toHost(dir)).mode & 0o7777).toBe(0o700);
    }

    // Replaced files must sit on fresh 0600 inodes (no pre-opened FD secret disclosure).
    expect(syncFs.lstatSync(h.toHost(existingWide)).ino).not.toBe(oldWideIno);
    expect(syncFs.lstatSync(h.toHost(existingReadOnly)).ino).not.toBe(oldRoIno);

    for (const file of files) {
      const hostPath = h.toHost(file.path);
      expect(syncFs.readFileSync(hostPath, 'utf8')).toBe(file.contents);
      const stat = syncFs.lstatSync(hostPath);
      expect(stat.isFile()).toBe(true);
      expect(stat.nlink).toBe(1);
      expect(stat.mode & 0o7777).toBe(0o600);
    }

    expect(
      h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
    ).toEqual([]);
    expect(await h.listHostStagingEntries()).toEqual([]);
    expect(recorded).toEqual([
      expect.objectContaining({
        phase: 'stage',
        fileCount: 57,
        durationMs: expect.any(Number),
      }),
    ]);
  });

  it('handles short readSync and short writeSync chunks cleanly', async () => {
    const h = createGuestStageHarness({ maxReadChunk: 13, maxWriteChunk: 5 });
    const files = [
      {
        path: `${dshRoot}/chunked.json`,
        contents: JSON.stringify({
          data: 'chunked-utf8-数据-payload'.repeat(8),
        }),
        mode: 0o600 as const,
      },
    ];
    await stageAccountWebFiles({
      scope: h.scope,
      name: h.name,
      command: h.command,
      cleanupTimeoutMs: 2_000,
      stagingRoot: root,
      files,
    });
    expect(syncFs.readFileSync(h.toHost(files[0]!.path), 'utf8')).toBe(
      files[0]!.contents,
    );
    expect(
      h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
    ).toEqual([]);
  });

  it('rejects host-side invalid paths, duplicates, ancestor collisions, and non-0600 modes without invoking exec or cp', async () => {
    const h = createGuestStageHarness();
    const cases: PersonVmMemoryGuestPlan['files'][] = [
      [
        {
          path: '/var/lib/allrice/host-private/outside.json',
          contents: '{}',
          mode: 0o600,
        },
      ],
      [{ path: `${dshRoot}/../escape.json`, contents: '{}', mode: 0o600 }],
      [{ path: `${dshRoot}/sub/../a.json`, contents: '{}', mode: 0o600 }],
      [{ path: `${dshRoot}/a.json/`, contents: '{}', mode: 0o600 }],
      [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o700 }],
      [
        { path: `${dshRoot}/dup.json`, contents: '1', mode: 0o600 },
        { path: `${dshRoot}/dup.json`, contents: '2', mode: 0o600 },
      ],
      [
        { path: `${dshRoot}/collide`, contents: '1', mode: 0o600 },
        { path: `${dshRoot}/collide/child.json`, contents: '2', mode: 0o600 },
      ],
    ];
    for (const files of cases) {
      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files,
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    }
    expect(h.command).not.toHaveBeenCalled();
  });

  it('rejects a symlink target (both live and dangling) without altering the target or leaving staging files', async () => {
    for (const kind of ['live', 'dangling'] as const) {
      const h = createGuestStageHarness();
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      const decoy = join(h.guestRoot, 'decoy.txt');
      if (kind === 'live')
        syncFs.writeFileSync(decoy, 'do-not-overwrite', { mode: 0o600 });
      const target = `${dshRoot}/target.json`;
      const sibling = `${dshRoot}/sibling.json`;
      syncFs.symlinkSync(decoy, h.toHost(target));

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: sibling, contents: '{"ok":true}', mode: 0o600 },
            { path: target, contents: '{"evil":true}', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.lstatSync(h.toHost(target)).isSymbolicLink()).toBe(true);
      if (kind === 'live') {
        expect(syncFs.readFileSync(decoy, 'utf8')).toBe('do-not-overwrite');
      } else {
        expect(syncFs.existsSync(decoy)).toBe(false);
      }
      expect(syncFs.existsSync(h.toHost(sibling))).toBe(false);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    }
  });

  it('rejects hardlinked (nlink > 1), non-root (uid != 0), SUID (04600), and non-regular (directory) existing targets without truncating or modifying them', async () => {
    // 1) Hardlink (nlink === 2): must never truncate the linked file.
    {
      const h = createGuestStageHarness();
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      const linkedPeer = join(h.guestRoot, 'important-peer.txt');
      syncFs.writeFileSync(linkedPeer, 'sentinel-peer-bytes', { mode: 0o600 });
      const target = `${dshRoot}/hardlink.json`;
      syncFs.linkSync(linkedPeer, h.toHost(target));
      expect(syncFs.lstatSync(h.toHost(target)).nlink).toBe(2);

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/first.json`, contents: '{}', mode: 0o600 },
            { path: target, contents: 'new-content', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.readFileSync(linkedPeer, 'utf8')).toBe(
        'sentinel-peer-bytes',
      );
      expect(syncFs.existsSync(h.toHost(`${dshRoot}/first.json`))).toBe(false);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 2) Non-root existing target (uid === 1000).
    {
      const target = `${dshRoot}/non-root.json`;
      const h = createGuestStageHarness({
        uidOverrides: new Map([[target, 1000]]),
      });
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.writeFileSync(h.toHost(target), 'original-user-bytes', {
        mode: 0o600,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: target, contents: 'replacement', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.readFileSync(h.toHost(target), 'utf8')).toBe(
        'original-user-bytes',
      );
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 3) SUID existing target (04600).
    {
      const target = `${dshRoot}/suid.json`;
      const h = createGuestStageHarness({
        modeOverrides: new Map([[target, 0o4600]]),
      });
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.writeFileSync(h.toHost(target), 'original-suid-bytes', {
        mode: 0o600,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: target, contents: 'replacement', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.readFileSync(h.toHost(target), 'utf8')).toBe(
        'original-suid-bytes',
      );
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 4) Non-regular target (directory).
    {
      const target = `${dshRoot}/is-dir.json`;
      const h = createGuestStageHarness();
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.mkdirSync(h.toHost(target), { mode: 0o700 });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: target, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.lstatSync(h.toHost(target)).isDirectory()).toBe(true);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }
  });

  it('rejects a TOCTOU swap to a hardlink right before renameSync without modifying the linked peer and cleans up tmp + bundle + stageDir', async () => {
    const target = `${dshRoot}/race.json`;
    let swapped = false;
    const h = createGuestStageHarness({
      onWriteSync: () => {
        if (!swapped) {
          swapped = true;
          const peer = join(h.guestRoot, 'raced-peer.txt');
          syncFs.writeFileSync(peer, 'raced-peer-sentinel', { mode: 0o600 });
          syncFs.linkSync(peer, h.toHost(target));
        }
      },
    });

    await expect(
      stageAccountWebFiles({
        scope: h.scope,
        name: h.name,
        command: h.command,
        cleanupTimeoutMs: 2_000,
        stagingRoot: root,
        files: [{ path: target, contents: 'new-value', mode: 0o600 }],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

    expect(
      syncFs.readFileSync(join(h.guestRoot, 'raced-peer.txt'), 'utf8'),
    ).toBe('raced-peer-sentinel');
    expect(
      h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
    ).toEqual([]);
  });

  it.each([
    {
      label: 'non-root host-private parent',
      kind: 'non-root-private' as const,
    },
    {
      label: 'too-permissive host-private parent (0755)',
      kind: 'private-0755' as const,
    },
    {
      label: 'group-writable host-private parent (0770)',
      kind: 'group-writable' as const,
    },
    {
      label: 'world-writable dsh subdir parent (0702)',
      kind: 'world-writable' as const,
    },
    { label: 'symlinked dsh subdir parent', kind: 'symlink-parent' as const },
  ])(
    'rejects $label in Exec 1 and NEVER invokes msb cp (verify-then-write)',
    async ({ kind }) => {
      const subdir = `${dshRoot}/sub`;
      const uidOverrides =
        kind === 'non-root-private'
          ? new Map([[privateRoot, 1000]])
          : new Map<string, number>();
      const h = createGuestStageHarness({ uidOverrides });

      if (kind === 'private-0755') {
        syncFs.chmodSync(h.toHost(privateRoot), 0o755);
      } else if (kind === 'group-writable') {
        syncFs.chmodSync(h.toHost(privateRoot), 0o770);
      } else if (kind === 'world-writable') {
        syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
        syncFs.mkdirSync(h.toHost(subdir), { mode: 0o702 });
        syncFs.chmodSync(h.toHost(subdir), 0o702);
      } else if (kind === 'symlink-parent') {
        syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
        const elsewhere = join(h.guestRoot, 'elsewhere-dir');
        syncFs.mkdirSync(elsewhere, { mode: 0o700 });
        syncFs.symlinkSync(elsewhere, h.toHost(subdir));
      }

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${subdir}/a.json`, contents: '{"secret":1}', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      // Must fail in Exec 1 BEFORE any msb cp or host staging directory creation!
      expect(h.cpCalls).toHaveLength(0);
      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
      ]);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    },
  );

  it('rejects Exec 1 EEXIST on pre-existing stageDir without deleting the existing directory or calling msb cp', async () => {
    let collidedDir = '';
    const h = createGuestStageHarness({
      onBeforeExec: ({ execIndex, scriptArgs }) => {
        if (execIndex === 1) {
          collidedDir = scriptArgs[1]!;
          syncFs.mkdirSync(h.toHost(collidedDir), { mode: 0o700 });
          syncFs.writeFileSync(
            join(h.toHost(collidedDir), 'keep.txt'),
            'pre-existing',
          );
        }
        return undefined;
      },
    });

    await expect(
      stageAccountWebFiles({
        scope: h.scope,
        name: h.name,
        command: h.command,
        cleanupTimeoutMs: 2_000,
        stagingRoot: root,
        files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

    expect(h.cpCalls).toHaveLength(0);
    expect(
      syncFs.readFileSync(join(h.toHost(collidedDir), 'keep.txt'), 'utf8'),
    ).toBe('pre-existing');
  });

  it('rejects both full-bundle SHA-256 mismatch and per-file SHA-256 mismatch without modifying targets and cleans up staging files', async () => {
    // 1) Bundle SHA-256 mismatch (same byte length tamper so SHA-256 check itself catches it).
    {
      const target = `${dshRoot}/a.json`;
      const h = createGuestStageHarness({
        onCopy: ({ localPath, hostDest }) => {
          const original = syncFs.readFileSync(localPath, 'utf8');
          const tampered = original.replace('secret-value-A', 'secret-value-X');
          expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original));
          syncFs.writeFileSync(hostDest, tampered, { mode: 0o600 });
          syncFs.chmodSync(hostDest, 0o600);
        },
      });
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.writeFileSync(h.toHost(target), 'untouched-original', {
        mode: 0o600,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: target, contents: 'secret-value-A', mode: 0o600 },
            { path: `${dshRoot}/b.json`, contents: 'new-file', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(String(h.execErrors[0])).toContain(
        'account-stage-bundle-digest-mismatch',
      );
      expect(syncFs.readFileSync(h.toHost(target), 'utf8')).toBe(
        'untouched-original',
      );
      expect(syncFs.existsSync(h.toHost(`${dshRoot}/b.json`))).toBe(false);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 2) Single-file SHA-256 mismatch even when outer bundleSha256 matches the tampered JSON.
    {
      const targetA = `${dshRoot}/a.json`;
      const targetB = `${dshRoot}/b.json`;
      let recomputedBundleSha = '';
      let recomputedBundleLen = '';
      const h = createGuestStageHarness({
        onCopy: ({ localPath, hostDest }) => {
          const parsed = JSON.parse(syncFs.readFileSync(localPath, 'utf8'));
          parsed.files[1].sha256 = '0'.repeat(64);
          const payload = Buffer.from(JSON.stringify(parsed), 'utf8');
          recomputedBundleSha = createHash('sha256')
            .update(payload)
            .digest('hex');
          recomputedBundleLen = String(payload.length);
          syncFs.writeFileSync(hostDest, payload, { mode: 0o600 });
          syncFs.chmodSync(hostDest, 0o600);
        },
        onExecArgs: ({ execIndex, scriptArgs }) => {
          if (execIndex === 2) {
            return [
              scriptArgs[0]!,
              scriptArgs[1]!,
              recomputedBundleSha,
              recomputedBundleLen,
              scriptArgs[4]!,
            ];
          }
          return undefined;
        },
      });
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.writeFileSync(h.toHost(targetA), 'existing-a', { mode: 0o600 });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: targetA, contents: 'new-a', mode: 0o600 },
            { path: targetB, contents: 'new-b', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(String(h.execErrors[0])).toContain(
        'account-stage-file-digest-mismatch',
      );
      expect(syncFs.readFileSync(h.toHost(targetA), 'utf8')).toBe('existing-a');
      expect(syncFs.existsSync(h.toHost(targetB))).toBe(false);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }
  });

  it('rejects untrusted bundle attributes (wrong mode, hardlink, non-root, symlink) and cleans up', async () => {
    for (const flaw of [
      'mode-0644',
      'hardlink',
      'non-root',
      'symlink',
    ] as const) {
      let guestBundle = '';
      const uidOverrides = new Map<string, number>();
      const h = createGuestStageHarness({
        uidOverrides,
        onCopy: ({ localPath, guestDest, hostDest }) => {
          guestBundle = guestDest;
          const bytes = syncFs.readFileSync(localPath);
          if (flaw === 'symlink') {
            const real = join(h.guestRoot, 'bundle-elsewhere.json');
            syncFs.writeFileSync(real, bytes, { mode: 0o600 });
            syncFs.symlinkSync(real, hostDest);
          } else {
            syncFs.writeFileSync(hostDest, bytes, { mode: 0o600 });
            if (flaw === 'mode-0644') syncFs.chmodSync(hostDest, 0o644);
            if (flaw === 'hardlink') {
              syncFs.linkSync(hostDest, join(h.guestRoot, 'bundle-link.json'));
            }
            if (flaw === 'non-root') uidOverrides.set(guestDest, 1000);
          }
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(guestBundle).not.toBe('');
      expect(syncFs.existsSync(h.toHost(`${dshRoot}/a.json`))).toBe(false);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }
  });

  it('cleans up guest payload, tmp file, and staging directory after mid-unpack write exception, partial cp failure, Exec 2 timeout/interrupt, and Exec 1 timeout', async () => {
    // 1) Mid-unpack write failure (ENOSPC on 2nd file write inside Exec 2) leaves pre-existing 2nd file intact (atomic rename), zero staging residue.
    {
      const h = createGuestStageHarness({
        onWriteSync: (_guestPath, writeIndex) => {
          if (writeIndex === 2)
            throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' });
        },
      });
      syncFs.mkdirSync(h.toHost(dshRoot), { mode: 0o700 });
      syncFs.writeFileSync(
        h.toHost(`${dshRoot}/b.json`),
        'intact-before-enospc',
        { mode: 0o600 },
      );

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'first', mode: 0o600 },
            { path: `${dshRoot}/b.json`, contents: 'second', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(syncFs.readFileSync(h.toHost(`${dshRoot}/b.json`), 'utf8')).toBe(
        'intact-before-enospc',
      );
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    }

    // 2) msb cp fails after leaving a partial bundle file in the guest staging dir.
    {
      const h = createGuestStageHarness({
        onCopy: ({ hostDest }) => {
          syncFs.writeFileSync(hostDest, '{"partial":', { mode: 0o600 });
          throw new PersonVmError('PROVIDER_FAILED');
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'first', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    }

    // 3) Exec 2 interrupted (wait throws -> cancelAndWait kills Exec 2) -> fenced cleanup probe removes leftovers.
    {
      let waitCallsOnExec2 = 0;
      const h = createGuestStageHarness({
        onBeforeExec: ({ execIndex }) =>
          execIndex === 2 ? 'skip-ok' : undefined,
        onWait: ({ execIndex }) => {
          if (execIndex === 2) {
            waitCallsOnExec2 += 1;
            if (waitCallsOnExec2 === 1) {
              return Promise.reject(new PersonVmError('PROVIDER_FAILED'));
            }
            return Promise.resolve(
              JSON.stringify({ code: 137, success: false, timed_out: false }),
            );
          }
          return undefined;
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'first', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
        'cp',
        'exec',
        'wait',
        'kill',
        'wait',
        'exec',
        'wait',
      ]);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    }

    // 4) Exec 2 times out -> fallback cleanup probe removes payload + stageDir.
    {
      const h = createGuestStageHarness({
        onBeforeExec: ({ execIndex }) =>
          execIndex === 2 ? 'skip-ok' : undefined,
        onWait: ({ execIndex }) =>
          execIndex === 2
            ? Promise.resolve(
                JSON.stringify({ code: 0, success: true, timed_out: true }),
              )
            : undefined,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'first', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 5) Exec 1 times out after creating stageDir -> fallback cleanup removes orphaned empty stageDir with 0 cp.
    {
      const h = createGuestStageHarness({
        onWait: ({ execIndex }) =>
          execIndex === 1
            ? Promise.resolve(
                JSON.stringify({ code: 0, success: true, timed_out: true }),
              )
            : undefined,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'first', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(h.cpCalls).toHaveLength(0);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }
  });

  it('never assumes exitCode 1 cleaned Guest: runs fallback cleanup when Exec 2 fails pre-try or in finally, and escalates to CLEANUP_INCOMPLETE if residue remains', async () => {
    // 1) Exec 2 exits 1 without entering try/finally (e.g. Node startup failure) -> fallback cleanup removes secret bundle!
    {
      const h = createGuestStageHarness({
        onBeforeExec: ({ execIndex }) =>
          execIndex === 2 ? 'skip-fail' : undefined,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'secret', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
        'cp',
        'exec',
        'wait',
        'exec',
        'wait',
      ]);
      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 2) Exec 2 finally unlink fails transiently -> fallback cleanup probe succeeds and removes bundle + stageDir.
    {
      const h = createGuestStageHarness({
        onUnlink: (guestPath, execIndex) => {
          if (execIndex === 2 && guestPath.endsWith('.json')) {
            throw Object.assign(Error('EBUSY'), { code: 'EBUSY' });
          }
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'secret', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });

      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 3) Extra file planted in stageDir -> Exec 2 rejects, fallback cleanup fails ENOTEMPTY -> escalates CLEANUP_INCOMPLETE!
    {
      const h = createGuestStageHarness({
        onCopy: ({ localPath, hostDest }) => {
          syncFs.copyFileSync(localPath, hostDest);
          syncFs.chmodSync(hostDest, 0o600);
          syncFs.writeFileSync(join(hostDest, '..', 'rogue.txt'), 'extra');
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'secret', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

      expect(syncFs.existsSync(h.toHost(`${dshRoot}/a.json`))).toBe(false);
    }

    // 4) bundlePath replaced with a directory -> Exec 2 rejects, cleanup hits EISDIR/ENOTEMPTY -> escalates CLEANUP_INCOMPLETE!
    {
      const h = createGuestStageHarness({
        onCopy: ({ hostDest }) => {
          syncFs.mkdirSync(hostDest, { mode: 0o700 });
        },
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'secret', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

      expect(syncFs.existsSync(h.toHost(`${dshRoot}/a.json`))).toBe(false);
    }

    // 5) Cleanup probe fails persistently (returns exit 1) -> escalates CLEANUP_INCOMPLETE.
    {
      const h = createGuestStageHarness({
        onBeforeExec: ({ execIndex }) =>
          execIndex === 2 || execIndex === 3 ? 'skip-fail' : undefined,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [
            { path: `${dshRoot}/a.json`, contents: 'secret', mode: 0o600 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    }
  });

  it('preserves LEASE_LOST over host rm failure, skips guest cleanup on LEASE_LOST/unjoined job/abort, and cleans guest when host rm fails alone', async () => {
    // 1) Lease lost immediately before cp (after host bundle write) -> 0 cp, no further execs.
    {
      const h = createGuestStageHarness();
      let assertCalls = 0;
      h.scope.assertCurrent = vi.fn(async () => {
        assertCalls += 1;
        if (assertCalls >= 6) throw new PersonVmError('LEASE_LOST');
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });

      expect(h.cpCalls).toHaveLength(0);
      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
      ]);
      expect(await h.listHostStagingEntries()).toEqual([]);
    }

    // 2) Host rm fails while cp throws LEASE_LOST -> must propagate LEASE_LOST and never invoke guest cleanup!
    {
      const h = createGuestStageHarness({
        onCopy: () => {
          throw new PersonVmError('LEASE_LOST');
        },
      });
      vi.mocked(rm).mockRejectedValueOnce(Error('host-rm-failed'));

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });

      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
        'cp',
      ]);
    }

    // 3) Host rm fails after cp succeeds -> still cleans guest stage AND escalates CLEANUP_INCOMPLETE!
    {
      const h = createGuestStageHarness();
      vi.mocked(rm).mockRejectedValueOnce(Error('host-rm-failed'));

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

      expect(
        h.listPrivateEntries().filter((entry) => entry.startsWith('.stage-')),
      ).toEqual([]);
    }

    // 4) Unjoined Exec 2 job (cancelAndWait throws) -> must NOT launch a concurrent cleanup probe!
    {
      const h = createGuestStageHarness({
        onBeforeExec: ({ execIndex }) =>
          execIndex === 2 ? 'skip-ok' : undefined,
        onWait: ({ execIndex }) =>
          execIndex === 2 ? Promise.reject(Error('wait-broken')) : undefined,
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });

      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
        'cp',
        'exec',
        'wait',
        'kill',
        'wait',
      ]);
    }

    // 5) Lease lost during fallback cleanup -> must propagate LEASE_LOST!
    {
      const h = createGuestStageHarness({
        onCopy: () => {
          throw new PersonVmError('PROVIDER_FAILED');
        },
      });
      let assertCalls = 0;
      h.scope.assertCurrent = vi.fn(async () => {
        assertCalls += 1;
        if (assertCalls >= 7) throw new PersonVmError('LEASE_LOST');
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    }

    // 6) Lease lost after Exec 2 succeeds -> propagates LEASE_LOST without extra cleanup exec.
    {
      const h = createGuestStageHarness();
      let assertCalls = 0;
      h.scope.assertCurrent = vi.fn(async () => {
        assertCalls += 1;
        // 1: initial, 2-5: Exec 1, 6: pre-cp, 7-10: Exec 2, 11: final closing fence -> lose lease!
        if (assertCalls >= 11) throw new PersonVmError('LEASE_LOST');
      });

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toMatchObject({ code: 'LEASE_LOST' });

      expect(h.command.mock.calls.map(([args]) => args[0])).toEqual([
        'exec',
        'wait',
        'cp',
        'exec',
        'wait',
      ]);
    }

    // 7) Aborted scope signal rejects immediately without exec or cp.
    {
      const h = createGuestStageHarness();
      h.abortController.abort(Error('aborted-early'));

      await expect(
        stageAccountWebFiles({
          scope: h.scope,
          name: h.name,
          command: h.command,
          cleanupTimeoutMs: 2_000,
          stagingRoot: root,
          files: [{ path: `${dshRoot}/a.json`, contents: '{}', mode: 0o600 }],
        }),
      ).rejects.toThrow('aborted-early');
      expect(h.command).not.toHaveBeenCalled();
    }
  });

  it('handles an empty files list with a current-scope check and zero exec/cp calls', async () => {
    const h = createGuestStageHarness();
    const recorded: unknown[] = [];
    await stageAccountWebFiles({
      scope: h.scope,
      name: h.name,
      command: h.command,
      cleanupTimeoutMs: 2_000,
      stagingRoot: root,
      files: [],
      onStartupTiming: (event) => recorded.push(event),
    });
    expect(h.scope.assertCurrent).toHaveBeenCalledTimes(1);
    expect(h.command).not.toHaveBeenCalled();
    expect(recorded).toEqual([
      expect.objectContaining({
        phase: 'stage',
        fileCount: 0,
        durationMs: expect.any(Number),
      }),
    ]);
  });
});
