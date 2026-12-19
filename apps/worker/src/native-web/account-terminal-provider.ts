import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Context } from '@deepseek-ai/cordis';
import type {
  SubprocessRuntime,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess';

type AccountGuest = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>;
type TerminalBroker = {
  guest: Pick<AccountGuest, 'run'>;
  lifetime: AbortSignal;
  authorize(id: string, cwd: string, signal: AbortSignal): Promise<void>;
  register(id: string, operationId: string, signal: AbortSignal): Promise<void>;
  finish(id: string, operationId: string): Promise<void>;
  discard(id: string, operationId: string): Promise<void>;
};
const brokers = new WeakMap<Context, TerminalBroker>();
const providers = new WeakSet<Context>();
const denied = () => Error('D_ENTRY_ACCOUNT_TERMINAL_DENIED');

export const name = 'allrice-account-subprocess';
// Retained Guests must have the current delegation tool and PTY retry.
export const accountGuestProviderProof =
  'account-attachment-a2-terminal-team-follow-goal-profile-v13';

export function hasAccountTerminalProvider(root: Context) {
  return providers.has(root);
}

export function installAccountTerminalBroker(
  ctx: Context,
  root: Context,
  broker: TerminalBroker,
) {
  if (brokers.has(root)) throw denied();
  brokers.set(root, broker);
  ctx.effect(() => () => {
    brokers.delete(root);
  });
}

export async function spawnAccountTerminal(
  broker: TerminalBroker,
  spec: SubprocessTerminalSpawnSpec,
): Promise<SubprocessTerminalHandle> {
  const id = spec.env?.DSH_SESSION_ID;
  if (
    !id ||
    Object.keys(spec.env ?? {}).length !== 1 ||
    spec.argv.length !== 3 ||
    (spec.argv[0] !== '/usr/bin/bash' && spec.argv[0] !== '/bin/bash') ||
    spec.argv[1] !== '--noprofile' ||
    spec.argv[2] !== '--norc' ||
    spec.terminalType !== 'xterm-256color'
  )
    throw denied();

  const stopped = new AbortController();
  const allocate = () => stopped.abort(spec.signal?.reason);
  spec.signal?.throwIfAborted();
  spec.signal?.addEventListener('abort', allocate, { once: true });
  const signal = AbortSignal.any([stopped.signal, broker.lifetime]);
  const operationId = randomUUID();
  try {
    await broker.authorize(id, spec.cwd, signal);
    // Register before Guest dispatch. Ambiguous registrations stay in PG
    // until the verified owner retires or a confirmed join settles them.
    try {
      await broker.register(id, operationId, signal);
    } catch (error) {
      // This path never crossed the A2 spawn boundary. The Worker joins
      // any in-flight registration before acknowledging discard.
      await broker.discard(id, operationId);
      throw error;
    }
    const settle = () => broker.finish(id, operationId);
    const execution = await broker.guest.run(
      id,
      { entry: 'pty' },
      signal,
      settle,
    );
    const output = Readable.from(execution.stdout, { objectMode: false });
    const diagnostics = (async () => {
      for await (const chunk of execution.stderr) void chunk;
    })().then(
      () => ({}),
      (failure: unknown) => ({ failure }),
    );
    let joined = false;
    const done = (async () => {
      const result = await execution.done;
      const drained = await diagnostics;
      await settle();
      joined = true;
      if (!result.revoked && 'failure' in drained) throw drained.failure;
      return { exitCode: result.code, signal: result.signal };
    })();
    void done.catch(() => {});
    // The reader is handed to rc.2 only after the PTY proves its initial size.
    // A resize failure aborts and joins the exact A2 namespace.
    const pid = execution.pid;
    try {
      if (!pid || !execution.resize) throw denied();
      await execution.resize(spec.rows, spec.cols);
      signal.throwIfAborted();
    } catch (error) {
      output.destroy();
      stopped.abort(error);
      await done;
      throw error;
    }
    let revision = 0;
    return {
      pid,
      output,
      done,
      async write(text) {
        if (Buffer.byteLength(text) > 64 * 1024) throw denied();
        await execution.assertCurrent();
        signal.throwIfAborted();
        revision++;
        await new Promise<void>((resolve, reject) => {
          execution.stdin.write(text, (error) =>
            error ? reject(error) : resolve(),
          );
        });
      },
      async resize(cols, rows) {
        await execution.resize!(rows, cols);
      },
      async inspectForeground() {
        return undefined;
      },
      async inspectActivity() {
        // The A2 broker observes a namespace join, not Bash prompt state.
        return {
          state: joined ? 'idle' : 'unknown',
          revision: revision + Number(joined),
        };
      },
      async signalForeground() {
        throw denied();
      },
      async terminate() {
        stopped.abort();
        output.destroy();
        await execution.cancelAndWait();
        await done;
      },
    };
  } finally {
    spec.signal?.removeEventListener('abort', allocate);
  }
}

export async function apply(ctx: Context, config: { cliPath: string }) {
  const cli = createRequire(config.cliPath);
  const { Context: NativeContext } = (await import(
    pathToFileURL(cli.resolve('@deepseek-ai/cordis')).href
  )) as Pick<typeof import('@deepseek-ai/cordis'), 'Context'>;
  const root = ctx[NativeContext.root];
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'));
  const { LocalSubprocessRuntime } = (await import(
    pathToFileURL(base.resolve('@deepseek-ai/dsh-subprocess-local')).href
  )) as {
    LocalSubprocessRuntime: new (
      ctx: Context,
    ) => Pick<SubprocessRuntime, keyof SubprocessRuntime>;
  };
  await ctx
    .plugin(
      class AccountSubprocess extends LocalSubprocessRuntime {
        constructor(scope: Context) {
          super(scope);
          providers.add(root);
          scope.effect(() => () => {
            providers.delete(root);
          });
        }

        override spawnTerminal = async (spec: SubprocessTerminalSpawnSpec) => {
          const broker = brokers.get(root);
          if (!broker) throw denied();
          return spawnAccountTerminal(broker, spec);
        };
      },
    )
    .await();
}
