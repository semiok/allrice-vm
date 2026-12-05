import { execFile, spawn } from 'node:child_process';
import { open, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener } from 'node:events';
import { promisify } from 'node:util';
import { BenchError, check } from './contracts.ts';

export const exec = promisify(execFile);

export async function cleanEnv(root: string, extra: NodeJS.ProcessEnv = {}) {
  const home = join(root, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  return {
    PATH: [
      dirname(process.execPath),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    TMPDIR: root,
    LANG: 'C.UTF-8',
    TZ: 'Asia/Shanghai',
    DO_NOT_TRACK: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    ...extra,
  };
}

export async function freePort() {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const address = reservation.address();
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  check(address && typeof address === 'object', 'loopback-port-unavailable');
  return address.port;
}

/** Keep child logs private and capture the actual exit before releasing state. */
export async function launch(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    logPath: string;
    processGroup?: boolean;
    traceIpc?: boolean;
  },
) {
  const log = await open(options.logPath, 'wx', 0o600);
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: options.processGroup,
    stdio: options.traceIpc
      ? ['ignore', log.fd, log.fd, 'ipc']
      : ['ignore', log.fd, log.fd],
  });
  const exited = Promise.withResolvers<{
    code: number | null;
    signal: string | null;
  }>();
  let alive = true;
  child.once('error', () => {
    alive = false;
    exited.resolve({ code: null, signal: null });
  });
  child.once('exit', (code, signal) => {
    alive = false;
    exited.resolve({ code, signal });
  });
  await log.close();
  const kill = (signal: NodeJS.Signals) => {
    if (options.processGroup && child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    } else if (alive) child.kill(signal);
  };
  let stopping: typeof exited.promise | undefined;
  return {
    pid: child.pid,
    alive: () => alive,
    signal: (signal: NodeJS.Signals) => alive && child.kill(signal),
    output: () => readFile(options.logPath, 'utf8'),
    async traceBarrier(id: string, signal: AbortSignal) {
      signal.throwIfAborted();
      check(child.connected, 'worker-wire-barrier-disconnected');
      const reply = Promise.withResolvers<boolean>();
      const respond = (message: {
        benchTraceBarrier?: string;
        ok?: boolean;
      }) => {
        if (message?.benchTraceBarrier === id)
          reply.resolve(message.ok === true);
      };
      const disconnected = () =>
        reply.reject(new BenchError('worker-wire-barrier-disconnected'));
      const abort = addAbortListener(signal, () => reply.reject(signal.reason));
      child.on('message', respond);
      child.once('disconnect', disconnected);
      try {
        child.send({ benchTraceBarrier: id }, (error) => {
          if (error) reply.reject(error);
        });
        check(await reply.promise, 'worker-wire-barrier-rejected');
      } finally {
        child.off('message', respond);
        child.off('disconnect', disconnected);
        abort[Symbol.dispose]();
      }
    },
    async wait(signal: AbortSignal) {
      signal.throwIfAborted();
      const interrupted = Promise.withResolvers<never>();
      const listener = addAbortListener(signal, () =>
        interrupted.reject(signal.reason),
      );
      try {
        return await Promise.race([exited.promise, interrupted.promise]);
      } finally {
        listener[Symbol.dispose]();
      }
    },
    async close(grace = 15_000) {
      return (stopping ??= (async () => {
        if (!alive) {
          if (options.processGroup) kill('SIGKILL');
          return exited.promise;
        }
        kill('SIGTERM');
        const timer = new AbortController();
        await Promise.race([
          exited.promise,
          delay(grace, undefined, { signal: timer.signal, ref: false }),
        ]);
        timer.abort();
        if (alive || options.processGroup) kill('SIGKILL');
        return exited.promise;
      })());
    },
  };
}
