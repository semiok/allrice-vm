import { DEntryDelegationToolName } from './account-delegation-wire.js';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';

const unknownCode = 'TOOL_OUTCOME_UNKNOWN';
const stoppedMessage = '本轮已停止。请核对失败的工具结果后再继续。';

type InFlightTools = {
  pending: Set<ToolExecution['token']>;
  unknown?: true;
};

function outcomeUnknown(exec: ToolExecution, result: ToolExecutionResult) {
  if (result.isError) return result.error.info?.code === unknownCode;
  const value = result.value;
  return (
    exec.name === DEntryDelegationToolName &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.state === 'uncertain'
  );
}

export function installAccountUnknownToolOutcomeGuard(ctx: Context) {
  const turns = new WeakMap<
    Agent['session'],
    { number: number; agents: WeakMap<Agent, InFlightTools> }
  >();

  function noteOutcome(exec: ToolExecution, result: ToolExecutionResult) {
    if (!exec.agent || !outcomeUnknown(exec, result)) return;
    const tools = turns.get(exec.agent.session)?.agents.get(exec.agent);
    if (tools?.pending.has(exec.token)) tools.unknown = true;
  }

  ctx.on(
    'session/event',
    (session, event) => {
      const previous = turns.get(session);
      if (event.type === 'turn/start' && previous?.number !== event.data.turn)
        turns.set(session, { number: event.data.turn, agents: new WeakMap() });
      else if (
        event.type === 'turn/end' &&
        previous?.number === event.data.turn
      )
        turns.delete(session);
    },
    { global: true },
  );

  ctx.on(
    'tools/execute',
    async (exec, next) => {
      const agent = exec.agent;
      const turn = agent && turns.get(agent.session);
      if (!agent || !turn || !exec.token) return next();
      let tools = turn.agents.get(agent);
      if (!tools) {
        tools = { pending: new Set() };
        turn.agents.set(agent, tools);
      }
      if (tools.unknown)
        return {
          isError: true,
          error: {
            message: stoppedMessage,
            info: { name: 'ToolOutcomeUnknown', code: unknownCode },
          },
          content: [{ type: 'text', text: stoppedMessage }],
        };
      tools.pending.add(exec.token);
      const result = await next();
      // Parallel dispatch can finish before the native scheduler publishes
      // results in call order. Block dispatch as soon as uncertainty is known.
      noteOutcome(exec, result);
      return result;
    },
    { prepend: true },
  );

  ctx.on(
    'tools/result',
    (exec, result) => {
      const agent = exec.agent;
      if (!agent) return;
      const tools = turns.get(agent.session)?.agents.get(agent);
      if (!tools?.pending.delete(exec.token)) return;
      if (outcomeUnknown(exec, result)) tools.unknown = true;
      // Reject new dispatches immediately and let every started sibling
      // settle before stopping the next model step.
      if (tools.unknown && !tools.pending.size && !exec.signal.aborted)
        agent.cancel(
          { kind: 'hook', reason: unknownCode },
          { keepInbox: true },
        );
    },
    { global: true },
  );
  return noteOutcome;
}
