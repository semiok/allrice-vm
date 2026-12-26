import {
  AgentClient,
  typedMessage,
  type ByteTransport,
} from '@microsandbox/agent-client';
import { on, once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { PersonVmError } from './contract.ts';
import type { PersonVmGuestCommand } from './guest-bootstrap.ts';

const maximumOutputBytes = 4 * 1024 ** 2;
const maximumInputChunkBytes = 64 * 1024;

function failed() {
  return new PersonVmError('PROVIDER_FAILED');
}

function socketTransport(socket: Socket): ByteTransport {
  const bytes = on(socket, 'data', {
    close: ['end', 'close'],
    highWaterMark: 4,
    lowWaterMark: 1,
  });
  socket.resume();
  let remainder: Uint8Array | undefined;
  return {
    async read(maxBytes) {
      if (!remainder?.byteLength) {
        const next = await bytes.next();
        if (next.done) return null;
        if (!Buffer.isBuffer(next.value[0])) throw failed();
        remainder = next.value[0];
      }
      const result = remainder.subarray(0, maxBytes);
      remainder = remainder.subarray(result.byteLength);
      return result;
    },
    async write(data) {
      if (socket.destroyed) throw failed();
      await new Promise<void>((resolve, reject) => {
        socket.write(data, (error) => (error ? reject(error) : resolve()));
      });
    },
    async close() {
      if (socket.closed && socket.destroyed) return;
      const closed = once(socket, 'close');
      socket.destroy();
      await closed;
    },
  };
}

/** One accepted, private Host-owned stream per Linux Account Guest boot. */
export async function connectNamespaceAgent(
  socket: Socket,
  signal: AbortSignal,
) {
  const client = await AgentClient.connectTransport(socketTransport(socket), {
    signal,
    setupTimeoutMs: 10_000,
  });
  if (client.ready.agentVersion !== '0.7.16') {
    await client.close();
    throw failed();
  }
  return client;
}

type JobResult = Readonly<{
  exitCode: number;
  timedOut: boolean;
  stdout?: string;
  stdoutSaved?: true;
  inputFailed?: true;
}>;
type Options = Readonly<{
  command: PersonVmGuestCommand;
  input?: Uint8Array;
  stdoutPath?: string;
  timeoutMs?: number;
}>;
type Client = Awaited<ReturnType<typeof connectNamespaceAgent>>;

/** The agent owns child reaping. A disconnected stream cannot certify an
 * exit. Until the carrier joins the whole guest, the caller sees unknown. */
export async function startNamespaceAgentJob(
  client: Client,
  { command, input, stdoutPath, timeoutMs }: Options,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const stream = await client.openStream(
    typedMessage('core.exec.request', {
      cmd: command.executable,
      args: command.args,
      cwd: command.workdir ?? '/work',
      env: Object.entries(command.env ?? {}).map(
        ([key, value]) => key + '=' + value,
      ),
      tty: false,
    }),
    { signal },
  );
  let acknowledge!: (pid: number) => void;
  let rejectStartup!: (error: unknown) => void;
  const started = new Promise<number>((resolve, reject) => {
    acknowledge = resolve;
    rejectStartup = reject;
  });
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  let joined: JobResult | undefined;
  let completionUnknown = false;
  const result = awaitNamespaceAgentJob();
  void result.catch(() => {});

  async function kill(active: AbortSignal) {
    if (joined) return;
    await stream.send(typedMessage('core.exec.signal', { signal: 9 }), {
      signal: active,
    });
  }

  async function writeInput() {
    const delivery = { requestTimeoutMs: 5_000 };
    for (
      let at = 0;
      input && at < input.byteLength;
      at += maximumInputChunkBytes
    )
      await stream.send(
        typedMessage('core.exec.stdin', {
          data: input.subarray(at, at + maximumInputChunkBytes),
        }),
        delivery,
      );
    await stream.send(
      typedMessage('core.exec.stdin', { data: new Uint8Array() }),
      delivery,
    );
  }

  async function awaitNamespaceAgentJob(): Promise<JobResult> {
    const output: Buffer[] = [];
    let size = 0;
    try {
      let start;
      try {
        start = await stream.next({ signal, requestTimeoutMs: 10_000 });
      } catch (cause) {
        // The request may already have started. Signal this exact stream
        // and let the caller join the carrier before certifying cleanup.
        await kill(AbortSignal.timeout(5_000)).catch(() => {});
        throw new PersonVmError('CLEANUP_INCOMPLETE', { cause });
      }
      if (start?.type !== 'core.exec.started') throw failed();
      const { pid } = start.decodePayload<{ pid?: number }>();
      if (!pid || !Number.isSafeInteger(pid) || pid <= 1) throw failed();
      acknowledge(pid);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          void kill(AbortSignal.timeout(5_000)).catch(() => {});
        }, timeoutMs);
        timer.unref();
      }
      const sent = writeInput().then(
        () => true,
        () => false,
      );
      let inputRejected = false;
      for await (const event of stream) {
        switch (event.type) {
          case 'core.exec.stdout': {
            const { data } = event.decodePayload<{ data: Uint8Array }>();
            if (!(data instanceof Uint8Array)) throw failed();
            size += data.byteLength;
            if (size <= maximumOutputBytes) output.push(Buffer.from(data));
            break;
          }
          case 'core.exec.stderr':
            break;
          case 'core.exec.stdin.error':
            inputRejected = true;
            break;
          case 'core.exec.exited': {
            const { code } = event.decodePayload<{ code?: number }>();
            if (!Number.isSafeInteger(code) || !event.isTerminal())
              throw failed();
            joined = Object.freeze({ exitCode: code!, timedOut });
            // An input delivery error cannot invalidate a terminal frame.
            // The caller of an input-bearing operation must still see it.
            const inputSent = await sent;
            if (input && (!inputSent || inputRejected))
              return Object.freeze({ ...joined, inputFailed: true });
            if (size > maximumOutputBytes) return joined;
            const stdout = Buffer.concat(output).toString('utf8');
            if (stdoutPath) {
              try {
                await writeFile(stdoutPath, stdout, {
                  flag: 'wx',
                  mode: 0o600,
                });
                return Object.freeze({ ...joined, stdoutSaved: true });
              } catch {
                // A log write does not change the agent's exit receipt.
                return joined;
              }
            }
            return Object.freeze({ ...joined, stdout });
          }
          default:
            throw failed();
        }
      }
      throw failed();
    } catch (error) {
      completionUnknown = !joined;
      rejectStartup(error);
      throw error;
    } finally {
      clearTimeout(timer);
      stream.close();
    }
  }

  return Object.freeze({
    pid: await started,
    result,
    kill,
    status() {
      if (completionUnknown) throw new PersonVmError('ACTIVITY_UNKNOWN');
      return joined;
    },
  });
}
