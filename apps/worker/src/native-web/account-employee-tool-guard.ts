import { DEntryDelegationToolName } from './account-delegation-wire.js';
import {
  isAccountAntCollabTool,
  type createAccountAntCollab,
} from './account-ant-collab.js';
import type { createAccountBrandMedia } from './account-brand-media.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type {
  ShellExecution,
  ShellExecRequest,
  ShellExecSpec,
  ShellRunResult,
} from '@deepseek-ai/dsh-shell';
import type {
  ContentBlock,
  ContextFormed,
  GenerateOptions,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-subagent';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools';
import {
  accountEmployeeDispatchTools,
  accountEmployeeToolUnavailable as unavailable,
  installAccountEmployeeDispatchProof,
} from './account-capabilities/native-proof.js';
import {
  createAccountEmployeeToolRegistry,
  isSubagentTool,
  requiresRootAgent,
  type AccountEmployeeToolModules,
  type CordisPlugin,
  type ShellExecutorClass,
  type VocationalRegistration,
} from './account-capabilities/registry.js';

export { accountEmployeeDispatchTools };
export {
  accountEmployeePresetTools,
  loadAccountEmployeeToolModules,
  type AccountEmployeeToolModules,
} from './account-capabilities/registry.js';

// The rc.2 loop publishes this source in the journal. Its entrypoint does
// not include the declaration for the runtime-context contribution.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed;
  }
}

type AccountGuest = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>;
export const accountEmployeeToolPromptProof =
  'account-employee-tool-prompt-v11';
export const accountWebSearchProof = 'account-managed-web-search-v1';

/** An ordinary activation carries its original grant only for the lifetime
 * of the exact live native child. Team mounts have their own authority. */
export function createAccountSubagentAuthority(
  ctx: Context,
  readGrant: (
    id: string,
    signal: AbortSignal,
    forExecution?: true,
  ) => Promise<string | null>,
) {
  const parentCall = new AsyncLocalStorage<{ id: string; epoch: string }>();
  const children = new Map<string, { runId: string; epoch: string }>();
  const spawningEpoch = (id: string) => {
    const call = parentCall.getStore();
    return call?.id === id ? call.epoch : undefined;
  };
  ctx.on(
    'subagent/start',
    ({ id, runId, local }) => {
      if (!local) return;
      const child = ctx.agents.get(id);
      const parentId = child?.session.header.parentSession;
      const parent = parentId && ctx.agents.get(parentId);
      const epoch = parent && spawningEpoch(parent.id);
      if (parent && epoch && ctx.agents.isOwnedBy(id, parent))
        children.set(id, { runId, epoch });
    },
    { global: true },
  );
  ctx.on(
    'subagent/end',
    ({ id, runId, local }) => {
      if (local && children.get(id)?.runId === runId) children.delete(id);
    },
    { global: true },
  );
  ctx.effect(() => () => children.clear());
  return {
    readGrant,
    spawningEpoch,
    childEpoch(id: string) {
      return children.get(id)?.epoch;
    },
    execute<T>(agent: Agent, epoch: string, run: () => Promise<T>) {
      return parentCall.run({ id: agent.id, epoch }, run);
    },
  };
}

type SubagentAuthority = ReturnType<typeof createAccountSubagentAuthority>;
type SubagentModelOrigin = {
  tools: boolean;
  epoch?: string;
};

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

export async function superviseToolAuthority(
  assertCurrent: () => Promise<void>,
  checkedAt: number,
  signal: AbortSignal,
  retiring: AbortController,
  updateExpiry?: (expiresAt: number) => void,
) {
  try {
    while (!signal.aborted) {
      // Count from the start of the previous read. A slow response cannot
      // extend the lease, and a hung renewal still stops the execution.
      const expiresAt = checkedAt + authorityLeaseMs;
      updateExpiry?.(expiresAt);
      if (performance.now() >= expiresAt) throw Error(unavailable);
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

// rc.2 system messages retain whole rendered prompts without section names.
// Match the complete stock Team policy (with and without interrupt) only in
// model system input. The journal and user-authored messages are untouched.
const teamPolicyDigests = new Set([
  '037bf24c517d841f5f0b8d33498a88b20486e112c635f1fbb58ec02daa62c756',
  '5bd4afc3ff159a0c3ea7b39e800215b5f3f1be3d5151e19f9729aad363b78580',
]);

function withoutTeamPolicy(text: string) {
  const start = 'Agent Teams is available in this session';
  if (!text.includes(start)) return text;
  const sections = text.split('\n\n');
  for (let i = sections.length - 4; i >= 0; i--) {
    if (sections[i] !== start) continue;
    const candidate = sections.slice(i, i + 4).join('\n\n');
    if (
      teamPolicyDigests.has(
        createHash('sha256').update(candidate).digest('hex'),
      )
    )
      sections.splice(i, 4);
  }
  return sections.join('\n\n');
}

function withoutSubagentPolicy(text: string) {
  return text.replace(
    'Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.',
    '',
  );
}

function projectTeamModelRequest(
  request: GenerateOptions,
  active: readonly ToolSchema[],
  join: typeof joinContextSections,
  subagent: readonly ToolSchema[] = [],
) {
  const keep = ({ name }: ToolSchema) =>
    !isAccountAntCollabTool(name) && !isSubagentTool(name);
  const stockTeamActive = active.some(
    ({ name }) => name !== DEntryDelegationToolName,
  );
  const canSpawn = subagent.some(({ name }) => name === 'subagent');
  const projectPolicy = (text: string) => {
    const team = stockTeamActive ? text : withoutTeamPolicy(text);
    return canSpawn ? team : withoutSubagentPolicy(team);
  };
  const latestContext = stockTeamActive
    ? request.messages.findLast(
        (message) =>
          message.role === 'user' &&
          message.source?.kind === 'runtime-context' &&
          message.source.form === 'snapshot' &&
          message.source.sections.some(({ name }) => name === 'team:identity'),
      )
    : undefined;
  const removedUpdates = new Set<string>();
  const messages = request.messages.flatMap(
    (message): GenerateOptions['messages'] => {
      if (
        message.role === 'user' &&
        message.id !== undefined &&
        message.source?.kind === 'runtime-context' &&
        message.source.form === 'snapshot'
      ) {
        const source = message.source;
        if (
          message === latestContext ||
          !source.sections.some(({ name }) => name === 'team:identity')
        )
          return [message];
        const sections = source.sections.filter(
          ({ name }) => name !== 'team:identity',
        );
        return sections.length
          ? [
              {
                ...message,
                source: { ...source, sections },
                content: [{ type: 'text', text: join(sections) }],
              },
            ]
          : [];
      }
      if (message.role === 'system' && (!stockTeamActive || !canSpawn)) {
        const content = message.content.flatMap<ContentBlock>((block) => {
          if (block.type !== 'text') return [block];
          const text = projectPolicy(block.text);
          return text ? [{ ...block, text }] : [];
        });
        return content.length ? [{ ...message, content }] : [];
      }
      if (
        message.role !== 'developer' ||
        message.source.kind !== 'tool-registry'
      )
        return [message];
      const content = message.content.filter(
        (block) =>
          (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
          (!isAccountAntCollabTool(block.toolName) &&
            !isSubagentTool(block.toolName)),
      );
      if (!content.length) removedUpdates.add(message.id);
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const history = request.toolHistory;
  return {
    ...request,
    messages,
    ...(request.system && { system: projectPolicy(request.system) }),
    ...(request.tools && {
      tools: [...request.tools.filter(keep), ...active, ...subagent],
    }),
    ...(history && {
      toolHistory: {
        tools: [...history.tools.filter(keep), ...active, ...subagent],
        updates: history.updates
          .filter(({ messageId }) => !removedUpdates.has(messageId))
          .map((update) => ({
            ...update,
            additions: update.additions.filter(keep),
          })),
      },
    }),
  };
}

export function installAccountEmployeeToolGuard(
  ctx: Context,
  options?: {
    admitted: () => ReadonlyMap<string, ToolDefinition>;
    brandMedia?: ReturnType<typeof createAccountBrandMedia>;
    goalDefinition?: (agent: Agent, name: string) => ToolDefinition | undefined;
    delegationDepthOf(agent: Agent): number;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      | 'definition'
      | 'definitions'
      | 'liveDefinitions'
      | 'liveGrant'
      | 'mountGrant'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    >;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    subagents?: {
      authority: SubagentAuthority;
      definitions: ReadonlyMap<string, ToolDefinition>;
    };
    readCurrent: ReadCurrent;
    current: AsyncLocalStorage<ShellAuthority>;
    lifetime: AbortSignal;
  },
) {
  // The sealed Goal bridge mounts get_goal only for an admitted Goal round.
  // A generated Goal round has no human Team prompt receipt.
  function goalRound(agent: Agent) {
    return options?.goalDefinition?.(agent, 'get_goal') !== undefined;
  }
  function ordinarySubagentDefinition(agent: Agent, name: string) {
    const subagents = options?.subagents;
    if (!subagents || goalRound(agent)) return undefined;
    if (
      options.delegationDepthOf(agent) > 0 &&
      (name === 'subagent' || !subagents.authority.childEpoch(agent.id))
    )
      return undefined;
    return subagents.definitions.get(name);
  }
  function approved(agent: ToolExecution['agent'], name: string) {
    if (!options || !agent) return null;
    if (options.brandMedia && !options.brandMedia.permitsTool(agent, name))
      return null;
    if (requiresRootAgent(name) && options.delegationDepthOf(agent) > 0)
      return null;
    const definition = ctx.tools.get(name, agent);
    if (!definition) return null;
    if (
      options.admitted().get(name) === definition ||
      options.goalDefinition?.(agent, name) === definition ||
      (!goalRound(agent) &&
        options.delegationDepthOf(agent) === 0 &&
        options.vocational?.definition(agent, name) === definition) ||
      options.brandMedia?.definition(agent, name) === definition
    )
      return { agent, definition, ant: false, subagent: false };
    if (ordinarySubagentDefinition(agent, name) === definition)
      return { agent, definition, ant: false, subagent: true };
    if (
      goalRound(agent) ||
      options.antCollab?.definition(agent, name) !== definition
    )
      return null;
    return { agent, definition, ant: true, subagent: false };
  }
  ctx.tools.guard(({ agent, name }) => {
    if (approved(agent, name)) return;
    if (name === DEntryDelegationToolName)
      ctx.logger.warn('Account delegation refused', {
        stage: 'tool-guard',
        reason: 'NO_CURRENT_GRANT',
      });
    return unavailable;
  });
  if (!options) return;
  const assemblies = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      epoch: string;
      definitions: ReadonlyMap<string, ToolDefinition>;
    }
  >();
  const dispatches = new WeakMap<
    AbortSignal,
    {
      epoch: string;
      agent: Agent;
      tools: ToolSchema[];
      revoked: AbortSignal;
      definitions: ReadonlyMap<string, ToolDefinition>;
    }
  >();
  const subagentAssemblies = new WeakMap<
    AbortSignal,
    { agent: Agent; epoch: string }
  >();
  const subagentDispatches = new WeakMap<
    AbortSignal,
    { agent: Agent; epoch: string; tools: readonly ToolSchema[] }
  >();
  // DSH publishes registered schemas before it runs execution guards. Keep
  // model-facing tools aligned with the definitions this account can execute.
  ctx.on(
    'system-prompt/assemble',
    async (_assembly, context, next) => {
      const { agent, scope, signal } = context;
      if (
        agent &&
        !goalRound(agent) &&
        (await options.brandMedia?.observe(agent, signal))
      )
        return ctx.systemPrompt.assemble(context);
      const active = signal ?? options.lifetime;
      if (
        agent &&
        scope === agent &&
        !goalRound(agent) &&
        options.delegationDepthOf(agent) === 0
      ) {
        // A lost optional projection hides its tools. The native core and
        // other account capabilities still use their independent grants.
        await options.vocational?.refresh(agent, active).catch(() => {
          active.throwIfAborted();
          return false;
        });
      }
      const before = agent && options.antCollab?.definitions(agent);
      // A failed cold restore may recover while the native prompt already
      // holds a tool snapshot. Reassemble once after the mount is published.
      if (
        agent &&
        !goalRound(agent) &&
        (await options.antCollab?.restoreAfterReadFailure(
          agent,
          signal ?? options.lifetime,
        ))
      )
        return ctx.systemPrompt.assemble(context);
      const prompt = await next();
      if (!agent) return { ...prompt, tools: [] };
      const delegated = options.delegationDepthOf(agent) > 0;
      const admitted = options.admitted();
      const subagents = options.subagents?.authority;
      const childEpoch = subagents?.childEpoch(agent.id);
      const subagentGrant =
        subagents &&
        signal &&
        scope === agent &&
        !goalRound(agent) &&
        (!delegated || childEpoch)
          ? await subagents
              .readGrant(agent.id, signal)
              .catch((error: unknown) => {
                signal.throwIfAborted();
                ctx.logger.warn('Account subagent grant read failed', {
                  stage: 'prompt-assembly',
                  reason:
                    error instanceof DOMException &&
                    error.name === 'TimeoutError'
                      ? 'TIMEOUT'
                      : 'AUTHORITY_UNAVAILABLE',
                });
                return null;
              })
          : null;
      const subagentEpoch =
        !delegated || childEpoch === subagentGrant ? subagentGrant : null;
      if (signal) {
        if (subagentEpoch)
          subagentAssemblies.set(signal, { agent, epoch: subagentEpoch });
        else subagentAssemblies.delete(signal);
      }
      const live = goalRound(agent)
        ? undefined
        : await options.antCollab?.liveGrant(agent, signal ?? options.lifetime);
      const grant = before === live?.definitions ? live : undefined;
      const team = grant?.definitions;
      const known = new Set(prompt.tools.map(({ name }) => name));
      const additions =
        scope === agent && !goalRound(agent) && !delegated
          ? (options.vocational?.definitions(agent) ?? [])
              .filter(({ name }) => !known.has(name))
              .map(({ name, description, parameters }) => ({
                name,
                description,
                parameters: structuredClone(parameters),
              }))
          : [];
      if (signal) {
        if (grant) assemblies.set(signal, { agent, ...grant });
        else assemblies.delete(signal);
      }
      return {
        ...prompt,
        ...((options.antCollab || subagents) && {
          sections: prompt.sections.filter(
            ({ name }) =>
              (!options.antCollab || team?.size || name !== 'team:policy') &&
              (subagentEpoch || name !== 'tool:subagent'),
          ),
          contexts: prompt.contexts.filter(
            ({ name }) =>
              (!options.antCollab || team?.size || name !== 'team:identity') &&
              ((subagentEpoch && !delegated) || name !== 'tool:subagent:depth'),
          ),
        }),
        tools: [...prompt.tools, ...additions].filter((schema) => {
          if (delegated && requiresRootAgent(schema.name)) return false;
          const managed = admitted.get(schema.name);
          const vocational =
            scope === agent && !goalRound(agent) && !delegated
              ? options.vocational?.definition(agent, schema.name)
              : undefined;
          const ant = team?.get(schema.name);
          const subagent = subagentEpoch
            ? ordinarySubagentDefinition(agent, schema.name)
            : undefined;
          const brand = options.brandMedia?.definition(agent, schema.name);
          const goal =
            scope === agent
              ? options.goalDefinition?.(agent, schema.name)
              : undefined;
          if (!managed && !ant && !goal && !vocational && !brand && !subagent)
            return false;
          const definition = ctx.tools.get(schema.name, agent);
          if (
            !definition ||
            (definition !== managed &&
              definition !== ant &&
              definition !== subagent &&
              definition !== goal &&
              definition !== vocational &&
              definition !== brand)
          )
            return false;
          // The native prompt snapshots schemas before asynchronous listeners
          // run. A removed shadow must not be published under a trusted name.
          return matchesSchema(schema, definition);
        }),
      };
    },
    { global: true, prepend: true },
  );
  installAccountEmployeeDispatchProof(ctx);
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
          const subagent = options.subagents?.definitions.get(schema.name);
          const agent =
            request.signal && subagentAssemblies.get(request.signal)?.agent;
          return (
            (!ordinary || !matchesSchema(schema, ordinary)) &&
            (!subagent ||
              !agent ||
              ctx.tools.get(schema.name, agent) !== subagent ||
              !matchesSchema(schema, subagent))
          );
        });
        // Native maintenance deliberately replays the last request header.
        // The managed adapter removes Team from that immutable input.
        if (
          !candidates?.length ||
          (request.purpose && options.joinContextSections)
        ) {
          yield* next();
          return;
        }
        if (!request.signal || request.purpose) throw Error(unavailable);
        const proof = assemblies.get(request.signal);
        if (
          !proof ||
          proof.agent.id !== request.sessionId ||
          dispatches.has(request.signal)
        )
          throw Error(unavailable);
        const grant = await team.liveGrant(proof.agent, request.signal);
        if (
          grant?.epoch !== proof.epoch ||
          grant.definitions !== proof.definitions
        )
          throw Error(unavailable);
        for (const schema of candidates) {
          const definition = grant.definitions.get(schema.name);
          if (
            !definition ||
            ctx.tools.get(schema.name, proof.agent) !== definition ||
            !matchesSchema(schema, definition)
          )
            throw Error(unavailable);
        }
        dispatches.set(request.signal, {
          epoch: proof.epoch,
          agent: proof.agent,
          tools: candidates,
          revoked: grant.signal,
          definitions: proof.definitions,
        });
        try {
          yield* next();
        } finally {
          dispatches.delete(request.signal);
        }
      },
      { prepend: true },
    );
  }
  ctx.on('tools/execute', async (exec, next) => {
    const access = approved(exec.agent, exec.name);
    if (!access) throw Error(unavailable);
    const previous = exec.signal;
    const subagent = access.subagent && subagentDispatches.get(previous);
    if (
      access.subagent &&
      (!subagent ||
        subagent.agent !== access.agent ||
        !subagent.tools.some(
          (schema) =>
            schema.name === exec.name &&
            matchesSchema(schema, access.definition),
        ))
    )
      throw Error(unavailable);
    if (access.ant) {
      // The rc.2 loop hands this step's signal to its queued tool calls.
      // A later explicit opt-in must not authorize a prior model's tools.
      const assembled = assemblies.get(previous);
      if (
        assembled?.agent !== access.agent ||
        assembled.definitions.get(exec.name) !== access.definition
      )
        throw Error(unavailable);
    }
    const authority = options.subagents?.authority;
    const childEpoch = authority?.childEpoch(access.agent.id);
    const epoch = childEpoch ?? (subagent ? subagent.epoch : undefined);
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
      const vocational =
        options.vocational?.definition(access.agent, exec.name) ===
        access.definition;
      if (vocational)
        options.brandMedia?.assertVocationalAllowed(access.agent, previous);
      const observed =
        shell ||
        access.ant ||
        exec.name === 'web_search' ||
        vocational ||
        epoch !== undefined;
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
        if (
          epoch &&
          ((childEpoch &&
            authority?.childEpoch(access.agent.id) !== childEpoch) ||
            (await authority?.readGrant(access.agent.id, readSignal, true)) !==
              epoch)
        )
          throw Error(unavailable);
        if (access.ant) {
          const live = await options.antCollab!.liveDefinitions(
            access.agent,
            readSignal,
          );
          if (live?.get(exec.name) !== access.definition)
            throw Error(unavailable);
        }
        if (vocational) {
          options.brandMedia?.assertVocationalAllowed(access.agent, previous);
          await options.vocational!.refresh(access.agent, readSignal);
          if (approved(exec.agent, exec.name)?.definition !== access.definition)
            throw Error(unavailable);
        }
      };
      if (vocational || epoch) await assertCurrent(read);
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
        result = options.brandMedia?.requiresGrant(exec.name, exec.arguments)
          ? await options.brandMedia.execute(
              access.agent,
              previous,
              active,
              next,
            )
          : access.ant
            ? await options.antCollab!.executeTool(
                access.agent,
                exec.name,
                active,
                async (admitted) => {
                  exec.signal = admitted;
                  return next();
                },
              )
            : subagent
              ? await options.subagents!.authority.execute(
                  access.agent,
                  subagent.epoch,
                  next,
                )
              : shell
                ? await options.current.run({ binding, signal: active }, next)
                : await next();
      } finally {
        joined.abort();
        await supervision;
      }
      // A delegation receipt describes a write already authorized and
      // committed by A4. A later revoke cannot turn that receipt into a denial.
      const args = exec.arguments;
      if (
        access.ant &&
        exec.name === DEntryDelegationToolName &&
        args &&
        typeof args === 'object' &&
        'operation' in args &&
        args.operation === 'delegate'
      )
        return result;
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

  return async function prepareTeamModelRequest(
    request: GenerateOptions,
    isTeamCompaction?: (
      sessionId: string,
      signal: AbortSignal,
    ) => Promise<boolean>,
    nativeSubagent?: SubagentModelOrigin,
  ) {
    if (
      !options.joinContextSections ||
      (!options.antCollab && !options.subagents)
    )
      return;
    const active =
      !request.purpose && request.signal && dispatches.get(request.signal);
    const agent =
      request.purpose === 'compaction' && request.sessionId
        ? ctx.agents.get(request.sessionId)
        : undefined;
    const grant = agent && options.antCollab?.mountGrant(agent);
    const proof =
      active ||
      (agent &&
        grant &&
        (await isTeamCompaction?.(
          agent.id,
          request.signal ?? options.lifetime,
        )) && {
          agent,
          epoch: grant.epoch,
          definitions: grant.definitions,
          revoked: grant.signal,
        });
    if (proof && proof.agent.id !== request.sessionId) throw Error(unavailable);
    const subagentAssembly =
      request.signal && subagentAssemblies.get(request.signal);
    const subagents = options.subagents?.authority;
    const requiredSubagentEpoch = nativeSubagent?.epoch;
    let subagentEpoch =
      requiredSubagentEpoch ??
      (nativeSubagent?.tools ? subagentAssembly?.epoch : undefined);
    const assertSubagent = async (epoch: string, signal: AbortSignal) => {
      if (
        !request.sessionId ||
        !subagents ||
        (await subagents.readGrant(request.sessionId, signal)) !== epoch
      )
        throw Error('D_ENTRY_ACCOUNT_SUBAGENT_GRANT_REVOKED');
    };
    if (subagentEpoch) {
      const signal = request.signal ?? options.lifetime;
      try {
        await assertSubagent(subagentEpoch, signal);
      } catch (error) {
        signal.throwIfAborted();
        options.lifetime.throwIfAborted();
        const agent = subagentAssembly?.agent;
        if (
          requiredSubagentEpoch ||
          !agent ||
          agent.id !== request.sessionId ||
          options.delegationDepthOf(agent) !== 0 ||
          !(error instanceof DOMException && error.name === 'TimeoutError')
        )
          throw error;
        // A root reply can continue with the optional subagent tools omitted.
        // Their schemas, policy and epoch are projected out before the reference.
        subagentEpoch = undefined;
        ctx.logger.warn('Account subagent grant read failed', {
          stage: 'model-preparation',
          reason: 'TIMEOUT',
        });
      }
    }
    const subagentSchemas =
      nativeSubagent?.tools &&
      !request.purpose &&
      subagentAssembly &&
      subagentAssembly.agent.id === request.sessionId &&
      subagentEpoch === subagentAssembly.epoch
        ? accountEmployeeDispatchTools(request).filter((schema) => {
            const definition = ordinarySubagentDefinition(
              subagentAssembly.agent,
              schema.name,
            );
            return (
              definition &&
              ctx.tools.get(schema.name, subagentAssembly.agent) ===
                definition &&
              matchesSchema(schema, definition)
            );
          })
        : [];
    if (request.signal) {
      if (subagentAssembly && subagentEpoch && subagentSchemas.length)
        subagentDispatches.set(request.signal, {
          ...subagentAssembly,
          tools: subagentSchemas,
        });
      else subagentDispatches.delete(request.signal);
    }
    const projected = projectTeamModelRequest(
      request,
      active ? active.tools : [],
      options.joinContextSections,
      subagentSchemas,
    );
    return {
      request: projected,
      ...(subagentEpoch && { subagentGrantEpoch: subagentEpoch }),
      ...(proof && {
        grantEpoch: proof.epoch,
        revoked: proof.revoked,
      }),
      ...((proof || subagentEpoch) && {
        async assertCurrent(signal: AbortSignal) {
          if (subagentEpoch) await assertSubagent(subagentEpoch, signal);
          if (!proof) return;
          const current = await options.antCollab!.liveGrant(
            proof.agent,
            signal,
          );
          if (
            current?.epoch !== proof.epoch ||
            current.definitions !== proof.definitions
          )
            throw Error(unavailable);
        },
      }),
    };
  };
}

export async function installAccountEmployeeTools(
  ctx: Context,
  input: {
    modules: AccountEmployeeToolModules;
    webSearchEnabled?: boolean;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    subagents?: SubagentAuthority;
    plugins: PresetDefinition['plugins'];
    linux: Pick<AccountGuest, 'run'>;
    writes: AccountEmployeeWriteObservation;
    readCurrent: ReadCurrent;
    lifetime: AbortSignal;
    goalDefinition?: (agent: Agent, name: string) => ToolDefinition | undefined;
    brandMedia?: ReturnType<typeof createAccountBrandMedia>;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      | 'definition'
      | 'definitions'
      | 'liveDefinitions'
      | 'liveGrant'
      | 'mountGrant'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    >;
  },
) {
  const current = new AsyncLocalStorage<ShellAuthority>();
  const registry = createAccountEmployeeToolRegistry(ctx);
  const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
    admitted: () => registry.admitted,
    brandMedia: input.brandMedia,
    joinContextSections: input.joinContextSections,
    goalDefinition: input.goalDefinition,
    vocational: input.vocational,
    ...(input.subagents && {
      subagents: {
        authority: input.subagents,
        definitions: registry.subagentDefinitions,
      },
    }),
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
  await registry.mountTools({
    modules: input.modules,
    plugins: input.plugins,
    webSearchEnabled: input.webSearchEnabled,
    subagents: input.subagents !== undefined,
  });
  return {
    admitMemoryTools: registry.admitMemoryTools,
    prepareTeamModelRequest,
    hasManagedWebSearch: registry.hasManagedWebSearch,
  };
}
