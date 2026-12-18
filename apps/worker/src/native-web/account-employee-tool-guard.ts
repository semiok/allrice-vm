import { installAccountToolFailureBudget } from './account-tool-failure-budget.js';
import {
  DEntryDelegationToolName,
  isTeamReturnVocationalToolName,
} from './account-delegation-wire.js';
import {
  isAccountAntCollabTool,
  type createAccountAntCollab,
} from './account-ant-collab.js';
import {
  canTransferProtectedReply,
  type createAccountBrandMedia,
} from './account-brand-media.js';
import type { AccountBrandMediaGrantReceipt } from './account-capabilities/brand-media-wire.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type {
  DEntryAdmittedTeamIntent,
  BuiltInDelegationEvidence,
  DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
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
  AssistantMessage,
  ContentBlock,
  ContextFormed,
  GenerateOptions,
  HarnessError,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type {
  ToolDefinition,
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionResult,
  ToolExecutionSuccess,
} from '@deepseek-ai/dsh-tools';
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
  type PreparedVocationalTools,
  type ShellExecutorClass,
  type VocationalRegistration,
} from './account-capabilities/registry.js';
import {
  AccountToolLeaseUnconfirmedError,
  type ReadAccountToolLease,
} from './account-capabilities/team-lease.js';
import type { AccountScheduleWrite } from './account-host/wire.js';
import {
  installSkillLoadGuard,
  type ExecuteSkillLoad,
} from './account-capabilities/skill-load.js';
import type { AppendSkillHistory } from './account-capabilities/skill-history.js';
import {
  accountDisclosurePolicy,
  brandMediaCompactionPolicy,
  brandMediaHistoryGrants,
  projectedBrandRequests,
  readAccountToolDisclosure,
  redactAccountToolDenials,
  repeatedAccountTool,
  requiresHumanAccountInput,
  type AccountToolDisclosure,
  type DisclosureKind,
} from './account-capabilities/tool-disclosure.js';
import {
  accountSubagentGrantRevoked,
  accountTeamHistoryReferenceLimit,
  type AccountTeamHistoryExclusion,
} from './account-capabilities/team-lease-wire.js';
import {
  accountHistoryCovers,
  accountTeamToolHistory,
  combineAccountHistory,
  observeAccountTeamHistory,
  type ReadRelayModelDisclosure,
  accountHistoryCheckpoint,
  type ActiveAccountTeamReturn,
  type AccountHistoryClaims,
  type AccountHistorySource,
  type AccountTeamHistory,
  type AppendAccountHistory,
  type ReadTeamReturnNotices,
} from './account-capabilities/team-history.js';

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
export type AccountToolTurn = 'human' | 'schedule' | 'mixed' | 'goal' | 'other';

function isAutomatedToolTurn(turn: AccountToolTurn | undefined) {
  return turn === 'schedule' || turn === 'goal';
}

function withoutHumanAccountTools(
  request: GenerateOptions,
  filterDerivedHistory: boolean,
  disclosure?: AccountToolDisclosure,
  allowsVocational: (name: string) => boolean = () => false,
  returnReplies?: ReadonlySet<string>,
): GenerateOptions {
  const keep = ({ name }: { name: string }) =>
    !requiresHumanAccountInput(name) || allowsVocational(name);
  const emptyUpdates = new Set<string>();
  const removedCalls = new Set<string>();
  let afterRestrictedCall = false;
  const messages = request.messages.flatMap(
    (message): GenerateOptions['messages'] => {
      if (
        message.role === 'user' &&
        (message.source?.kind === 'user' ||
          (message.id && disclosure?.boundaries.has(message.id)))
      )
        afterRestrictedCall = false;
      if (message.id && disclosure?.hidden.has(message.id)) return [];
      if (message.role === 'assistant') {
        const projected =
          message.id && disclosure?.projectedReplies.has(message.id);
        const derived = !projected && afterRestrictedCall;
        removedCalls.clear();
        const content = message.content.filter((block) => {
          if (
            block.type !== 'tool-call' ||
            (!derived &&
              (!requiresHumanAccountInput(block.name) ||
                (returnReplies?.has(message.id) &&
                  allowsVocational(block.name))))
          )
            return true;
          removedCalls.add(block.id);
          return false;
        });
        afterRestrictedCall =
          filterDerivedHistory &&
          !projected &&
          (derived || removedCalls.size > 0);
        if (derived) return [];
        if (!removedCalls.size) return [message];
        const { provider, model } = message.source;
        const calls = content.filter(({ type }) => type === 'tool-call');
        return calls.length
          ? [
              {
                ...message,
                content: calls,
                source: { kind: 'model' as const, provider, model },
              },
            ]
          : [];
      }
      if (message.role === 'tool' && removedCalls.has(message.toolCallId))
        return [];
      if (!keep({ name: repeatedAccountTool(message) ?? '' })) return [];
      if (
        message.role !== 'developer' ||
        message.source?.kind !== 'tool-registry'
      )
        return [message];
      const content = message.content.filter(
        (block) =>
          (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
          keep({ name: block.toolName }),
      );
      if (content.length === message.content.length) return [message];
      if (!content.length) emptyUpdates.add(message.id);
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const history = request.toolHistory;
  return {
    ...request,
    messages,
    ...(request.tools && { tools: request.tools.filter(keep) }),
    ...(history && {
      toolHistory: {
        tools: history.tools.filter(keep),
        updates: history.updates
          .filter(({ messageId }) => !emptyUpdates.has(messageId))
          .map((update) => ({
            ...update,
            additions: update.additions.filter(keep),
          })),
      },
    }),
  };
}

export const accountEmployeeToolPromptProof =
  'account-employee-tool-prompt-v23';
export const accountWebSearchProof = 'account-managed-web-search-v1';
export const accountScienceProxyProof = 'account-managed-science-proxy-v1';

/** An ordinary activation carries its original grant only for the lifetime
 * of the exact live native child. Team mounts have their own authority. */
export function createAccountSubagentAuthority(
  ctx: Context,
  readGrant: (
    id: string,
    signal: AbortSignal,
    forExecution?: true,
    returnProjection?: true,
  ) => Promise<string | null>,
) {
  const parentCall = new AsyncLocalStorage<{
    agent: Agent;
    epoch: string;
    tool: string;
  }>();
  const children = new Map<
    string,
    {
      runId: string;
      epoch: string;
      child: Agent;
      parent: Agent;
      outputStart: number;
    }
  >();
  const spawningEpoch = (id: string) => {
    const call = parentCall.getStore();
    return call?.agent.id === id ? call.epoch : undefined;
  };
  ctx.on(
    'subagent/start',
    ({ id, runId, local }) => {
      if (!local) return;
      const child = ctx.agents.get(id);
      const parentId = child?.session.header.parentSession;
      const parent = parentId && ctx.agents.get(parentId);
      const epoch = parent && spawningEpoch(parent.id);
      if (child && parent && epoch && ctx.agents.isOwnedBy(id, parent))
        children.set(id, {
          runId,
          epoch,
          child,
          parent,
          outputStart: child.session.seq,
        });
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
    initialPrompt(recipient: Agent) {
      const call = parentCall.getStore();
      // rc.2 acquires ownership before delivering the prompt and announces
      // the activation afterward. The authorized native call spans that gap.
      if (
        call?.tool === 'subagent' &&
        recipient.session.header.parentSession === call.agent.id &&
        ctx.agents.isOwnedBy(recipient.id, call.agent)
      )
        return { sender: call.agent, claims: { subagentEpoch: call.epoch } };
    },
    relay(recipient: Agent, senderId: SessionId, settlement: boolean) {
      const source = children.get(senderId);
      if (
        source?.parent === recipient &&
        (settlement || ctx.agents.get(senderId) === source.child)
      )
        return {
          sender: source.child,
          claims: { subagentEpoch: source.epoch },
          ...(settlement && { outputStart: source.outputStart }),
        };
      const target = children.get(recipient.id);
      if (
        !settlement &&
        target?.child === recipient &&
        target.parent.id === senderId &&
        ctx.agents.get(senderId) === target.parent
      )
        return {
          sender: target.parent,
          claims: { subagentEpoch: target.epoch },
        };
      const call = parentCall.getStore();
      if (
        !settlement &&
        !target &&
        call?.tool === 'send_message' &&
        call.agent.id === senderId &&
        recipient.session.header.parentSession === senderId &&
        ctx.agents.isOwnedBy(recipient.id, call.agent)
      )
        return { sender: call.agent, claims: { subagentEpoch: call.epoch } };
    },
    execute<T>(
      agent: Agent,
      epoch: string,
      tool: string,
      run: () => Promise<T>,
    ) {
      return parentCall.run({ agent, epoch, tool }, run);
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
  registerSchedule?(
    nativeSessionId: string,
    operationId: string,
    schedule: AccountScheduleWrite,
    signal: AbortSignal,
  ): Promise<number>;
  discard?(nativeSessionId: string, operationId: string): Promise<void>;
  finish(nativeSessionId: string, operationId: string): Promise<void>;
}>;

const scheduleMutations = [
  'schedule_create',
  'schedule_update',
  'schedule_delete',
] as const;
type ScheduleMutation = (typeof scheduleMutations)[number];

function isScheduleMutation(name: string): name is ScheduleMutation {
  return scheduleMutations.some((mutation) => mutation === name);
}

const nativeScheduleRejections = new Set([
  'invalid_prompt',
  'invalid_selector',
  'invalid_rule',
  'invalid_time_zone',
  'not_future',
  'time_out_of_range',
  'frequency_too_high',
  'subagent_session',
]);

function committedScheduleId(
  value: unknown,
  name: ScheduleMutation,
  expected: string | undefined,
) {
  if (
    value &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length &&
    (name === 'schedule_create' || value.id === expected)
  )
    return value.id;
}

/** The stock scheduler calls the supplied signal at its persistence boundary,
 * after any FIFO and storage waits. This per-call signal reaches it from
 * inside the registered tool body, after the registry fuses cancellation. */
export async function runAccountScheduleMutation(input: {
  name: ScheduleMutation;
  nativeSessionId: string;
  schedule: AccountScheduleWrite;
  expectedScheduleId?: string | undefined;
  writes: Required<
    Pick<
      AccountEmployeeWriteObservation,
      'registerSchedule' | 'discard' | 'finish'
    >
  >;
  signal: AbortSignal;
  assertOccurrence(): void;
  execute(signal: AbortSignal): Promise<unknown>;
}) {
  const { nativeSessionId, schedule, writes, signal } = input;
  const operationId = randomUUID();
  const discard = () =>
    writes.discard(nativeSessionId, operationId).catch(() => {
      console.warn(
        '[d-entry-a2] unstarted schedule receipt delivery unconfirmed',
      );
    });
  input.assertOccurrence();
  signal.throwIfAborted();
  let reachedWrite = false;
  let value: unknown;
  try {
    const deadline = await writes.registerSchedule(
      nativeSessionId,
      operationId,
      schedule,
      signal,
    );
    signal.throwIfAborted();
    const guarded = AbortSignal.any([signal]);
    const assertStart = () => {
      signal.throwIfAborted();
      input.assertOccurrence();
      if (!Number.isFinite(deadline) || performance.now() >= deadline)
        throw Error(unavailable);
    };
    assertStart();
    Object.defineProperty(guarded, 'throwIfAborted', {
      value() {
        assertStart();
        reachedWrite = true;
      },
    });
    value = await input.execute(guarded);
  } catch (error) {
    if (!reachedWrite) await discard();
    throw error;
  }
  if (committedScheduleId(value, input.name, input.expectedScheduleId)) {
    // The native result carries the schedule ID into the durable journal.
    // A lost settlement ACK is retried without changing that tool result.
    await writes.finish(nativeSessionId, operationId).catch(() => {
      console.warn('[d-entry-a2] schedule write receipt delivery unconfirmed');
    });
  } else if (!reachedWrite) {
    await discard();
  } else if (
    value &&
    typeof value === 'object' &&
    'code' in value &&
    typeof value.code === 'string' &&
    nativeScheduleRejections.has(value.code)
  ) {
    await writes.finish(nativeSessionId, operationId);
  }
  return value;
}

export function createAccountScheduleMutationQueue() {
  let tail = Promise.resolve();
  return (input: Parameters<typeof runAccountScheduleMutation>[0]) => {
    // DSH serializes the durable schedule writes. Join the previous account
    // mutation before opening another A2 window that would wait on that FIFO.
    const mutation = tail.then(() => runAccountScheduleMutation(input));
    tail = mutation.then(
      () => {},
      () => {},
    );
    return mutation;
  };
}

function installAccountScheduleToolAuthority(
  ctx: Context,
  admitted: () => ReadonlyMap<string, ToolDefinition>,
  writes: Required<
    Pick<
      AccountEmployeeWriteObservation,
      'registerSchedule' | 'discard' | 'finish'
    >
  >,
  readToolTurn: ((sessionId: string) => AccountToolTurn) | undefined,
) {
  const enqueueScheduleMutation = createAccountScheduleMutationQueue();
  const definitions = new WeakMap<Agent, Map<string, ToolDefinition>>();
  const turns = new WeakMap<
    Agent['session'],
    {
      turn: number;
      start: number;
      source?: AccountScheduleWrite['source'];
      mixed: boolean;
      assistantStep?: number;
      calls: Map<string, number | null>;
    }
  >();
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.type === 'turn/start') {
        turns.set(session, {
          turn: event.data.turn,
          start: event.seq,
          mixed: false,
          calls: new Map(),
        });
        return;
      }
      const turn = turns.get(session);
      if (!turn) return;
      if (event.type === 'turn/end') {
        turns.delete(session);
      } else if (event.type === 'user/message') {
        const { id: messageId, source } = event.data;
        const input = { messageId, cursor: event.seq };
        let proof: AccountScheduleWrite['source'] | undefined;
        if (
          source.kind === 'user' &&
          'rpcId' in source &&
          typeof source.rpcId === 'string' &&
          source.principal?.kind === 'allrice-d-entry' &&
          'scopeId' in source.principal &&
          typeof source.principal.scopeId === 'string'
        ) {
          proof = {
            ...input,
            kind: 'human',
            requestId: source.rpcId,
            scopeId: source.principal.scopeId,
          };
        } else if (String(source.kind) === 'schedule') {
          proof = { ...input, kind: 'schedule' };
        } else if (source.kind === 'goal') {
          proof = {
            ...input,
            kind: 'goal',
            goalId: source.goalId,
            revision: source.revision,
            round: source.round,
            turn: turn.turn,
            turnStart: turn.start,
          };
        } else if (
          ['user', 'agent-message', 'subagent-settled'].includes(source.kind)
        ) {
          turn.mixed = true;
        }
        if (proof) {
          if (!turn.source) turn.source = proof;
          else if (turn.source.kind !== 'schedule' || proof.kind !== 'schedule')
            turn.mixed = true;
        }
      } else if (
        event.type === 'assistant/message' &&
        event.data.turn === turn.turn
      ) {
        turn.assistantStep = event.data.interrupted
          ? undefined
          : event.data.step;
        turn.calls.clear();
      } else if (
        event.type === 'tool/call' &&
        event.data.turn === turn.turn &&
        event.data.step === turn.assistantStep &&
        isScheduleMutation(event.data.name)
      ) {
        const { callId } = event.data;
        turn.calls.set(callId, turn.calls.has(callId) ? null : event.seq);
      }
    },
    { global: true },
  );
  ctx.on(
    'agent/created',
    async ({ agent }) => {
      if (agent.session.header.parentSession !== undefined) return undefined;
      const scoped = new Map<string, ToolDefinition>();
      definitions.set(agent, scoped);
      for (const name of scheduleMutations) {
        const native = admitted().get(name);
        if (!native || ctx.tools.get(name, agent) !== native) continue;
        const definition: ToolDefinition = {
          ...native,
          execute(args, exec) {
            const turn = turns.get(agent.session);
            const source = turn?.source;
            const callCursor = turn?.calls.get(exec.callId);
            if (
              !turn ||
              !source ||
              callCursor == null ||
              exec.agent !== agent ||
              exec.parent !== undefined
            )
              throw Error(unavailable);
            const wanted =
              args &&
              typeof args === 'object' &&
              'id' in args &&
              typeof args.id === 'string'
                ? args.id
                : undefined;
            return enqueueScheduleMutation({
              name,
              nativeSessionId: agent.id,
              schedule: { source, callCursor },
              expectedScheduleId: wanted,
              writes,
              signal: exec.signal,
              assertOccurrence() {
                if (
                  turns.get(agent.session) !== turn ||
                  turn.mixed ||
                  turn.calls.get(exec.callId) !== callCursor ||
                  readToolTurn?.(agent.id) !== source.kind ||
                  ctx.agents.get(agent.id) !== agent ||
                  agent.status !== 'running' ||
                  admitted().get(name) !== native ||
                  ctx.tools.get(name, agent) !== definition
                )
                  throw Error(unavailable);
                if (source.kind === 'goal') {
                  const goal = ctx.get('goals')?.get(agent);
                  if (
                    goal?.activation !== 'armed' ||
                    goal.id !== source.goalId ||
                    goal.revision !== source.revision ||
                    goal.roundsStarted !== source.round
                  )
                    throw Error(unavailable);
                }
              },
              execute: (signal) => native.execute(args, { ...exec, signal }),
            });
          },
        };
        scoped.set(name, definition);
      }
      await agent.ctx.plugin({
        inject: ['tools'],
        apply(scope) {
          for (const definition of scoped.values())
            scope.tools.register(definition);
        },
      });
      return undefined;
    },
    { global: true },
  );
  return (agent: Agent, name: string) => definitions.get(agent)?.get(name);
}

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
const shellWorkdirError = (InputError: typeof HarnessError) =>
  new InputError(
    'workdir must resolve within the current employee workspace, for example ".". Omit it to use the current directory.',
    'TOOL_INPUT_INVALID',
  );

function normalizeShellWorkdir(
  cwd: string,
  input: unknown,
  InputError: typeof HarnessError,
) {
  if (typeof input !== 'string' || input.includes('\0'))
    throw shellWorkdirError(InputError);
  const parts = input.split('/').filter((part) => part && part !== '.');
  if (posix.isAbsolute(input)) {
    const root = cwd.split('/').filter(Boolean);
    if (!root.every((part, index) => parts[index] === part))
      throw shellWorkdirError(InputError);
    parts.splice(0, root.length);
  }
  const relative: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (!relative.length) throw shellWorkdirError(InputError);
      relative.pop();
    } else relative.push(part);
  }
  return relative.join('/') || '.';
}

function quoteShellPath(path: string) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}
function assertShellTimeout(
  timeoutMs: unknown,
  InputError: typeof HarnessError,
) {
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new InputError(
      'timeoutMs must be a positive number in milliseconds. Omit it to use the default.',
      'TOOL_INPUT_INVALID',
    );
}
function assertSupportedShellFields(
  fields: readonly string[],
  InputError: typeof HarnessError,
) {
  if (fields.length)
    throw new InputError(
      `This host does not support the following command fields: ${fields.join(', ')}. Remove them.`,
      'TOOL_INPUT_UNSUPPORTED',
    );
}

/** Live rc.2 ShellExecutor. Every spec is minted for one native ToolRuntime
 * dispatch. Only the A2 broker can start a command. */
export function createAccountShellExecutor(
  ShellExecutorBase: ShellExecutorClass,
  current: AsyncLocalStorage<ShellAuthority>,
  linux: Pick<AccountGuest, 'run'>,
  InputError: typeof HarnessError,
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
      const mode = request.sandboxPolicy?.mode;
      if (mode === 'workspace-write' && !writes) throw Error(unavailable);
      if (mode !== 'workspace-write' && mode !== 'read-only')
        throw new InputError(
          'sandboxPolicy.mode: this host supports workspace-write and read-only.',
          'TOOL_INPUT_UNSUPPORTED',
        );
      const timeoutMs = request.timeoutMs ?? maximumForegroundMs;
      assertShellTimeout(timeoutMs, InputError);
      if (request.onExpiry !== undefined && request.onExpiry !== 'kill')
        throw new InputError(
          'onExpiry: this host only supports "kill". Omit onExpiry to use that policy.',
          'TOOL_INPUT_UNSUPPORTED',
        );
      assertSupportedShellFields(
        (['env', 'stdin'] as const).filter(
          (field) => request[field] !== undefined,
        ),
        InputError,
      );
      const { cwd } = owner.binding;
      const workdir = posix.resolve(
        cwd,
        normalizeShellWorkdir(cwd, request.workdir ?? cwd, InputError),
      );
      const requestedOutput = request.stdoutMaxBytes ?? maximumOutputBytes;
      if (
        !Number.isSafeInteger(requestedOutput) ||
        requestedOutput <= 0 ||
        requestedOutput > maximumOutputBytes
      )
        throw new InputError(
          `stdoutMaxBytes must be an integer from 1 to ${maximumOutputBytes}. Omit it to use the default.`,
          'TOOL_INPUT_INVALID',
        );
      const spec = Object.freeze({
        command: request.command,
        workdir,
        timeoutMs: Math.min(timeoutMs, maximumForegroundMs),
        onExpiry: 'kill' as const,
        stdoutMaxBytes: requestedOutput,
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
        // Resolve symlinks in the A2 namespace and run from that same open
        // directory. Checking a path in a separate process would leave a race.
        const command =
          spec.workdir === cwd
            ? spec.command
            : `cd -P -- ${quoteShellPath(spec.workdir)} || exit $?\n` +
              `case "$PWD" in ${quoteShellPath(cwd)}|${quoteShellPath(cwd)}/*) ;; *) printf '%s\\n' 'workdir is outside the employee workspace' >&2; exit 1;; esac\n` +
              spec.command;
        if (operationId) {
          let acknowledged = false;
          try {
            await writes!.register(nativeSessionId, operationId, signal);
            acknowledged = true;
            // A2 registration is the current write fence. Check withdrawal
            // after its acknowledgement, just before entering the executor.
            signal.throwIfAborted();
          } catch (error) {
            if (writes!.discard)
              await writes!.discard(nativeSessionId, operationId);
            else if (acknowledged) await finish?.();
            throw error;
          }
        }
        signal.throwIfAborted();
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
function matchesSchema(schema: ToolSchema, definition: ToolSchema) {
  return (
    schema.name === definition.name &&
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
  return text.replaceAll(
    'Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.',
    '',
  );
}

function projectModelToolPolicy(
  request: GenerateOptions,
  stockTeam: boolean,
  canSpawn: boolean,
): GenerateOptions {
  if (stockTeam && canSpawn) return request;
  const project = (text: string) => {
    const team = stockTeam ? text : withoutTeamPolicy(text);
    return canSpawn ? team : withoutSubagentPolicy(team);
  };
  const messages = request.messages.flatMap(
    (message): GenerateOptions['messages'] => {
      if (message.role !== 'system') return [message];
      const content = message.content.flatMap<ContentBlock>((block) => {
        if (block.type !== 'text') return [block];
        const text = project(block.text);
        if (text === block.text) return [block];
        return text ? [{ ...block, text }] : [];
      });
      if (
        content.length === message.content.length &&
        content.every((block, i) => block === message.content[i])
      )
        return [message];
      return content.length ? [{ ...message, content }] : [];
    },
  );
  const changed =
    messages.length !== request.messages.length ||
    messages.some((message, i) => message !== request.messages[i]);
  const system = request.system && project(request.system);
  if (!changed && system === request.system) return request;
  return {
    ...request,
    ...(changed && { messages }),
    ...(system !== undefined && system !== request.system && { system }),
  };
}

function projectTeamModelRequest(
  request: GenerateOptions,
  active: readonly ToolSchema[],
  join: typeof joinContextSections,
  subagent: readonly ToolSchema[] = [],
  teamHistory?: {
    journal: AccountTeamHistory;
    current: AccountHistoryClaims;
    activeReturn?: AccountHistoryClaims;
    restoreNotice?: {
      notice: ActiveAccountTeamReturn['notice'];
      checkpoint: string;
    };
    allowsReturnHistory: (revision: number | undefined) => boolean;
    omitTeamHistory: boolean;
    excludedTeamHistory?: AccountTeamHistoryExclusion;
  },
) {
  const keep = ({ name }: ToolSchema) =>
    !isAccountAntCollabTool(name) && !isSubagentTool(name);
  const stockTeamActive = active.some(
    ({ name }) => name !== DEntryDelegationToolName,
  );
  const hasTeamIdentity = (message: GenerateOptions['messages'][number]) =>
    message.role === 'user' &&
    message.source?.kind === 'runtime-context' &&
    message.source.form === 'snapshot' &&
    message.source.sections.some(({ name }) => name === 'team:identity');
  const latestContext = stockTeamActive
    ? request.messages.findLast(hasTeamIdentity)
    : undefined;
  const showSubagentDepth = subagent.some(({ name }) => name === 'subagent');
  const removedUpdates = new Set<string>();
  const removedCalls = new Map<string, Set<string>>();
  let latestRemovedCalls: Set<string> | undefined;
  const restore = teamHistory?.restoreNotice;
  const input = restore
    ? request.messages.flatMap((message) =>
        message.id === restore.checkpoint
          ? [message, restore.notice]
          : [message],
      )
    : request.messages;
  const messages = input.flatMap((message): GenerateOptions['messages'] => {
    if (teamHistory) {
      const {
        journal,
        current,
        activeReturn,
        allowsReturnHistory,
        omitTeamHistory,
        excludedTeamHistory,
      } = teamHistory;
      const source = journal.message(message.id);
      function permits(source: AccountHistorySource, callId?: string) {
        return (
          source !== false &&
          (!source?.teamEpoch ||
            (!omitTeamHistory &&
              source.teamEpoch === current.teamEpoch &&
              !source.teamSubjects?.some(
                (id) =>
                  (excludedTeamHistory?.allSubjects
                    ? !excludedTeamHistory.verifiedSubjects?.includes(id)
                    : excludedTeamHistory?.subjects.includes(id)) &&
                  !journal.freshRoster(message.id, id, callId),
              ) &&
              !source.teamReturns?.some(({ runId }) =>
                excludedTeamHistory?.allReturns
                  ? !excludedTeamHistory.verifiedReturns?.includes(runId)
                  : excludedTeamHistory?.returns.includes(runId),
              ) &&
              (source.teamReturns?.every(({ preferenceRevision }) =>
                allowsReturnHistory(preferenceRevision),
              ) ??
                true)) ||
            (source.teamEpoch === activeReturn?.teamEpoch &&
              !source.teamSubjects?.length &&
              isDeepStrictEqual(
                source.teamReturns,
                activeReturn.teamReturns,
              ))) &&
          (!source?.subagentEpoch ||
            source.subagentEpoch === current.subagentEpoch)
        );
      }
      const blocked = !permits(source);
      if (message.role === 'assistant') {
        const removed = new Set<string>();
        latestRemovedCalls = removed;
        if (message.id !== undefined) removedCalls.set(message.id, removed);
        for (const block of message.content) {
          if (block.type !== 'tool-call') continue;
          const grant = journal.call(message.id, block.id);
          if (
            blocked ||
            ((isAccountAntCollabTool(block.name) ||
              isSubagentTool(block.name)) &&
              (grant === undefined || !permits(grant, block.id)))
          )
            removed.add(block.id);
        }
        // A native tool result exposes the provider ID. If two blocks
        // share a removed ID, retain neither call so they stay paired.
        const content = message.content.filter((block) =>
          block.type === 'tool-call' ? !removed.has(block.id) : !blocked,
        );
        if (content.length !== message.content.length) {
          const { provider, model } = message.source;
          return content.length
            ? [
                {
                  ...message,
                  content,
                  source: { kind: 'model' as const, provider, model },
                },
              ]
            : [];
        }
        return [message];
      }
      if (message.role === 'tool') {
        const owner = journal.resultOwner(message.id);
        if (
          (owner ? removedCalls.get(owner) : latestRemovedCalls)?.has(
            message.toolCallId,
          )
        )
          return [];
      }
      if (blocked) return [];
    }
    if (
      message.role === 'user' &&
      message.id !== undefined &&
      message.source?.kind === 'runtime-context' &&
      message.source.form === 'snapshot'
    ) {
      const source = message.source;
      const sections = source.sections.filter(
        ({ name }) =>
          (message === latestContext || name !== 'team:identity') &&
          (showSubagentDepth || name !== 'tool:subagent:depth'),
      );
      if (sections.length === source.sections.length) return [message];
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
    if (message.role !== 'developer' || message.source.kind !== 'tool-registry')
      return [message];
    const content = message.content.filter(
      (block) =>
        (block.type !== 'tool-addition' && block.type !== 'tool-removal') ||
        (!isAccountAntCollabTool(block.toolName) &&
          !isSubagentTool(block.toolName)),
    );
    if (!content.length) removedUpdates.add(message.id);
    return content.length ? [{ ...message, content }] : [];
  });
  function disclosedHistory(finalMessages: GenerateOptions['messages']) {
    if (!teamHistory) return {};
    let used: AccountHistoryClaims | undefined;
    for (const message of finalMessages) {
      let source = teamHistory.journal.message(message.id);
      if (
        latestContext &&
        (message === latestContext ||
          (message.id !== undefined && message.id === latestContext.id)) &&
        teamHistory.current.teamEpoch &&
        hasTeamIdentity(message)
      )
        source = combineAccountHistory(source, {
          teamEpoch: teamHistory.current.teamEpoch,
        });
      const combined = combineAccountHistory(used, source);
      if (combined === false) throw Error(unavailable);
      used = combined;
    }
    return used ?? {};
  }
  const used = disclosedHistory(messages);
  const history = request.toolHistory;
  return {
    used,
    disclosedHistory(finalMessages: GenerateOptions['messages']) {
      return finalMessages === messages
        ? used
        : disclosedHistory(finalMessages);
    },
    request: {
      ...request,
      messages,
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
    },
  };
}

type ToolAssemblyContext = NonNullable<
  Parameters<Context['systemPrompt']['assemble']>[0]
>;
const vocationalAssemblyReadMs = 1_200;
type AssemblyReads = {
  assemblyReadSignal?(context: ToolAssemblyContext): AbortSignal | undefined;
  preparedTeamIntent?(
    context: ToolAssemblyContext,
  ): BuiltInDelegationEvidence | DEntryAdmittedTeamIntent | null | undefined;
  preparedBrandMedia?(
    context: ToolAssemblyContext,
  ): AccountBrandMediaGrantReceipt | undefined;
  preparedVocational?(
    context: ToolAssemblyContext,
  ): PreparedVocationalTools | undefined;
};

export function installAccountEmployeeToolGuard(
  ctx: Context,
  options?: {
    admitted: () => ReadonlyMap<string, ToolDefinition>;
    brandMedia?: ReturnType<typeof createAccountBrandMedia>;
    readToolTurn?(sessionId: string): AccountToolTurn;
    goalDefinition?: (agent: Agent, name: string) => ToolDefinition | undefined;
    delegationDepthOf(agent: Agent): number;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      | 'definition'
      | 'definitions'
      | 'liveDefinitions'
      | 'liveGrant'
      | 'mountGrant'
      | 'allowsReturnHistory'
      | 'isRelay'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    > &
      Partial<
        Pick<
          ReturnType<typeof createAccountAntCollab>,
          | 'read'
          | 'returnGrant'
          | 'setTurnIntent'
          | 'permitsTurnTools'
          | 'teamGrantAbsent'
        >
      >;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    readToolLease?: ReadAccountToolLease;
    waitForToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnToolLease?: ReadAccountToolLease;
    waitForReturnToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    appendAccountHistory?: AppendAccountHistory;
    readRelayModelDisclosure?: ReadRelayModelDisclosure;
    appendSkillHistory?: AppendSkillHistory;
    readTeamReturnNotices?: ReadTeamReturnNotices;
    teamReturnHistory?(agent: Agent): ActiveAccountTeamReturn | undefined;
    subagents?: {
      authority: SubagentAuthority;
      definitions: ReadonlyMap<string, ToolDefinition>;
    };
    readCurrent: ReadCurrent;
    current: AsyncLocalStorage<ShellAuthority>;
    lifetime: AbortSignal;
    skillLoads?: ReturnType<typeof installSkillLoadGuard>;
    shellInputError?: typeof HarnessError;
    writes?: AccountEmployeeWriteObservation;
  } & AssemblyReads,
) {
  const failures =
    options && installAccountToolFailureBudget(ctx, options.appendSkillHistory);
  const writes = options?.writes;
  const scheduleDefinition =
    options && writes?.registerSchedule && writes.discard
      ? installAccountScheduleToolAuthority(
          ctx,
          options.admitted,
          {
            registerSchedule: writes.registerSchedule,
            discard: writes.discard,
            finish: writes.finish,
          },
          options.readToolTurn,
        )
      : undefined;
  function managedDefinition(agent: Agent, name: string) {
    return scheduleDefinition && isScheduleMutation(name)
      ? scheduleDefinition(agent, name)
      : options?.admitted().get(name);
  }
  function publishedHumanSchemas(agent: Agent) {
    return (
      agent.session.requestHeader()?.tools?.filter((schema) => {
        if (!requiresHumanAccountInput(schema.name)) return false;
        const definition = ctx.tools.get(schema.name, agent);
        return (
          definition &&
          (definition === managedDefinition(agent, schema.name) ||
            definition ===
              options?.vocational?.definition(agent, schema.name)) &&
          matchesSchema(schema, definition)
        );
      }) ?? []
    );
  }
  // The sealed Goal bridge mounts get_goal only for an admitted Goal round.
  // A generated Goal round has no human Team prompt receipt.
  function goalRound(agent: Agent) {
    return options?.goalDefinition?.(agent, 'get_goal') !== undefined;
  }
  function toolVisibility(agent: Agent | undefined, sessionId = agent?.id) {
    const turn = sessionId ? options?.readToolTurn?.(sessionId) : undefined;
    const automated =
      isAutomatedToolTurn(turn) || Boolean(agent && goalRound(agent));
    const aiRoot = Boolean(agent && options?.brandMedia?.isAiRoot(agent));
    return {
      turn,
      automated,
      aiRoot,
      human:
        !automated && !aiRoot && (!options?.readToolTurn || turn === 'human'),
    };
  }
  function activeVocationalReturn(agent: Agent) {
    const returning = options?.teamReturnHistory?.(agent);
    if (!returning) return;
    const visibility = toolVisibility(agent);
    if (
      agent.session.header.parentSession === undefined &&
      options?.delegationDepthOf(agent) === 0 &&
      !visibility.aiRoot &&
      visibility.turn === 'other'
    )
      return returning;
  }

  function returnAllowsTool(agent: Agent, name: string) {
    return (
      isTeamReturnVocationalToolName(name) &&
      activeVocationalReturn(agent) !== undefined &&
      options?.vocational?.definition(agent, name) !== undefined &&
      options.vocational.definition(agent, name) === ctx.tools.get(name, agent)
    );
  }

  function permitsAccountInput(agent: Agent, name: string) {
    return (
      !requiresHumanAccountInput(name) ||
      toolVisibility(agent).human ||
      returnAllowsTool(agent, name)
    );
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
    if (!permitsAccountInput(agent, name)) return null;
    if (requiresRootAgent(name) && options.delegationDepthOf(agent) > 0)
      return null;
    const definition = ctx.tools.get(name, agent);
    if (!definition) return null;
    if (
      managedDefinition(agent, name) === definition ||
      options.goalDefinition?.(agent, name) === definition ||
      (!goalRound(agent) &&
        options.delegationDepthOf(agent) === 0 &&
        options.vocational?.definition(agent, name) === definition) ||
      options.brandMedia?.definition(agent, name) === definition
    )
      return { agent, definition, ant: false, subagent: false };
    if (options.teamReturnHistory?.(agent)) return null;
    if (ordinarySubagentDefinition(agent, name) === definition)
      return { agent, definition, ant: false, subagent: true };
    if (
      goalRound(agent) ||
      options.antCollab?.definition(agent, name) !== definition
    )
      return null;
    return { agent, definition, ant: true, subagent: false };
  }
  function noteGuardDenial(exec: ToolExecution) {
    const { agent, name, signal } = exec;
    if (
      requiresHumanAccountInput(name) ||
      options?.brandMedia?.requiresGrant(name, exec.arguments)
    ) {
      failures?.noteDenied(exec);
    } else if (isSubagentTool(name) || isAccountAntCollabTool(name)) {
      failures?.noteDenied(exec, {
        allowCatalogRefusal: Boolean(
          agent &&
          toolVisibility(agent).human &&
          !options?.brandMedia?.hasProtectedContext(agent, signal),
        ),
      });
    }
  }
  ctx.tools.guard((exec) => {
    const { agent, name } = exec;
    if (approved(agent, name)) return;
    noteGuardDenial(exec);
    if (name === DEntryDelegationToolName)
      ctx.logger.warn('Account delegation refused', {
        stage: 'tool-guard',
        reason: 'NO_CURRENT_GRANT',
      });
    return unavailable;
  });
  if (!options) return;
  ctx.on(
    'tools/pre-execute',
    (exec, next) => {
      const agent = exec.agent;
      if (
        !agent ||
        !(
          !permitsAccountInput(agent, exec.name) ||
          (options.brandMedia?.requiresGrant(exec.name, exec.arguments) &&
            !options.brandMedia.hasDispatchGrant(agent, exec.signal, exec.name))
        )
      )
        return next();
      failures?.noteDenied(exec);
      return Promise.resolve({ kind: 'deny', reason: unavailable });
    },
    { prepend: true },
  );
  const { readToolLease } = options;
  const usesToolLease = (agent: Agent) =>
    readToolLease !== undefined &&
    agent.session.header.parentSession === undefined &&
    options.delegationDepthOf(agent) === 0 &&
    !goalRound(agent);
  const revokedTeamAgents = new WeakSet<Agent>();
  const lastKnownTeamHistory = new WeakMap<
    Agent,
    { epoch: string; history: AccountTeamHistoryExclusion | undefined }
  >();
  function observeTeamLease(agent: Agent) {
    const raw = readToolLease?.(agent, 'team');
    const mounted = options?.antCollab?.mountGrant(agent);
    if (mounted) revokedTeamAgents.delete(agent);
    const live = Boolean(raw && !raw.signal.aborted);
    const mounting = Boolean(live && raw!.mounting?.());
    const confirmed = live && !mounting;
    if (live) {
      if (raw!.epoch !== null) {
        lastKnownTeamHistory.set(agent, {
          epoch: raw!.epoch,
          history: raw!.teamHistory,
        });
      } else {
        lastKnownTeamHistory.delete(agent);
      }
    }
    if (confirmed) {
      if (raw!.epoch !== null && !raw!.blocked) revokedTeamAgents.delete(agent);
      else if (raw!.epoch === null && !raw!.blocked)
        revokedTeamAgents.add(agent);
    }
    return {
      raw: live ? raw : undefined,
      confirmed,
      mounting,
      revoked: confirmed && (raw!.blocked || !raw!.epoch),
    };
  }
  function leasedTeam(agent: Agent) {
    const { raw: lease } = observeTeamLease(agent);
    const mount = options?.antCollab?.mountGrant(agent);
    if (
      lease?.epoch &&
      !lease.blocked &&
      !lease.signal.aborted &&
      mount?.epoch === lease.epoch &&
      !mount.signal.aborted
    )
      return { ...mount, lease: lease.signal };
  }
  type TeamProjection = NonNullable<
    ReturnType<NonNullable<typeof options.antCollab>['mountGrant']>
  > & { lease?: AbortSignal };
  function teamDisclosure(
    agent: Agent,
    signal: AbortSignal,
  ): TeamProjection | Promise<TeamProjection | undefined> | undefined {
    return usesToolLease(agent)
      ? leasedTeam(agent)
      : options?.antCollab?.liveGrant(agent, signal);
  }
  type CoalescedTeamCheck =
    | { status: 'granted'; grant: TeamProjection }
    | { status: 'revoked' }
    | { status: 'unconfirmed' };
  type CoalescedSubagentCheck =
    | { status: 'granted'; epoch: string }
    | { status: 'revoked' }
    | { status: 'unconfirmed' };
  type CoalescedCheck<T> = {
    run: Promise<T>;
    stop: AbortController;
    waiters: number;
  };
  const teamLiveChecks = new WeakMap<
    Agent,
    CoalescedCheck<CoalescedTeamCheck>
  >();
  const subagentLiveChecks = new WeakMap<
    Agent,
    CoalescedCheck<CoalescedSubagentCheck>
  >();
  function awaitWithCaller<T>(promise: Promise<T>, caller: AbortSignal) {
    caller.throwIfAborted();
    let onAbort: (() => void) | undefined;
    return new Promise<T>((resolve, reject) => {
      onAbort = () => reject(caller.reason);
      caller.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject);
    }).finally(() => {
      if (onAbort) caller.removeEventListener('abort', onAbort);
    });
  }
  async function runCoalescedCheck<T>(
    table: WeakMap<Agent, CoalescedCheck<T>>,
    agent: Agent,
    caller: AbortSignal,
    work: (active: AbortSignal) => Promise<T>,
  ): Promise<T> {
    caller.throwIfAborted();
    options!.lifetime.throwIfAborted();
    let entry = table.get(agent);
    if (!entry) {
      const stop = new AbortController();
      const active = AbortSignal.any([
        options!.lifetime,
        stop.signal,
        AbortSignal.timeout(authorityLeaseMs),
      ]);
      const created: CoalescedCheck<T> = {
        stop,
        waiters: 0,
        run: Promise.resolve()
          .then(() => work(active))
          .finally(() => {
            if (table.get(agent) === created) table.delete(agent);
          }),
      };
      void created.run.catch(() => {});
      table.set(agent, created);
      entry = created;
    }
    entry.waiters += 1;
    try {
      return await awaitWithCaller(entry.run, caller);
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0) {
        entry.stop.abort();
        if (table.get(agent) === entry) table.delete(agent);
      }
    }
  }
  async function teamLocallyDisabled(
    agent: Agent,
    epochs: ReadonlySet<string> | undefined,
  ) {
    const ant = options?.antCollab;
    const read = ant?.read;
    if (
      options?.preparedTeamIntent ||
      !ant ||
      !read ||
      agent.session.header.parentSession !== undefined
    )
      return false;
    try {
      if (epochs) {
        for (const epoch of epochs) {
          if (read(agent.id, epoch, true).enabled) return false;
        }
      }
      // Only conclude local opt-out when no enabled or unconfirmed epoch
      // remains in this workspace's preference store (e.g. a rotated active
      // epoch E2 whose tools are in the header before any E2 history exists).
      // restoreAfterReadFailure returns false immediately without consulting
      // the signal only when store.hasEnabled(...) is false; otherwise
      // restore() throws AbortError before any I/O.
      const probed = await ant.restoreAfterReadFailure(
        agent,
        AbortSignal.abort(),
      );
      return !probed;
    } catch {
      return false;
    }
  }
  function coalescedLiveTeam(
    agent: Agent,
    caller: AbortSignal,
    historyEpochs?: ReadonlySet<string>,
  ): Promise<CoalescedTeamCheck> {
    return runCoalescedCheck(teamLiveChecks, agent, caller, async (active) => {
      const leased = leasedTeam(agent);
      if (leased) return { status: 'granted', grant: leased };
      const teamState = observeTeamLease(agent);
      if (teamState.mounting) return { status: 'unconfirmed' };
      if (teamState.confirmed) return { status: 'revoked' };
      const ant = options?.antCollab;
      if (!ant) return { status: 'revoked' };
      try {
        if (ant.mountGrant(agent)) {
          const fresh =
            (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
          active.throwIfAborted();
          if (fresh) {
            revokedTeamAgents.delete(agent);
            return { status: 'granted', grant: fresh };
          }
          if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
          // Old mount was retired by liveGrant (either Host revoked OR rotated
          // to a newer epoch). Attempt restore once before concluding revoked.
          const rotated = await ant.restoreAfterReadFailure(agent, active);
          active.throwIfAborted();
          if (rotated) {
            const nextGrant =
              (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
            active.throwIfAborted();
            if (nextGrant) {
              revokedTeamAgents.delete(agent);
              return { status: 'granted', grant: nextGrant };
            }
            if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
          }
          // Do not treat an empty post-retirement restore as explicit
          // revocation: if liveGrant retired E1 due to Host rotation E1 -> E2
          // and the subsequent restoreAfterReadFailure hit a transient 503,
          // returning 'revoked' would silently strip Team history and record
          // fake tool removal. Fall through to the fail-closed check below.
        } else {
          const restored = await ant.restoreAfterReadFailure(agent, active);
          active.throwIfAborted();
          if (restored) {
            const fresh =
              (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
            active.throwIfAborted();
            if (fresh) {
              revokedTeamAgents.delete(agent);
              return { status: 'granted', grant: fresh };
            }
            if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
            // A concurrent Host rotation can also retire the just-restored
            // mount without revoking the newer epoch; fall through to the
            // fail-closed check below.
          }
        }
        // Only treat an unmounted session as revoked during an outage if we
        // already observed an explicit Host revocation OR no Team epoch is
        // enabled in this workspace's durable preference store; otherwise fail
        // closed so transient 503/timeout errors never silently strip history
        // or mounted tools.
        if (revokedTeamAgents.has(agent) || ant.teamGrantAbsent?.(agent))
          return { status: 'revoked' };
        const locallyDisabled = await teamLocallyDisabled(agent, historyEpochs);
        active.throwIfAborted();
        return locallyDisabled
          ? { status: 'revoked' }
          : { status: 'unconfirmed' };
      } catch (error) {
        if (options?.lifetime.aborted) throw error;
        return { status: 'unconfirmed' };
      }
    });
  }
  function coalescedLiveSubagent(
    agent: Agent,
    caller: AbortSignal,
  ): Promise<CoalescedSubagentCheck> {
    return runCoalescedCheck(
      subagentLiveChecks,
      agent,
      caller,
      async (active) => {
        const raw = readToolLease?.(agent, 'subagent');
        if (raw && !raw.signal.aborted)
          return !raw.blocked && raw.epoch
            ? { status: 'granted', epoch: raw.epoch }
            : { status: 'revoked' };
        const authority = options?.subagents?.authority;
        if (!authority) return { status: 'revoked' };
        try {
          const epoch = await authority.readGrant(agent.id, active);
          active.throwIfAborted();
          return epoch ? { status: 'granted', epoch } : { status: 'revoked' };
        } catch (error) {
          if (options?.lifetime.aborted) throw error;
          return { status: 'unconfirmed' };
        }
      },
    );
  }
  function hasHeaderProtectedTools(agent: Agent) {
    const tools = agent.session.requestHeader?.()?.tools;
    return {
      team: Boolean(tools?.some(({ name }) => isAccountAntCollabTool(name))),
      subagent: Boolean(tools?.some(({ name }) => isSubagentTool(name))),
    };
  }
  function requestHasProtectedHistory(
    history: AccountTeamHistory | undefined,
    messages: GenerateOptions['messages'] | undefined,
  ) {
    let team = false;
    let subagent = false;
    let unproven = false;
    const teamEpochs = new Set<string>();
    const waitingForOrigins = Boolean(history?.waitingForOrigins);
    if (!history?.hasHistory || !messages)
      return { team, subagent, unproven, waitingForOrigins, teamEpochs };
    const note = (source: AccountHistorySource) => {
      if (source === false) {
        unproven = true;
        return;
      }
      if (!source || typeof source !== 'object') return;
      if (source.teamEpoch) {
        team = true;
        teamEpochs.add(source.teamEpoch);
      }
      if (source.subagentEpoch) subagent = true;
    };
    for (const message of messages) {
      note(history.message(message.id));
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'tool-call')
            note(history.call(message.id, block.id));
        }
      }
    }
    return { team, subagent, unproven, waitingForOrigins, teamEpochs };
  }
  const assemblies = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      epoch: string;
      definitions: ReadonlyMap<string, ToolDefinition>;
      lease?: AbortSignal;
    }
  >();
  const reassembledPrompts = new WeakMap<
    object,
    {
      leaseUnconfirmed: boolean;
      fallbackTeam?: TeamProjection;
      fallbackSubagentEpoch?: string | null;
      vocationalDone: boolean;
    }
  >();
  const retainedTeamReturnSignals = new WeakMap<
    AbortSignal,
    { agent: Agent; tools: readonly ToolSchema[] }
  >();
  type TeamDispatch = {
    epoch: string;
    agent: Agent;
    tools: ToolSchema[];
    revoked: AbortSignal;
    definitions: ReadonlyMap<string, ToolDefinition>;
    lease?: AbortSignal;
  };
  const dispatches = new WeakMap<AbortSignal, TeamDispatch>();
  const offeredTeamTools = new WeakMap<AbortSignal, TeamDispatch>();
  const assistants = new WeakMap<Agent['session'], AssistantMessage>();
  const teamChildren = new Map<
    string,
    {
      runId: string;
      child: Agent;
      parent: Agent;
      epoch: string;
      outputStart: number;
    }
  >();
  const readTeamHistory =
    (readToolLease || options.appendAccountHistory) &&
    observeAccountTeamHistory(
      ctx,
      options.appendAccountHistory,
      (recipient, senderId, settlement) => {
        if (senderId === undefined)
          return options.subagents?.authority.initialPrompt(recipient);
        if (settlement) {
          const team = teamChildren.get(senderId);
          if (team?.parent === recipient)
            return {
              sender: team.child,
              claims: { teamEpoch: team.epoch },
              outputStart: team.outputStart,
            };
        } else if (options.antCollab?.isRelay(senderId, recipient.id)) {
          const team = options.antCollab.mountGrant(recipient);
          const sender = ctx.agents.get(senderId);
          if (sender && team)
            return { sender, claims: { teamEpoch: team.epoch } };
        }
        return options.subagents?.authority.relay(
          recipient,
          senderId,
          settlement,
        );
      },
      options.readTeamReturnNotices,
      options.readRelayModelDisclosure,
    );
  if (readToolLease) {
    const ant = options.antCollab;
    if (ant) {
      ctx.on(
        'subagent/start',
        ({ id, runId, local }) => {
          if (!local) return;
          const child = ctx.agents.get(id);
          const parentId = child?.session.header.parentSession;
          const parent = parentId && ctx.agents.get(parentId);
          const mount = child && ant.mountGrant(child);
          if (parent && child && mount && ctx.agents.isOwnedBy(id, parent))
            teamChildren.set(id, {
              runId,
              child,
              parent,
              epoch: mount.epoch,
              outputStart: child.session.seq,
            });
        },
        { global: true },
      );
      ctx.on(
        'subagent/end',
        ({ id, runId, local }) => {
          if (local && teamChildren.get(id)?.runId === runId)
            teamChildren.delete(id);
        },
        { global: true },
      );
      ctx.effect(() => () => teamChildren.clear());
    }
  }
  if (readToolLease || options.skillLoads) {
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'assistant/message')
          assistants.set(session, event.data.message);
      },
      { global: true },
    );
  }
  const subagentAssemblies = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      epoch: string;
      lease?: AbortSignal;
      revocation?: AbortSignal;
    }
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
      const readSignal = options.assemblyReadSignal?.(context);
      if (agent && scope === agent && options.preparedTeamIntent) {
        const intent = options.preparedTeamIntent(context);
        if (intent !== undefined)
          options.antCollab?.setTurnIntent?.(agent, intent ?? undefined);
      }
      const {
        turn,
        automated,
        aiRoot,
        human: humanTools,
      } = toolVisibility(agent);
      const special = automated || aiRoot;
      const teamReturn =
        agent &&
        !special &&
        turn === 'other' &&
        options.teamReturnHistory?.(agent);
      // Keep previously published BrandMedia reader schemas for transcript
      // stability on automated, mixed, and Team return turns. Outbound
      // requests still strip the reader and execution requires a live grant.
      const retainBrandReader =
        automated || turn === 'mixed' || Boolean(teamReturn);
      const before = agent && options.antCollab?.definitions(agent);
      if (
        agent &&
        (await options.brandMedia?.observe(
          agent,
          signal,
          !retainBrandReader,
          options.preparedBrandMedia?.(context),
          readSignal,
          humanTools,
          !special &&
            turn !== 'mixed' &&
            agent.session.header.parentSession === undefined,
        ))
      )
        return ctx.systemPrompt.assemble(context);
      const active = signal ?? options.lifetime;
      const returningVocational = agent && activeVocationalReturn(agent);
      const carriedPrompt = reassembledPrompts.get(context);
      if (carriedPrompt) reassembledPrompts.delete(context);
      if (
        !carriedPrompt?.vocationalDone &&
        agent &&
        scope === agent &&
        (humanTools || returningVocational) &&
        options.vocational &&
        options.delegationDepthOf(agent) === 0
      ) {
        const caller = readSignal ?? active;
        const prepared = returningVocational
          ? 'projection'
          : options.preparedVocational?.(context);
        // A negotiated projection fallback uses the cancellable short reader.
        // Standalone assembly and live disclosure keep their original budget.
        const reading =
          prepared === 'projection'
            ? AbortSignal.any([
                caller,
                AbortSignal.timeout(vocationalAssemblyReadMs),
              ])
            : caller;
        await options.vocational.refresh(agent, reading, prepared).catch(() => {
          caller.throwIfAborted();
          return false;
        });
      }
      let leaseUnconfirmed = carriedPrompt?.leaseUnconfirmed ?? false;
      let fallbackTeam: TeamProjection | undefined =
        carriedPrompt?.fallbackTeam;
      let fallbackSubagentEpoch: string | null | undefined =
        carriedPrompt?.fallbackSubagentEpoch;
      async function confirmPromptLease(target: Agent) {
        if (!options?.waitForToolLease) return;
        try {
          await options.waitForToolLease(target, active);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          leaseUnconfirmed = true;
          const headerProtected = hasHeaderProtectedTools(target);
          const sessionHistory = readTeamHistory
            ? await readTeamHistory(target.id, target.session, active)
            : undefined;
          const derivedMessages = target.session.deriveMessages?.();
          const historyProtected = requestHasProtectedHistory(
            sessionHistory,
            derivedMessages,
          );
          if (
            historyProtected.waitingForOrigins &&
            (derivedMessages === undefined || historyProtected.unproven)
          )
            throw error;
          const presentTeam = leasedTeam(target);
          const teamState = observeTeamLease(target);
          if (presentTeam) {
            fallbackTeam = presentTeam;
          } else if (teamState.mounting) {
            throw error;
          } else if (
            options.antCollab &&
            !teamState.confirmed &&
            (options.antCollab.mountGrant(target) ||
              headerProtected.team ||
              historyProtected.team ||
              (target.session.header.parentSession === undefined &&
                options.antCollab.read !== undefined &&
                !revokedTeamAgents.has(target) &&
                !(await teamLocallyDisabled(target, undefined))))
          ) {
            const liveTeam = await coalescedLiveTeam(
              target,
              active,
              historyProtected.teamEpochs,
            );
            if (liveTeam.status === 'granted') fallbackTeam = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed') throw error;
          }
          const subagents = options.subagents?.authority;
          const delegated = options.delegationDepthOf(target) > 0;
          const childEpoch = subagents?.childEpoch(target.id);
          const presentSubagent = readToolLease?.(target, 'subagent');
          if (
            subagents &&
            scope === target &&
            (!delegated || childEpoch) &&
            presentSubagent &&
            !presentSubagent.signal.aborted
          ) {
            fallbackSubagentEpoch = !presentSubagent.blocked
              ? presentSubagent.epoch
              : null;
          } else if (
            subagents &&
            scope === target &&
            (!delegated || childEpoch) &&
            !presentSubagent &&
            (headerProtected.subagent || historyProtected.subagent)
          ) {
            const liveSubagent = await coalescedLiveSubagent(target, active);
            if (liveSubagent.status === 'granted')
              fallbackSubagentEpoch = liveSubagent.epoch;
            else if (liveSubagent.status === 'unconfirmed') throw error;
            else fallbackSubagentEpoch = null;
          }
        }
      }
      const canRetainReturnProtected = Boolean(
        agent &&
        teamReturn &&
        scope === agent &&
        agent.session?.header?.parentSession === undefined &&
        options.delegationDepthOf(agent) === 0 &&
        options.joinContextSections !== undefined,
      );
      if (
        canRetainReturnProtected &&
        agent &&
        options.waitForReturnToolLease &&
        !carriedPrompt
      ) {
        try {
          await options.waitForReturnToolLease(agent, active);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
        }
        const mounted = options.antCollab?.definitions(agent);
        if (mounted && mounted !== before) {
          reassembledPrompts.set(context, {
            leaseUnconfirmed,
            fallbackTeam,
            fallbackSubagentEpoch,
            vocationalDone: true,
          });
          return ctx.systemPrompt.assemble(context);
        }
      }
      if (
        agent &&
        !special &&
        !teamReturn &&
        usesToolLease(agent) &&
        !carriedPrompt
      ) {
        await confirmPromptLease(agent);
        const mounted = options.antCollab?.definitions(agent);
        if (mounted && mounted !== before) {
          reassembledPrompts.set(context, {
            leaseUnconfirmed,
            fallbackTeam,
            fallbackSubagentEpoch,
            vocationalDone: true,
          });
          return ctx.systemPrompt.assemble(context);
        }
      }
      // A failed cold restore may recover while the native prompt already
      // holds a tool snapshot. Reassemble once after the mount is published.
      if (
        agent &&
        !special &&
        !usesToolLease(agent) &&
        (await options.antCollab?.restoreAfterReadFailure(
          agent,
          signal ?? options.lifetime,
        ))
      )
        return ctx.systemPrompt.assemble(context);
      const prompt = await next();
      if (!agent) return { ...prompt, tools: [] };
      const delegated = options.delegationDepthOf(agent) > 0;
      const subagents = options.subagents?.authority;
      const childEpoch = subagents?.childEpoch(agent.id);
      const useLease = !special && !teamReturn && usesToolLease(agent);
      if (
        useLease &&
        !leaseUnconfirmed &&
        options.waitForToolLease &&
        (!observeTeamLease(agent).confirmed ||
          (subagents &&
            scope === agent &&
            (!delegated || childEpoch) &&
            !readToolLease?.(agent, 'subagent')))
      ) {
        await confirmPromptLease(agent);
      }
      const subagentLease = useLease && readToolLease?.(agent, 'subagent');
      const subagentGrant =
        subagents &&
        signal &&
        scope === agent &&
        !special &&
        !teamReturn &&
        (!delegated || childEpoch)
          ? useLease
            ? subagentLease && !subagentLease.signal.aborted
              ? !subagentLease.blocked
                ? subagentLease.epoch
                : null
              : leaseUnconfirmed
                ? (fallbackSubagentEpoch ?? null)
                : null
            : await subagents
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
        if (subagentEpoch) {
          const liveSubagentLease =
            subagentLease &&
            !subagentLease.blocked &&
            !subagentLease.signal.aborted &&
            subagentLease.epoch === subagentEpoch
              ? subagentLease
              : undefined;
          subagentAssemblies.set(signal, {
            agent,
            epoch: subagentEpoch,
            lease: liveSubagentLease?.signal,
            revocation: liveSubagentLease?.revocation,
          });
        } else subagentAssemblies.delete(signal);
      }
      const liveTeamState = useLease ? observeTeamLease(agent) : undefined;
      const live =
        special || teamReturn
          ? undefined
          : useLease
            ? liveTeamState?.confirmed
              ? leasedTeam(agent)
              : leaseUnconfirmed
                ? !liveTeamState?.raw ||
                  (!liveTeamState.raw.blocked &&
                    liveTeamState.raw.epoch === fallbackTeam?.epoch)
                  ? fallbackTeam
                  : undefined
                : leasedTeam(agent)
            : await teamDisclosure(agent, active);
      const grant = useLease || before === live?.definitions ? live : undefined;
      const team =
        grant &&
        options.antCollab?.permitsTurnTools?.(agent, grant.epoch) !== false
          ? grant.definitions
          : undefined;
      const baseTools =
        useLease && scope === agent && !special && !delegated && team
          ? prompt.tools.map((schema) => {
              const current = isAccountAntCollabTool(schema.name)
                ? team.get(schema.name)
                : undefined;
              return current
                ? {
                    name: current.name,
                    description: current.description,
                    parameters: structuredClone(current.parameters),
                    ...(current.deferLoading && {
                      deferLoading: current.deferLoading,
                    }),
                  }
                : schema;
            })
          : prompt.tools;
      const known = new Set(baseTools.map(({ name }) => name));
      const additions =
        scope === agent && !special && !delegated
          ? [
              ...(humanTools || returningVocational
                ? (options.vocational?.definitions(agent) ?? [])
                : []),
              ...(useLease && team ? team.values() : []),
            ]
              .filter(({ name }) => !known.has(name))
              .map(({ name, description, parameters, deferLoading }) => ({
                name,
                description,
                parameters: structuredClone(parameters),
                ...(deferLoading && { deferLoading }),
              }))
          : [];
      // Keep prior registry entries mounted for DSH's transcript diff.
      // The request and execution guards admit only the current return subset.
      const retainedHuman =
        teamReturn && !delegated && scope === agent
          ? publishedHumanSchemas(agent)
          : [];
      let retainedReturnTeam: readonly ToolSchema[] = [];
      let retainedReturnSubagent: readonly ToolSchema[] = [];
      if (canRetainReturnProtected) {
        const headerTools = agent.session?.requestHeader?.()?.tools ?? [];
        const returnTeamMount = options.antCollab?.mountGrant(agent);
        const returnTeamLease = options.readReturnToolLease?.(agent, 'team');
        let returnTeamGranted = false;
        if (returnTeamMount && !returnTeamMount.signal.aborted) {
          if (
            returnTeamLease &&
            !returnTeamLease.signal.aborted &&
            !returnTeamLease.mounting?.()
          ) {
            // During teamReturnToLead, watch-tool-grants sends delegationActive:
            // true (blocked: true) alongside the live team epoch (null on real
            // revocation). Execution stays blocked by approved() and outbound
            // stripping; transcript retention checks only live epoch ownership.
            returnTeamGranted =
              returnTeamLease.epoch !== null &&
              returnTeamLease.epoch === returnTeamMount.epoch;
          } else if (options.antCollab?.returnGrant) {
            const bounded = AbortSignal.any([
              active,
              AbortSignal.timeout(1_500),
            ]);
            const liveReturnTeam = await options.antCollab
              .returnGrant(agent, bounded)
              .catch(() => {
                active.throwIfAborted();
                return undefined;
              });
            returnTeamGranted = Boolean(
              liveReturnTeam &&
              !liveReturnTeam.signal.aborted &&
              liveReturnTeam.epoch === returnTeamMount.epoch,
            );
          } else if (!options.readReturnToolLease && !readToolLease) {
            returnTeamGranted = true;
          }
        }
        if (returnTeamGranted && returnTeamMount) {
          retainedReturnTeam = headerTools.filter((schema) => {
            if (!isAccountAntCollabTool(schema.name)) return false;
            const definition = returnTeamMount.definitions.get(schema.name);
            return Boolean(
              definition &&
              ctx.tools.get(schema.name, agent) === definition &&
              matchesSchema(schema, definition),
            );
          });
        }
        if (subagents) {
          let returnSubagentGranted = false;
          const returnSubagentLease = options.readReturnToolLease?.(
            agent,
            'subagent',
          );
          if (returnSubagentLease && !returnSubagentLease.signal.aborted) {
            returnSubagentGranted = returnSubagentLease.epoch !== null;
          } else if (signal) {
            const bounded = AbortSignal.any([
              signal,
              AbortSignal.timeout(1_500),
            ]);
            const grantEpoch = await subagents
              .readGrant(agent.id, bounded, undefined, true)
              .catch(() => {
                signal.throwIfAborted();
                return null;
              });
            returnSubagentGranted = Boolean(grantEpoch);
          }
          if (returnSubagentGranted) {
            retainedReturnSubagent = headerTools.filter((schema) => {
              if (!isSubagentTool(schema.name)) return false;
              const definition = ordinarySubagentDefinition(agent, schema.name);
              return Boolean(
                definition &&
                ctx.tools.get(schema.name, agent) === definition &&
                matchesSchema(schema, definition),
              );
            });
          }
        }
      }
      const retainedReturnProtected = [
        ...retainedReturnTeam,
        ...retainedReturnSubagent,
      ];
      const retained = [...retainedHuman, ...retainedReturnProtected].filter(
        ({ name }) => !known.has(name),
      );
      if (signal) {
        if (grant && team) assemblies.set(signal, { agent, ...grant });
        else assemblies.delete(signal);
        if (retainedReturnProtected.length)
          retainedTeamReturnSignals.set(signal, {
            agent,
            tools: retainedReturnProtected,
          });
        else retainedTeamReturnSignals.delete(signal);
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
        tools: [...baseTools, ...additions, ...retained]
          .filter((schema) => {
            if (delegated && requiresRootAgent(schema.name)) return false;
            if (
              options.brandMedia &&
              !options.brandMedia.permitsTool(agent, schema.name)
            )
              return false;
            if (retainedHuman.some((prior) => matchesSchema(schema, prior)))
              return true;
            if (!permitsAccountInput(agent, schema.name)) return false;
            const retainedReturnTool = retainedReturnProtected.some((prior) =>
              matchesSchema(schema, prior),
            );
            if (retainedReturnTool) return true;
            const managed = managedDefinition(agent, schema.name);
            const vocational =
              scope === agent &&
              !delegated &&
              (humanTools || returningVocational)
                ? options.vocational?.definition(agent, schema.name)
                : undefined;
            const ant = team?.get(schema.name);
            const subagent = subagentEpoch
              ? ordinarySubagentDefinition(agent, schema.name)
              : undefined;
            // The adapter still removes the reader from the outbound request.
            // Retain its registered schema in the native scheduled transcript
            // so a timer firing does not look like a plugin uninstall.
            const brand = options.brandMedia?.definition(
              agent,
              schema.name,
              Boolean(retainBrandReader),
            );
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
          })
          .map((schema) =>
            schema.name === 'bash'
              ? {
                  ...schema,
                  description:
                    schema.description +
                    ' For the current employee workspace, omit workdir or pass ".". Use relative subdirectories within that workspace.',
                }
              : schema,
          ),
      };
    },
    { global: true, prepend: true },
  );
  installAccountEmployeeDispatchProof(ctx);
  if (options.antCollab) {
    // A request can be delayed or retried after assembly. DSH's logged
    // request is frozen. Refuse a stale team request before model dispatch.
    ctx.on(
      'llm/stream',
      async function* (request, next) {
        if (request.signal) offeredTeamTools.delete(request.signal);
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
        if (request.signal && !request.purpose && options.joinContextSections) {
          const retainedReturn = retainedTeamReturnSignals.get(request.signal);
          if (
            retainedReturn &&
            retainedReturn.agent.id === request.sessionId &&
            !dispatches.has(request.signal) &&
            options.teamReturnHistory?.(retainedReturn.agent) &&
            candidates.every((schema) =>
              retainedReturn.tools.some((prior) =>
                matchesSchema(schema, prior),
              ),
            )
          ) {
            yield* next();
            return;
          }
        }
        if (!request.signal || request.purpose) throw Error(unavailable);
        const proof = assemblies.get(request.signal);
        if (
          !proof ||
          proof.agent.id !== request.sessionId ||
          dispatches.has(request.signal)
        )
          throw Error(unavailable);
        let grant = await teamDisclosure(proof.agent, request.signal);
        const sameTeamGrant = (candidate: TeamProjection | undefined) =>
          candidate?.epoch === proof.epoch &&
          candidate.definitions === proof.definitions &&
          (options.waitForToolLease !== undefined ||
            candidate.lease === proof.lease);
        if (
          !sameTeamGrant(grant) &&
          usesToolLease(proof.agent) &&
          options.waitForToolLease &&
          !observeTeamLease(proof.agent).confirmed
        ) {
          if (proof.lease === undefined) {
            const liveTeam = await coalescedLiveTeam(
              proof.agent,
              request.signal,
            );
            if (liveTeam.status === 'granted') grant = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed')
              throw new AccountToolLeaseUnconfirmedError();
            else grant = undefined;
          } else {
            try {
              await options.waitForToolLease(proof.agent, request.signal);
              grant = leasedTeam(proof.agent);
            } catch (error) {
              if (!(error instanceof AccountToolLeaseUnconfirmedError))
                throw error;
              const liveTeam = await coalescedLiveTeam(
                proof.agent,
                request.signal,
              );
              if (liveTeam.status === 'granted') grant = liveTeam.grant;
              else if (liveTeam.status === 'unconfirmed') throw error;
              else grant = undefined;
            }
          }
        }
        if (!grant || !sameTeamGrant(grant)) {
          if (usesToolLease(proof.agent) && options.joinContextSections) {
            // The managed adapter projects the unavailable optional tools
            // and their contexts out of the journal's immutable request.
            yield* next();
            return;
          }
          throw Error(unavailable);
        }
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
          lease: grant.lease,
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
  async function projectCatalogLabels(
    agent: Agent,
    assistant: AssistantMessage | undefined,
    rows: ToolExecutionSuccess['value'][],
    epoch: string,
    signal: AbortSignal,
  ) {
    const origin = await readTeamHistory!(agent.id, agent.session, signal);
    const current = combineAccountHistory(origin.message(assistant?.id), {
      subagentEpoch: epoch,
    });
    return Promise.all(
      rows.map(async (row) => {
        if (
          !row ||
          typeof row !== 'object' ||
          !('kind' in row) ||
          row.kind !== 'child' ||
          !('id' in row) ||
          typeof row.id !== 'string' ||
          !('label' in row) ||
          typeof row.label !== 'string'
        )
          return row;
        const parent =
          'parent' in row && typeof row.parent === 'string'
            ? (row.parent as SessionId)
            : agent.id;
        const catalog =
          parent === agent.id
            ? origin
            : await readTeamHistory!(
                parent,
                ctx.agents.get(parent)?.session,
                signal,
              ).catch(() => {
                signal.throwIfAborted();
                return undefined;
              });
        if (
          catalog &&
          accountHistoryCovers(current, catalog.labelSource(row.id, row.label))
        )
          return row;
        return { ...row, label: '子智能体' };
      }),
    );
  }

  type PendingPresentPostExecute = {
    agent: Agent;
    joined: AbortController;
    supervision: Promise<void> | undefined;
    retiring: AbortController;
    unwatch: () => void;
    detachAbort: () => void;
  };
  const pendingPresentPostExecute = new Map<
    ToolExecution['token'],
    PendingPresentPostExecute
  >();
  const retiringPresentSupervisions = new Set<Promise<void>>();
  let disposed = false;
  const finishPresentPostExecute = (token: ToolExecution['token']) => {
    const handoff = pendingPresentPostExecute.get(token);
    if (!handoff) return Promise.resolve();
    pendingPresentPostExecute.delete(token);
    // Synchronously detach and abort retiring/joined before awaiting supervision
    // so parked delivery offers fail closed immediately on dispose/abort/result.
    handoff.detachAbort();
    handoff.retiring.abort();
    handoff.joined.abort();
    handoff.unwatch();
    const join = Promise.resolve(handoff.supervision).finally(() => {
      retiringPresentSupervisions.delete(join);
    });
    retiringPresentSupervisions.add(join);
    return join;
  };
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name !== 'present') return next();
    const handoff = pendingPresentPostExecute.get(exec.token);
    if (!handoff) return next();
    try {
      return await next();
    } finally {
      await finishPresentPostExecute(exec.token);
      await handoff.supervision;
    }
  });
  ctx.on('tools/result', (exec) => {
    if (exec.name !== 'present') return;
    void finishPresentPostExecute(exec.token);
  });
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      for (const [token, handoff] of [...pendingPresentPostExecute]) {
        if (handoff.agent === agent) void finishPresentPostExecute(token);
      }
    },
    { global: true },
  );
  ctx.effect(() => async () => {
    disposed = true;
    await Promise.all([
      ...[...pendingPresentPostExecute.keys()].map(finishPresentPostExecute),
      ...retiringPresentSupervisions,
    ]);
  });

  function committedAssistant(
    exec: ToolDispatchExecution,
    assistant?: AssistantMessage,
  ) {
    const calls = assistant?.content.filter(
      (block) => block.type === 'tool-call' && block.id === exec.callId,
    );
    return calls?.length === 1 &&
      calls[0]?.type === 'tool-call' &&
      calls[0].name === exec.name
      ? assistant
      : undefined;
  }

  const skillLoads = options.skillLoads;
  const skillDispatches = new WeakMap<
    ToolDispatchExecution,
    ExecuteSkillLoad
  >();
  if (skillLoads)
    ctx.on(
      'tools/execute',
      (exec, next) => {
        if (exec.name !== 'skill') return next();
        const assistant = exec.agent && assistants.get(exec.agent.session);
        // Serialize before the principal discovery hook and its initial scope read.
        return skillLoads.execute(
          exec,
          exec.signal,
          committedAssistant(exec, assistant)?.id,
          async (load) => {
            skillDispatches.set(exec, load);
            try {
              return await next();
            } finally {
              skillDispatches.delete(exec);
            }
          },
          () => failures?.noteDenied(exec),
        );
      },
      { prepend: true },
    );

  ctx.on('tools/execute', async (exec, next) => {
    const rejectBeforeDispatch = () => {
      noteGuardDenial(exec);
      throw Error(unavailable);
    };
    const access = approved(exec.agent, exec.name);
    if (!access) return rejectBeforeDispatch();
    const load = skillDispatches.get(exec);
    if (exec.name === 'skill' && skillLoads && !load) throw Error(unavailable);
    const previous = exec.signal;
    const assistant = assistants.get(access.agent.session);
    const committed = committedAssistant(exec, assistant);
    if (
      ((isAccountAntCollabTool(exec.name) || isSubagentTool(exec.name)) &&
        options.brandMedia?.hasProtectedContext(access.agent, previous)) ||
      (canTransferProtectedReply(exec.name) &&
        options.brandMedia?.blocksProtectedTransfer(access.agent, previous))
    ) {
      failures?.noteDenied(exec);
      throw Error(unavailable);
    }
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
      return rejectBeforeDispatch();
    const assembled = access.ant ? assemblies.get(previous) : undefined;
    if (access.ant) {
      // The rc.2 loop hands this step's signal to its queued tool calls.
      // A later explicit opt-in must not authorize a prior model's tools.
      if (
        assembled?.agent !== access.agent ||
        assembled.definitions.get(exec.name) !== access.definition
      )
        return rejectBeforeDispatch();
      if (readToolLease) {
        const offered = offeredTeamTools.get(previous);
        if (
          offered?.agent !== access.agent ||
          offered.epoch !== assembled.epoch ||
          offered.definitions.get(exec.name) !== access.definition ||
          !assistant ||
          committed !== assistant ||
          !offered.tools.some(
            (schema) =>
              schema.name === exec.name &&
              matchesSchema(schema, access.definition),
          )
        )
          return rejectBeforeDispatch();
      }
    }
    const authority = options.subagents?.authority;
    const childEpoch = authority?.childEpoch(access.agent.id);
    const epoch = childEpoch ?? (subagent ? subagent.epoch : undefined);
    const retiring = new AbortController();
    const joined = new AbortController();
    let supervision: Promise<void> | undefined;
    let handoffToPostExecute = false;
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
      const dispatchTeamTool = async (admitted: AbortSignal) => {
        exec.signal = admitted;
        if (!readTeamHistory || exec.name !== DEntryDelegationToolName)
          return dispatch();
        const journal = await readTeamHistory(
          access.agent.id,
          access.agent.session,
          admitted,
        );
        const source = journal.message(assistant?.id);
        if (source === false) throw Error(unavailable);
        if (!source) return dispatch();
        return accountTeamToolHistory.run(
          { agent: access.agent, callId: exec.callId, source },
          dispatch,
        );
      };
      const vocational =
        options.vocational?.definition(access.agent, exec.name) ===
        access.definition;
      const returning = vocational && returnAllowsTool(access.agent, exec.name);
      if (vocational)
        options.brandMedia?.assertVocationalAllowed(access.agent, previous);
      const observed =
        shell ||
        access.ant ||
        exec.name === 'web_search' ||
        exec.name === 'materials_project_query' ||
        exec.name === 'present' ||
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
      const assertCapability = async (readSignal: AbortSignal) => {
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
          if (
            live?.get(exec.name) !== access.definition ||
            (options.antCollab!.permitsTurnTools &&
              (!assembled ||
                !options.antCollab!.permitsTurnTools(
                  access.agent,
                  assembled.epoch,
                )))
          )
            return rejectBeforeDispatch();
        }
        if (vocational) {
          options.brandMedia?.assertVocationalAllowed(access.agent, previous);
          await options.vocational!.refresh(
            access.agent,
            readSignal,
            returning ? 'projection' : undefined,
          );
        }
      };
      const assertCurrent = async (readSignal: AbortSignal) => {
        const fresh = await options.readCurrent(access.agent, readSignal);
        readSignal.throwIfAborted();
        fresh.revoked.throwIfAborted();
        if (!isDeepStrictEqual(fresh.binding, binding))
          throw Error(unavailable);
        await assertCapability(readSignal);
        readSignal.throwIfAborted();
        fresh.revoked.throwIfAborted();
        if (approved(exec.agent, exec.name)?.definition !== access.definition)
          throw Error(unavailable);
      };
      const dispatch = async () => {
        exec.signal.throwIfAborted();
        active.throwIfAborted();
        // DSH passes an absolute path to ShellExecutor after resolving the
        // model's relative override. Only the raw argument can distinguish them.
        const args = exec.arguments;
        if (
          shell &&
          options.shellInputError &&
          args &&
          typeof args === 'object'
        ) {
          // The native Bash body consumes only its declared parameters. Reject
          // executor-only overrides before that body can silently omit them.
          assertSupportedShellFields(
            [
              'env',
              'stdin',
              'onExpiry',
              'sandboxPolicy',
              'sandboxMode',
              'stdoutMaxBytes',
            ].filter((field) => Object.hasOwn(args, field)),
            options.shellInputError,
          );
          if ('workdir' in args)
            normalizeShellWorkdir(
              binding.cwd,
              args.workdir,
              options.shellInputError,
            );
          if ('timeoutMs' in args)
            assertShellTimeout(args.timeoutMs, options.shellInputError);
        }
        const result = await (load ? load(next) : next());
        // A delivery-time denial can hide the result from the model but
        // cannot turn an uncertain side effect into a safe retry.
        failures?.noteOutcome(exec, result);
        return result;
      };
      if (vocational || epoch || access.ant) {
        // This capability check and dispatch share the read above. Supervision
        // and delivery still resolve a fresh binding.
        await assertCapability(AbortSignal.any([read, revoked]));
        read.throwIfAborted();
        active.throwIfAborted();
        if (approved(exec.agent, exec.name)?.definition !== access.definition)
          throw Error(unavailable);
      }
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
      let result: ToolExecutionResult;
      try {
        if (isScheduleMutation(exec.name)) {
          if (!scheduleDefinition) await assertCurrent(active);
          result = await dispatch();
          // Native persistence already owns a committed create. Keep the
          // canonical result when the next model leg loses its grant.
          if (
            exec.name === 'schedule_create' &&
            !result.isError &&
            committedScheduleId(result.value, exec.name, undefined)
          )
            return result;
        } else
          result = options.brandMedia?.requiresGrant(exec.name, exec.arguments)
            ? await options.brandMedia.execute(
                access.agent,
                previous,
                active,
                dispatch,
                () => failures?.noteDenied(exec, { signal: previous }),
              )
            : access.ant
              ? await options.antCollab!.executeTool(
                  access.agent,
                  exec.name,
                  active,
                  dispatchTeamTool,
                )
              : subagent
                ? await options.subagents!.authority.execute(
                    access.agent,
                    subagent.epoch,
                    exec.name,
                    dispatch,
                  )
                : shell
                  ? await options.current.run(
                      { binding, signal: active },
                      dispatch,
                    )
                  : await dispatch();
        if (
          subagent &&
          exec.name === 'list_agents' &&
          !result.isError &&
          Array.isArray(result.value)
        ) {
          const nativeRows = result.value;
          const teamRows = readTeamHistory
            ? await projectCatalogLabels(
                access.agent,
                assistant,
                nativeRows,
                subagent.epoch,
                active,
              )
            : nativeRows;
          const rows =
            (await options.skillLoads?.projectAgentLabels(
              exec,
              access.agent,
              committed?.id,
              teamRows,
              active,
            )) ?? teamRows;
          if (rows.some((row, index) => row !== nativeRows[index]))
            result = { ...result, value: rows };
        }
        if (
          options.skillLoads &&
          !result.isError &&
          (exec.name === 'schedule_list' || exec.name === 'schedule_update')
        )
          result = {
            ...result,
            value: options.skillLoads.projectScheduleCatalog(
              exec,
              access.agent,
              committed?.id,
              result.value,
            ),
          };
      } finally {
        // present keeps supervision live through post-dispatch assertCurrent into
        // tools/post-execute; errors and aborts clean up in the outer finally.
        if (exec.name !== 'present') {
          joined.abort();
          await supervision;
        }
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
      active.throwIfAborted();
      if (
        exec.name === 'present' &&
        !result.isError &&
        !active.aborted &&
        !disposed
      ) {
        // Keep the guard's retiring signal and authority supervision alive
        // across tools/execute -> tools/post-execute so observeNativeDeliveries
        // can hand off captured bytes and await Worker reconciliation while
        // mid-delivery revocation still aborts the pending offer immediately.
        handoffToPostExecute = true;
        const onActiveAbort = () => {
          void finishPresentPostExecute(exec.token);
        };
        active.addEventListener('abort', onActiveAbort, { once: true });
        pendingPresentPostExecute.set(exec.token, {
          agent: access.agent,
          joined,
          supervision,
          retiring,
          unwatch,
          detachAbort: () => active.removeEventListener('abort', onActiveAbort),
        });
        if (active.aborted) {
          void finishPresentPostExecute(exec.token);
        }
      }
      return result;
    } finally {
      exec.signal = previous;
      if (!handoffToPostExecute) {
        joined.abort();
        await supervision;
        retiring.abort();
        unwatch();
      }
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
    const join = options.joinContextSections;
    const agent = request.sessionId
      ? ctx.get('agents')?.get(request.sessionId)
      : undefined;
    const visibility = toolVisibility(agent, request.sessionId);
    const { turn, automated, aiRoot } = visibility;
    const protectGoalHistory =
      turn === 'goal' || Boolean(agent && goalRound(agent));
    const special = automated || aiRoot;
    // A4 validates the current human's own conversation for mixed compaction.
    // Replay without that authority checks the original sources.
    const humanCompaction =
      request.purpose === 'compaction' &&
      (turn === 'human' || turn === 'mixed');
    const strip =
      special ||
      (options.readToolTurn &&
        !humanCompaction &&
        (turn !== 'human' || request.purpose === 'session-title'));
    const original = request;
    const signal = request.signal ?? options.lifetime;
    const session = agent?.session;
    const events =
      session?.snapshotEvents?.() ??
      (request.sessionId &&
      request.messages.some(
        ({ role }) => role === 'assistant' || role === 'tool',
      )
        ? (
            await ctx
              .get('sessionController')
              ?.inspect(request.sessionId, signal)
          )?.events
        : undefined);
    const readTeamReturn = options.teamReturnHistory;
    const teamReturn =
      !special && !request.purpose && agent
        ? readTeamReturn?.(agent)
        : undefined;
    const vocationalReturn =
      !request.purpose && agent && activeVocationalReturn(agent);
    const offeredReturnTools = new Set(
      vocationalReturn
        ? request.tools?.flatMap((schema) => {
            const definition = options.vocational?.definition(
              agent,
              schema.name,
            );
            return definition &&
              returnAllowsTool(agent, schema.name) &&
              matchesSchema(schema, definition)
              ? [schema.name]
              : [];
          })
        : [],
    );
    const allowsVocational = (name: string) => offeredReturnTools.has(name);
    const returnReplies = new Set<string>();
    if (vocationalReturn && events) {
      let turnNumber: number | undefined;
      let returnTurn: number | undefined;
      for (const event of events) {
        if (event.type === 'turn/start') turnNumber = event.data.turn;
        if (
          event.type === 'user/message' &&
          event.data.id === vocationalReturn.notice.id
        )
          returnTurn = turnNumber;
        if (
          event.type === 'assistant/message' &&
          event.data.turn === returnTurn
        )
          returnReplies.add(event.data.message.id);
      }
    }
    let toolFeedback: readonly string[] | undefined;
    if (events)
      request = redactAccountToolDenials(
        request,
        events,
        'Error: ' + unavailable,
        {
          replies: returnReplies,
          accept(text) {
            toolFeedback = text;
          },
        },
      );
    const filterDerivedHistory = Boolean(
      special || turn === 'mixed' || vocationalReturn,
    );
    const protectedHistory =
      strip &&
      filterDerivedHistory &&
      request.sessionId &&
      request.purpose !== 'session-title' &&
      events;
    if (strip) {
      request = withoutHumanAccountTools(
        request,
        filterDerivedHistory || request.purpose === 'session-title',
        protectedHistory
          ? readAccountToolDisclosure(
              protectedHistory,
              (name, _args, assistantId) =>
                requiresHumanAccountInput(name) &&
                (!allowsVocational(name) || !returnReplies.has(assistantId)),
              protectGoalHistory ? 'goal' : 'human-tools',
              undefined,
              vocationalReturn ? 'Error: ' + unavailable : undefined,
            )
          : undefined,
        allowsVocational,
        returnReplies,
      );
    }
    function completeRequest(
      outgoing: GenerateOptions,
      grants: readonly (string | undefined)[],
    ) {
      if (!agent || outgoing.purpose) return outgoing;
      if (
        ctx.get('agents')?.get(agent.id) !== agent ||
        !isDeepStrictEqual(visibility, toolVisibility(agent)) ||
        teamReturn?.notice.id !==
          ((!special && readTeamReturn?.(agent)) || undefined)?.notice.id
      )
        throw Error(unavailable);
      if (toolFeedback)
        outgoing = {
          ...outgoing,
          messages: [
            ...outgoing.messages,
            {
              role: 'user',
              content: toolFeedback.map((text) => ({
                type: 'text' as const,
                text,
              })),
            },
          ],
        };
      return (
        failures?.projectRequest(
          agent,
          outgoing,
          [turn, teamReturn?.notice.id, ...offeredReturnTools, ...grants],
          Boolean(vocationalReturn),
        ) ?? outgoing
      );
    }
    if (!join || (!options.antCollab && !options.subagents))
      return request === original && !agent
        ? undefined
        : { request, completeRequest };
    if (request.signal && !request.purpose)
      subagentDispatches.delete(request.signal);
    const dispatch =
      !special && !request.purpose && request.signal
        ? dispatches.get(request.signal)
        : undefined;
    if (dispatch && dispatch.agent.id !== request.sessionId)
      throw Error(unavailable);
    let currentTeam: TeamProjection | undefined = dispatch?.lease
      ? leasedTeam(dispatch.agent)
      : undefined;
    let active: TeamDispatch | undefined = dispatch;
    if (
      dispatch?.lease &&
      (currentTeam?.epoch !== dispatch.epoch ||
        currentTeam.definitions !== dispatch.definitions ||
        (options.waitForToolLease === undefined &&
          currentTeam.lease !== dispatch.lease))
    ) {
      if (
        options.waitForToolLease &&
        !observeTeamLease(dispatch.agent).confirmed
      ) {
        try {
          await options.waitForToolLease(dispatch.agent, signal);
          currentTeam = leasedTeam(dispatch.agent);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          const liveTeam = await coalescedLiveTeam(dispatch.agent, signal);
          if (liveTeam.status === 'granted') currentTeam = liveTeam.grant;
          else if (liveTeam.status === 'unconfirmed') throw error;
          else currentTeam = undefined;
        }
        active =
          currentTeam?.epoch === dispatch.epoch &&
          currentTeam.definitions === dispatch.definitions
            ? {
                ...dispatch,
                lease: currentTeam.lease,
                revoked: currentTeam.signal,
              }
            : undefined;
      } else {
        active = undefined;
      }
    } else if (dispatch?.lease && currentTeam) {
      active = {
        ...dispatch,
        lease: currentTeam.lease,
        revoked: currentTeam.signal,
      };
    } else if (dispatch && !dispatch.lease) {
      const teamState = observeTeamLease(dispatch.agent);
      if (teamState.confirmed) {
        const liveTeam = leasedTeam(dispatch.agent);
        active =
          liveTeam?.epoch === dispatch.epoch &&
          liveTeam.definitions === dispatch.definitions
            ? {
                ...dispatch,
                lease: liveTeam.lease,
                revoked: liveTeam.signal,
              }
            : undefined;
      }
    }
    if (
      active &&
      options.antCollab?.permitsTurnTools?.(active.agent, active.epoch) ===
        false
    )
      active = undefined;
    if (active?.lease && nativeSubagent && !nativeSubagent.tools) {
      const fresh = await options.antCollab!.liveGrant(
        active.agent,
        request.signal ?? options.lifetime,
      );
      active =
        fresh?.epoch === active.epoch &&
        fresh.definitions === active.definitions
          ? { ...active, lease: undefined }
          : undefined;
    }
    let history =
      readTeamHistory && request.sessionId
        ? await readTeamHistory(request.sessionId, session, signal)
        : undefined;
    const compactionAgent =
      !special && request.purpose === 'compaction' ? agent : undefined;
    const parentId = agent?.session.header.parentSession;
    const parent =
      !special && history?.hasHistory && parentId && nativeSubagent?.epoch
        ? ctx.agents.get(parentId)
        : undefined;
    // An ordinary native fork can replay the root's history, under the
    // exact root Team grant in addition to its own child grant.
    const ordinaryCompaction =
      compactionAgent && usesToolLease(compactionAgent)
        ? compactionAgent
        : undefined;
    const historyOwner =
      agent &&
      parent &&
      usesToolLease(parent) &&
      ctx.agents.isOwnedBy(agent.id, parent)
        ? parent
        : (ordinaryCompaction ??
          (!special &&
          request.purpose !== 'session-title' &&
          agent &&
          usesToolLease(agent) &&
          options.waitForToolLease
            ? agent
            : undefined));
    const subagentAssembly =
      !special && request.signal
        ? subagentAssemblies.get(request.signal)
        : undefined;
    let fallbackHistoryTeam: TeamProjection | undefined;
    let fallbackHistorySubagentEpoch: string | undefined;
    let fallbackHistorySubagentChecked = false;
    if (
      historyOwner &&
      history?.hasHistory &&
      request.sessionId &&
      readTeamHistory
    ) {
      const historyProtected = requestHasProtectedHistory(
        history,
        request.messages,
      );
      const subagentAlreadyFellBack =
        subagentAssembly !== undefined &&
        subagentAssembly.lease === undefined &&
        subagentAssembly.agent === historyOwner;
      const needsOriginWait = Boolean(history.waitingForOrigins);
      const needsTeamWait =
        historyProtected.team &&
        !(active && historyOwner === agent) &&
        !observeTeamLease(historyOwner).confirmed;
      const needsSubagentWait =
        historyProtected.subagent &&
        Boolean(options.subagents?.authority) &&
        request.purpose !== 'session-title' &&
        !readToolLease?.(historyOwner, 'subagent');
      const needsLeaseWait =
        !options.waitForToolLease ||
        needsOriginWait ||
        needsTeamWait ||
        (needsSubagentWait && !subagentAlreadyFellBack);
      if (needsLeaseWait) {
        try {
          await options.waitForToolLease?.(historyOwner, signal);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          if (historyProtected.waitingForOrigins && historyProtected.unproven)
            throw error;
          if (
            historyProtected.team &&
            options.antCollab &&
            !observeTeamLease(historyOwner).confirmed
          ) {
            const liveTeam = await coalescedLiveTeam(
              historyOwner,
              signal,
              historyProtected.teamEpochs,
            );
            if (liveTeam.status === 'granted')
              fallbackHistoryTeam = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed') throw error;
          }
          if (
            historyProtected.subagent &&
            options.subagents?.authority &&
            request.purpose !== 'session-title' &&
            !readToolLease?.(historyOwner, 'subagent')
          ) {
            const liveSubagent = await coalescedLiveSubagent(
              historyOwner,
              signal,
            );
            fallbackHistorySubagentChecked = true;
            if (liveSubagent.status === 'granted')
              fallbackHistorySubagentEpoch = liveSubagent.epoch;
            else if (liveSubagent.status === 'unconfirmed') throw error;
          }
        }
        history = await readTeamHistory(request.sessionId, session, signal);
      } else if (needsSubagentWait && subagentAlreadyFellBack) {
        const liveSubagent = await coalescedLiveSubagent(historyOwner, signal);
        fallbackHistorySubagentChecked = true;
        if (liveSubagent.status === 'granted')
          fallbackHistorySubagentEpoch = liveSubagent.epoch;
        else if (liveSubagent.status === 'unconfirmed')
          throw new AccountToolLeaseUnconfirmedError();
      }
    }
    const grant =
      compactionAgent && options.antCollab?.mountGrant(compactionAgent);
    const authorizedHistory =
      historyOwner &&
      history?.hasHistory &&
      (observeTeamLease(historyOwner).confirmed
        ? leasedTeam(historyOwner)
        : (leasedTeam(historyOwner) ?? fallbackHistoryTeam));
    const historyProof = historyOwner &&
      authorizedHistory && {
        ...authorizedHistory,
        agent: historyOwner,
        revoked: authorizedHistory.signal,
      };
    const dispatchProof =
      active ||
      (compactionAgent &&
        grant &&
        (await isTeamCompaction?.(compactionAgent.id, signal)) && {
          agent: compactionAgent,
          epoch: grant.epoch,
          definitions: grant.definitions,
          revoked: grant.signal,
          lease: undefined,
        });
    if (dispatchProof && dispatchProof.agent.id !== request.sessionId)
      throw Error(unavailable);
    const subagents = options.subagents?.authority;
    const requiredSubagentEpoch = special ? undefined : nativeSubagent?.epoch;
    let subagentEpoch =
      requiredSubagentEpoch ??
      (nativeSubagent?.tools ? subagentAssembly?.epoch : undefined);
    const optionalSubagentLease = requiredSubagentEpoch
      ? undefined
      : subagentAssembly?.lease;
    const optionalEpoch =
      optionalSubagentLease ||
      (options.waitForToolLease !== undefined &&
        !requiredSubagentEpoch &&
        subagentAssembly &&
        usesToolLease(subagentAssembly.agent))
        ? subagentEpoch
        : undefined;
    function optionalSubagentCurrent(epoch: string) {
      subagentAssembly?.revocation?.throwIfAborted();
      const agent = subagentAssembly?.agent;
      const current =
        agent && agent.id === request.sessionId
          ? readToolLease?.(agent, 'subagent')
          : undefined;
      if (
        current &&
        !current.signal.aborted &&
        (current.blocked || current.epoch !== epoch)
      )
        throw Error(accountSubagentGrantRevoked);
      if (options?.waitForToolLease !== undefined)
        return Boolean(
          current &&
          !current.signal.aborted &&
          !current.blocked &&
          current.epoch === epoch,
        );
      return (
        current?.signal === optionalSubagentLease &&
        !optionalSubagentLease?.aborted
      );
    }
    const assertSubagent = async (epoch: string, signal: AbortSignal) => {
      if (
        !request.sessionId ||
        !subagents ||
        (await subagents.readGrant(request.sessionId, signal)) !== epoch
      )
        throw Error(accountSubagentGrantRevoked);
    };
    let optionalSubagentLiveConfirmed = false;
    if (optionalEpoch) {
      if (!optionalSubagentCurrent(optionalEpoch)) {
        if (
          options.waitForToolLease &&
          subagentAssembly &&
          !subagentAssembly.revocation?.aborted &&
          !readToolLease?.(subagentAssembly.agent, 'subagent')
        ) {
          if (
            fallbackHistorySubagentChecked &&
            subagentAssembly.agent === historyOwner
          ) {
            if (fallbackHistorySubagentEpoch === optionalEpoch) {
              optionalSubagentLiveConfirmed = true;
            } else {
              throw Error(accountSubagentGrantRevoked);
            }
          } else if (optionalSubagentLease === undefined) {
            const liveSubagent = await coalescedLiveSubagent(
              subagentAssembly.agent,
              signal,
            );
            if (
              liveSubagent.status === 'granted' &&
              liveSubagent.epoch === optionalEpoch
            ) {
              optionalSubagentLiveConfirmed = true;
            } else if (liveSubagent.status === 'unconfirmed') {
              throw new AccountToolLeaseUnconfirmedError();
            } else {
              throw Error(accountSubagentGrantRevoked);
            }
          } else {
            try {
              await options.waitForToolLease(subagentAssembly.agent, signal);
            } catch (error) {
              if (!(error instanceof AccountToolLeaseUnconfirmedError))
                throw error;
              const liveSubagent = await coalescedLiveSubagent(
                subagentAssembly.agent,
                signal,
              );
              if (
                liveSubagent.status === 'granted' &&
                liveSubagent.epoch === optionalEpoch
              ) {
                optionalSubagentLiveConfirmed = true;
              } else if (liveSubagent.status === 'unconfirmed') {
                throw error;
              } else {
                throw Error(accountSubagentGrantRevoked);
              }
            }
          }
          if (!optionalSubagentLiveConfirmed) {
            const refreshed = readToolLease?.(
              subagentAssembly.agent,
              'subagent',
            );
            if (
              refreshed &&
              !refreshed.signal.aborted &&
              !refreshed.blocked &&
              refreshed.epoch === optionalEpoch
            ) {
              // Renewed via live lease; leave optionalSubagentLiveConfirmed
              // false so finalize() and assertCurrent() keep checking the lease.
            } else if (refreshed && !refreshed.signal.aborted) {
              throw Error(accountSubagentGrantRevoked);
            } else {
              subagentEpoch = undefined;
            }
          }
        } else {
          subagentEpoch = undefined;
        }
      }
    } else if (subagentEpoch) {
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
          !(error instanceof DOMException && error.name === 'TimeoutError') ||
          (options.waitForToolLease !== undefined &&
            requestHasProtectedHistory(history, request.messages).subagent)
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
    const historySubagentLease =
      !special &&
      history?.hasHistory &&
      agent &&
      usesToolLease(agent) &&
      request.purpose !== 'session-title'
        ? readToolLease?.(agent, 'subagent')
        : undefined;
    const ownerSubagentLease =
      historyOwner && historyOwner !== agent
        ? readToolLease?.(historyOwner, 'subagent')
        : historySubagentLease;
    const historyLeaseEpoch =
      ownerSubagentLease && !ownerSubagentLease.signal.aborted
        ? !ownerSubagentLease.blocked
          ? (ownerSubagentLease.epoch ?? undefined)
          : undefined
        : fallbackHistorySubagentEpoch;
    const currentTeamReturn =
      !special && request.purpose !== 'session-title' && agent
        ? (teamReturn ?? readTeamReturn?.(agent))
        : undefined;
    let restoreNotice:
      | { notice: ActiveAccountTeamReturn['notice']; checkpoint: string }
      | undefined;
    if (
      currentTeamReturn &&
      session &&
      !request.purpose &&
      !request.messages.some(({ id }) => id === currentTeamReturn.notice.id)
    ) {
      const checkpoint = accountHistoryCheckpoint(
        session,
        currentTeamReturn.notice.id,
      );
      if (!checkpoint || !request.messages.some(({ id }) => id === checkpoint))
        throw Error(unavailable);
      restoreNotice = { notice: currentTeamReturn.notice, checkpoint };
    }
    const team = dispatchProof || historyProof;
    const liveTeamLease = team
      ? readToolLease?.(team.agent, 'team')
      : undefined;
    if (team && liveTeamLease && !liveTeamLease.signal.aborted) {
      if (liveTeamLease.epoch === null) lastKnownTeamHistory.delete(team.agent);
      else
        lastKnownTeamHistory.set(team.agent, {
          epoch: liveTeamLease.epoch,
          history: liveTeamLease.teamHistory,
        });
    }
    const retainedTeamHistory =
      team && !(liveTeamLease && !liveTeamLease.signal.aborted)
        ? readToolLease?.(team.agent, 'team-last-history')
        : undefined;
    const excludedTeamHistory = team
      ? liveTeamLease && !liveTeamLease.signal.aborted
        ? liveTeamLease.teamHistory
        : retainedTeamHistory?.retainedHistory &&
            retainedTeamHistory.epoch === team.epoch
          ? retainedTeamHistory.teamHistory
          : lastKnownTeamHistory.get(team.agent)?.epoch === team.epoch
            ? lastKnownTeamHistory.get(team.agent)?.history
            : undefined
      : undefined;
    const historyProjection = history && {
      journal: history,
      current: {
        teamEpoch: (team || undefined)?.epoch,
        subagentEpoch: subagentEpoch ?? historyLeaseEpoch,
      },
      activeReturn: currentTeamReturn?.claims,
      restoreNotice,
      excludedTeamHistory,
      allowsReturnHistory(revision: number | undefined) {
        return !!(
          team &&
          options.antCollab?.allowsReturnHistory(
            team.agent,
            team.epoch,
            revision,
          )
        );
      },
    };
    let omitTeamHistory = false;
    const project = () =>
      projectTeamModelRequest(
        request,
        active ? active.tools : [],
        join,
        subagentSchemas,
        historyProjection && { ...historyProjection, omitTeamHistory },
      );
    let projected = project();
    if (
      (projected.used.teamSubjects || projected.used.teamReturns) &&
      Buffer.byteLength(JSON.stringify(projected.used)) >
        accountTeamHistoryReferenceLimit - 1024
    ) {
      omitTeamHistory = true;
      projected = project();
    }
    const initialChildMessage = history?.pendingInitialChildMessage;
    if (history && initialChildMessage && request.purpose !== 'session-title') {
      const presented = (id: string) =>
        projected.request.messages.some((message) => message.id === id);
      const checkpoint =
        session && accountHistoryCheckpoint(session, initialChildMessage);
      const coversInitial =
        checkpoint &&
        presented(checkpoint) &&
        accountHistoryCovers(
          history.message(checkpoint),
          history.message(initialChildMessage),
        );
      const compactingInitial = request.messages.some(
        ({ id }) =>
          id === initialChildMessage || (checkpoint && id === checkpoint),
      );
      if (
        (!request.purpose || compactingInitial) &&
        !presented(initialChildMessage) &&
        !coversInitial
      )
        throw Error(unavailable);
    }
    options.brandMedia?.noteTeamProjection(original, projected.request);
    return {
      request: projected.request,
      completeRequest,
      finalize(final: GenerateOptions) {
        const brandMediaGrant = brandMediaHistoryGrants.get(final);
        let appendBrandMediaMemory: ((digest: string) => void) | undefined;
        const brandHistoryProjected = projectedBrandRequests.has(final);
        if (
          agent &&
          request.signal &&
          options.brandMedia?.hasProtectedContext(agent, request.signal)
        ) {
          const keep = ({ name }: ToolSchema) =>
            !isAccountAntCollabTool(name) && !isSubagentTool(name);
          final = {
            ...final,
            ...(final.tools && { tools: final.tools.filter(keep) }),
            ...(final.toolHistory && {
              toolHistory: {
                ...final.toolHistory,
                tools: final.toolHistory.tools.filter(keep),
              },
            }),
          };
        }
        // BrandMedia can remove both earlier disclosures and proposed tools.
        // Authorize the messages and record the schemas that actually leave.
        const finalTeam = active?.tools.filter((schema) =>
          final.tools?.includes(schema),
        );
        const disclosed = projected.disclosedHistory(final.messages);
        const currentSubagentLease = agent
          ? readToolLease?.(agent, 'subagent')
          : undefined;
        if (
          optionalEpoch !== undefined &&
          optionalSubagentLiveConfirmed &&
          subagentEpoch === optionalEpoch &&
          currentSubagentLease &&
          !currentSubagentLease.signal.aborted &&
          (currentSubagentLease.blocked ||
            currentSubagentLease.epoch !== optionalEpoch)
        )
          throw Error(accountSubagentGrantRevoked);
        const lostOptional =
          optionalEpoch !== undefined &&
          !optionalSubagentLiveConfirmed &&
          subagentEpoch === optionalEpoch &&
          (subagentSchemas.some(
            (schema) =>
              final.tools?.includes(schema) ||
              final.toolHistory?.tools.includes(schema),
          ) ||
            disclosed.subagentEpoch === optionalEpoch) &&
          !optionalSubagentCurrent(optionalEpoch) &&
          !(
            options.waitForToolLease !== undefined &&
            currentSubagentLease === undefined
          );
        const historyLiveSubagentLease = historyOwner
          ? readToolLease?.(historyOwner, 'subagent')
          : currentSubagentLease;
        if (
          !requiredSubagentEpoch &&
          historyLeaseEpoch !== undefined &&
          historySubagentLease === undefined &&
          disclosed.subagentEpoch === historyLeaseEpoch &&
          historyLiveSubagentLease &&
          !historyLiveSubagentLease.signal.aborted &&
          (historyLiveSubagentLease.blocked ||
            historyLiveSubagentLease.epoch !== historyLeaseEpoch)
        )
          throw Error(accountSubagentGrantRevoked);
        const needsHistoricalSubagentLease =
          !requiredSubagentEpoch &&
          historyLeaseEpoch !== undefined &&
          historySubagentLease !== undefined &&
          disclosed.subagentEpoch === historyLeaseEpoch;
        if (needsHistoricalSubagentLease) {
          historySubagentLease?.revocation?.throwIfAborted();
          if (
            historyLiveSubagentLease &&
            !historyLiveSubagentLease.signal.aborted &&
            (historyLiveSubagentLease.blocked ||
              historyLiveSubagentLease.epoch !== historyLeaseEpoch)
          )
            throw Error(accountSubagentGrantRevoked);
        }
        const lostHistory =
          needsHistoricalSubagentLease &&
          (options.waitForToolLease !== undefined
            ? Boolean(
                currentSubagentLease &&
                (currentSubagentLease.signal.aborted ||
                  currentSubagentLease.blocked ||
                  currentSubagentLease.epoch !== historyLeaseEpoch),
              )
            : historySubagentLease?.signal.aborted ||
              !agent ||
              currentSubagentLease?.signal !== historySubagentLease?.signal);
        let candidate = projected;
        let outgoing = final;
        if (lostOptional || lostHistory) {
          candidate = projectTeamModelRequest(
            final,
            finalTeam ?? [],
            join,
            [],
            historyProjection && {
              ...historyProjection,
              current: {
                ...historyProjection.current,
                subagentEpoch: undefined,
              },
              restoreNotice: undefined,
              omitTeamHistory,
            },
          );
          const keep = (schema: ToolSchema) =>
            !subagentSchemas.includes(schema);
          outgoing = {
            ...final,
            messages: candidate.request.messages,
            ...(final.tools && { tools: final.tools.filter(keep) }),
            ...(final.toolHistory && {
              toolHistory: {
                ...final.toolHistory,
                tools: final.toolHistory.tools.filter(keep),
              },
            }),
          };
        }
        const finalSubagent = subagentSchemas.filter((schema) =>
          outgoing.tools?.includes(schema),
        );
        const outbound = projectModelToolPolicy(
          outgoing,
          finalTeam?.some(({ name }) => name !== DEntryDelegationToolName) ??
            false,
          finalSubagent.some(({ name }) => name === 'subagent'),
        );
        const used =
          outbound.messages === final.messages
            ? disclosed
            : candidate.disclosedHistory(outbound.messages);
        const inToolHistory = (schema: ToolSchema) =>
          outgoing.toolHistory?.tools.includes(schema);
        const needsTeam =
          used.teamEpoch ||
          compactionAgent ||
          finalTeam?.length ||
          active?.tools.some(inToolHistory);
        const proof =
          (needsTeam && dispatchProof) ||
          (used.teamEpoch ? historyProof : undefined);
        const admittedSubagentEpoch =
          requiredSubagentEpoch ??
          (finalSubagent.length || subagentSchemas.some(inToolHistory)
            ? subagentEpoch
            : undefined) ??
          used.subagentEpoch;
        const subagentRevocation =
          admittedSubagentEpoch &&
          (admittedSubagentEpoch === optionalEpoch
            ? subagentAssembly?.revocation
            : admittedSubagentEpoch === historyLeaseEpoch
              ? historySubagentLease?.revocation
              : undefined);
        const teamRevocation = (proof || undefined)?.revoked;
        const revoked =
          teamRevocation && subagentRevocation
            ? AbortSignal.any([teamRevocation, subagentRevocation])
            : teamRevocation || subagentRevocation;
        const admittedHistory = combineAccountHistory(
          used,
          request.purpose ? undefined : currentTeamReturn?.claims,
        );
        if (admittedHistory === false) throw Error(unavailable);
        return {
          request: outbound,
          ...(readToolLease &&
            !request.purpose && { validateToolCallIds: true as const }),
          ...(admittedSubagentEpoch && {
            subagentGrantEpoch: admittedSubagentEpoch,
          }),
          ...(proof &&
            used.teamSubjects?.length && {
              teamHistorySubjects: used.teamSubjects,
            }),
          ...(proof &&
            used.teamReturns?.length && {
              teamHistoryReturns: used.teamReturns,
            }),
          ...(proof && { grantEpoch: proof.epoch }),
          ...(options.preparedTeamIntent &&
            finalTeam?.some(
              ({ name }) => name === DEntryDelegationToolName,
            ) && { delegationOffered: true as const }),
          ...(revoked && { revoked }),
          ...((proof || admittedSubagentEpoch) && {
            async assertCurrent(signal: AbortSignal) {
              signal.throwIfAborted();
              const optionalStillLeased =
                admittedSubagentEpoch &&
                admittedSubagentEpoch === optionalEpoch &&
                !optionalSubagentLiveConfirmed
                  ? optionalSubagentCurrent(optionalEpoch)
                  : false;
              let historyStillLeased = false;
              if (
                admittedSubagentEpoch &&
                !requiredSubagentEpoch &&
                historySubagentLease &&
                historyLeaseEpoch === admittedSubagentEpoch
              ) {
                historySubagentLease.revocation?.throwIfAborted();
                const currentSubagent = agent
                  ? readToolLease?.(agent, 'subagent')
                  : undefined;
                if (
                  currentSubagent &&
                  !currentSubagent.signal.aborted &&
                  (currentSubagent.blocked ||
                    currentSubagent.epoch !== admittedSubagentEpoch)
                )
                  throw Error(accountSubagentGrantRevoked);
                historyStillLeased = Boolean(
                  currentSubagent &&
                  !currentSubagent.signal.aborted &&
                  !currentSubagent.blocked &&
                  currentSubagent.epoch === admittedSubagentEpoch &&
                  (options.waitForToolLease !== undefined ||
                    currentSubagent.signal === historySubagentLease.signal),
                );
              }
              const shouldAssertSubagent =
                options.waitForToolLease !== undefined
                  ? !optionalStillLeased && !historyStillLeased
                  : (!optionalSubagentLease || optionalSubagentLiveConfirmed) &&
                    (requiredSubagentEpoch ||
                      !historySubagentLease ||
                      historyLeaseEpoch !== admittedSubagentEpoch);
              if (admittedSubagentEpoch && shouldAssertSubagent)
                await assertSubagent(admittedSubagentEpoch, signal);
              if (!proof) return;
              // A5 checks this exact epoch under the first-write authority
              // lock, including when the Guest's subscription has a gap.
              let teamStillLeased = Boolean(
                proof.lease && !proof.lease.aborted,
              );
              if (!teamStillLeased) {
                const renewed = readToolLease?.(proof.agent, 'team');
                if (
                  renewed &&
                  !renewed.signal.aborted &&
                  !renewed.mounting?.()
                ) {
                  if (
                    renewed.blocked ||
                    renewed.epoch !== proof.epoch ||
                    !isDeepStrictEqual(renewed.teamHistory, excludedTeamHistory)
                  )
                    throw Error(unavailable);
                  teamStillLeased = Boolean(
                    proof.lease && options.waitForToolLease !== undefined,
                  );
                }
              }
              const current = teamStillLeased
                ? options.antCollab!.mountGrant(proof.agent)
                : await options.antCollab!.liveGrant(proof.agent, signal);
              if (
                current?.epoch !== proof.epoch ||
                current.definitions !== proof.definitions
              )
                throw Error(unavailable);
            },
          }),
          recordDispatch() {
            if (request.signal && !request.purpose) {
              if (active && finalTeam?.length)
                offeredTeamTools.set(request.signal, {
                  ...active,
                  tools: finalTeam,
                });
              if (subagentAssembly && subagentEpoch && finalSubagent.length)
                subagentDispatches.set(request.signal, {
                  ...subagentAssembly,
                  tools: finalSubagent,
                });
            }
            if (!session || !history || request.purpose === 'session-title')
              return;
            const protectedKinds: DisclosureKind[] = [];
            if (protectedHistory && !vocationalReturn) {
              protectedKinds.push(protectGoalHistory ? 'goal' : 'human-tools');
            }
            if (brandHistoryProjected) protectedKinds.push('brand-media');
            const brandCompaction =
              brandHistoryProjected && request.purpose === 'compaction';
            const recordDisclosure =
              protectedKinds.length > 0 ||
              brandMediaGrant ||
              request.purpose === 'compaction';
            const teamTools =
              active && finalTeam?.length
                ? {
                    epoch: active.epoch,
                    names: finalTeam.map(({ name }) => name),
                  }
                : undefined;
            const subagentTools =
              subagentEpoch && finalSubagent.length
                ? {
                    epoch: subagentEpoch,
                    names: finalSubagent.map(({ name }) => name),
                  }
                : undefined;
            const recordsHistory =
              history.hasHistory ||
              admittedHistory?.teamEpoch ||
              admittedHistory?.subagentEpoch ||
              teamTools ||
              subagentTools ||
              recordDisclosure;
            const recordsMemory = !request.purpose;
            if (!recordsHistory && !recordsMemory) return;
            const record = history.prove(
              request.purpose ?? 'assistant',
              admittedHistory ?? {},
              teamTools,
              subagentTools,
            );
            if (record) {
              const proved =
                record.phase !== 'relay' && recordDisclosure
                  ? ({
                      ...record,
                      protectedKinds,
                      disclosurePolicy: accountDisclosurePolicy,
                      ...(brandMediaGrant && { brandMediaGrant }),
                      ...(brandCompaction && {
                        brandMediaCompaction: brandMediaCompactionPolicy,
                      }),
                    } as const)
                  : record;
              if (recordsHistory)
                options.appendAccountHistory?.(session, proved);
              if (record.phase === 'assistant' && recordsMemory)
                appendBrandMediaMemory = (modelMemoryDigest) => {
                  const stamped = {
                    ...proved,
                    disclosurePolicy: accountDisclosurePolicy,
                    modelMemoryDigest,
                  } as const;
                  options.appendAccountHistory?.(session, stamped);
                  appendBrandMediaMemory = undefined;
                };
            }
          },
          recordBrandMediaMemory(
            digest: string | undefined,
            messages?: GenerateOptions['messages'],
          ) {
            if (agent && !request.purpose && messages)
              failures?.recordModelMemory(
                agent,
                request.signal,
                digest,
                messages,
              );
            if (digest) appendBrandMediaMemory?.(digest);
          },
        };
      },
    };
  };
}

export async function installAccountEmployeeTools(
  ctx: Context,
  input: {
    modules: AccountEmployeeToolModules;
    webSearchEnabled?: boolean;
    readToolTurn?(sessionId: string): AccountToolTurn;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    readToolLease?: ReadAccountToolLease;
    waitForToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnToolLease?: ReadAccountToolLease;
    waitForReturnToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    appendAccountHistory?: AppendAccountHistory;
    readRelayModelDisclosure?: ReadRelayModelDisclosure;
    readTeamReturnNotices?: ReadTeamReturnNotices;
    teamReturnHistory?(agent: Agent): ActiveAccountTeamReturn | undefined;
    subagents?: SubagentAuthority;
    plugins: PresetDefinition['plugins'];
    appendSkillHistory?: AppendSkillHistory;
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
      | 'allowsReturnHistory'
      | 'isRelay'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    > &
      Partial<
        Pick<
          ReturnType<typeof createAccountAntCollab>,
          | 'read'
          | 'returnGrant'
          | 'setTurnIntent'
          | 'permitsTurnTools'
          | 'teamGrantAbsent'
        >
      >;
  } & AssemblyReads,
) {
  const current = new AsyncLocalStorage<ShellAuthority>();
  const registry = createAccountEmployeeToolRegistry(ctx);
  const skillLoads = installSkillLoadGuard(
    ctx,
    input.modules.renderSkillContent,
    input.appendSkillHistory,
  );
  const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
    admitted: () => registry.admitted,
    brandMedia: input.brandMedia,
    assemblyReadSignal: input.assemblyReadSignal,
    preparedTeamIntent: input.preparedTeamIntent,
    preparedBrandMedia: input.preparedBrandMedia,
    preparedVocational: input.preparedVocational,
    readToolTurn: input.readToolTurn,
    joinContextSections: input.joinContextSections,
    goalDefinition: input.goalDefinition,
    vocational: input.vocational,
    readToolLease: input.readToolLease,
    waitForToolLease: input.waitForToolLease,
    readReturnToolLease: input.readReturnToolLease,
    waitForReturnToolLease: input.waitForReturnToolLease,
    appendAccountHistory: input.appendAccountHistory,
    readRelayModelDisclosure: input.readRelayModelDisclosure,
    appendSkillHistory: input.appendSkillHistory,
    readTeamReturnNotices: input.readTeamReturnNotices,
    teamReturnHistory: input.teamReturnHistory,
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
    writes: input.writes,
    skillLoads,
    shellInputError: input.modules.HarnessError,
  });
  await ctx.plugin(
    createAccountShellExecutor(
      input.modules.shell,
      current,
      input.linux,
      input.modules.HarnessError,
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
    admitScienceProxyTool: registry.admitScienceProxyTool,
    prepareTeamModelRequest,
    prepareSkillHistory: skillLoads.prepareHistory,
    observeSkillLoadContext: skillLoads.observeContext,
    recordSkillResource: skillLoads.recordSkillResource,
    recordAccountToolDenial: input.appendSkillHistory,
    hasManagedWebSearch: registry.hasManagedWebSearch,
    hasScienceProxy: registry.hasScienceProxy,
  };
}
