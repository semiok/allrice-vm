import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLinkedAbortSignal } from './linked-abort-signal.ts';
import { PersonVmError } from './contract.ts';
import { NativeWebGuestLaunchUnacknowledged } from './admission-boundary.ts';
import {
  DSH_SANDBOX_ROOT,
  launchDshPublicProxy,
  launchDshSandbox,
  prepareDshSandbox,
  verifyDshRuntimeDisk,
} from './dsh-sandbox-bootstrap.ts';
import type {
  PersonVmBootstrapScope,
  PersonVmGuestCommand,
  PersonVmGuestLaunchDispatch,
  PersonVmGuestBootstrapPort,
  PersonVmJobExit,
  PersonVmManagedJob,
  PersonVmMemoryGuestPlan,
  PersonVmNativeWebGuestAddress,
  PersonVmStartingScope,
} from './guest-bootstrap.ts';
import type { PersonVmManagedProbeJob } from './native-command-observer.ts';
import {
  nativeWebAuthArtifact,
  NATIVE_WEB_AUTH_READER,
  parseNativeWebAuth,
  type PersonVmNativeWebAuthRequest,
} from './native-web-auth.ts';
import { COMMAND_MEMORY_STATE_ROOT } from './readonly-artifact.ts';
import {
  measurePersonVmStartupTiming,
  type PersonVmStartupTimingObserver,
} from './startup-timing.ts';

const BASE_IMAGE_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const DSH_CLI = 'node_modules/@deepseek-ai/dsh/lib/bin.js';

// Keep the sealed initializer's public CLI and its native exit code. The
// following disk proof only reads; neither result escapes a single exact wait.
const initializeAndVerifyDisk = String.raw`
node="$1"
"$node" "$2" "$3" || exit "$?"
shift 3
exec "$node" -e "$@"
`;

const readEthernetAddresses = String.raw`
const interfaces = require('node:os').networkInterfaces();
const ipv4 = (interfaces.eth0 ?? []).filter(({ family }) => family === 'IPv4');
process.stdout.write(JSON.stringify(ipv4.map(({ address, cidr, internal }) => ({ address, cidr, internal }))));
`;

export function isMicrosandboxGuestIpv4(address: unknown): address is string {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const parts = address.split('.');
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  const privateAddress =
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
  // MSB v0.7.16 assigns offset 2 in the sandbox's /30 to eth0 and
  // offset 1 to its gateway (network.rs: guest_bootstrap_network, derive_guest_ipv4).
  return privateAddress && Number(parts[3]) % 4 === 2;
}

function parseNativeWebGuestAddress(
  text: string,
): PersonVmNativeWebGuestAddress {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch (cause) {
    throw new PersonVmError('PROVIDER_FAILED', { cause });
  }
  if (!Array.isArray(result) || result.length !== 1)
    throw new PersonVmError('PROVIDER_FAILED');
  const [entry]: unknown[] = result;
  if (
    !entry ||
    typeof entry !== 'object' ||
    !('address' in entry) ||
    !isMicrosandboxGuestIpv4(entry.address) ||
    !('internal' in entry) ||
    entry.internal !== false ||
    !('cidr' in entry) ||
    entry.cidr !== `${entry.address}/30`
  )
    throw new PersonVmError('PROVIDER_FAILED');
  return entry.address as PersonVmNativeWebGuestAddress;
}

const prepareCommandMemoryState = String.raw`
const fs = require('node:fs');
const state = process.argv[1];
function directory(path, mode) {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== 0 || fs.realpathSync(path) !== path ||
      (mode === undefined ? (stat.mode & 0o022) !== 0 : (stat.mode & 0o777) !== mode))
    throw new Error('untrusted-command-memory-state');
}
directory('/run');
try { fs.mkdirSync(state, { mode: 0o700 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
directory(state, 0o700);
try {
  const file = fs.lstatSync(state + '/config.json');
  if (!file.isFile() || file.uid !== 0 || (file.mode & 0o777) !== 0o600 || file.nlink !== 1)
    throw new Error('untrusted-command-memory-config');
} catch (error) { if (error.code !== 'ENOENT') throw error; }
`;

type NativeCommand = (
  args: string[],
  signal: AbortSignal,
  readNonzeroExit?: boolean,
) => Promise<string>;

/** The pinned CLI's versioned metadata for an acknowledged native job. */
export function readMicrosandboxJobInspection(text: string, jobId: string) {
  const info = JSON.parse(text);
  if (
    info?.version !== 1 ||
    info?.id !== jobId ||
    typeof info?.runtime_boot_id !== 'string' ||
    !info.runtime_boot_id.trim() ||
    !Number.isSafeInteger(info?.pid) ||
    info.pid <= 0 ||
    typeof info?.timed_out !== 'boolean' ||
    (info.state !== 'running' && info.state !== 'exited')
  )
    throw new Error('native-job-identity-unavailable');
  return Object.freeze({
    pid: info.pid as number,
    runtimeBootId: info.runtime_boot_id as string,
    state: info.state as 'running' | 'exited',
    exitCode: info.exit_code as unknown,
    timedOut: info.timed_out as boolean,
  });
}

export function readMicrosandboxJobExit(text: string): PersonVmJobExit {
  const result: unknown = JSON.parse(text);
  if (
    !result ||
    typeof result !== 'object' ||
    !('code' in result) ||
    typeof result.code !== 'number' ||
    !Number.isInteger(result.code) ||
    !('success' in result) ||
    result.success !== (result.code === 0) ||
    !('timed_out' in result) ||
    typeof result.timed_out !== 'boolean'
  )
    throw new PersonVmError('CLEANUP_INCOMPLETE');
  return Object.freeze({ exitCode: result.code, timedOut: result.timed_out });
}

function guestPath(path: string) {
  if (
    !isAbsolute(path) ||
    path === '/' ||
    path.includes('\0') ||
    posix.normalize(path) !== path
  )
    throw new PersonVmError('PROVIDER_FAILED');
}
function commandInput(command: PersonVmGuestCommand) {
  if (
    !command.executable ||
    [
      command.executable,
      ...command.args,
      ...Object.values(command.env ?? {}),
    ].some((v) => typeof v !== 'string' || v.includes('\0')) ||
    Object.keys(command.env ?? {}).some(
      (key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key),
    )
  )
    throw new PersonVmError('PROVIDER_FAILED');
  if (command.workdir) guestPath(command.workdir);
}

/** The existing managed-job executor, extracted for the same owner to reuse.
 * Scope must be a live operation fence, never a fabricated/expired start scope. */
export async function spawnMicrosandboxManagedProbe(
  input: {
    scope: PersonVmStartingScope;
    name: string;
    cleanupTimeoutMs: number;
    executionTimeoutSeconds?: number;
    command: NativeCommand;
  },
  commandSpec: PersonVmGuestCommand,
): Promise<PersonVmManagedProbeJob> {
  return spawnMicrosandboxJob(input, commandSpec, 'probe-operation');
}

function operationScopedProbe(
  scope: PersonVmStartingScope,
  job: PersonVmManagedProbeJob,
): PersonVmManagedProbeJob {
  async function ordinary<T>(
    signal: AbortSignal,
    operation: (running: AbortSignal) => Promise<T>,
  ): Promise<T> {
    using link = createLinkedAbortSignal([scope.signal, signal]);
    const running = link.signal;
    running.throwIfAborted();
    await scope.assertCurrent();
    running.throwIfAborted();
    const result = await operation(running);
    running.throwIfAborted();
    await scope.assertCurrent();
    running.throwIfAborted();
    return result;
  }
  return Object.freeze({
    ...job,
    wait: (signal: AbortSignal) => ordinary(signal, job.wait),
    stdout: (signal: AbortSignal) => ordinary(signal, job.stdout),
  });
}

function retainedJob(job: PersonVmManagedJob): PersonVmManagedJob {
  return Object.freeze({
    binding: job.binding,
    jobId: job.jobId,
    wait: job.wait,
    observeExit: job.observeExit,
    cancelAndWait: job.cancelAndWait,
  });
}

/** One exact native exec/wait/logs/cleanup kernel. Only the probe view binds
 * ordinary reads to an operation scope; bootstrap transfers the retained job
 * to its runtime owner, whose caller signal controls the long-lived wait. */
async function spawnMicrosandboxJob(
  input: Parameters<typeof spawnMicrosandboxManagedProbe>[0],
  commandSpec: PersonVmGuestCommand,
  lifetime: 'bootstrap-retained' | 'hot-retained' | 'probe-operation',
  dispatch?: PersonVmGuestLaunchDispatch,
): Promise<PersonVmManagedProbeJob> {
  const { scope, name, command } = input;
  commandInput(commandSpec);
  scope.signal.throwIfAborted();
  await scope.assertCurrent();
  scope.signal.throwIfAborted();
  const args = ['exec', name, '--detach', '--no-stdin', '--no-tty'];
  if (input.executionTimeoutSeconds !== undefined) {
    if (
      !Number.isSafeInteger(input.executionTimeoutSeconds) ||
      input.executionTimeoutSeconds < 1
    )
      throw new PersonVmError('PROVIDER_FAILED');
    args.push('--timeout', `${input.executionTimeoutSeconds}s`);
  }
  for (const [key, value] of Object.entries(commandSpec.env ?? {}))
    args.push('--env', `${key}=${value}`);
  if (commandSpec.workdir) args.push('--workdir', commandSpec.workdir);
  let acknowledgedJobId: string | undefined;
  const issue = async (active: AbortSignal) => {
    active.throwIfAborted();
    let id: string;
    try {
      id = (
        await command(
          [...args, '--', commandSpec.executable, ...commandSpec.args],
          active,
        )
      ).trim();
    } catch (cause) {
      // A bootstrap failure is owned by the service's stop/status path.
      if (lifetime === 'bootstrap-retained') throw cause;
      throw new PersonVmError('CLEANUP_INCOMPLETE', { cause });
    }
    if (!id || /[\s\0]/.test(id))
      throw new PersonVmError(
        lifetime === 'bootstrap-retained'
          ? 'PROVIDER_FAILED'
          : 'CLEANUP_INCOMPLETE',
      );
    // A successful CLI close with a valid ID is independent of the SQL
    // connection's later outcome. Retain it before leaving that transaction.
    acknowledgedJobId = id;
    return id;
  };
  const { nativeWait, observeExit, cancelAndWait } =
    microsandboxJobControl(input);
  let jobId: string;
  try {
    // Only dispatch and the exact receipt are pinned to schedule authority.
    jobId = dispatch
      ? await dispatch(scope.signal, issue)
      : await issue(scope.signal);
    if (acknowledgedJobId === undefined || jobId !== acknowledgedJobId)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    scope.signal.throwIfAborted();
    await scope.assertCurrent();
    scope.signal.throwIfAborted();
  } catch (error) {
    if (acknowledgedJobId !== undefined) {
      try {
        await cancelAndWait(
          acknowledgedJobId,
          AbortSignal.timeout(input.cleanupTimeoutMs),
        );
      } catch (cleanup) {
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError(
            [error, cleanup],
            'Native launch cleanup failed',
            { cause: error },
          ),
        });
      }
    }
    throw error;
  }
  const job: PersonVmManagedProbeJob = Object.freeze({
    binding: scope.binding,
    jobId,
    wait: (signal: AbortSignal) => nativeWait(jobId, signal),
    ...(lifetime !== 'probe-operation' && {
      observeExit: (signal: AbortSignal, connectionLost: AbortSignal) =>
        observeExit(jobId, signal, connectionLost),
    }),
    stdout: async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const records = await command(
        ['logs', name, '--job', jobId, '--source', 'stdout', '--json'],
        signal,
      );
      signal.throwIfAborted();
      return records
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => {
          const entry: unknown = JSON.parse(line);
          if (
            !entry ||
            typeof entry !== 'object' ||
            !('id' in entry) ||
            entry.id !== jobId ||
            !('s' in entry) ||
            entry.s !== 'stdout' ||
            !('e' in entry) ||
            entry.e !== null ||
            !('d' in entry) ||
            typeof entry.d !== 'string'
          )
            throw new PersonVmError('PROVIDER_FAILED');
          return entry.d;
        })
        .join('');
    },
    cancelAndWait: (signal: AbortSignal) => cancelAndWait(jobId, signal),
  });
  return lifetime === 'probe-operation'
    ? operationScopedProbe(scope, job)
    : job;
}

/** Attach only to a job id already acknowledged by a trusted caller. */
export function microsandboxJobControl({
  command,
  name,
  cleanupTimeoutMs,
}: {
  command: (
    args: string[],
    signal: AbortSignal,
    nonzero?: boolean,
  ) => Promise<string>;
  name: string;
  cleanupTimeoutMs: number;
}) {
  // Cleanup uses only its independent owner budget, even after scope loss.
  async function nativeWait(
    jobId: string,
    signal: AbortSignal,
  ): Promise<PersonVmJobExit> {
    signal.throwIfAborted();
    const result = readMicrosandboxJobExit(
      await command(
        ['wait', name, '--job', jobId, '--format', 'json'],
        signal,
        true,
      ),
    );
    signal.throwIfAborted();
    return result;
  }
  async function observeExit(
    jobId: string,
    signal: AbortSignal,
    connectionLost: AbortSignal,
  ) {
    using watching = createLinkedAbortSignal([signal, connectionLost]);
    const watch = watching.signal;
    let retry = false;
    while (!watch.aborted) {
      using reading = createLinkedAbortSignal([watch], {
        timeoutMs: cleanupTimeoutMs,
      });
      const probe = reading.signal;
      const output = await command(
        ['inspect', name, '--job', jobId, '--format', 'json'],
        probe,
      ).catch(() => undefined);
      reading.dispose();
      if (watch.aborted) break;
      if (output === undefined || probe.aborted) {
        // Permit one transient CLI failure. If the retry also fails, let
        // the owner fence access and restore exact waiting for this job.
        if (retry) throw new PersonVmError('PROVIDER_FAILED');
        retry = true;
      } else {
        retry = false;
        try {
          const status = readMicrosandboxJobInspection(output, jobId);
          if (status.state === 'exited') {
            if (!Number.isInteger(status.exitCode))
              throw new Error('native-job-exit-unavailable');
            break;
          }
        } catch (cause) {
          throw new PersonVmError('PROVIDER_FAILED', { cause });
        }
      }
      try {
        await sleep(retry ? 1_000 : 60_000, undefined, {
          signal: watch,
          ref: false,
        });
      } catch (error) {
        if (!watch.aborted) throw error;
      }
    }
    // Once the carrier is lost, keep the exact wait until exit or Host
    // cleanup. The job may still be running when the connection closes.
    return nativeWait(jobId, signal);
  }
  async function cancelAndWait(jobId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      await command(['kill', name, '--job', jobId], signal);
    } catch {
      /* A completed job can refuse kill; only wait can certify it. */
    }
    return nativeWait(jobId, signal);
  }
  return { nativeWait, observeExit, cancelAndWait };
}

/** Pinned public cp/managed-job protocol. No DSH executor, shell interpolation,
 * private runtime DB, or assumption that terminating msb terminates its guest. */
export async function bootstrapMicrosandbox(input: {
  scope: PersonVmStartingScope;
  plan: PersonVmMemoryGuestPlan;
  stagingRoot: string;
  name: string;
  cleanupTimeoutMs: number;
  readonlyCommandMemoryDirectory?: string;
  dshSandbox?: Readonly<{
    guestDirectory: string;
    sha256: string;
    cliSha256?: string;
    namespace?: true;
  }>;
  command: NativeCommand;
  employee?: Parameters<PersonVmGuestBootstrapPort['bootstrap']>[2];
  onStartupTiming?: PersonVmStartupTimingObserver;
}): Promise<
  Pick<
    PersonVmBootstrapScope,
    'launch' | 'readNativeWebGuestAddress' | 'readNativeWebAuth'
  >
> {
  return measurePersonVmStartupTiming(
    async () => {
      const { scope, name, command } = input;
      const plan = structuredClone(input.plan); // Trusted configuration snapshot, not guest authority.
      const paths = new Set<string>();
      for (const file of plan.files) {
        guestPath(file.path);
        if (
          paths.has(file.path) ||
          ![0o600, 0o700].includes(file.mode) ||
          typeof file.contents !== 'string'
        )
          throw new PersonVmError('PROVIDER_FAILED');
        paths.add(file.path);
      }
      guestPath(plan.launcher);
      const employee = input.employee;
      const files = employee ? structuredClone(employee.files) : plan.files;
      if (employee) {
        const prefix =
          '/work/.allrice/employees/' + employee.employeeInstanceId;
        const staged = new Set<string>();
        for (const file of files) {
          guestPath(file.path);
          if (
            !file.path.startsWith(prefix + '/dsh/') ||
            paths.has(file.path) ||
            staged.has(file.path) ||
            file.mode !== 0o600 ||
            typeof file.contents !== 'string'
          )
            throw new PersonVmError('PROVIDER_FAILED');
          staged.add(file.path);
        }
      }
      commandInput(plan.initialize);
      commandInput({ executable: plan.launcher, args: [], env: plan.env });
      const controls = input.readonlyCommandMemoryDirectory;
      const sandbox = input.dshSandbox;
      if (
        sandbox &&
        (!/^\/opt\/allrice\/dsh\/[a-f0-9]{64}$/.test(sandbox.guestDirectory) ||
          !/^[a-f0-9]{64}$/.test(sandbox.sha256) ||
          (sandbox.cliSha256 !== undefined &&
            (!controls ||
              !/^[a-f0-9]{64}$/.test(sandbox.cliSha256) ||
              plan.files.some(
                ({ path }) =>
                  path === sandbox.guestDirectory ||
                  path.startsWith(sandbox.guestDirectory + '/') ||
                  sandbox.guestDirectory.startsWith(path + '/'),
              ))))
      )
        throw new PersonVmError('PROVIDER_FAILED');
      if (
        plan.initialize.executable !== 'node' ||
        (controls
          ? plan.initialize.args.length !== 2 ||
            plan.initialize.args[0] !==
              posix.join(controls, 'initialize.cjs') ||
            plan.initialize.args[1] !==
              posix.join(COMMAND_MEMORY_STATE_ROOT, 'config.json') ||
            plan.launcher !== posix.join(controls, 'launch-dsh.sh') ||
            plan.env.BASH_ENV !== posix.join(controls, 'bash-env.sh') ||
            plan.env.ALLRICE_MEMORY_RECEIPT_WRITER !==
              posix.join(controls, 'command-observer.cjs') ||
            plan.env.ALLRICE_MEMORY_RECEIPT_DIRECTORY !==
              posix.join(COMMAND_MEMORY_STATE_ROOT, 'receipts') ||
            plan.env.ALLRICE_MEMORY_RECEIPT_NODE !== '/usr/local/bin/node' ||
            !plan.files.some(
              (file) =>
                file.path === plan.initialize.args[1] && file.mode === 0o600,
            ) ||
            plan.files.some(
              (file) =>
                file.path === controls || file.path.startsWith(controls + '/'),
            ) ||
            plan.files.some(
              (file) =>
                file.path === COMMAND_MEMORY_STATE_ROOT ||
                (file.path.startsWith(COMMAND_MEMORY_STATE_ROOT + '/') &&
                  file.path !== plan.initialize.args[1]),
            )
          : !paths.has(plan.initialize.args[0]!) ||
            !plan.files.some(
              (file) => file.path === plan.launcher && file.mode === 0o700,
            ))
      )
        throw new PersonVmError('PROVIDER_FAILED');

      async function spawn(
        commandSpec: PersonVmGuestCommand,
        dispatch?: PersonVmGuestLaunchDispatch,
      ): Promise<PersonVmManagedJob> {
        const job = await spawnMicrosandboxJob(
          input,
          commandSpec,
          employee ? 'hot-retained' : 'bootstrap-retained',
          dispatch,
        );
        return retainedJob(job);
      }
      async function run(commandSpec: PersonVmGuestCommand) {
        const job = await spawn(commandSpec);
        let result: PersonVmJobExit;
        try {
          result = await job.wait(scope.signal);
        } catch (error) {
          try {
            await job.cancelAndWait(
              AbortSignal.timeout(input.cleanupTimeoutMs),
            );
          } catch (cleanup) {
            if (!employee) throw cleanup;
            throw new PersonVmError('CLEANUP_INCOMPLETE', {
              cause: new AggregateError([error, cleanup]),
            });
          }
          throw error;
        }
        if (result.exitCode !== 0 || result.timedOut)
          throw new PersonVmError('PROVIDER_FAILED');
      }
      await scope.assertCurrent();
      const stage = await mkdtemp(join(input.stagingRoot, 'bootstrap-'));
      const removeStage = () => rm(stage, { recursive: true, force: true });
      try {
        // Each step has a live fence before its side effects. That fence also
        // closes the preceding joined step. The final step has its own closing
        // fence before it can hand the launcher back to the runtime.
        const diskProof =
          !employee && sandbox?.cliSha256 !== undefined
            ? [sandbox.guestDirectory, sandbox.sha256, sandbox.cliSha256]
            : undefined;
        if (controls && !employee)
          await run({
            executable: '/usr/local/bin/node',
            args: ['-e', prepareCommandMemoryState, COMMAND_MEMORY_STATE_ROOT],
          });
        // cp preserves Unix permissions but doesn't create missing file parents.
        const parents = new Set(files.map((file) => dirname(file.path)));
        // The state job has already created and verified its own directory.
        // Other parents still require a separate current check before mkdir.
        if (diskProof) parents.delete(COMMAND_MEMORY_STATE_ROOT);
        if (!diskProof || parents.size)
          await run({
            executable: '/bin/mkdir',
            args: ['-p', '--', ...parents],
          });
        for (const [index, file] of files.entries()) {
          await scope.assertCurrent();
          const hostFile = join(stage, String(index));
          await writeFile(hostFile, file.contents, {
            mode: file.mode,
            flag: 'wx',
          });
          await command(
            ['cp', hostFile, `${name}:${file.path}`, '--quiet'],
            scope.signal,
          );
        }
        if (diskProof)
          await run({
            executable: '/bin/sh',
            args: [
              '-c',
              initializeAndVerifyDisk,
              'allrice-initialize-dsh-disk',
              '/usr/local/bin/node',
              ...plan.initialize.args,
              verifyDshRuntimeDisk,
              ...diskProof,
              ...(sandbox?.namespace ? ['namespace'] : []),
            ],
          });
        else if (!employee)
          await run(
            controls
              ? { ...plan.initialize, executable: '/usr/local/bin/node' }
              : plan.initialize,
          );
        if (sandbox && !employee && !diskProof)
          await run({
            executable: '/usr/local/bin/node',
            args: [
              '-e',
              prepareDshSandbox,
              sandbox.guestDirectory,
              sandbox.sha256,
            ],
          });
        await scope.assertCurrent();
      } catch (error) {
        try {
          await removeStage();
        } catch (cleanup) {
          if (
            error instanceof PersonVmError &&
            error.code === 'CLEANUP_INCOMPLETE'
          )
            throw new PersonVmError('CLEANUP_INCOMPLETE', {
              cause: new AggregateError([error, cleanup]),
            });
          throw cleanup;
        }
        throw error;
      }
      await removeStage();
      return Object.freeze({
        ...microsandboxWebProbes(input),
        launch: microsandboxPreparedLauncher({
          ...input,
          plan,
          retained: employee ? 'hot-retained' : 'bootstrap-retained',
        }),
      });
    },
    (durationMs) => ({ phase: 'bootstrap', durationMs }),
    input.onStartupTiming,
  );
}

/** Shared native proof operations. This can reopen a verified Account VM
 * without restaging its physical bootstrap or launching a second Host. */
export function microsandboxWebProbes(input: {
  scope: PersonVmStartingScope;
  name: string;
  command: NativeCommand;
  cleanupTimeoutMs: number;
  onStartupTiming?: PersonVmStartupTimingObserver;
  namespace?: true;
}) {
  const { scope, name, command, cleanupTimeoutMs } = input;
  return Object.freeze({
    readNativeWebGuestAddress: async (signal = scope.signal) => {
      using link = createLinkedAbortSignal([scope.signal, signal]);
      const active = link.signal;
      const job = await spawnMicrosandboxManagedProbe(
        {
          scope: { ...scope, signal: active },
          name,
          command,
          cleanupTimeoutMs: cleanupTimeoutMs,
        },
        {
          executable: '/usr/local/bin/node',
          args: input.namespace
            ? [
                '-e',
                `const { lo, ...others } = require('node:os').networkInterfaces();
              if (Object.keys(others).length || !lo?.some(a => a.address === '127.0.0.1' && a.internal))
                process.exit(1);
              process.stdout.write('127.0.0.1');`,
              ]
            : ['-e', readEthernetAddresses],
        },
      ).catch((error: unknown) => {
        if (
          error instanceof PersonVmError &&
          error.code === 'CLEANUP_INCOMPLETE'
        )
          throw new NativeWebGuestLaunchUnacknowledged(scope.binding, error);
        throw error;
      });
      let joined = false;
      try {
        const result = await job.wait(active);
        joined = true;
        if (result.exitCode !== 0 || result.timedOut)
          throw new PersonVmError('PROVIDER_FAILED');
        const output = await job.stdout(active);
        if (!input.namespace) return parseNativeWebGuestAddress(output);
        if (output !== '127.0.0.1') throw new PersonVmError('PROVIDER_FAILED');
        return output as PersonVmNativeWebGuestAddress;
      } catch (cause) {
        if (!joined) {
          try {
            await job.cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs));
          } catch (cleanup) {
            throw new NativeWebGuestLaunchUnacknowledged(
              scope.binding,
              new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: new AggregateError([cause, cleanup]),
              }),
            );
          }
        }
        throw cause;
      }
    },
    readNativeWebAuth: (
      request: PersonVmNativeWebAuthRequest,
      signal = scope.signal,
    ) =>
      measurePersonVmStartupTiming(
        async () => {
          const { path, maxBytes } = nativeWebAuthArtifact(request);
          // exec accepts whole seconds; keep the host's exact millisecond budget.
          using link = createLinkedAbortSignal([scope.signal, signal], {
            timeoutMs: request.timeoutMs,
          });
          const active = link.signal;
          active.throwIfAborted();
          await scope.assertCurrent();
          active.throwIfAborted();
          const text = await command(
            [
              'exec',
              name,
              '--no-stdin',
              '--no-tty',
              '--timeout',
              `${Math.ceil(request.timeoutMs / 1000)}s`,
              '--',
              'node',
              '-e',
              NATIVE_WEB_AUTH_READER,
              path,
              String(maxBytes),
            ],
            active,
          ).catch((error: unknown) => {
            if (
              !active.aborted &&
              error instanceof PersonVmError &&
              error.code === 'PROVIDER_FAILED'
            )
              throw new PersonVmError('PROVIDER_FAILED', {
                cause: 'AUTH_ARTIFACT_READ_FAILED',
              });
            throw error;
          });
          await scope.assertCurrent();
          active.throwIfAborted();
          return parseNativeWebAuth(text, request);
        },
        (durationMs) => ({ phase: 'guestAuth', durationMs }),
        input.onStartupTiming,
      ),
  });
}

const ACCOUNT_WEB_PRIVATE_ROOT = '/var/lib/allrice/host-private';
const ACCOUNT_WEB_DSH_ROOT = `${ACCOUNT_WEB_PRIVATE_ROOT}/dsh`;

const STAGE_ACCOUNT_WEB_PREPARE_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const privateRoot = '/var/lib/allrice/host-private';
const dshRoot = privateRoot + '/dsh';
const dirs = JSON.parse(process.argv[1]);
const stageDir = process.argv[2];
if (
  !Array.isArray(dirs) ||
  typeof stageDir !== 'string' ||
  !/^\/var\/lib\/allrice\/host-private\/\.stage-dir-[a-f0-9]{32}$/.test(stageDir)
)
  throw Error('invalid-account-profile-stage-input');

let privateRootDev;
function verifyDirChain(dir, createUnderPrivateRoot) {
  if (
    typeof dir !== 'string' ||
    !dir.startsWith('/') ||
    dir === '/' ||
    dir.endsWith('/') ||
    dir.includes('\0') ||
    path.posix.normalize(dir) !== dir
  )
    throw Error('invalid-account-profile-path');
  const parts = dir.split('/').slice(1);
  let cur = '';
  for (const part of parts) {
    cur += '/' + part;
    if (createUnderPrivateRoot && cur.startsWith(privateRoot + '/')) {
      try {
        fs.mkdirSync(cur, { mode: 0o700 });
        fs.chmodSync(cur, 0o700);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    const stat = fs.lstatSync(cur);
    const badMode =
      cur === privateRoot
        ? (stat.mode & 0o7777) !== 0o700
        : (stat.mode & 0o022) !== 0;
    if (
      !stat.isDirectory() ||
      stat.uid !== 0 ||
      fs.realpathSync(cur) !== cur ||
      badMode
    )
      throw Error('invalid-account-profile-path');
    if (cur === privateRoot) {
      if (privateRootDev === undefined) privateRootDev = stat.dev;
      else if (stat.dev !== privateRootDev)
        throw Error('invalid-account-profile-path');
    } else if (
      cur.startsWith(privateRoot + '/') &&
      stat.dev !== privateRootDev
    )
      throw Error('invalid-account-profile-path');
  }
}

verifyDirChain(privateRoot, false);
for (const dir of dirs) {
  if (dir !== dshRoot && !dir.startsWith(dshRoot + '/'))
    throw Error('invalid-account-profile-path');
  verifyDirChain(dir, true);
}

fs.mkdirSync(stageDir, { mode: 0o700 });
try {
  fs.chmodSync(stageDir, 0o700);
  const stageStat = fs.lstatSync(stageDir);
  if (
    !stageStat.isDirectory() ||
    stageStat.uid !== 0 ||
    stageStat.dev !== privateRootDev ||
    fs.realpathSync(stageDir) !== stageDir ||
    (stageStat.mode & 0o7777) !== 0o700
  )
    throw Error('invalid-account-stage-dir');
} catch (error) {
  try {
    fs.rmdirSync(stageDir);
  } catch {}
  throw error;
}
`;

const STAGE_ACCOUNT_WEB_UNPACK_SCRIPT = String.raw`
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const privateRoot = '/var/lib/allrice/host-private';
const dshRoot = privateRoot + '/dsh';
const [
  stageDir,
  bundlePath,
  expectedBundleSha256,
  expectedBundleBytesArg,
  expectedCountArg,
] = process.argv.slice(1);
const matchStage =
  typeof stageDir === 'string' &&
  stageDir.match(/^\/var\/lib\/allrice\/host-private\/\.stage-dir-([a-f0-9]{32})$/);
const nonce = matchStage ? matchStage[1] : '';
const bundleName = matchStage ? '.stage-' + nonce + '.json' : '';
const tmpPath = matchStage ? stageDir + '/.tmp-' + nonce : '';
const expectedBundleBytes = Number(expectedBundleBytesArg);
const expectedCount = Number(expectedCountArg);
if (
  !matchStage ||
  bundlePath !== stageDir + '/' + bundleName ||
  !/^[a-f0-9]{64}$/.test(expectedBundleSha256 ?? '') ||
  !Number.isSafeInteger(expectedBundleBytes) ||
  expectedBundleBytes < 1 ||
  !Number.isSafeInteger(expectedCount) ||
  expectedCount < 1
)
  throw Error('invalid-account-stage-unpack-input');

let privateRootDev;
function verifyDirChain(dir) {
  const parts = dir.split('/').slice(1);
  let cur = '';
  for (const part of parts) {
    cur += '/' + part;
    const stat = fs.lstatSync(cur);
    const badMode =
      cur === privateRoot
        ? (stat.mode & 0o7777) !== 0o700
        : (stat.mode & 0o022) !== 0;
    if (
      !stat.isDirectory() ||
      stat.uid !== 0 ||
      fs.realpathSync(cur) !== cur ||
      badMode
    )
      throw Error('invalid-account-profile-path');
    if (cur === privateRoot) {
      if (privateRootDev === undefined) privateRootDev = stat.dev;
      else if (stat.dev !== privateRootDev)
        throw Error('invalid-account-profile-path');
    } else if (
      cur.startsWith(privateRoot + '/') &&
      stat.dev !== privateRootDev
    )
      throw Error('invalid-account-profile-path');
  }
}

function readExistingTarget(target) {
  try {
    const stat = fs.lstatSync(target);
    if (
      !stat.isFile() ||
      stat.uid !== 0 ||
      stat.nlink !== 1 ||
      stat.dev !== privateRootDev ||
      (stat.mode & 0o7000) !== 0
    )
      throw Error('untrusted-account-stage-target');
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

verifyDirChain(privateRoot);
const stageStat = fs.lstatSync(stageDir);
if (
  !stageStat.isDirectory() ||
  stageStat.uid !== 0 ||
  stageStat.dev !== privateRootDev ||
  fs.realpathSync(stageDir) !== stageDir ||
  (stageStat.mode & 0o7777) !== 0o700
)
  throw Error('invalid-account-stage-dir');

let unpackError;
try {
  const stageEntries = fs.readdirSync(stageDir);
  if (stageEntries.length !== 1 || stageEntries[0] !== bundleName)
    throw Error('untrusted-account-stage-dir-entries');

  const raw = (() => {
    const fd = fs.openSync(
      bundlePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      if (
        !before.isFile() ||
        before.uid !== 0n ||
        before.nlink !== 1n ||
        (before.mode & 0o7777n) !== 0o600n
      )
        throw Error('untrusted-account-stage-bundle');
      if (before.size !== BigInt(expectedBundleBytes))
        throw Error('account-stage-bundle-digest-mismatch');
      const buf = Buffer.alloc(expectedBundleBytes + 1);
      let totalRead = 0;
      while (totalRead < buf.length) {
        const chunk = fs.readSync(
          fd,
          buf,
          totalRead,
          buf.length - totalRead,
          null,
        );
        if (chunk === 0) break;
        totalRead += chunk;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      if (
        totalRead !== expectedBundleBytes ||
        after.size !== before.size ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.ctimeNs !== before.ctimeNs ||
        after.uid !== 0n ||
        after.nlink !== 1n ||
        (after.mode & 0o7777n) !== 0o600n
      )
        throw Error('untrusted-account-stage-bundle');
      const bytes = buf.subarray(0, totalRead);
      const actualBundleSha256 = crypto
        .createHash('sha256')
        .update(bytes)
        .digest('hex');
      if (actualBundleSha256 !== expectedBundleSha256)
        throw Error('account-stage-bundle-digest-mismatch');
      return bytes;
    } finally {
      fs.closeSync(fd);
    }
  })();

  const parsed = JSON.parse(raw.toString('utf8'));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.files) ||
    parsed.files.length !== expectedCount
  )
    throw Error('invalid-account-stage-bundle');

  const seenPaths = new Set();
  const verifiedParents = new Set();
  const prepared = [];
  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.path !== 'string' ||
      entry.path.includes('\0') ||
      entry.path.endsWith('/') ||
      path.posix.normalize(entry.path) !== entry.path ||
      !entry.path.startsWith(dshRoot + '/') ||
      seenPaths.has(entry.path) ||
      entry.mode !== 0o600 ||
      typeof entry.contents !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.sha256)
    )
      throw Error('invalid-account-stage-entry');
    seenPaths.add(entry.path);
    const bytes = Buffer.from(entry.contents, 'utf8');
    const actualFileSha256 = crypto
      .createHash('sha256')
      .update(bytes)
      .digest('hex');
    if (actualFileSha256 !== entry.sha256)
      throw Error('account-stage-file-digest-mismatch');
    const parent = path.posix.dirname(entry.path);
    if (!verifiedParents.has(parent)) {
      verifyDirChain(parent);
      verifiedParents.add(parent);
    }
    readExistingTarget(entry.path);
    prepared.push({ path: entry.path, bytes });
  }

  // Publish every file via a fresh 0600 inode inside the verified 0700 stageDir
  // and atomic renameSync so existing hardlinks can never be truncated, pre-opened
  // FDs on prior inodes never receive new secrets, and ENOSPC never leaves a
  // half-written target file.
  for (const file of prepared) {
    readExistingTarget(file.path);
    let writtenDev;
    let writtenIno;
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK,
      0o600,
    );
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.uid !== 0 || opened.nlink !== 1)
        throw Error('untrusted-account-stage-target');
      fs.fchmodSync(fd, 0o600);
      let offset = 0;
      while (offset < file.bytes.length) {
        const written = fs.writeSync(
          fd,
          file.bytes,
          offset,
          file.bytes.length - offset,
        );
        if (written <= 0) throw Error('account-stage-short-write');
        offset += written;
      }
      const writtenStat = fs.fstatSync(fd);
      if (
        !writtenStat.isFile() ||
        writtenStat.uid !== 0 ||
        writtenStat.nlink !== 1 ||
        writtenStat.dev !== privateRootDev ||
        (writtenStat.mode & 0o7777) !== 0o600 ||
        writtenStat.size !== file.bytes.length
      )
        throw Error('untrusted-account-stage-target');
      writtenDev = writtenStat.dev;
      writtenIno = writtenStat.ino;
    } finally {
      fs.closeSync(fd);
    }
    readExistingTarget(file.path);
    fs.renameSync(tmpPath, file.path);
    const published = fs.lstatSync(file.path);
    if (
      !published.isFile() ||
      published.uid !== 0 ||
      published.nlink !== 1 ||
      published.dev !== writtenDev ||
      published.ino !== writtenIno ||
      (published.mode & 0o7777) !== 0o600 ||
      published.size !== file.bytes.length
    )
      throw Error('untrusted-account-stage-target');
  }
} catch (error) {
  unpackError = error;
  throw error;
} finally {
  let cleanupError;
  for (const file of [tmpPath, bundlePath]) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') cleanupError ??= error;
    }
  }
  try {
    fs.rmdirSync(stageDir);
  } catch (error) {
    if (error.code !== 'ENOENT') cleanupError ??= error;
  }
  if (cleanupError && !unpackError) throw cleanupError;
}
`;

const STAGE_ACCOUNT_WEB_CLEANUP_SCRIPT = String.raw`
const fs = require('node:fs');
const privateRoot = '/var/lib/allrice/host-private';
const [stageDir, bundlePath] = process.argv.slice(1);
const matchStage =
  typeof stageDir === 'string' &&
  stageDir.match(/^\/var\/lib\/allrice\/host-private\/\.stage-dir-([a-f0-9]{32})$/);
const nonce = matchStage ? matchStage[1] : '';
const tmpPath = matchStage ? stageDir + '/.tmp-' + nonce : '';
if (!matchStage || bundlePath !== stageDir + '/.stage-' + nonce + '.json')
  throw Error('invalid-account-stage-cleanup-input');

const parts = privateRoot.split('/').slice(1);
let cur = '';
let privateRootDev;
for (const part of parts) {
  cur += '/' + part;
  const stat = fs.lstatSync(cur);
  const badMode =
    cur === privateRoot
      ? (stat.mode & 0o7777) !== 0o700
      : (stat.mode & 0o022) !== 0;
  if (
    !stat.isDirectory() ||
    stat.uid !== 0 ||
    fs.realpathSync(cur) !== cur ||
    badMode
  )
    throw Error('invalid-account-profile-path');
  if (cur === privateRoot) privateRootDev = stat.dev;
}

let stageStat;
try {
  stageStat = fs.lstatSync(stageDir);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (stageStat) {
  if (
    !stageStat.isDirectory() ||
    stageStat.uid !== 0 ||
    stageStat.dev !== privateRootDev ||
    fs.realpathSync(stageDir) !== stageDir ||
    (stageStat.mode & 0o7777) !== 0o700
  )
    throw Error('invalid-account-stage-dir');
  let cleanupError;
  for (const file of [bundlePath, tmpPath]) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') cleanupError ??= error;
    }
  }
  try {
    fs.rmdirSync(stageDir);
  } catch (error) {
    if (error.code !== 'ENOENT') cleanupError ??= error;
  }
  if (cleanupError) throw cleanupError;
}
`;

/** Stage files under the protected account DSH root before managed exec.
 * Production callers already hold A3 launch and the provider's actual mount. */
export async function stageAccountWebFiles(input: {
  scope: PersonVmStartingScope;
  name: string;
  command: NativeCommand;
  cleanupTimeoutMs: number;
  stagingRoot: string;
  files: PersonVmMemoryGuestPlan['files'];
  onStartupTiming?: PersonVmStartupTimingObserver;
}) {
  return measurePersonVmStartupTiming(
    async () => {
      if (!Array.isArray(input.files))
        throw new PersonVmError('PROVIDER_FAILED');
      const files = structuredClone(input.files);
      const parents = new Set<string>();
      const seen = new Set<string>();
      const entries: {
        path: string;
        mode: 0o600;
        contents: string;
        sha256: string;
      }[] = [];
      for (const file of files) {
        if (!file || typeof file !== 'object' || typeof file.path !== 'string')
          throw new PersonVmError('PROVIDER_FAILED');
        guestPath(file.path);
        if (
          file.path.endsWith('/') ||
          !file.path.startsWith(ACCOUNT_WEB_DSH_ROOT + '/') ||
          typeof file.contents !== 'string' ||
          file.mode !== 0o600 ||
          seen.has(file.path)
        )
          throw new PersonVmError('PROVIDER_FAILED');
        parents.add(posix.dirname(file.path));
        seen.add(file.path);
        entries.push({
          path: file.path,
          mode: file.mode,
          contents: file.contents,
          sha256: createHash('sha256')
            .update(Buffer.from(file.contents, 'utf8'))
            .digest('hex'),
        });
      }
      const ancestors = new Set<string>();
      for (const parent of parents) {
        let cur = parent;
        while (cur.startsWith(ACCOUNT_WEB_DSH_ROOT + '/')) {
          ancestors.add(cur);
          cur = posix.dirname(cur);
        }
      }
      for (const path of seen) {
        if (ancestors.has(path)) throw new PersonVmError('PROVIDER_FAILED');
      }

      const { scope, name, command, cleanupTimeoutMs } = input;
      scope.signal.throwIfAborted();
      await scope.assertCurrent();
      scope.signal.throwIfAborted();
      if (entries.length === 0) return;

      const bundlePayload = JSON.stringify({
        version: 1,
        files: entries,
      });
      const bundleBytes = Buffer.from(bundlePayload, 'utf8');
      const bundleSha256 = createHash('sha256')
        .update(bundleBytes)
        .digest('hex');
      const nonce = randomBytes(16).toString('hex');
      const guestStageDir = `${ACCOUNT_WEB_PRIVATE_ROOT}/.stage-dir-${nonce}`;
      const guestBundlePath = `${guestStageDir}/.stage-${nonce}.json`;

      let guestJobUnjoined = false;
      async function runProbe(commandSpec: PersonVmGuestCommand) {
        let job: PersonVmManagedProbeJob;
        try {
          job = await spawnMicrosandboxManagedProbe(input, commandSpec);
        } catch (cause) {
          if (
            cause instanceof PersonVmError &&
            cause.code === 'CLEANUP_INCOMPLETE'
          )
            guestJobUnjoined = true;
          throw cause;
        }
        return job.wait(scope.signal).catch(async (cause: unknown) => {
          await job
            .cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs))
            .catch((cleanup: unknown) => {
              guestJobUnjoined = true;
              throw new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: new AggregateError([cause, cleanup]),
              });
            });
          throw cause;
        });
      }

      async function cleanupGuestStage(originalError: unknown) {
        let cleanupExit: PersonVmJobExit;
        try {
          cleanupExit = await runProbe({
            executable: '/usr/local/bin/node',
            args: [
              '-e',
              STAGE_ACCOUNT_WEB_CLEANUP_SCRIPT,
              guestStageDir,
              guestBundlePath,
            ],
          });
        } catch (cleanup) {
          if (cleanup instanceof PersonVmError && cleanup.code === 'LEASE_LOST')
            throw cleanup;
          throw new PersonVmError('CLEANUP_INCOMPLETE', {
            cause: new AggregateError([originalError, cleanup]),
          });
        }
        if (cleanupExit.exitCode !== 0 || cleanupExit.timedOut) {
          throw new PersonVmError('CLEANUP_INCOMPLETE', {
            cause: new AggregateError([
              originalError,
              new Error('account-stage-guest-cleanup-failed'),
            ]),
          });
        }
      }

      // Step 1 (Exec 1): Verify full parent chain and create isolated 0700 root staging dir
      // BEFORE any bundle bytes leave the host.
      let prepareExit: PersonVmJobExit;
      try {
        prepareExit = await runProbe({
          executable: '/usr/local/bin/node',
          args: [
            '-e',
            STAGE_ACCOUNT_WEB_PREPARE_SCRIPT,
            JSON.stringify([...parents]),
            guestStageDir,
          ],
        });
      } catch (error) {
        if (
          !guestJobUnjoined &&
          !scope.signal.aborted &&
          !(error instanceof PersonVmError && error.code === 'LEASE_LOST')
        ) {
          await cleanupGuestStage(error);
        }
        throw error;
      }
      if (prepareExit.exitCode !== 0 || prepareExit.timedOut) {
        const failure = new PersonVmError('PROVIDER_FAILED');
        if (
          (prepareExit.timedOut ||
            prepareExit.exitCode < 0 ||
            prepareExit.exitCode >= 126) &&
          !scope.signal.aborted
        ) {
          await cleanupGuestStage(failure);
        }
        throw failure;
      }

      let guestStageCleaned = false;
      try {
        // Step 2 (1 msb cp): Materialize local bundle first, then fence lease
        // immediately before dispatching the single msb cp into the verified 0700 dir.
        const stage = await mkdtemp(join(input.stagingRoot, 'account-web-'));
        try {
          const local = join(stage, `.stage-${nonce}.json`);
          await writeFile(local, bundleBytes, { mode: 0o600, flag: 'wx' });
          scope.signal.throwIfAborted();
          await scope.assertCurrent();
          scope.signal.throwIfAborted();
          await command(
            ['cp', local, `${name}:${guestBundlePath}`, '--quiet'],
            scope.signal,
          );
        } catch (error) {
          let hostCleanupError: unknown;
          try {
            await rm(stage, { recursive: true, force: true });
          } catch (cleanup) {
            hostCleanupError = cleanup;
          }
          if (error instanceof PersonVmError && error.code === 'LEASE_LOST')
            throw error;
          if (hostCleanupError !== undefined) {
            throw new PersonVmError('CLEANUP_INCOMPLETE', {
              cause: new AggregateError([error, hostCleanupError]),
            });
          }
          throw error;
        }
        try {
          await rm(stage, { recursive: true, force: true });
        } catch (cleanup) {
          throw new PersonVmError('CLEANUP_INCOMPLETE', { cause: cleanup });
        }

        // Step 3 (Exec 2): Verify bundle & per-file SHA-256 + target safety, unpack
        // via fresh 0600 inodes + atomic rename, and remove payload + stageDir.
        const unpackExit = await runProbe({
          executable: '/usr/local/bin/node',
          args: [
            '-e',
            STAGE_ACCOUNT_WEB_UNPACK_SCRIPT,
            guestStageDir,
            guestBundlePath,
            bundleSha256,
            String(bundleBytes.length),
            String(entries.length),
          ],
        });
        if (unpackExit.exitCode !== 0 || unpackExit.timedOut)
          throw new PersonVmError('PROVIDER_FAILED');
        guestStageCleaned = true;
        scope.signal.throwIfAborted();
        await scope.assertCurrent();
        scope.signal.throwIfAborted();
      } catch (error) {
        if (
          !guestStageCleaned &&
          !guestJobUnjoined &&
          !scope.signal.aborted &&
          !(error instanceof PersonVmError && error.code === 'LEASE_LOST')
        ) {
          await cleanupGuestStage(error);
        }
        throw error;
      }
    },
    (durationMs) => ({
      phase: 'stage',
      durationMs,
      fileCount: Array.isArray(input.files) ? input.files.length : 0,
    }),
    input.onStartupTiming,
  );
}

/** Reopen only the command launcher. Account Host recovery must never
 * rewrite the Guest filesystem or rerun bootstrap inside a live VM. */
export function microsandboxPreparedLauncher(
  input: Parameters<typeof spawnMicrosandboxManagedProbe>[0] & {
    plan: Pick<PersonVmMemoryGuestPlan, 'launcher' | 'env'>;
    dshSandbox?: Readonly<{
      guestDirectory: string;
      sha256: string;
      cliSha256?: string;
    }>;
    retained: 'hot-retained' | 'bootstrap-retained';
  },
): PersonVmBootstrapScope['launch'] {
  const { plan, dshSandbox: sandbox } = input;
  return async (spec, dispatch) => {
    commandInput(spec);
    if (
      Object.entries(plan.env).some(
        ([key, value]) => key in (spec.env ?? {}) && spec.env![key] !== value,
      )
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const env = { ...spec.env, ...plan.env };
    let argv = [spec.executable, ...spec.args];
    if (
      sandbox &&
      spec.executable === 'node' &&
      spec.args[0] === posix.join(sandbox.guestDirectory, DSH_CLI)
    ) {
      env.PATH = BASE_IMAGE_PATH;
      argv = [
        '/bin/sh',
        '-c',
        launchDshSandbox,
        'allrice-dsh',
        (sandbox.cliSha256
          ? posix.join(sandbox.guestDirectory, 'sandbox-bin')
          : posix.join(DSH_SANDBOX_ROOT, sandbox.sha256)) +
          ':' +
          BASE_IMAGE_PATH,
        '/usr/local/bin/node',
        ...spec.args,
      ];
    }
    if (plan.env.ALLRICE_PUBLIC_PROXY_CONFIG)
      argv = [
        '/bin/sh',
        '-c',
        launchDshPublicProxy,
        'allrice-public-proxy',
        ...argv,
      ];
    const job = await spawnMicrosandboxJob(
      input,
      {
        executable: plan.launcher,
        args: argv,
        env,
        ...(spec.workdir ? { workdir: spec.workdir } : {}),
      },
      input.retained,
      dispatch,
    );
    return retainedJob(job);
  };
}
