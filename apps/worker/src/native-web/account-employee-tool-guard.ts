import {
  isAccountAntCollabTool,
  type createAccountAntCollab,
} from './account-ant-collab.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type {
  ShellExecutor,
  ShellExecution,
  ShellExecRequest,
  ShellExecSpec,
  ShellRunResult,
} from '@deepseek-ai/dsh-shell';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools';

type AccountGuest = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>;
type ShellExecutorClass = abstract new (ctx: Context) => ShellExecutor;
type CordisPlugin = Parameters<Context['plugin']>[0];

export const accountEmployeeToolPromptProof = 'account-employee-tool-prompt-v2';

const unavailable = 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE';
const scheduleTools = [
  'schedule_create',
  'schedule_list',
  'schedule_update',
  'schedule_delete',
] as const;
const nativeTools = [
  ['@deepseek-ai/dsh-tool-bash', ['bash']],
  ['@deepseek-ai/dsh-tool-ask-user', ['ask_user_question']],
  ['@deepseek-ai/dsh-tool-todo', ['todo_write']],
  ['@deepseek-ai/dsh-tool-schedule', scheduleTools],
] as const;
type NativeToolPackage = (typeof nativeTools)[number][0];

export function accountEmployeePresetTools(
  plugins: PresetDefinition['plugins'],
) {
  // The account composition mounts this audited subset once. A preset may
  // still provide context and other capabilities, but cannot shadow this set.

  type Group = PresetDefinition['plugins'][number];
  function hostControls(rows: readonly Group[]): Group[] {
    return rows
      .filter(
        ({ name }) =>
          !nativeTools.some(([pkg]) => name === pkg) &&
          // The stock file tools use the preset filesystem, and read
          // registration also directs the model away from managed Bash.
          name !== '@deepseek-ai/dsh-tool-fs' &&
          name !== '@deepseek-ai/dsh-tool-fs-search' &&
          name !== '@deepseek-ai/dsh-tool-subagent-control' &&
          name !== '@deepseek-ai/dsh-tool-subagent-control/list-agents',
      )
      .map((row) =>
        row.name === 'cordis:group' && Array.isArray(row.config)
          ? { ...row, config: hostControls(row.config) }
          : row,
      );
  }
  return hostControls(plugins);
}

export type AccountEmployeeToolModules = {
  shell: ShellExecutorClass;
  delegationDepthOf(agent: Agent): number;
  tools: ReadonlyMap<NativeToolPackage, CordisPlugin>;
};

export async function loadAccountEmployeeToolModules(
  cliPath: string,
): Promise<AccountEmployeeToolModules> {
  const cliRequire = createRequire(cliPath);
  const webRequire = createRequire(
    cliRequire.resolve('@deepseek-ai/dsh-web-app/package.json'),
  );
  const baseRequire = createRequire(
    cliRequire.resolve('@deepseek-ai/dsh-base/package.json'),
  );
  const shellRequire = createRequire(
    baseRequire.resolve('@deepseek-ai/dsh-bash-sandbox'),
  );
  const shell = (
    await import(
      pathToFileURL(shellRequire.resolve('@deepseek-ai/dsh-shell')).href
    )
  ).default as ShellExecutorClass;
  const tools = new Map<NativeToolPackage, CordisPlugin>();
  for (const [name] of nativeTools) {
    const pkg = pathToFileURL(webRequire.resolve(name)).href;
    tools.set(name, (await import(pkg)) as CordisPlugin);
  }
  // The copied Guest control module has no DSH packages in its ancestors.
  // Resolve the exact helper used by the sealed native schedule plugin.
  const scheduleRequire = createRequire(
    webRequire.resolve('@deepseek-ai/dsh-tool-schedule'),
  );
  const { delegationDepthOf } = (await import(
    pathToFileURL(scheduleRequire.resolve('@deepseek-ai/dsh-subagent')).href
  )) as Pick<AccountEmployeeToolModules, 'delegationDepthOf'>;
  if (typeof delegationDepthOf !== 'function') throw Error(unavailable);
  return { shell, tools, delegationDepthOf };
}

type ShellAuthority = {
  binding: DEntryEmployeeSessionBinding;
  signal: AbortSignal;
};

type AccountEmployeeWriteObservation = Readonly<{
  register(
    nativeSessionId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<void>;
  finish(nativeSessionId: string, operationId: string): Promise<void>;
}>;

function outputTail(limit: number) {
  let end = 0;
  let tail = Buffer.alloc(0);
  return {
    async read(stream: AsyncIterable<Buffer>) {
      for await (const chunk of stream) {
        end += chunk.byteLength;
        // Don't retain the backing buffer of an unbounded input chunk.
        tail =
          chunk.byteLength >= limit
            ? Buffer.from(chunk.subarray(chunk.byteLength - limit))
            : Buffer.concat([
                tail.subarray(
                  Math.max(0, tail.length + chunk.byteLength - limit),
                ),
                chunk,
              ]);
      }
    },
    readFrom(offset: number) {
      const base = end - tail.length;
      return {
        text: tail.subarray(Math.max(0, offset - base)).toString('utf8'),
        nextOffset: end,
        lossy: offset < base,
      };
    },
  };
}

const maximumOutputBytes = 48 * 1024;
const maximumForegroundMs = 60_000;

/** Live rc.2 ShellExecutor. Every spec is minted for one native ToolRuntime
 * dispatch. Only the A2 broker can start a command. */
export function createAccountShellExecutor(
  ShellExecutorBase: ShellExecutorClass,
  current: AsyncLocalStorage<ShellAuthority>,
  linux: Pick<AccountGuest, 'run'>,
  writes?: AccountEmployeeWriteObservation,
): CordisPlugin {
  const resolved = new WeakMap<ShellExecSpec, ShellAuthority>();
  return class AccountShell extends ShellExecutorBase {
    override get sandboxMode() {
      return 'workspace-write' as const;
    }

    resolve(request: ShellExecRequest): ShellExecSpec {
      const owner = current.getStore();
      if (!owner) throw Error(unavailable);
      owner.signal.throwIfAborted();
      const timeoutMs = request.timeoutMs ?? maximumForegroundMs;
      if (
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        request.onExpiry === 'none' ||
        request.stdin !== undefined ||
        request.env !== undefined
      )
        throw Error(unavailable);
      const mode = request.sandboxPolicy?.mode;
      if (mode !== 'workspace-write' && mode !== 'read-only')
        throw Error(unavailable);
      const { cwd } = owner.binding;
      const workdir = posix.resolve(cwd, request.workdir ?? cwd);
      const relative = posix.relative(cwd, workdir);
      if (relative === '..' || relative.startsWith('../'))
        throw Error(unavailable);
      const requestedOutput = request.stdoutMaxBytes ?? maximumOutputBytes;
      if (!Number.isSafeInteger(requestedOutput) || requestedOutput <= 0)
        throw Error(unavailable);
      const spec = Object.freeze({
        command: request.command,
        workdir,
        timeoutMs: Math.min(timeoutMs, maximumForegroundMs),
        onExpiry: 'kill' as const,
        stdoutMaxBytes: Math.min(requestedOutput, maximumOutputBytes),
        signal: request.signal,
        sandboxPolicy: request.sandboxPolicy,
      });
      resolved.set(spec, owner);
      return spec;
    }

    async execute(spec: ShellExecSpec): Promise<ShellExecution> {
      const owner = current.getStore();
      if (!owner || resolved.get(spec) !== owner) throw Error(unavailable);
      resolved.delete(spec);
      const stop = new AbortController();
      const deadline = new AbortController();
      const timedOut = Error('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_TIMEOUT');
      const signal = AbortSignal.any([
        owner.signal,
        stop.signal,
        deadline.signal,
        ...(spec.signal ? [spec.signal] : []),
      ]);
      signal.throwIfAborted();
      const mode = spec.sandboxPolicy!.mode;
      if (mode === 'workspace-write' && !writes) throw Error(unavailable);
      const operationId = mode === 'workspace-write' ? randomUUID() : undefined;
      const timer = setTimeout(() => deadline.abort(timedOut), spec.timeoutMs);
      const stdout = outputTail(spec.stdoutMaxBytes);
      const stderr = outputTail(maximumOutputBytes);
      const sandbox = { mode, denied: false };
      let exitCode: ShellExecution['exitCode'] = null;
      let exitSignal: ShellExecution['signal'] = null;
      let status: ShellExecution['status'] = 'running';
      const { cwd, nativeSessionId } = owner.binding;
      const finish = operationId
        ? () => writes!.finish(nativeSessionId, operationId)
        : undefined;
      let execution;
      try {
        // workdir is bound below the authorized employee root. Shell reads
        // and directory changes still occur inside the A2 namespace.
        const command =
          spec.workdir === cwd
            ? spec.command
            : "cd -- '" +
              spec.workdir.replaceAll("'", "'\\''") +
              "' || exit $?\n" +
              spec.command;
        if (operationId)
          await writes!.register(nativeSessionId, operationId, signal);
        execution = await linux.run(
          nativeSessionId,
          {
            entry: 'shell',
            command,
            readOnly: mode === 'read-only',
          },
          signal,
          finish,
        );
      } catch (error) {
        clearTimeout(timer);
        throw Error(unavailable, { cause: error });
      }
      const result = (async (): Promise<ShellRunResult> => {
        try {
          // A2 has written its startup byte before returning the execution.
          // Foreground Bash accepts no caller input, so send EOF before joining.
          execution.stdin.end();
          const [exit, out, err] = await Promise.allSettled([
            execution.done.then(async (receipt) => {
              // A positive A2 join includes namespace, stream and directory
              // cleanup. The operation still needs its receipt on caller abort.
              await finish?.();
              return receipt;
            }),
            stdout.read(execution.stdout),
            stderr.read(execution.stderr),
          ]);
          // A failure to join the actual namespace must never read as a valid
          // tool result, even when cancellation or timeout happened first.
          if (exit.status === 'rejected') throw exit.reason;
          if (!signal.aborted) {
            if (out.status === 'rejected') throw out.reason;
            if (err.status === 'rejected') throw err.reason;
          }
          ({ code: exitCode, signal: exitSignal } = exit.value);
          status =
            signal.aborted || exit.value.revoked || exitSignal
              ? 'killed'
              : 'completed';
          const output = (reader: typeof stdout) => {
            const data = reader.readFrom(0);
            return { text: data.text, truncated: data.lossy };
          };
          return {
            exitCode,
            signal: exitSignal,
            aborted: signal.aborted && signal.reason !== timedOut,
            timedOut: signal.aborted && signal.reason === timedOut,
            timeoutMs: spec.timeoutMs,
            stdout: output(stdout),
            stderr: output(stderr),
            sandbox,
          };
        } catch (error) {
          status = 'killed';
          throw Error(unavailable, { cause: error });
        } finally {
          clearTimeout(timer);
        }
      })();
      const done = result.then(
        () => {},
        () => {},
      );
      let stdoutOffset = 0;
      let stderrOffset = 0;
      return {
        get status() {
          return status;
        },
        get exitCode() {
          return exitCode;
        },
        get signal() {
          return exitSignal;
        },
        sandbox,
        observed: { stdout, stderr },
        readOutput() {
          const out = stdout.readFrom(stdoutOffset);
          const err = stderr.readFrom(stderrOffset);
          stdoutOffset = out.nextOffset;
          stderrOffset = err.nextOffset;
          return {
            delta: out.text + (err.text ? '\n[stderr]\n' + err.text : ''),
            lossy: out.lossy || err.lossy,
          };
        },
        kill() {
          if (status !== 'running' || signal.aborted) return false;
          stop.abort();
          return true;
        },
        done,
        result: () => result,
      };
    }
  };
}

type ReadCurrent = (
  agent: Agent,
  signal: AbortSignal,
) => Promise<{ binding: DEntryEmployeeSessionBinding; revoked: AbortSignal }>;

const renewAfterMs = 1_000;
const authorityLeaseMs = 2_000;

async function superviseToolAuthority(
  assertCurrent: () => Promise<void>,
  checkedAt: number,
  signal: AbortSignal,
  retiring: AbortController,
) {
  try {
    while (!signal.aborted) {
      // Count from the start of the previous read. A slow response cannot
      // extend the lease, and a hung renewal still stops the execution.
      const expiresAt = checkedAt + authorityLeaseMs;
      const expiry = setTimeout(
        () => retiring.abort(Error(unavailable)),
        Math.max(0, expiresAt - performance.now()),
      ).unref();
      try {
        await delay(
          Math.max(0, checkedAt + renewAfterMs - performance.now()),
          undefined,
          { signal, ref: false },
        );
        checkedAt = performance.now();
        if (checkedAt >= expiresAt) throw Error(unavailable);
        await assertCurrent();
        if (performance.now() >= expiresAt) throw Error(unavailable);
      } finally {
        clearTimeout(expiry);
      }
    }
  } catch (cause) {
    if (!signal.aborted) retiring.abort(Error(unavailable, { cause }));
  }
}

/** Only the sealed account plugin can admit definitions. Check object identity
 * at both native guard and dispatch, and abort a call if a layer shadows its
 * definition while an around-dispatch policy is yielding. */
function matchesSchema(schema: ToolSchema, definition: ToolDefinition) {
  return (
    schema.description === definition.description &&
    (schema.deferLoading === true) === (definition.deferLoading === true) &&
    isDeepStrictEqual(schema.parameters, definition.parameters)
  );
}

export function installAccountEmployeeToolGuard(
  ctx: Context,
  options?: {
    admitted: () => ReadonlyMap<string, ToolDefinition>;
    delegationDepthOf(agent: Agent): number;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      'definition' | 'liveDefinitions' | 'executeTool'
    >;
    readCurrent: ReadCurrent;
    current: AsyncLocalStorage<ShellAuthority>;
    lifetime: AbortSignal;
  },
) {
  function approved(agent: ToolExecution['agent'], name: string) {
    if (!options || !agent) return null;
    const definition = ctx.tools.get(name, agent);
    if (!definition) return null;
    if (options.admitted().get(name) === definition)
      return { agent, definition, ant: false };
    if (options.antCollab?.definition(agent, name) !== definition) return null;
    return { agent, definition, ant: true };
  }
  ctx.tools.guard(({ agent, name }) =>
    approved(agent, name) ? undefined : unavailable,
  );
  if (!options) return;
  // DSH publishes registered schemas before it runs execution guards. Keep
  // model-facing tools aligned with the definitions this account can execute.
  ctx.on(
    'system-prompt/assemble',
    async (_assembly, { agent, signal }, next) => {
      const prompt = await next();
      if (!agent) return { ...prompt, tools: [] };
      const delegated = options.delegationDepthOf(agent) > 0;
      const admitted = options.admitted();
      const team = await options.antCollab?.liveDefinitions(
        agent,
        signal ?? options.lifetime,
      );
      return {
        ...prompt,
        ...(options.antCollab &&
          !team?.size && {
            sections: prompt.sections.filter(
              ({ name }) => name !== 'team:policy',
            ),
            contexts: prompt.contexts.filter(
              ({ name }) => name !== 'team:identity',
            ),
          }),
        tools: prompt.tools.filter((schema) => {
          if (delegated && scheduleTools.some((name) => name === schema.name))
            return false;
          const managed = admitted.get(schema.name);
          const ant = team?.get(schema.name);
          if (!managed && !ant) return false;
          const definition = ctx.tools.get(schema.name, agent);
          if (!definition || (definition !== managed && definition !== ant))
            return false;
          // The native prompt snapshots schemas before asynchronous listeners
          // run. A removed shadow must not be published under a trusted name.
          return matchesSchema(schema, definition);
        }),
      };
    },
    { global: true, prepend: true },
  );
  if (options.antCollab) {
    const team = options.antCollab;
    // A request can be delayed or retried after assembly. DSH's logged
    // request is frozen. Refuse a stale team request before model dispatch.
    ctx.on(
      'llm/stream',
      async function* (request, next) {
        const candidates = request.tools?.filter((schema) => {
          if (!isAccountAntCollabTool(schema.name)) return false;
          const ordinary = options.admitted().get(schema.name);
          return !ordinary || !matchesSchema(schema, ordinary);
        });
        if (candidates?.length) {
          const agent = request.sessionId && ctx.agents.get(request.sessionId);
          if (!agent) throw Error(unavailable);
          const live = await team.liveDefinitions(
            agent,
            request.signal ?? options.lifetime,
          );
          for (const schema of candidates) {
            const definition = live?.get(schema.name);
            if (
              !definition ||
              ctx.tools.get(schema.name, agent) !== definition ||
              !matchesSchema(schema, definition)
            )
              throw Error(unavailable);
          }
        }
        yield* next();
      },
      { prepend: true },
    );
  }
  ctx.on('tools/execute', async (exec, next) => {
    const access = approved(exec.agent, exec.name);
    if (!access) throw Error(unavailable);
    const previous = exec.signal;
    const retiring = new AbortController();
    const signal = AbortSignal.any([
      previous,
      retiring.signal,
      options.lifetime,
    ]);
    const unwatch = ctx.on('tools/change', () => {
      if (approved(exec.agent, exec.name)?.definition !== access.definition)
        retiring.abort(Error(unavailable));
    });
    try {
      const shell = exec.name === 'bash';
      const observed = shell || access.ant;
      const read = observed
        ? AbortSignal.any([signal, AbortSignal.timeout(authorityLeaseMs)])
        : signal;
      const checkedAt = performance.now();
      const { binding, revoked } = await options.readCurrent(
        access.agent,
        read,
      );
      read.throwIfAborted();
      const active = AbortSignal.any([signal, revoked]);
      active.throwIfAborted();
      if (approved(exec.agent, exec.name)?.definition !== access.definition)
        throw Error(unavailable);
      const assertCurrent = async (readSignal: AbortSignal) => {
        const fresh = await options.readCurrent(access.agent, readSignal);
        readSignal.throwIfAborted();
        fresh.revoked.throwIfAborted();
        if (!isDeepStrictEqual(fresh.binding, binding))
          throw Error(unavailable);
        if (access.ant) {
          const live = await options.antCollab!.liveDefinitions(
            access.agent,
            readSignal,
          );
          if (live?.get(exec.name) !== access.definition)
            throw Error(unavailable);
        }
      };
      const joined = new AbortController();
      let supervision: Promise<void> | undefined;
      if (observed) {
        if (performance.now() >= checkedAt + authorityLeaseMs)
          throw Error(unavailable);
        const watching = AbortSignal.any([active, joined.signal]);
        supervision = superviseToolAuthority(
          () => assertCurrent(watching),
          checkedAt,
          watching,
          retiring,
        );
      }
      exec.signal = active;
      let result;
      try {
        result = access.ant
          ? await options.antCollab!.executeTool(
              access.agent,
              exec.name,
              active,
              async (admitted) => {
                exec.signal = admitted;
                return next();
              },
            )
          : shell
            ? await options.current.run({ binding, signal: active }, next)
            : await next();
      } finally {
        joined.abort();
        await supervision;
      }
      active.throwIfAborted();
      await assertCurrent(
        observed
          ? AbortSignal.any([active, AbortSignal.timeout(authorityLeaseMs)])
          : active,
      );
      return result;
    } finally {
      exec.signal = previous;
      retiring.abort();
      unwatch();
    }
  });
}

export async function installAccountEmployeeTools(
  ctx: Context,
  input: {
    modules: AccountEmployeeToolModules;
    plugins: PresetDefinition['plugins'];
    linux: Pick<AccountGuest, 'run'>;
    writes: AccountEmployeeWriteObservation;
    readCurrent: ReadCurrent;
    lifetime: AbortSignal;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      'definition' | 'liveDefinitions' | 'executeTool'
    >;
  },
) {
  const current = new AsyncLocalStorage<ShellAuthority>();
  const admitted = new Map<string, ToolDefinition>();
  installAccountEmployeeToolGuard(ctx, {
    admitted: () => admitted,
    delegationDepthOf: input.modules.delegationDepthOf,
    ...(input.antCollab && { antCollab: input.antCollab }),
    readCurrent: input.readCurrent,
    current,
    lifetime: input.lifetime,
  });
  await ctx.plugin(
    createAccountShellExecutor(
      input.modules.shell,
      current,
      input.linux,
      input.writes,
    ),
  );
  async function mount(
    scope: Context,
    pkg: NativeToolPackage,
    names: readonly string[],
  ) {
    const plugin = input.modules.tools.get(pkg);
    const source = input.plugins.find(({ name }) => name === pkg);
    if (!plugin || !source || names.some((name) => ctx.tools.get(name)))
      throw Error(unavailable);
    await scope.plugin(
      plugin,
      pkg === '@deepseek-ai/dsh-tool-bash'
        ? {
            ...source.config,
            enableRunInBackground: false,
            promoteOnTimeout: false,
          }
        : source.config,
    );
    for (const name of names) {
      const actual = ctx.tools.get(name);
      if (!actual) throw Error(unavailable);
      admitted.set(name, actual);
    }
    scope.effect(() => () => {
      for (const name of names) admitted.delete(name);
    });
  }
  for (const [pkg, names] of nativeTools) {
    if (pkg === '@deepseek-ai/dsh-tool-schedule') {
      // Its native service follows account-ready publication. Keep rc.2's
      // dynamic service subscription so the dependency cannot deadlock startup.
      ctx.inject(['schedule'], (scope) => mount(scope, pkg, names));
    } else await mount(ctx, pkg, names);
  }
  return function admitMemoryTools(tools: readonly ToolDefinition[]) {
    const names = [
      'mcp__allrice__memory_read',
      'mcp__allrice__memory_remember',
    ];
    if (
      tools.length !== names.length ||
      names.some((name, index) => {
        const definition = tools[index];
        return (
          definition?.name !== name ||
          ctx.tools.get(name) !== definition ||
          admitted.has(name)
        );
      })
    )
      throw Error(unavailable);
    for (const tool of tools) admitted.set(tool.name, tool);
  };
}
