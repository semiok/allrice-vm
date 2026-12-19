import {
  isDirectCreator,
  isLiveDirectSubagent,
} from './account-capabilities/subagent-policy.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  DEntryGoalCloseReceipt,
  DEntryGoalMutation,
  DEntryGoalMutationReceipt,
  DEntryGoalRoundReceipt,
  DEntryGoalScope,
} from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-compaction';
import type { Context } from '@deepseek-ai/cordis';
import type {
  CommandExecution,
  CommandInvocation,
  CommandResult,
  parseCommand as parseNativeCommand,
} from '@deepseek-ai/dsh-commands';
import type {
  CreateGoalRequest,
  GoalBlockReason,
  GoalRef,
  GoalService,
  GoalView,
} from '@deepseek-ai/dsh-goal';
import type { HarnessError, UserMessage } from '@deepseek-ai/dsh-llm';
import type { carrierKeyOf, createScope } from '@deepseek-ai/dsh-scope';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import {
  isNativeCompactionRecord,
  isNativeTurnAdvisory as contextInput,
} from './account-capabilities/tool-disclosure.js';
import { assertNativeEmployeeAgent } from './employee-session-native.js';

const maxRounds = 16;
const denied = () => Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
const guardInstalled = Symbol('accountGoalService');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function hasPending(agent: Agent) {
  return agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0;
}

type Permit = {
  agent: Agent;
  operation: 'create' | 'resume' | 'pause' | 'complete' | 'block' | 'clear';
  args: CreateGoalRequest | GoalRef;
  signal: AbortSignal;
  used: boolean;
  beforeWrite?: () => void;
  afterWrite?: (value: GoalView) => void;
};
const permits = new AsyncLocalStorage<Permit>();
const driverGoals = new WeakMap<Agent, () => GoalRef | undefined>();
type CommandPlan =
  | { kind: 'mutation'; mutation: DEntryGoalMutation }
  | { kind: 'pause'; expected: GoalRef }
  | { kind: 'clear'; expected: GoalRef }
  | { kind: 'native-result'; value: CommandResult };
const captures = new AsyncLocalStorage<{
  agent: Agent;
  signal: AbortSignal;
  stop: Error;
  plan?: CommandPlan;
}>();

function withPermit<T>(permit: Omit<Permit, 'used'>, effect: () => T): T {
  const exact = { ...permit, used: false };
  try {
    return permits.run(exact, effect);
  } finally {
    exact.used = true;
  }
}

function withAsyncPermit<T>(
  permit: Omit<Permit, 'used'>,
  effect: () => Promise<T>,
) {
  const exact = { ...permit, used: false };
  return permits.run(exact, async () => {
    try {
      return await effect();
    } finally {
      exact.used = true;
    }
  });
}

function requirePermit(
  agent: Agent,
  operation: Permit['operation'],
  args: Permit['args'],
) {
  const capture = captures.getStore();
  if (capture?.agent === agent) {
    capture.signal.throwIfAborted();
    if (!capture.plan) {
      if (operation === 'create' && 'objective' in args)
        capture.plan = { kind: 'mutation', mutation: { operation, ...args } };
      else if (operation === 'resume' && 'id' in args)
        capture.plan = {
          kind: 'mutation',
          mutation: { operation, goalId: args.id, revision: args.revision },
        };
      else if ((operation === 'pause' || operation === 'clear') && 'id' in args)
        capture.plan = { kind: operation, expected: args };
    }
    throw capture.stop;
  }
  const permit = permits.getStore();
  const exact = permit?.args;
  const sameArgs =
    exact && 'objective' in exact && 'objective' in args
      ? exact.objective === args.objective &&
        (exact.maxGoalRounds ?? maxRounds) === (args.maxGoalRounds ?? maxRounds)
      : isDeepStrictEqual(exact, args);
  if (
    !permit ||
    permit.agent !== agent ||
    permit.operation !== operation ||
    permit.used ||
    !sameArgs
  )
    throw denied();
  permit.used = true;
  permit.signal.throwIfAborted();
  permit.beforeWrite?.();
  return permit;
}

function validCap(cap: unknown): cap is number {
  return (
    typeof cap === 'number' &&
    Number.isSafeInteger(cap) &&
    cap >= 1 &&
    cap <= maxRounds
  );
}

export function guardAccountGoalService(
  Native: typeof GoalService,
): typeof GoalService {
  return class AccountGoalService extends Native {
    readonly [guardInstalled] = true;

    override create(agent: Agent, request: CreateGoalRequest) {
      const permit = requirePermit(agent, 'create', request);
      const cap = request.maxGoalRounds ?? maxRounds;
      if (!validCap(cap)) throw denied();
      const value = super.create(agent, { ...request, maxGoalRounds: cap });
      permit.afterWrite?.(value);
      return value;
    }

    override resume(agent: Agent, ref: GoalRef) {
      const permit = requirePermit(agent, 'resume', ref);
      const goal = super.get(agent);
      if (
        goal?.id !== ref.id ||
        goal.revision !== ref.revision ||
        !validCap(goal.maxGoalRounds) ||
        goal.roundsStarted >= goal.maxGoalRounds
      )
        throw denied();
      const value = super.resume(agent, ref);
      permit.afterWrite?.(value);
      return value;
    }

    override pause(agent: Agent, ref: GoalRef) {
      const permit = requirePermit(agent, 'pause', ref);
      const value = super.pause(agent, ref);
      permit.afterWrite?.(value);
      return value;
    }

    override complete(agent: Agent, ref: GoalRef) {
      requirePermit(agent, 'complete', ref);
      return super.complete(agent, ref);
    }

    override block(agent: Agent, ref: GoalRef, reason: GoalBlockReason) {
      // The sealed round driver has no public RPC for these native transitions.
      // Model reports have a distinct native reason and require a separate grant.
      if (
        reason.code === 'round-limit' ||
        reason.code === 'queue-failed' ||
        reason.code === 'prompt-rejected'
      ) {
        const expected = driverGoals.get(agent)?.();
        const goal = super.get(agent);
        if (
          !isDeepStrictEqual(expected, ref) ||
          goal?.activation !== 'armed' ||
          (reason.code === 'round-limit' &&
            goal.roundsStarted < goal.maxGoalRounds)
        )
          throw denied();
      } else requirePermit(agent, 'block', ref);
      return super.block(agent, ref, reason);
    }

    override edit(): never {
      throw denied();
    }

    override clear(agent: Agent, ref: GoalRef) {
      requirePermit(agent, 'clear', ref);
      return super.clear(agent, ref);
    }
  };
}

type MutationRequest = {
  scope: DEntryGoalScope;
  mutation: DEntryGoalMutation;
  line?: string;
};
type MutationResult = {
  receipt: DEntryGoalMutationReceipt;
  value: GoalView;
  commandResult?: CommandExecution;
};
type CloseRequest = {
  scope: DEntryGoalScope;
  disposition: 'natural' | 'pause' | 'revoke';
  expected?: GoalRef;
  line?: string;
};
type CloseResult = {
  receipt: DEntryGoalCloseReceipt;
  value: GoalView | null;
  commandResult?: CommandExecution;
};
type PauseIntent = { expected: GoalRef; line?: string };
type ClosedActivation = {
  scope: DEntryGoalScope;
  joined: CloseResult;
  pause?: PauseIntent;
};
type NativeAttempt = {
  id: string;
  nativeAttemptId: string;
  cursor: number;
  turn: number;
  kind?: 'assistant' | 'compaction';
};
type ClaimedRound = { messageId: string; round: number };
type Activation = {
  scope: DEntryGoalScope;
  stop: AbortController;
  ready: ReturnType<typeof deferred<boolean>>;
  candidates: Map<number, ClaimedRound>;
  effects: Set<Promise<void>>;
  childRegistrations: Set<SessionId>;
  joinUnconfirmed?: true;
  familyFenced?: true;
  forceClose?: true;
  forceApplied?: true;
  childDrain?: Promise<void>;
  agent?: Agent;
  mutation?: DEntryGoalMutation;
  line?: string;
  mutationCursor?: number;
  acceptedMutation?: DEntryGoalMutationReceipt;
  activationView?: GoalView;
  tools?: {
    turn: number;
    admitted: boolean;
    definitions: Map<string, ToolDefinition>;
    close(): Promise<void>;
  };
  toolDisposal?: Promise<void>;
  closeValue?: GoalView;
  closeCommandResult?: CommandExecution;
  pause?: PauseIntent;
  pauseTask?: Promise<void>;
  start?: Promise<MutationResult>;
  closing?: Promise<CloseResult>;
};
type RunLinux = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>['run'];
type ReadSession = (
  id: string,
  signal: AbortSignal,
) => Promise<{ binding: DEntryEmployeeSessionBinding } | null>;

function nativeId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

function uuid(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  );
}

function sameHost(left: DEntryAccountHostKey, right: DEntryAccountHostKey) {
  return (
    left?.generation === right.generation &&
    left.instanceId === right.instanceId &&
    left.leaseEpoch === right.leaseEpoch &&
    left.organizationId === right.organizationId &&
    left.personId === right.personId &&
    left.vmId === right.vmId
  );
}

function goalUuid(fields: readonly unknown[]) {
  const bytes = createHash('sha256').update(JSON.stringify(fields)).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function isWrapup(message: UserMessage) {
  const source = message.source as { kind: string; form?: string };
  return source.kind === 'tool-goal' && source.form === 'notice';
}

function sameRoundSource(
  message: UserMessage,
  goal: { goalId: string; revision: number },
) {
  const { source } = message;
  return (
    source.kind === 'goal' &&
    source.goalId === goal.goalId &&
    source.revision === goal.revision &&
    validCap(source.round)
  );
}

function mutationReceipt(
  scope: DEntryGoalScope,
  event: SessionEvent | undefined,
  mutation: DEntryGoalMutation,
): DEntryGoalMutationReceipt {
  if (
    event?.type !== 'goal/change' ||
    event.data.operation !== mutation.operation ||
    event.data.goal.phase !== 'active' ||
    !validCap(event.data.goal.maxGoalRounds) ||
    !validCap(event.data.roundsStarted + 1) ||
    event.data.roundsStarted >= event.data.goal.maxGoalRounds
  )
    throw denied();
  const { goal, roundsStarted } = event.data;
  if (
    mutation.operation === 'resume'
      ? goal.id !== mutation.goalId || goal.revision !== mutation.revision + 1
      : goal.objective !== mutation.objective.trim() ||
        goal.maxGoalRounds !== (mutation.maxGoalRounds ?? maxRounds)
  )
    throw denied();
  return {
    scope,
    operation: mutation.operation,
    goalId: goal.id,
    revision: goal.revision,
    maxRounds: goal.maxGoalRounds,
    nextRound: roundsStarted + 1,
    mutationCursor: event.seq,
    receiptId: goalUuid([
      'd-entry-goal-mutation',
      scope.executionId,
      scope.attemptId,
      event.seq,
    ]),
  };
}

function roundsInJournal(
  state: Activation,
  events: readonly SessionEvent[],
  cursor = Infinity,
) {
  const result: {
    receipt: DEntryGoalRoundReceipt;
    mixed: boolean;
    ended: boolean;
  }[] = [];
  const mutation = state.acceptedMutation;
  if (!mutation) return result;
  let start: Extract<SessionEvent, { type: 'turn/start' }> | undefined;
  let current: (typeof result)[number] | undefined;
  let mixed = false;
  let nativeWrapup = false;
  for (const event of events) {
    if (event.seq <= mutation.mutationCursor) continue;
    if (event.seq > cursor) break;
    if (event.type === 'turn/start') {
      if (start) throw denied();
      start = event;
      current = undefined;
      mixed = false;
      nativeWrapup = false;
    } else if (event.type === 'turn/end') {
      if (start?.data.turn !== event.data.turn) throw denied();
      if (current) current.ended = true;
      start = undefined;
    } else if (
      event.type === 'goal/change' &&
      (event.data.operation === 'complete' ||
        (event.data.operation === 'block' &&
          event.data.goal.blockedReason?.code === 'model-reported')) &&
      event.data.goal.id === mutation.goalId &&
      event.data.goal.revision === mutation.revision + 1
    ) {
      nativeWrapup = current !== undefined;
    } else if (event.type === 'user/message') {
      const message = event.data;
      const source = message.source;
      if (source.kind !== 'goal') {
        if (
          start &&
          !contextInput(message) &&
          !isNativeCompactionRecord(event) &&
          !(nativeWrapup && isWrapup(message))
        ) {
          mixed = true;
          if (current) current.mixed = true;
        }
        continue;
      }
      const candidate = start && state.candidates.get(start.data.turn);
      if (
        !start ||
        current ||
        candidate?.messageId !== message.id ||
        candidate.round !== source.round ||
        !sameRoundSource(message, mutation) ||
        source.round !== mutation.nextRound + result.length ||
        source.round > mutation.maxRounds
      )
        throw denied();
      const { goalId, revision, round } = source;
      current = {
        receipt: {
          scope: state.scope,
          goalId,
          revision,
          round,
          messageId: message.id,
          cursor: event.seq,
          nativeTurn: start.data.turn,
          nativeTurnStartSequence: start.seq,
          receiptId: goalUuid([
            'd-entry-goal-round',
            state.scope.executionId,
            state.scope.attemptId,
            message.id,
            event.seq,
          ]),
          runId: goalUuid([
            'd-entry-goal',
            state.scope.executionId,
            state.scope.nativeSessionId,
            goalId,
            revision,
            round,
          ]),
        },
        mixed,
        ended: false,
      };
      result.push(current);
    }
  }
  return result;
}

/** Use the sealed native handlers without installing their create/edit
 * catalog or system prompt on the shared account Host. */
export async function loadAccountGoalTools(ctx: Context, cliPath: string) {
  const cli = createRequire(cliPath);
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'));
  const goalPath = base.resolve('@deepseek-ai/dsh-tool-goal');
  const native: {
    apply(
      ctx: Context,
      config: { blockedAfterConsecutiveRounds: number },
    ): Promise<void>;
  } = await import(pathToFileURL(goalPath).href);
  const scopes: { createScope: typeof createScope } = await import(
    pathToFileURL(cli.resolve('@deepseek-ai/dsh-scope')).href
  );
  const tools = createRequire(
    createRequire(goalPath).resolve('@deepseek-ai/dsh-tools'),
  );
  const llm: { HarnessError: typeof HarnessError } = await import(
    pathToFileURL(tools.resolve('@deepseek-ai/dsh-llm')).href
  );
  const collected = new Map<string, ToolDefinition>();
  // Cordis isolate() changes the provider label but keeps the same fiber.
  // A temporary provide() and dispose() would replace and clear that fiber's
  // injected services. Shadow the registration APIs without changing them.
  const scope = ctx.extend({
    tools: {
      register(definition: ToolDefinition) {
        collected.set(definition.name, definition);
        return () => collected.delete(definition.name);
      },
    },
    systemPrompt: {
      section: () => () => {},
      getSectionOrder: () => 0,
    },
  });
  await native.apply(scope, { blockedAfterConsecutiveRounds: 3 });
  const read = collected.get('get_goal');
  const update = collected.get('update_goal');
  if (!read || !update) throw denied();
  return {
    read,
    update,
    HarnessError: llm.HarnessError,
    toolScope: (agent: Agent) => scopes.createScope(ctx, agent),
  };
}

/** The native driver owns continuation and the native journal owns each round.
 * This port admits one exact A4 activation and attests its native effects. */
export function installAccountGoalGuest(
  ctx: Context,
  input: {
    host: DEntryAccountHostKey;
    lifetime: AbortSignal;
    readSession: ReadSession;
    runLinux: RunLinux;
    parseCommand: typeof parseNativeCommand;
    carrierKeyOf: typeof carrierKeyOf;
    tools?: Awaited<ReturnType<typeof loadAccountGoalTools>>;
    authorize(request: MutationRequest, signal: AbortSignal): Promise<void>;
    authorizeRound(scope: DEntryGoalScope, signal: AbortSignal): Promise<void>;
    recordMutation(
      receipt: DEntryGoalMutationReceipt,
      signal: AbortSignal,
    ): Promise<void>;
  },
) {
  if (!(ctx.goals as GoalService & { [guardInstalled]?: true })[guardInstalled])
    throw denied();
  const activations = new Map<string, Activation | ClosedActivation>();
  const attempts = new WeakMap<
    Agent,
    { id: string; turn: number; cursor: number }
  >();
  const proposed = new WeakMap<
    Agent,
    { turn: number; messages: UserMessage[] }
  >();

  function requireScope(scope: DEntryGoalScope) {
    if (
      !scope ||
      !sameHost(scope.host, input.host) ||
      !nativeId(scope.nativeSessionId) ||
      !uuid(scope.employeeInstanceId) ||
      !uuid(scope.loginSessionId) ||
      !uuid(scope.executionId) ||
      !uuid(scope.attemptId)
    )
      throw denied();
  }

  function ownAgent(state: Activation) {
    const agent = state.agent;
    if (
      !agent ||
      ctx.agents.get(agent.id) !== agent ||
      ctx.sessions.get(agent.id) !== agent.session
    )
      throw denied();
    return agent;
  }

  function newActivation(scope: DEntryGoalScope): Activation {
    const state: Activation = {
      scope,
      stop: new AbortController(),
      ready: deferred(),
      candidates: new Map(),
      effects: new Set(),
      childRegistrations: new Set(),
    };
    activations.set(scope.nativeSessionId, state);
    return state;
  }

  function currentActivation(id: string) {
    const state = activations.get(id);
    return state && !('joined' in state) ? state : undefined;
  }

  function currentToolGoal(state: Activation, exec: ToolRunContext) {
    const agent = ownAgent(state);
    const goal = ctx.goals.get(agent);
    const mutation = state.acceptedMutation;
    const current = roundsInJournal(state, agent.session.snapshotEvents()).at(
      -1,
    );
    if (
      exec.agent !== agent ||
      ctx.agents.currentInitiator() !== agent ||
      agent.status !== 'running' ||
      currentActivation(agent.id) !== state ||
      state.stop.signal.aborted ||
      !state.tools?.admitted ||
      !mutation ||
      goal?.activation !== 'armed' ||
      goal.id !== mutation.goalId ||
      goal.revision !== mutation.revision ||
      !current ||
      current.mixed ||
      current.ended ||
      current.receipt.round !== goal.roundsStarted
    )
      throw denied();
    return goal;
  }

  function releaseTools(state: Activation, turn?: number) {
    const installed = state.tools;
    if (installed && (turn === undefined || turn === installed.turn)) {
      state.tools = undefined;
      state.toolDisposal = Promise.all([
        state.toolDisposal,
        installed.close(),
      ]).then(() => undefined);
      void state.toolDisposal.catch(() => {
        state.joinUnconfirmed = true;
      });
    }
    return state.toolDisposal;
  }

  function mountTools(state: Activation, agent: Agent, turn: number) {
    const native = input.tools;
    if (!native) return;
    void releaseTools(state);
    const install = new Map<string, ToolDefinition>();
    const toolScope = native.toolScope(agent);
    const unregister: (() => void)[] = [];
    const close = async () => {
      for (const remove of unregister.splice(0).reverse()) remove();
      await toolScope.dispose();
    };
    const finishArgs = {
      type: 'object',
      properties: {
        goal_id: { type: 'string' },
        revision: { type: 'integer', minimum: 1 },
        action: { type: 'string', enum: ['complete', 'blocked'] },
        blocked_reason: { type: 'string', minLength: 1, maxLength: 4096 },
      },
      required: ['goal_id', 'revision', 'action'],
      additionalProperties: false,
    };
    const read: ToolDefinition = {
      ...native.read,
      async execute(args, exec) {
        currentToolGoal(state, exec);
        const signal = AbortSignal.any([exec.signal, state.stop.signal]);
        await input.authorizeRound(state.scope, signal);
        signal.throwIfAborted();
        currentToolGoal(state, exec);
        return native.read.execute(args, { ...exec, signal });
      },
    };
    const update: ToolDefinition = {
      ...native.update,
      description:
        'Mark the current Goal complete or report why it is blocked. Use the id and revision returned by get_goal.',
      parameters: finishArgs,
      async execute(args, exec) {
        currentToolGoal(state, exec);
        const value = args as {
          action?: unknown;
          goal_id?: unknown;
          revision?: unknown;
        };
        if (value.action !== 'complete' && value.action !== 'blocked')
          throw denied();
        const signal = AbortSignal.any([exec.signal, state.stop.signal]);
        await input.authorizeRound(state.scope, signal);
        signal.throwIfAborted();
        const current = currentToolGoal(state, exec);
        if (value.goal_id !== current.id)
          throw new native.HarnessError(
            'goal_id 与当前目标不匹配。请重读 get_goal 后再提交。',
            'GOAL_ID_MISMATCH',
          );
        if (value.revision !== current.revision)
          throw new native.HarnessError(
            'revision 与当前目标版本不匹配。请重读 get_goal 后再提交。',
            'GOAL_REVISION_MISMATCH',
          );
        const expected = { id: current.id, revision: current.revision };
        return withAsyncPermit(
          {
            agent,
            args: expected,
            operation: value.action === 'complete' ? 'complete' : 'block',
            signal,
            beforeWrite() {
              const goal = currentToolGoal(state, exec);
              if (
                goal.id !== expected.id ||
                goal.revision !== expected.revision
              )
                throw denied();
            },
          },
          () => native.update.execute(args, { ...exec, signal }),
        );
      },
    };
    state.tools = { turn, admitted: false, definitions: install, close };
    try {
      const registry = toolScope.ctx.get('tools');
      if (!registry) throw denied();
      for (const tool of [read, update]) {
        if (registry.get(tool.name, agent)) throw denied();
        unregister.push(registry.register(tool));
        const installed = registry.get(tool.name, agent);
        if (!installed) throw denied();
        install.set(tool.name, installed);
      }
    } catch (error) {
      void releaseTools(state, turn);
      throw error;
    }
  }

  async function resolve(id: string, signal: AbortSignal, employeeId?: string) {
    if (!nativeId(id)) throw denied();
    const result = await input.readSession(id, signal);
    const binding = result?.binding;
    if (
      !binding ||
      binding.nativeSessionId !== id ||
      binding.parentNativeSessionId !== null ||
      binding.personId !== input.host.personId ||
      binding.organizationId !== input.host.organizationId ||
      binding.vmId !== input.host.vmId ||
      (employeeId !== undefined && binding.employeeInstanceId !== employeeId)
    )
      throw denied();
    signal.throwIfAborted();
    const live = await ctx.sessionController.resolveAgent(id as SessionId);
    signal.throwIfAborted();
    if ('error' in live) throw live.error;
    assertNativeEmployeeAgent(ctx, live.agent, binding);
    return { agent: live.agent, binding };
  }

  async function durable(agent: Agent, from: number, signal: AbortSignal) {
    const { session } = agent;
    signal.throwIfAborted();
    if (!(await ctx.sessions.flush(session))) throw denied();
    signal.throwIfAborted();
    const stored = await ctx.sessionPersistence.open(agent.id, 'read', {
      signal,
    });
    try {
      // rc.2 JSONL emits the root's omitted delegation depth as zero.
      // Keep the full remaining immutable header and exact inherited cut.
      const liveHeader = {
        ...session.header,
        delegationDepth: session.header.delegationDepth ?? 0,
      };
      const storedHeader = {
        ...stored.header,
        delegationDepth: stored.header.delegationDepth ?? 0,
      };
      if (
        !isDeepStrictEqual(storedHeader, liveHeader) ||
        stored.inheritedEventCount !== session.inheritedEventCount ||
        from < stored.inheritedEventCount
      )
        throw denied();
      const { events } = await stored.read(from, undefined, { signal });
      if (events.some((event, index) => event.seq !== from + index))
        throw denied();
      return events;
    } finally {
      await stored.close();
    }
  }

  function goalCommand(agent: Agent, line: string) {
    if (typeof line !== 'string') throw denied();
    const parsed = input.parseCommand(line);
    const definition = parsed && ctx.commands.find(agent, parsed.name);
    if (!parsed || definition?.definitionId !== '@deepseek-ai/dsh-command-goal')
      throw denied();
    return { definition, rawInput: parsed.rawInput };
  }

  async function planCommand(
    { id, line }: { id: string; line: string },
    signal: AbortSignal,
  ): Promise<CommandPlan> {
    const { agent } = await resolve(id, signal);
    const { definition, rawInput } = goalCommand(agent, line);
    const capture: NonNullable<ReturnType<typeof captures.getStore>> = {
      agent,
      signal,
      stop: denied(),
    };
    try {
      // The pinned Goal handler does not read commandId. Planning uses its
      // public definition directly so command/run cannot be emitted here.
      const value = await captures.run(capture, () =>
        definition.handler({
          agent,
          rawInput,
          commandId: 'allrice-goal-plan' as CommandInvocation['commandId'],
          attachments: [],
          signal,
        }),
      );
      signal.throwIfAborted();
      return { kind: 'native-result', value };
    } catch (error) {
      if (capture.plan && error === capture.stop) return capture.plan;
      throw error;
    }
  }

  async function executeCommand(
    agent: Agent,
    line: string,
    signal: AbortSignal,
    requireSuccess = true,
  ) {
    goalCommand(agent, line);
    const command = await ctx.commands.execute(agent, line, [], signal);
    if (!command || (requireSuccess && command.result.kind !== 'success'))
      throw denied();
    return command;
  }

  function family(agent: Agent | undefined, preparing = false) {
    while (agent) {
      const state = currentActivation(agent.id);
      if (state?.agent === agent) return state;
      const parentId = agent.session.header.parentSession;
      const parent = parentId && ctx.agents.get(parentId);
      const provesParent = preparing ? isDirectCreator : isLiveDirectSubagent;
      if (!parent || !provesParent(ctx, agent, parent)) break;
      agent = parent;
    }
  }

  // Keep actual namespace joins visible even when cancellation returns a
  // failed tool result. A startup error only settles after Linux's join hook.
  const runLinux: RunLinux = async (id, request, caller, joined) => {
    const state = family(ctx.agents.get(id as SessionId));
    if (!state) return input.runLinux(id, request, caller, joined);
    const signal = AbortSignal.any([caller, state.stop.signal]);
    // Even if the Goal stopped during write registration, Linux owns the
    // no-process receipt and must invoke the original startup-failure hook.
    const settlement = deferred<void>();
    state.effects.add(settlement.promise);
    void settlement.promise.then(
      () => state.effects.delete(settlement.promise),
      () => {
        state.joinUnconfirmed = true;
        state.effects.delete(settlement.promise);
      },
    );
    try {
      const execution = await input.runLinux(id, request, signal, async () => {
        await joined?.();
        settlement.resolve();
      });
      const done = execution.done.then(
        (result) => {
          settlement.resolve();
          return result;
        },
        (error: unknown) => {
          settlement.reject(error);
          throw error;
        },
      );
      void done.catch(() => {});
      return { ...execution, done };
    } catch (error) {
      settlement.reject(error);
      throw error;
    }
  };

  const global = { global: true, prepend: true };
  const childRuns = new Map<
    string,
    { id: SessionId; parent: Agent; activation?: Activation }
  >();
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.type !== 'turn/end') return;
      const state = currentActivation(session.id);
      const agent = state?.agent;
      if (!state || agent?.session !== session) return;
      if (proposed.get(agent)?.turn === event.data.turn) proposed.delete(agent);
      void releaseTools(state, event.data.turn);
    },
    global,
  );
  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      const state = currentActivation(agent.id);
      if (!input.tools || state?.agent !== agent) return;
      const claim = proposed.get(agent);
      if (claim?.turn === turn) claim.messages.push(message);
      else proposed.set(agent, { turn, messages: [message] });
      const { source } = message;
      const goal = state.activationView;
      if (
        goal !== undefined &&
        source.kind === 'goal' &&
        source.goalId === goal.id &&
        source.revision === goal.revision &&
        !state.stop.signal.aborted &&
        state.tools?.turn !== turn
      )
        // RC.4 captures ToolStep synchronously after the inbox claim. Stage
        // definitions for this activation, then admit them in assembly.
        mountTools(state, agent, turn);
    },
    global,
  );
  ctx.on(
    'system-prompt/assemble',
    async (_original, context, next) => {
      const agent = ctx.agents.currentInitiator();
      if (!agent || context.scope !== agent || !context.signal) return next();
      const claim = proposed.get(agent);
      if (!claim) return next();
      proposed.delete(agent);
      const goals = claim.messages.filter(
        ({ source }) => source.kind === 'goal',
      );
      const [message] = goals;
      const state = currentActivation(agent.id);
      if (state?.agent !== agent) return next();
      if (
        !message ||
        goals.length !== 1 ||
        claim.messages.some(
          (item) => item !== message && !contextInput(item),
        ) ||
        !(await state.ready.promise)
      ) {
        if (!state.tools?.admitted)
          await releaseTools(state, claim.turn)?.catch(() => {});
        return next();
      }
      const mutation = state.acceptedMutation;
      const goal = ctx.goals.get(agent);
      const tools = state.tools;
      if (
        !mutation ||
        tools?.turn !== claim.turn ||
        goal?.activation !== 'armed' ||
        goal.id !== mutation.goalId ||
        goal.revision !== mutation.revision ||
        message.source.kind !== 'goal' ||
        !sameRoundSource(message, mutation) ||
        message.source.round !== goal.roundsStarted + 1 ||
        message.source.round > mutation.maxRounds
      ) {
        await releaseTools(state, claim.turn)?.catch(() => {});
        return next();
      }
      const signal = AbortSignal.any([
        context.signal,
        state.stop.signal,
        input.lifetime,
      ]);
      try {
        await input.authorizeRound(state.scope, signal);
        signal.throwIfAborted();
        if (currentActivation(agent.id) !== state || state.tools !== tools)
          throw denied();
        tools.admitted = true;
      } catch {
        await releaseTools(state, claim.turn)?.catch(() => {});
        return next();
      }
      try {
        return await next();
      } catch (error) {
        await releaseTools(state, claim.turn)?.catch(() => {});
        throw error;
      }
    },
    global,
  );
  ctx.on(
    'agent/created',
    ({ agent }) => {
      const state = family(agent, true);
      if (state && state.agent !== agent) {
        state.childRegistrations.add(agent.id);
        state.stop.signal.throwIfAborted();
      }
      return undefined;
    },
    global,
  );
  ctx.on(
    'subagent/start',
    function ({ id, runId, local, parentSessionId }) {
      // The native SDK uses the same carrier to recover the actual delegating
      // Agent, including external runs which have no Agent in the registry.
      const parent = input.carrierKeyOf(this) as Agent | undefined;
      if (
        !parent ||
        parent.id !== parentSessionId ||
        ctx.agents.get(parent.id) !== parent
      )
        return;
      const activation = family(parent);
      if (local) activation?.childRegistrations.delete(id);
      childRuns.set(runId, { id, parent, activation });
    },
    global,
  );
  ctx.on(
    'subagent/end',
    function ({ id, runId, stopReason }) {
      const child = childRuns.get(runId);
      if (
        !child ||
        child.id !== id ||
        child.parent !== input.carrierKeyOf(this)
      )
        return;
      childRuns.delete(runId);
      // rc.2 uses error for handle teardown failure as well as execution
      // failure. That edge alone cannot prove the handle was released.
      if (child.activation && stopReason === 'error')
        child.activation.joinUnconfirmed = true;
    },
    global,
  );
  ctx.on(
    'agent/assistant-stream',
    ({ agent, frame }) => {
      if (currentActivation(agent.id)?.agent !== agent) return;
      if (frame.type === 'start')
        attempts.set(agent, {
          id: frame.attemptId,
          turn: frame.turn,
          cursor: agent.session.seq - 1,
        });
      else if (
        frame.type === 'end' &&
        attempts.get(agent)?.id === frame.attemptId
      )
        attempts.delete(agent);
    },
    global,
  );
  ctx.on(
    'agent/pre-step',
    async ({ agent, messages, turn, signal }, next) => {
      const state = currentActivation(agent.id);
      const goals = messages.filter(({ source }) => source.kind === 'goal');
      const [message] = goals;
      if (!message && !state?.candidates.has(turn)) return next();
      const refuse = () => {
        // The waterfall has claimed these items already. Preserve unrelated
        // native input for its own turn if it was raced into a Goal step.
        for (const item of messages.toReversed()) {
          if (
            item.source.kind !== 'goal' &&
            !contextInput(item) &&
            !isWrapup(item) &&
            !agent.inbox.nextStep.some(({ id }) => id === item.id) &&
            !agent.inbox.nextTurn.some(({ id }) => id === item.id)
          )
            agent.inbox.prepend('next-turn', item);
        }
        return { kind: 'reject' } as const;
      };
      if (
        state?.agent !== agent ||
        state.stop.signal.aborted ||
        !(await state.ready.promise) ||
        state.stop.signal.aborted ||
        signal.aborted
      )
        return refuse();
      if (!message) {
        return messages.every((item) => contextInput(item) || isWrapup(item))
          ? next()
          : refuse();
      }
      const admission = state.acceptedMutation;
      const goal = ctx.goals.get(agent);
      if (
        !admission ||
        goals.length !== 1 ||
        messages.some((item) => item !== message && !contextInput(item)) ||
        state.candidates.has(turn) ||
        goal?.activation !== 'armed' ||
        goal.id !== admission.goalId ||
        goal.revision !== admission.revision ||
        !sameRoundSource(message, admission) ||
        message.source.kind !== 'goal' ||
        message.source.round !== goal.roundsStarted + 1 ||
        message.source.round > admission.maxRounds
      )
        return refuse();
      const active = AbortSignal.any([
        signal,
        state.stop.signal,
        input.lifetime,
      ]);
      try {
        active.throwIfAborted();
        await input.authorizeRound(state.scope, active);
      } catch {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      if (active.aborted || ctx.agents.get(agent.id) !== agent) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      const beforeNext = ctx.goals.get(agent);
      if (
        beforeNext?.activation !== 'armed' ||
        beforeNext.id !== goal.id ||
        beforeNext.revision !== goal.revision ||
        beforeNext.roundsStarted !== goal.roundsStarted
      ) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      const decision = await next();
      if (decision.kind !== 'enter') {
        await releaseTools(state, turn)?.catch(() => {});
        return decision;
      }
      if (
        decision.messages.filter((item) => item === message).length !== 1 ||
        decision.messages.some(
          (item) => item !== message && !contextInput(item),
        )
      ) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      if (active.aborted || ctx.agents.get(agent.id) !== agent) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      const current = ctx.goals.get(agent);
      if (
        current?.activation !== 'armed' ||
        current.id !== goal.id ||
        current.revision !== goal.revision ||
        current.roundsStarted !== goal.roundsStarted
      ) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      if (
        active.aborted ||
        currentActivation(agent.id) !== state ||
        (input.tools && (state.tools?.turn !== turn || !state.tools.admitted))
      ) {
        await releaseTools(state, turn)?.catch(() => {});
        return refuse();
      }
      state.candidates.set(turn, {
        messageId: message.id,
        round: message.source.round,
      });
      return decision;
    },
    global,
  );

  async function confirmMutation(state: Activation, signal: AbortSignal) {
    const agent = ownAgent(state);
    const from = state.mutationCursor;
    if (from === undefined || !state.mutation) throw denied();
    const events = await durable(agent, from, signal);
    const receipt = mutationReceipt(state.scope, events[0], state.mutation);
    ownAgent(state);
    if (!state.acceptedMutation) {
      await input.recordMutation(receipt, signal);
      state.acceptedMutation = receipt;
    } else if (!isDeepStrictEqual(state.acceptedMutation, receipt))
      throw denied();
    return receipt;
  }

  function mutate(args: MutationRequest, caller: AbortSignal) {
    const { scope, mutation, line } = args;
    requireScope(scope);
    if (
      !mutation ||
      (mutation.operation === 'create'
        ? typeof mutation.objective !== 'string' ||
          !mutation.objective.trim() ||
          (mutation.maxGoalRounds !== undefined &&
            !validCap(mutation.maxGoalRounds))
        : mutation.operation !== 'resume' ||
          !nativeId(mutation.goalId) ||
          !Number.isSafeInteger(mutation.revision) ||
          mutation.revision < 1)
    )
      throw denied();
    const previous = activations.get(scope.nativeSessionId);
    if (previous && isDeepStrictEqual(previous.scope, scope)) {
      if (
        'joined' in previous ||
        previous.stop.signal.aborted ||
        previous.line !== line ||
        !isDeepStrictEqual(previous.mutation, mutation)
      )
        throw denied();
      if (previous.start) return previous.start;
      throw denied();
    }
    if (previous && !('joined' in previous)) throw denied();
    const state = newActivation(scope);
    state.mutation = mutation;
    state.line = line;
    state.start = (async () => {
      const signal = AbortSignal.any([
        caller,
        input.lifetime,
        state.stop.signal,
      ]);
      try {
        const { agent, binding } = await resolve(
          scope.nativeSessionId,
          signal,
          scope.employeeInstanceId,
        );
        state.agent = agent;
        await input.authorize({ scope, mutation }, signal);
        signal.throwIfAborted();
        assertNativeEmployeeAgent(ctx, agent, binding);
        function assertIdleFamily() {
          if (
            agent.status !== 'idle' ||
            hasPending(agent) ||
            [...childRuns.values()].some(
              (child) => family(child.parent) === state,
            ) ||
            ctx.agents
              .list()
              .some((child) => child !== agent && family(child) === state)
          )
            throw denied();
        }
        assertIdleFamily();

        // The original Agent is still exact after the awaited A4 check.
        // Record the position before calling the one-shot native CAS.
        let from: number | undefined;
        let commandResult: CommandExecution | undefined;
        const request =
          mutation.operation === 'create'
            ? {
                objective: mutation.objective,
                maxGoalRounds: mutation.maxGoalRounds ?? maxRounds,
              }
            : {
                id: mutation.goalId as GoalRef['id'],
                revision: mutation.revision,
              };
        const permit = {
          agent,
          operation: mutation.operation,
          args: request,
          signal,
          beforeWrite() {
            assertNativeEmployeeAgent(ctx, agent, binding);
            assertIdleFamily();
            from = agent.session.seq;
          },
          afterWrite(value: GoalView) {
            if (from === undefined) throw denied();
            state.mutationCursor = from;
            state.activationView = value;
            driverGoals.set(agent, () =>
              state.stop.signal.aborted
                ? undefined
                : { id: value.id, revision: value.revision },
            );
          },
        };
        try {
          if (line !== undefined)
            commandResult = await withAsyncPermit(permit, () =>
              executeCommand(agent, line, signal),
            );
          else
            withPermit(permit, () =>
              typeof request.objective === 'string'
                ? ctx.goals.create(agent, request)
                : ctx.goals.resume(agent, request),
            );
        } finally {
          if (
            from !== undefined &&
            agent.session.snapshotEvents()[from]?.type === 'goal/change'
          )
            state.mutationCursor = from;
        }
        const value = state.activationView;
        if (!value || state.mutationCursor === undefined) throw denied();

        // An already-written mutation must still be reported if the caller or
        // its login disappears while the native driver waits at pre-step.
        const receipt = await confirmMutation(state, input.lifetime);
        signal.throwIfAborted();
        state.ready.resolve(true);
        return { receipt, value, ...(commandResult && { commandResult }) };
      } catch (error) {
        const agent = state.agent;
        if (
          state.mutationCursor !== undefined &&
          agent &&
          ctx.agents.get(agent.id) === agent
        )
          ctx.goals.disarm(agent);
        throw error;
      } finally {
        state.ready.resolve(false);
      }
    })();
    return state.start;
  }

  async function readRound(wanted: NativeAttempt, caller: AbortSignal) {
    if (
      !nativeId(wanted.id) ||
      !nativeId(wanted.nativeAttemptId) ||
      !Number.isSafeInteger(wanted.cursor) ||
      wanted.cursor < 0 ||
      !Number.isSafeInteger(wanted.turn) ||
      wanted.turn < 1 ||
      (wanted.kind !== undefined &&
        wanted.kind !== 'assistant' &&
        wanted.kind !== 'compaction')
    )
      return null;
    const state = currentActivation(wanted.id);
    if (!state?.acceptedMutation || state.stop.signal.aborted) return null;
    const agent = ownAgent(state);
    const signal = AbortSignal.any([caller, state.stop.signal, input.lifetime]);
    const matches = () => {
      if (wanted.kind === 'compaction') {
        const bracket = agent.session
          .snapshotEvents()
          .findLast(
            (event) =>
              event.type === 'compaction/start' ||
              event.type === 'compaction/end' ||
              event.type === 'turn/end',
          );
        return (
          bracket?.type === 'compaction/start' &&
          bracket.seq === wanted.cursor &&
          bracket.data.compactionId === wanted.nativeAttemptId &&
          bracket.data.turn === wanted.turn
        );
      }
      const frame = attempts.get(agent);
      return (
        frame?.id === wanted.nativeAttemptId &&
        frame.cursor === wanted.cursor &&
        frame.turn === wanted.turn
      );
    };
    if (!matches()) return null;
    const events = await durable(
      agent,
      state.acceptedMutation.mutationCursor,
      signal,
    );
    signal.throwIfAborted();
    if (!matches() || ownAgent(state) !== agent) return null;
    const fact = roundsInJournal(state, events, wanted.cursor).at(-1);
    return fact?.receipt.nativeTurn === wanted.turn &&
      !fact.mixed &&
      !fact.ended
      ? { receipt: fact.receipt }
      : null;
  }

  function terminalGoal(state: Activation, ref: GoalRef) {
    const goal = ctx.goals.get(ownAgent(state));
    return goal?.id === ref.id &&
      state.activationView?.id === ref.id &&
      state.activationView.revision === ref.revision &&
      goal.revision === ref.revision + 1 &&
      goal.activation === 'disarmed' &&
      (goal.phase === 'complete' || goal.phase === 'blocked')
      ? goal
      : undefined;
  }

  function pauseExpected(state: Activation, ref: GoalRef) {
    const agent = ownAgent(state);
    const goal = ctx.goals.get(agent);
    if (
      goal?.id !== ref.id ||
      goal.revision !== ref.revision ||
      goal.phase !== 'active' ||
      state.activationView?.id !== goal.id
    )
      throw denied();
    return { agent, ref };
  }

  function startPause(state: Activation, expected: GoalRef, line?: string) {
    const pause = { expected, line };
    if (state.pause) {
      if (!isDeepStrictEqual(state.pause, pause)) throw denied();
      return pause;
    }
    const terminal = terminalGoal(state, expected);
    const active = terminal ? undefined : pauseExpected(state, expected);
    state.pause = pause;
    if (!active) return pause;
    const { agent, ref } = active;
    state.pauseTask = (async () => {
      const permit = {
        agent,
        operation: 'pause' as const,
        args: ref,
        signal: input.lifetime,
        afterWrite(value: GoalView) {
          state.closeValue = value;
        },
      };
      try {
        if (line !== undefined)
          state.closeCommandResult = await withAsyncPermit(permit, () =>
            executeCommand(agent, line, input.lifetime),
          );
        else withPermit(permit, () => ctx.goals.pause(agent, ref));
      } catch (error) {
        if (terminalGoal(state, expected)) return;
        throw error;
      }
      if (!state.closeValue) throw denied();
    })();
    void state.pauseTask.catch(() => {});
    return pause;
  }

  function confirmPause(
    joined: CloseResult,
    observed: PauseIntent | undefined,
    required: PauseIntent,
  ) {
    if (
      joined.value?.activation !== 'disarmed' ||
      joined.value.id !== required.expected.id ||
      joined.value.revision !== required.expected.revision + 1
    )
      throw denied();
    if (joined.value.phase === 'complete' || joined.value.phase === 'blocked')
      return joined;
    if (
      !isDeepStrictEqual(observed, required) ||
      joined.value.phase !== 'paused' ||
      (required.line !== undefined &&
        joined.commandResult?.result.kind !== 'success')
    )
      throw denied();
    return joined;
  }

  function fenceFamily(state: Activation, force: boolean) {
    if (force) state.forceClose = true;
    if (!state.agent || state.mutationCursor === undefined) return;
    const agent = ownAgent(state);
    if (!state.familyFenced) {
      driverGoals.delete(agent);
      ctx.goals.disarm(agent);
      for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn])
        if (message.source.kind === 'goal') agent.inbox.remove(message.id);
      state.familyFenced = true;
    }
    if (!state.forceClose || state.forceApplied) return;
    state.forceApplied = true;
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    drainGoalChildren(state, agent);
  }

  function drainGoalChildren(state: Activation, agent: Agent) {
    const subagents = ctx.get('subagents');
    const children = [...childRuns.values()].filter(
      (child) => child.activation === state && child.parent === agent,
    );
    if (!subagents || !children.length || state.childDrain) return;
    state.childDrain = (async () => {
      // The native root stays available for later turns. Cancel only the
      // exact live Goal-owned children, then join native settlement.
      for (const { id, parent } of children) {
        const child = ctx.agents.get(id);
        if (!child) continue;
        if (
          !isLiveDirectSubagent(ctx, child, parent) ||
          subagents.rootOf(child) !== agent
        )
          throw denied();
        child.cancel({ kind: 'parent' });
      }
      await subagents.waitForTreeWork(agent);
    })();
    void state.childDrain.catch(() => {
      state.joinUnconfirmed = true;
    });
  }

  function childJoinConfirmed(state: Activation, agent: Agent) {
    return (
      !state.joinUnconfirmed &&
      !state.childRegistrations.size &&
      ![...childRuns.values()].some((child) => child.activation === state) &&
      !ctx.agents
        .list()
        .some((child) => child !== agent && family(child) === state)
    );
  }

  function close(args: CloseRequest) {
    const { scope, disposition, expected, line } = args;
    requireScope(scope);
    if (
      disposition !== 'natural' &&
      disposition !== 'pause' &&
      disposition !== 'revoke'
    )
      throw denied();
    if (disposition === 'pause' && !expected) throw denied();
    const requested =
      disposition === 'pause' && expected ? { expected, line } : undefined;
    const entry = activations.get(scope.nativeSessionId);
    let state: Activation | undefined;
    if (entry && 'joined' in entry) {
      if (isDeepStrictEqual(entry.scope, scope))
        return requested
          ? confirmPause(entry.joined, entry.pause, requested)
          : entry.joined;
    } else if (entry) {
      if (!isDeepStrictEqual(entry.scope, scope)) throw denied();
      state = entry;
    }
    if (!state) {
      if (disposition === 'natural') return null;
      if (disposition === 'pause') throw denied();
      state = newActivation(scope);
    }
    if (state.closing) {
      if (disposition === 'revoke') fenceFamily(state, true);
      if (!requested) return state.closing;
      const retiring = state;
      startPause(retiring, requested.expected, requested.line);
      fenceFamily(retiring, true);
      return state.closing.then((joined) =>
        confirmPause(joined, retiring.pause, requested),
      );
    }
    if (disposition === 'natural' && !state.stop.signal.aborted) {
      if (!state.agent || state.mutationCursor === undefined) return null;
      const agent = ownAgent(state);
      if (
        agent.status !== 'idle' ||
        hasPending(agent) ||
        ctx.goals.get(agent)?.activation !== 'disarmed'
      )
        return null;
    }
    if (requested && !state.pause && !terminalGoal(state, requested.expected))
      pauseExpected(state, requested.expected);

    // Publish the cutoff before waiting for an in-flight authorization,
    // durability checkpoint, model stream or A2 namespace.
    state.stop.abort(denied());
    state.ready.resolve(false);
    const retiring = state;
    fenceFamily(retiring, disposition !== 'natural');
    if (requested) startPause(retiring, requested.expected, requested.line);
    retiring.closing = (async () => {
      await retiring.start?.catch(() => {});
      fenceFamily(retiring, false);
      let receipts: DEntryGoalRoundReceipt[] = [];
      let terminal: GoalView | undefined;
      let completion: DEntryGoalCloseReceipt['completion'];
      if (retiring.mutationCursor !== undefined) {
        const agent = ownAgent(retiring);
        await Promise.all([agent.whenIdle(), retiring.childDrain]);
        const subagents = ctx.get('subagents');
        await subagents?.waitForTreeWork(agent);
        // The native idle observation leaves parked children resident.
        // Join their exact handles before issuing an A4 release receipt.
        drainGoalChildren(retiring, agent);
        const childDrain = retiring.childDrain;
        await childDrain;
        await Promise.all([...retiring.effects]);
        if (
          !childJoinConfirmed(retiring, agent) ||
          ownAgent(retiring) !== agent ||
          agent.status !== 'idle' ||
          ctx.goals.get(agent)?.activation !== 'disarmed'
        )
          throw denied();
        await confirmMutation(retiring, input.lifetime);
        const pauseTask = retiring.pauseTask;
        await pauseTask;
        const events = await durable(
          agent,
          retiring.mutationCursor,
          input.lifetime,
        );
        if (
          ownAgent(retiring) !== agent ||
          agent.status !== 'idle' ||
          retiring.childDrain !== childDrain ||
          retiring.pauseTask !== pauseTask ||
          !childJoinConfirmed(retiring, agent)
        )
          throw denied();
        const rounds = roundsInJournal(retiring, events);
        if (rounds.some((round) => !round.ended)) throw denied();
        receipts = rounds.map((round) => round.receipt);
        const initial = retiring.activationView;
        const final = initial && terminalGoal(retiring, initial);
        if (
          final &&
          events.some(
            ({ type, data }) =>
              type === 'goal/change' &&
              (data.operation === 'complete' || data.operation === 'block') &&
              data.goal.id === final.id &&
              data.goal.revision === final.revision &&
              data.goal.phase === final.phase,
          )
        )
          terminal = final;
        const lastRound = receipts.at(-1);
        if (
          terminal?.phase === 'complete' &&
          lastRound &&
          events.some(
            ({ type, data }) =>
              type === 'turn/end' &&
              data.turn === lastRound.nativeTurn &&
              data.reason.kind === 'completed',
          )
        )
          completion = {
            goalId: terminal.id,
            revision: terminal.revision,
            nativeTurn: lastRound.nativeTurn,
          };
      }
      const receipt: DEntryGoalCloseReceipt = {
        scope,
        mutation: retiring.acceptedMutation ?? null,
        acceptance: receipts.length
          ? { kind: 'accepted', receipts }
          : { kind: 'none' },
        join: {
          receiptId: goalUuid([
            'd-entry-goal-close',
            scope.executionId,
            scope.attemptId,
          ]),
          joined: true,
        },
        ...(completion && { completion }),
      };
      const joined = {
        receipt,
        value: retiring.closeValue ?? terminal ?? null,
        ...(retiring.closeCommandResult && {
          commandResult: retiring.closeCommandResult,
        }),
      };
      await releaseTools(retiring);
      // Keep only the exact receipt for retransmission. The original Agent,
      // its effects and live round candidates leave the activation map here.
      activations.set(scope.nativeSessionId, {
        scope,
        joined,
        pause: retiring.pause,
      });
      return joined;
    })().finally(() => {
      retiring.closing = undefined;
    });
    return requested
      ? retiring.closing.then((joined) =>
          confirmPause(joined, retiring.pause, requested),
        )
      : retiring.closing;
  }

  return {
    runLinux,
    mutate,
    close,
    readRound,
    planCommand,
    toolDefinition(agent: Agent, name: string) {
      const state = currentActivation(agent.id);
      return state?.agent === agent &&
        state.tools?.admitted &&
        !state.stop.signal.aborted
        ? state.tools?.definitions.get(name)
        : undefined;
    },
    async clear(
      { id, expected, line }: { id: string; expected: GoalRef; line: string },
      caller: AbortSignal,
    ) {
      const signal = AbortSignal.any([caller, input.lifetime]);
      const { agent, binding } = await resolve(id, signal);
      let from: number | undefined;
      const result = await withAsyncPermit(
        {
          agent,
          operation: 'clear',
          args: expected,
          signal,
          beforeWrite() {
            assertNativeEmployeeAgent(ctx, agent, binding);
            const goal = ctx.goals.get(agent);
            if (
              currentActivation(id) ||
              agent.status !== 'idle' ||
              hasPending(agent) ||
              goal?.activation !== 'disarmed' ||
              goal.id !== expected.id ||
              goal.revision !== expected.revision
            )
              throw denied();
            from = agent.session.seq;
          },
        },
        () => executeCommand(agent, line, signal),
      );
      if (from === undefined) throw denied();
      const events = await durable(agent, from, signal);
      if (
        !events.some(
          ({ type, data }) =>
            type === 'goal/change' &&
            data.operation === 'clear' &&
            data.cleared.id === expected.id &&
            data.cleared.revision === expected.revision + 1,
        )
      )
        throw denied();
      return result;
    },
    async readCommand(
      request: { id: string; line: string },
      signal: AbortSignal,
    ) {
      if ((await planCommand(request, signal)).kind !== 'native-result')
        throw denied();
      const { agent } = await resolve(request.id, signal);
      // No mutation permit exists in this invocation if its native result
      // changes between read-only planning and actual command dispatch.
      return executeCommand(agent, request.line, signal, false);
    },
    async read(id: string, signal: AbortSignal) {
      const { agent } = await resolve(id, signal);
      return ctx.goals.get(agent) ?? null;
    },
  };
}
