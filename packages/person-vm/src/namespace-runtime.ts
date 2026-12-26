import { typedMessage } from '@microsandbox/agent-client';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {
  createConnection,
  createServer,
  type ListenOptions,
  type Server,
  type Socket,
} from 'node:net';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { PersonVmError } from './contract.ts';
import {
  connectNamespaceAgent,
  startNamespaceAgentJob,
} from './namespace-agent.ts';
import { runCommand, type CommandRunner } from './process.ts';

const helper = '/usr/local/libexec/allrice-account-namespace';
const runtimeRoot = '/run/allrice-account-namespaces';
const protocol = 'allrice-account-namespace-v1';
const cleanupMs = 60_000;

const port = z.coerce.number().int().min(1024).max(65535);
const mount = z.object({
  host: z.string().startsWith('/'),
  guest: z.string().startsWith('/'),
  type: z.enum(['Bind', 'DiskImage']),
  options: z.object({
    readonly: z.boolean(),
    noexec: z.boolean(),
    nosuid: z.boolean(),
    nodev: z.boolean(),
  }),
  format: z.literal('Raw').optional(),
  fstype: z.literal('ext4').optional(),
  stat_virtualization: z.literal('strict').optional(),
  host_permissions: z.literal('private').optional(),
  follow_root_symlinks: z.literal(false).optional(),
  quota_mib: z.null().optional(),
});
const planSchema = z.strictObject({
  version: z.literal(1),
  name: z
    .string()
    .regex(/^allrice-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:-web)?$/),
  image: z.string().regex(/^\S+@sha256:[a-f0-9]{64}$/),
  memoryMiB: z.number().int().positive(),
  gatewayPort: port.nullable(),
  ports: z.array(z.strictObject({ hostPort: port, guestPort: port })),
  mounts: z.array(mount),
});
type Plan = z.infer<typeof planSchema>;
type Job = Awaited<ReturnType<typeof startNamespaceAgentJob>>;
type Agent = Awaited<ReturnType<typeof connectNamespaceAgent>>;
type Runtime = {
  bootId: string;
  home: string;
  connections: Set<Socket>;
  servers: Server[];
  jobs: Map<string, Job>;
  agent?: Agent;
  active?: Plan;
  jobLogs?: string;
  stopping?: true;
};

const copyIntoGuest = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [destination, mode] = process.argv.slice(1);
const directory = fs.mkdtempSync(path.join(path.dirname(destination), '.allrice-agent-copy-'));
const stage = path.join(directory, 'file');
try {
  fs.writeFileSync(stage, fs.readFileSync(0), {flag:'wx', mode:Number(mode)});
  fs.chmodSync(stage, Number(mode));
  fs.renameSync(stage, destination);
} finally {
  try { fs.unlinkSync(stage); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  finally { fs.rmdirSync(directory); }
}
`;

function fail(): never {
  throw new PersonVmError('PROVIDER_FAILED');
}

function host(
  name: string,
  action: string,
  signal: AbortSignal,
  input?: object,
) {
  return runCommand({
    executable: '/usr/bin/sudo',
    args: ['-n', '--', helper, action, ...(name ? [name] : [])],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    signal,
    ...(input && { input: Buffer.from(JSON.stringify(input)) }),
  }).then(
    (output) => output.trim(),
    (cause: unknown) => {
      throw new PersonVmError('PROVIDER_FAILED', {
        cause: new Error('account namespace: ' + action, { cause }),
      });
    },
  );
}

export async function verifyNamespaceHost(signal: AbortSignal) {
  if (process.platform !== 'linux' || process.arch !== 'arm64') fail();
  if (JSON.parse(await host('', 'preflight', signal))?.protocol !== protocol)
    fail();
}

export async function verifyNamespaceGuestAbsent(
  vmId: string,
  signal: AbortSignal,
) {
  const guests = z
    .array(z.string())
    .parse(JSON.parse(await host('', 'inventory', signal)));
  const name = 'allrice-' + vmId;
  if (guests.includes(name) || guests.includes(name + '-web'))
    throw new PersonVmError('ACTIVITY_UNKNOWN');
}

function specifications(plan: Plan) {
  const rule = (guestPort: number) => ({
    direction: 'ingress',
    action: 'allow',
    destination: { cidr: '127.0.0.1/32' },
    protocols: ['tcp'],
    ports: [{ start: guestPort, end: guestPort }],
  });
  return {
    resources: { memory_mib: plan.memoryMiB, max_memory_mib: plan.memoryMiB },
    manifest_digest: plan.image.split('@')[1],
    image: { Oci: { reference: plan.image } },
    mounts: plan.mounts,
    network: {
      ports: plan.ports.map(({ hostPort, guestPort }) => ({
        protocol: 'tcp',
        host_bind: '127.0.0.1',
        host_port: hostPort,
        guest_port: guestPort,
      })),
      policy: {
        default_ingress: 'deny',
        rules: plan.ports.map(({ guestPort }) => rule(guestPort)),
      },
    },
  };
}

function portPair(value: string | undefined) {
  const match = /^127\.0\.0\.1:([0-9]+):([0-9]+)$/.exec(value ?? '');
  if (!match) fail();
  return { hostPort: port.parse(match[1]), guestPort: port.parse(match[2]) };
}

function createPlan(args: readonly string[]) {
  const mounts: Plan['mounts'] = [];
  const ports: Plan['ports'] = [];
  let memoryMiB: number | undefined;
  let name: string | undefined;
  let gatewayPort: number | null = null;
  for (let at = 2; at < args.length; at += 2) {
    const option = args[at];
    const value = args[at + 1];
    if (value === undefined) fail();
    switch (option) {
      case '--name':
        name = value;
        break;
      case '--memory':
        memoryMiB = Number(value.replace(/M$/, ''));
        break;
      case '--pull':
      case '--cpus':
      case '--max-cpus':
      case '--max-memory':
      case '--root-disk':
      case '--net-default':
      case '--workdir':
        break;
      case '-p':
        ports.push(portPair(value));
        break;
      case '--net-rule':
        if (value.startsWith('allow:egress@host:tcp:')) {
          if (gatewayPort !== null) fail();
          gatewayPort = port.parse(value.split(':').at(-1));
        } else if (!/^allow:ingress@127\.0\.0\.1\/32:tcp:[0-9]+$/.test(value))
          fail();
        break;
      case '--mount-disk':
      case '--mount-dir': {
        const [hostPath, guest, rawFlags, extra] = value.split(':');
        if (extra || !hostPath || !guest || !rawFlags) fail();
        const flags = rawFlags.split(',');
        const options = {
          readonly: flags.includes('ro'),
          noexec: flags.includes('noexec'),
          nosuid: flags.includes('nosuid'),
          nodev: flags.includes('nodev'),
        };
        mounts.push(
          option === '--mount-disk'
            ? {
                host: hostPath,
                guest,
                type: 'DiskImage',
                options,
                format: 'Raw',
                fstype: 'ext4',
              }
            : {
                host: hostPath,
                guest,
                type: 'Bind',
                options,
                stat_virtualization: 'strict',
                host_permissions: 'private',
                follow_root_symlinks: false,
                quota_mib: null,
              },
        );
        break;
      }
      default:
        fail();
    }
  }
  return planSchema.parse({
    version: 1,
    name,
    image: args[1],
    memoryMiB,
    gatewayPort,
    ports,
    mounts,
  });
}

async function planAt(path: string) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 64 * 1024 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1
    )
      fail();
    return planSchema.parse(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}

async function savePlan(path: string, plan: Plan) {
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(planSchema.parse(plan)), {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
    });
  }
}

function listen(
  server: Server,
  bind: string | ListenOptions,
  signal: AbortSignal,
) {
  const ready = once(server, 'listening', { signal });
  if (typeof bind === 'string') server.listen(bind);
  else server.listen(bind);
  return ready;
}

function forwardingServer(runtime: Runtime, connect: () => Socket) {
  function keep(socket: Socket) {
    runtime.connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => runtime.connections.delete(socket));
  }
  return createServer({ allowHalfOpen: true }, (source) => {
    const target = connect();
    keep(source);
    keep(target);
    source.once('close', () => target.destroy());
    target.once('close', () => source.destroy());
    source.pipe(target).pipe(source);
  });
}

async function clearJobLogs(path: string) {
  const stat = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  });
  if (!stat) return;
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700
  )
    fail();
  await rm(path, { recursive: true });
}

async function close(runtime: Runtime) {
  for (const socket of runtime.connections) socket.destroy();
  await Promise.allSettled([
    runtime.agent?.close(),
    ...runtime.servers.map(
      (server) => new Promise<void>((done) => server.close(() => done())),
    ),
  ]);
  await Promise.allSettled([...runtime.jobs.values()].map((job) => job.result));
  if (runtime.jobLogs) await clearJobLogs(runtime.jobLogs);
}

async function withSignal<T>(result: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([result, interrupted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function joinForeground(job: Job, signal: AbortSignal) {
  try {
    return await withSignal(job.result, signal);
  } catch (error) {
    if (signal.aborted && !job.status()) {
      const cleanup = AbortSignal.timeout(cleanupMs);
      try {
        await job.kill(cleanup);
        await withSignal(job.result, cleanup);
      } catch (cause) {
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError([error, cause]),
        });
      }
    }
    throw error;
  }
}

function jobCommand(args: readonly string[]) {
  const separator = args.indexOf('--', 2);
  if (separator < 2 || !args[separator + 1]) fail();
  const env: Record<string, string> = Object.create(null);
  let timeoutMs: number | undefined;
  let workdir: string | undefined;
  let detached = false;
  for (let i = 2; i < separator; i++) {
    const flag = args[i];
    if (flag === '--detach') detached = true;
    else if (flag === '--timeout')
      timeoutMs = Number(args[++i]?.replace(/s$/, '')) * 1000;
    else if (flag === '--workdir') workdir = args[++i];
    else if (flag === '--env') {
      const entry = args[++i] ?? '';
      const equal = entry.indexOf('=');
      if (equal < 1) fail();
      env[entry.slice(0, equal)] = entry.slice(equal + 1);
    } else if (flag !== '--no-stdin' && flag !== '--no-tty') fail();
  }
  return {
    detached,
    timeoutMs,
    command: {
      executable: args[separator + 1]!,
      args: args.slice(separator + 2),
      workdir,
      env,
    },
  };
}

/** Retains the Account provider's existing bootstrap and job receipt ABI.
 * Only the native command transport changes when the sealed Linux mode is set. */
export function createNamespaceCommandRunner(input: {
  rootImage: string;
  agent: string;
  listenAddress: string;
  startupTimeoutMs?: number;
}): CommandRunner {
  const runtimes = new Map<string, Runtime>();
  return async ({ args, signal, env, workDisk }) => {
    signal.throwIfAborted();
    const action = args[0];
    if (action === '--version') return protocol;
    const home = env.MSB_HOME || fail();
    if (action === 'stop' && args[1]) {
      const name = args[1];
      const owned = runtimes.get(name);
      if (owned) {
        if (owned.home !== home || !owned.active)
          throw new PersonVmError('ACTIVITY_UNKNOWN');
        // spawn runs before the authority transaction releases its lock.
        // The helper independently checks the same physical boot.
        owned.stopping = true;
        await host(name, 'stop-owned', signal, { bootId: owned.bootId });
        await close(owned);
        if (runtimes.get(name) === owned) runtimes.delete(name);
        return '';
      }
      if (args[2] === '--owned') throw new PersonVmError('ACTIVITY_UNKNOWN');
    }
    const path = join(home, 'account-namespace.json');
    const plan = await planAt(path);
    const name = plan?.name;
    if (
      action !== 'create' &&
      action !== 'list' &&
      action !== 'cp' &&
      args[1] !== name
    )
      fail();
    const directory = name && join(runtimeRoot, name);
    const runtime = name ? runtimes.get(name) : undefined;
    const state = async (selected: string) => {
      const result = await host(selected, 'status', signal);
      if (result !== 'running' && result !== 'stopped') fail();
      return result === 'running' ? 'Running' : 'Stopped';
    };

    async function boot(next: Plan) {
      if (
        runtimes.has(next.name) ||
        !workDisk ||
        !next.mounts.some(
          ({ guest, host }) => guest === '/work' && host === workDisk.hostPath,
        )
      )
        fail();
      const current: Runtime = {
        bootId: randomUUID(),
        home,
        connections: new Set(),
        servers: [],
        jobs: new Map(),
      };
      const root = join(runtimeRoot, next.name);
      runtimes.set(next.name, current);
      try {
        const mounts = next.mounts.map(({ host, guest, type, options }) => ({
          host,
          guest,
          type,
          readonly: options.readonly,
          noexec: options.noexec,
        }));
        const setup = await host(next.name, 'setup', signal, {
          ...input,
          workDisk,
          mounts,
          memoryMiB: next.memoryMiB,
          bootId: current.bootId,
          gateway: next.gatewayPort ? '127.0.0.1' : null,
          gatewayPort: next.gatewayPort,
          webPorts: next.ports.map(({ guestPort }) => guestPort),
        });
        if (setup !== root) fail();
        const logs = join(home, '.allrice-namespace-job-logs');
        // The helper has joined any stopped predecessor under its exact VM
        // lock. Keep stdout on the account's outer, Worker-only encrypted disk.
        await clearJobLogs(logs);
        await mkdir(logs, { mode: 0o700 });
        current.jobLogs = logs;
        const agentPath = join(root, 'host', 'agent.sock');
        const server = createServer({ pauseOnConnect: true });
        current.servers.push(server);
        await listen(server, agentPath, signal);
        await chmod(agentPath, 0o666);
        const connected = once(server, 'connection', {
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(input.startupTimeoutMs ?? 30_000),
          ]),
        });
        void connected.catch(() => {});
        if (next.gatewayPort) {
          const address = { host: input.listenAddress, port: next.gatewayPort };
          const gateway = forwardingServer(current, () =>
            createConnection(address),
          );
          current.servers.push(gateway);
          const socket = join(root, 'host', 'egress.sock');
          await listen(gateway, socket, signal);
          await chmod(socket, 0o666);
        }
        await host(next.name, 'start', signal, { bootId: current.bootId });
        const [socket]: [Socket] = (await connected) as [Socket];
        current.connections.add(socket);
        server.close();
        current.agent = await connectNamespaceAgent(socket, signal);
        for (const { hostPort, guestPort } of next.ports) {
          const target = join(root, 'guest', String(guestPort) + '.sock');
          const proxy = forwardingServer(current, () =>
            createConnection(target),
          );
          current.servers.push(proxy);
          await listen(
            proxy,
            { host: '127.0.0.1', port: hostPort, exclusive: true },
            signal,
          );
        }
        signal.throwIfAborted();
        current.active = structuredClone(next);
      } catch (error) {
        try {
          await host(next.name, 'stop-owned', AbortSignal.timeout(cleanupMs), {
            bootId: current.bootId,
          });
        } catch (cleanup) {
          throw new PersonVmError('CLEANUP_INCOMPLETE', {
            cause: new AggregateError([error, cleanup]),
          });
        } finally {
          await close(current);
          runtimes.delete(next.name);
        }
        throw error;
      }
      return '';
    }

    if (action === 'create') {
      if (plan || !workDisk) fail();
      const next = createPlan(args);
      await savePlan(path, next);
      return boot(next);
    }
    if (action === 'list') {
      return JSON.stringify(name ? [{ name, status: await state(name) }] : []);
    }
    if (!plan || !name || !directory) fail();
    if (action === 'start') return boot(plan);
    if (action === 'stop') {
      // A prior Worker can have left mounts behind after the agent exited.
      // Confirm the exact service is already stopped before reaping it.
      await host(name, 'reap', signal);
      await clearJobLogs(join(home, '.allrice-namespace-job-logs'));
      return '';
    }
    if (action === 'modify') {
      if ((await state(name)) !== 'Stopped') fail();
      for (let index = 2; index < args.length; index++) {
        const option = args[index];
        if (option === '--memory')
          plan.memoryMiB = Number(args[++index]?.replace(/M$/, ''));
        else if (option === '--port-rm') {
          const removed = /^127\.0\.0\.1:([0-9]+)\/tcp$/.exec(
            args[++index] ?? '',
          )?.[1];
          if (!removed) fail();
          plan.ports = plan.ports.filter(
            ({ hostPort }) => hostPort !== Number(removed),
          );
        } else if (option === '-p') plan.ports.push(portPair(args[++index]));
        else if (option === '--max-memory' || option === '--format') index++;
        else if (option !== '--next-start') fail();
      }
      await savePlan(path, plan);
      return JSON.stringify({
        sandbox: name,
        status: 'stopped',
        policy: 'next_start',
        applied: true,
        conflicts: [],
      });
    }
    if (action === 'inspect' && args[2] !== '--job') {
      const status = await state(name);
      const config = specifications(plan);
      if (status === 'Running' && !runtime?.active) fail();
      return JSON.stringify({
        name,
        status,
        pending_changes: [],
        config,
        active_config:
          status === 'Running' && runtime?.active
            ? specifications(runtime.active)
            : null,
      });
    }
    if (!runtime || !runtime.agent || runtime.stopping) fail();
    if (action === 'verify-mounts') {
      if (!runtime.active) fail();
      return host(name, action, signal, { bootId: runtime.bootId });
    }
    if (action === 'ping') {
      const reply = await runtime.agent.request(typedMessage('core.ping', {}), {
        signal,
      });
      if (reply.type !== 'core.pong') fail();
      return '';
    }
    if (action === 'exec') {
      const command = jobCommand(args);
      if (command.detached) {
        const id = randomUUID();
        if (!runtime.jobLogs) fail();
        const job = await startNamespaceAgentJob(
          runtime.agent,
          {
            ...command,
            stdoutPath: join(runtime.jobLogs, id),
          },
          signal,
        );
        runtime.jobs.set(id, job);
        return id;
      }
      const job = await startNamespaceAgentJob(runtime.agent, command, signal);
      const result = await joinForeground(job, signal);
      if (
        result.exitCode !== 0 ||
        result.timedOut ||
        result.stdout === undefined
      )
        fail();
      return result.stdout;
    }
    if (action === 'cp') {
      const source = args[1];
      const target = args[2]?.slice(name.length + 1);
      if (
        !source ||
        !target ||
        !args[2]?.startsWith(name + ':') ||
        !target.startsWith('/') ||
        posix.normalize(target) !== target
      )
        fail();
      const file = await open(source, 'r');
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 4 * 1024 ** 2) fail();
        const job = await startNamespaceAgentJob(
          runtime.agent,
          {
            command: {
              executable: '/usr/local/bin/node',
              workdir: '/',
              args: ['-e', copyIntoGuest, target, String(info.mode & 0o777)],
            },
            input: await file.readFile({ signal }),
            timeoutMs: 10_000,
          },
          signal,
        );
        const result = await joinForeground(job, signal);
        if (result.exitCode !== 0 || result.timedOut || result.inputFailed)
          fail();
        return '';
      } finally {
        await file.close();
      }
    }
    const id = args[3];
    if (!id || args[2] !== '--job') fail();
    const job = runtime.jobs.get(id);
    if (!job) fail();
    if (action === 'kill') {
      await job.kill(signal);
      return '';
    }
    if (action === 'inspect') {
      const done = job.status();
      return JSON.stringify({
        version: 1,
        id,
        runtime_boot_id: runtime.bootId,
        pid: job.pid,
        state: done ? 'exited' : 'running',
        exit_code: done?.exitCode,
        timed_out: done?.timedOut ?? false,
      });
    }
    const result = await withSignal(job.result, signal);
    if (action === 'wait')
      return JSON.stringify({
        code: result.exitCode,
        success: result.exitCode === 0,
        timed_out: result.timedOut,
      });
    if (action === 'logs' && runtime.jobLogs && result.stdoutSaved) {
      const stdout = await readFile(join(runtime.jobLogs, id), {
        encoding: 'utf8',
        signal,
      });
      return JSON.stringify({ id, s: 'stdout', e: null, d: stdout });
    }
    return fail();
  };
}
