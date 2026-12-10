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
          args: ['-e', readEthernetAddresses],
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
        return parseNativeWebGuestAddress(await job.stdout(active));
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
      const root = '/var/lib/allrice/host-private/dsh';
      const files = structuredClone(input.files);
      const parents = new Set<string>();
      const seen = new Set<string>();
      for (const file of files) {
        guestPath(file.path);
        if (
          !file.path.startsWith(root + '/') ||
          typeof file.contents !== 'string' ||
          file.mode !== 0o600 ||
          seen.has(file.path)
        )
          throw new PersonVmError('PROVIDER_FAILED');
        parents.add(dirname(file.path));
        seen.add(file.path);
      }
      const { scope, name, command, cleanupTimeoutMs } = input;
      await scope.assertCurrent();
      const job = await spawnMicrosandboxManagedProbe(input, {
        executable: '/usr/local/bin/node',
        args: [
          '-e',
          String.raw`
const fs = require('node:fs');
const dirs = JSON.parse(process.argv[1]);
for (const dir of dirs) {
  const parts = dir.split('/').slice(1);
  let path = '';
  for (const part of parts) {
    path += '/' + part;
    if (path.startsWith('/var/lib/allrice/host-private/')) {
      try { fs.mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = fs.lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || fs.realpathSync(path) !== path ||
        (stat.mode & 0o022) !== 0) throw Error('invalid-account-profile-path');
  }
}`,
          JSON.stringify([...parents]),
        ],
      });
      const exit = await job
        .wait(scope.signal)
        .catch(async (cause: unknown) => {
          await job
            .cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs))
            .catch((cleanup: unknown) => {
              throw new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: new AggregateError([cause, cleanup]),
              });
            });
          throw cause;
        });
      if (exit.exitCode !== 0 || exit.timedOut)
        throw new PersonVmError('PROVIDER_FAILED');
      const stage = await mkdtemp(join(input.stagingRoot, 'account-web-'));
      try {
        for (const [index, file] of files.entries()) {
          await scope.assertCurrent();
          const local = join(stage, String(index));
          await writeFile(local, file.contents, { mode: 0o600, flag: 'wx' });
          await command(
            ['cp', local, `${name}:${file.path}`, '--quiet'],
            scope.signal,
          );
        }
        await scope.assertCurrent();
      } finally {
        await rm(stage, { recursive: true, force: true });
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
