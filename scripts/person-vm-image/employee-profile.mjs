import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MicrosandboxPersonVm } from '../../packages/person-vm/dist/microsandbox.js';
import {
  runCommand,
  hostEnvironment,
} from '../../packages/person-vm/dist/process.js';
import { source, stageEmployeeProfileNativeInputs } from './verify.mjs';
import {
  checkProfileArchiveReceipt,
  guestProfileArchivePath,
  parseGuestProfileProof,
  ProfileArchiveFailure,
  unpackProfileArchive,
} from './profile-archive.mjs';
import {
  copyProfileArchive,
  ProfileCopyFailure,
  pullProfileArchive,
} from './profile-transport.mjs';

const guestRoot = '/tmp/allrice-profile-build';
const guestHome = guestRoot + '/dsh';
const guestArchiveModule = guestRoot + '/profile-archive.mjs';
const archiveModule = fileURLToPath(
  new URL('./profile-archive.mjs', import.meta.url),
);
const guestPackage =
  guestHome + '/profiles/allrice-web/node_modules/@allrice/dsh-web-composition';
const collectorPath = fileURLToPath(
  new URL(
    '../../packages/dsh-web-composition/collect-profile-artifacts.mjs',
    import.meta.url,
  ),
);

const guestProgram = String.raw`
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { collectProfileArtifacts } from './collect-profile-artifacts.mjs';
import { readGuestProfileBootId } from './profile-archive.mjs';
const [root, packageRoot, installAnchor, terminalEnabled, profileRestrictions] = process.argv.slice(2);
const bootId = await readGuestProfileBootId();
const addresses = (networkInterfaces().eth0 ?? []).filter(row => row.family === 'IPv4');
const [entry] = addresses;
const fields = entry?.address.split('.').map(Number);
if (process.platform !== 'linux' || process.arch !== 'arm64' ||
    process.version !== 'v${source.nodeVersion}' || addresses.length !== 1 || entry.internal ||
    entry.cidr !== entry.address + '/30' || fields[3] % 4 !== 2 ||
    !(fields[0] === 10 || (fields[0] === 172 && fields[1] >= 16 && fields[1] <= 31) ||
      (fields[0] === 192 && fields[1] === 168)))
  throw new Error('Employee profile requires the current Linux guest eth0 address');
await collectProfileArtifacts({
  outputDirectory: join(root, 'output'),
  dshHome: join(root, 'dsh'),
  packageRoot,
  installAnchor,
  host: entry.address,
  terminalEnabled: terminalEnabled !== 'false',
  profileRestrictions: JSON.parse(profileRestrictions),
});
console.log(JSON.stringify({ bootId }));
`;

const captureBudget = 180_000;
const phaseBudgets = {
  'offline-prepare': 60_000,
  create: 60_000,
  collect: 120_000,
  pack: 20_000,
  pull: 45_000,
  'retry-proof': 10_000,
  verify: 30_000,
  'stop-join': 60_000,
};

function capturePhases(profile, cancelled) {
  const start = performance.now();
  const deadline = start + captureBudget;
  const lifetime = globalThis.AbortSignal.any([
    cancelled,
    globalThis.AbortSignal.timeout(captureBudget),
  ]);
  return async (phase, operation, details = {}) => {
    const began = performance.now();
    const stopping = phase === 'stop-join';
    const remaining = Math.max(0, Math.floor(deadline - began));
    const budget = stopping
      ? phaseBudgets[phase]
      : Math.min(phaseBudgets[phase], remaining);
    const local = globalThis.AbortSignal.timeout(budget);
    const signal = stopping
      ? local
      : globalThis.AbortSignal.any([lifetime, local]);
    let failure;
    try {
      signal.throwIfAborted();
      if (budget === 0) throw Error('Employee Web capture deadline exhausted');
      const result = await operation(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const elapsedMs = Math.ceil(performance.now() - began);
      console.error(
        JSON.stringify({
          event: 'employee-profile-capture',
          profile,
          phase,
          outcome: failure ? 'failed' : 'ok',
          budgetMs: budget,
          elapsedMs,
          ...(signal.aborted && {
            interruption:
              signal.reason?.name === 'TimeoutError' ? 'deadline' : 'cancelled',
          }),
          remainingCaptureMs: Math.max(
            0,
            Math.floor(deadline - performance.now()),
          ),
          ...details,
          ...(!failure &&
            phase === 'pull' && {
              bytesPerSecond: Math.round(
                (details.archiveBytes * 1000) / elapsedMs,
              ),
            }),
          ...(failure instanceof ProfileCopyFailure && {
            transport: failure.transport,
          }),
          ...(failure instanceof ProfileArchiveFailure && {
            integrity: failure.reason,
          }),
        }),
      );
    }
  };
}

async function stopCapture(provider, binding, remove, signal) {
  await provider.stop(binding, signal);
  if ((await provider.status(binding, signal)) === 'stopped')
    await remove(signal);
  if ((await provider.status(binding, signal)) !== 'absent')
    throw Error('Employee Web capture sandbox cleanup incomplete');
}

export function createEmployeeLinuxCapture(native, identity, profileName) {
  return {
    identity,
    async collect(output, inputs, profileRestrictions) {
      const cancelled = new globalThis.AbortController();
      const abort = () => cancelled.abort();
      for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, abort);
      const runPhase = capturePhases(profileName, cancelled.signal);
      let activePhase;
      const phase = (name, operation, details) => {
        activePhase = name;
        return runPhase(name, operation, details);
      };
      let scratch;
      let keep = false;
      try {
        scratch = await mkdtemp('/tmp/dw');
        const mount = await realpath(scratch);
        const binding = Object.freeze({
          vmId: randomUUID(),
          instanceId: randomUUID(),
          personId: randomUUID(),
          organizationId: randomUUID(),
          leaseEpoch: 1,
        });
        const name = 'allrice-' + binding.vmId;
        const { provider, binary } = await phase(
          'offline-prepare',
          async (signal) => {
            const binaries = await stageEmployeeProfileNativeInputs(
              native,
              mount,
              signal,
            );
            const provider = new MicrosandboxPersonVm({
              ...native,
              ...binaries,
              socketRoot: scratch,
              memoryMiB: 2048,
            });
            await provider.prepare(binding, mount, signal);
            await writeFile(
              join(mount, 'capture-cleanup.json'),
              JSON.stringify({ binding, name, profile: profileName }) + '\n',
              { mode: 0o600, flag: 'wx', signal },
            );
            return { provider, binary: binaries.binary };
          },
        );
        const env = {
          ...hostEnvironment(join(mount, 'host-home')),
          MSB_HOME: join(scratch, binding.vmId),
          MSB_CONFIG_PATH: join(mount, 'msb-config.json'),
        };
        const msb = (args, signal) =>
          runCommand({ executable: binary, args, env, signal });
        const execArgs = (command) => [
          'exec',
          name,
          '--no-stdin',
          '--no-tty',
          '--workdir',
          '/',
          '--',
          ...command,
        ];
        const exec = (signal, ...args) => msb(execArgs(args), signal);
        const archiveCommand = (action, ...args) => [
          '/usr/local/bin/node',
          guestArchiveModule,
          action,
          ...args,
        ];
        const guestProof = async (signal, action, bootId, ...args) =>
          parseGuestProfileProof(
            await exec(signal, ...archiveCommand(action, bootId, ...args)),
            bootId,
          );
        async function assertRunning(signal) {
          if ((await provider.status(binding, signal)) !== 'running')
            throw Error('Employee Web capture sandbox no longer running');
        }
        let createAttempted = false;
        let failure;
        try {
          await phase('create', async (signal) => {
            createAttempted = true;
            await provider.create(
              binding,
              { binding, gatewayPorts: [] },
              signal,
            );
            if ((await provider.status(binding, signal)) !== 'running')
              throw Error('Employee Web capture sandbox did not start');
          });
          const { bootId } = await phase('collect', async (signal) => {
            const copied = [
              ...inputs.map((path) => [
                join(output, 'guest', path),
                guestPackage + '/' + path,
              ]),
              [
                join(output, 'allrice/client.js'),
                guestPackage + '/dist/client.js',
              ],
              [collectorPath, guestRoot + '/collect-profile-artifacts.mjs'],
              [archiveModule, guestArchiveModule],
              [join(scratch, 'capture.mjs'), guestRoot + '/capture.mjs'],
            ];
            await writeFile(join(scratch, 'capture.mjs'), guestProgram, {
              mode: 0o600,
              flag: 'wx',
              signal,
            });
            await exec(
              signal,
              '/bin/mkdir',
              '-p',
              '--',
              ...new Set([
                ...copied.map(([, to]) => posix.dirname(to)),
                guestRoot + '/home',
                guestRoot + '/agents',
                guestRoot + '/output/plugins',
              ]),
            );
            for (const [from, to] of copied)
              await msb(['cp', from, name + ':' + to, '--quiet'], signal);
            return parseGuestProfileProof(
              await exec(
                signal,
                '/usr/bin/env',
                'HOME=' + guestRoot + '/home',
                'DSH_HOME=' + guestHome,
                'DSH_AGENTS_HOME=' + guestRoot + '/agents',
                'DSH_TELEMETRY_DISABLED=1',
                'DO_NOT_TRACK=1',
                '/usr/local/bin/node',
                guestRoot + '/capture.mjs',
                guestRoot,
                guestPackage,
                native.readonlyDshDirectory.guestDirectory +
                  '/node_modules/@deepseek-ai/dsh/package.json',
                String(identity.terminalEnabled ?? true),
                JSON.stringify(profileRestrictions),
              ),
            );
          });
          const receipt = await phase('pack', async (signal) =>
            checkProfileArchiveReceipt(
              await guestProof(signal, 'pack', bootId, guestRoot + '/output'),
            ),
          );
          const archive = await pullProfileArchive({
            scratch,
            receipt,
            phase,
            async copy(partial, signal) {
              await assertRunning(signal);
              await copyProfileArchive({
                executable: binary,
                args: [
                  'cp',
                  name + ':' + guestProfileArchivePath(receipt.bootId),
                  partial,
                  '--quiet',
                ],
                env,
                signal,
                destination: partial,
                expectedBytes: receipt.bytes,
              });
            },
            async currentSnapshot(signal) {
              await assertRunning(signal);
              return guestProof(signal, 'identify', receipt.bootId);
            },
          });
          await phase('verify', async (signal) => {
            await unpackProfileArchive(archive, output, receipt, signal);
            await writeFile(
              join(output, 'profile-startup.log'),
              'Employee Web profile collected on the sealed Linux guest.\n',
              { flag: 'wx', signal },
            );
          });
        } catch (error) {
          failure = Error(
            'Employee Web Linux capture failed at ' + activePhase,
            {
              cause: error,
            },
          );
        }
        if (createAttempted) {
          keep = true;
          try {
            await phase('stop-join', (signal) =>
              stopCapture(
                provider,
                binding,
                (active) => msb(['rm', name, '--quiet'], active),
                signal,
              ),
            );
            keep = false;
          } catch (error) {
            throw Error(
              'Employee Web capture sandbox cleanup incomplete: ' + scratch,
              {
                cause: failure ? new AggregateError([failure, error]) : error,
              },
            );
          }
        }
        if (failure) throw failure;
      } finally {
        try {
          if (scratch && !keep) await rm(scratch, { recursive: true });
        } finally {
          for (const signal of ['SIGTERM', 'SIGINT'])
            process.removeListener(signal, abort);
        }
      }
      cancelled.signal.throwIfAborted();
    },
  };
}
