import { DEntryDelegationToolName } from './account-delegation-wire.js';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';

const budgetCode = 'ACCOUNT_TOOL_FAILURE_LIMIT';
const unknownCode = 'TOOL_OUTCOME_UNKNOWN';
const stoppedMessage = '本轮已停止。请核对失败的工具结果后再继续。';

function failureCategory(exec: ToolExecution, result: ToolExecutionResult) {
  if (result.isError) {
    const code = result.error.info?.code;
    if (code === unknownCode) return unknownCode;
    if (
      exec.signal.aborted ||
      code === 'ABORTED' ||
      code === 'ABORTED_BEFORE_DISPATCH' ||
      code === 'CANCELLED' ||
      code === 'DENIED' ||
      code === 'AUTHORIZATION_DENIED' ||
      (exec.name === 'skill' && code === 'SKILL_ALREADY_LOADED')
    )
      return undefined;
    // MCP failures do not always carry structured metadata. Their detail may
    // include paths, server text or changing IDs, so use the failure category.
    const category =
      code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'TOOL_ERROR';
    const fields = result.error.info?.reason;
    return exec.name.startsWith('mcp__allrice__vocational_') &&
      fields &&
      /^allrice-input-fields:[a-z][a-z0-9_.]{0,63}(,[a-z][a-z0-9_.]{0,63}){0,15}$/i.test(
        fields,
      )
      ? category + ':' + fields
      : category;
  }
  // rc.2 Bash reports a completed foreground process as a structured value,
  // including when the process exited unsuccessfully.
  const value = result.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (exec.name === DEntryDelegationToolName && value.state === 'uncertain')
    return unknownCode;
  if (exec.name !== 'bash' || value.kind !== 'foreground') return null;
  if (value.aborted === true) return undefined;
  if (value.timedOut === true) return 'BASH_TIMEOUT';
  if (typeof value.exitCode === 'number' && value.exitCode !== 0)
    return 'BASH_EXIT_' + value.exitCode;
  return value.signal ? 'BASH_SIGNAL' : null;
}

type Attempt = {
  outcome?: { category: string | null | undefined };
};

type Lane = {
  pending: Attempt[];
  category?: string;
  failures: number;
};

type Budget = {
  lanes: Map<string, Lane>;
  seen: Set<ToolExecution['token']>;
  pending: number;
  stopped?: string;
  cancelled?: true;
};

export function installAccountToolFailureBudget(ctx: Context) {
  const turns = new WeakMap<
    Agent['session'],
    {
      number: number;
      agents: WeakMap<Agent, Budget>;
      tokens: Set<ToolExecution['token']>;
    }
  >();
  const dispatches = new Map<
    ToolExecution['token'],
    {
      turn: NonNullable<ReturnType<typeof turns.get>>;
      budget: Budget;
      lane: Lane;
      attempt: Attempt;
    }
  >();

  ctx.on(
    'session/event',
    (session, event) => {
      const previous = turns.get(session);
      if (event.type === 'turn/start') {
        if (previous?.number === event.data.turn) return;
        if (previous)
          for (const token of previous.tokens) dispatches.delete(token);
        turns.set(session, {
          number: event.data.turn,
          agents: new WeakMap(),
          tokens: new Set(),
        });
      } else if (
        event.type === 'turn/end' &&
        previous?.number === event.data.turn
      ) {
        for (const token of previous.tokens) dispatches.delete(token);
        turns.delete(session);
      }
    },
    { global: true },
  );

  ctx.on(
    'tools/execute',
    (exec, next) => {
      const agent = exec.agent;
      const turn = agent && turns.get(agent.session);
      if (!agent || !turn || !exec.token) return next();
      let budget = turn.agents.get(agent);
      if (!budget) {
        budget = { lanes: new Map(), seen: new Set(), pending: 0 };
        turn.agents.set(agent, budget);
      }
      if (budget.stopped) {
        const code = budget.stopped;
        return Promise.resolve({
          isError: true,
          error: {
            message: stoppedMessage,
            info: { name: 'ToolFailureBudget', code },
          },
          content: [{ type: 'text', text: stoppedMessage }],
        });
      }
      if (budget.seen.has(exec.token)) return next();
      budget.seen.add(exec.token);

      // ToolRuntime supplies the registered namespace-qualified name. Every
      // invocation keeps its dispatch position, even if siblings finish first.
      let lane = budget.lanes.get(exec.name);
      if (!lane) {
        lane = { pending: [], failures: 0 };
        budget.lanes.set(exec.name, lane);
      }
      const attempt: Attempt = {};
      lane.pending.push(attempt);
      budget.pending++;
      turn.tokens.add(exec.token);
      dispatches.set(exec.token, { turn, budget, lane, attempt });
      return next();
    },
    { prepend: true },
  );

  ctx.on(
    'tools/result',
    (exec, result) => {
      const tracked = dispatches.get(exec.token);
      if (!tracked) return;
      dispatches.delete(exec.token);
      const agent = exec.agent;
      const { turn, budget, lane, attempt } = tracked;
      turn.tokens.delete(exec.token);
      if (!agent || turns.get(agent.session) !== turn) return;
      budget.pending--;
      const category = failureCategory(exec, result);
      if (category === unknownCode) budget.stopped = unknownCode;
      attempt.outcome = { category };
      while (lane.pending[0]?.outcome) {
        const { category } = lane.pending.shift()!.outcome!;
        if (category === undefined) continue;
        if (category === null) {
          lane.failures = 0;
          lane.category = undefined;
        } else {
          lane.failures = category === lane.category ? lane.failures + 1 : 1;
          lane.category = category;
          if (lane.failures === 3) budget.stopped ??= budgetCode;
        }
      }
      // Once tripped, reject new work immediately. The final started sibling
      // still gets to settle before cancellation prevents the next model step.
      if (
        budget.stopped &&
        budget.pending === 0 &&
        !budget.cancelled &&
        !exec.signal.aborted
      ) {
        budget.cancelled = true;
        agent.cancel(
          { kind: 'hook', reason: budget.stopped },
          { keepInbox: true },
        );
      }
    },
    { global: true },
  );
  ctx.effect(() => () => dispatches.clear());
}
