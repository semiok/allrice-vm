import { DEntryDelegationToolName } from './account-delegation-wire.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { GenerateOptions, ToolCallId } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';

const unknownCode = 'TOOL_OUTCOME_UNKNOWN';
const stoppedMessage = '本轮已停止。请核对失败的工具结果后再继续。';
export const accountCapabilityCorrection =
  '当前任务无法使用该能力。请改用本轮可用工具完成任务，或说明缺少的条件。';
const noProgressCode = 'ACCOUNT_STEP_NO_PROGRESS';
const noProgressSteps = 12;

type Call = {
  seq: number;
  name: string;
  argumentsDigest: string;
  denied?: true;
  result?: { id: string; failure?: string };
};
type Step = {
  number: number;
  agent?: Agent;
  signal?: AbortSignal;
  assistant?: string;
  calls: Map<ToolCallId, Call>;
  outbound?: GenerateOptions;
  authority?: readonly (string | undefined)[];
  erasedPrevious?: boolean;
};
type Turn = {
  number: number;
  agents: WeakMap<Agent, InFlightTools>;
  step?: Step;
  completed?: Step;
  streak?: { signature: string; count: number };
};

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function argumentsDigest(raw: string) {
  try {
    return createHash('sha256')
      .update(
        JSON.stringify(raw ? JSON.parse(raw) : {}, (_key, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(
                Object.entries(value).sort(([a], [b]) =>
                  a < b ? -1 : a > b ? 1 : 0,
                ),
              )
            : value,
        ),
      )
      .digest('hex');
  } catch {
    return digest(raw);
  }
}

function comparableMessages(request: GenerateOptions) {
  return request.messages.filter(
    ({ source }) =>
      (source?.kind as string | undefined) !== 'time-context' &&
      source?.kind !== 'repeat-tool-reminder',
  );
}

function sameModelContext(before: GenerateOptions, after: GenerateOptions) {
  return (
    before.provider === after.provider &&
    before.model === after.model &&
    before.reasoningEffort === after.reasoningEffort &&
    before.system === after.system &&
    isDeepStrictEqual(before.tools, after.tools) &&
    isDeepStrictEqual(before.toolHistory, after.toolHistory) &&
    isDeepStrictEqual(comparableMessages(before), comparableMessages(after))
  );
}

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

export function installAccountToolFailureBudget(ctx: Context) {
  const turns = new WeakMap<Agent['session'], Turn>();

  function noteOutcome(exec: ToolExecution, result: ToolExecutionResult) {
    if (!exec.agent || !outcomeUnknown(exec, result)) return;
    const tools = turns.get(exec.agent.session)?.agents.get(exec.agent);
    if (tools?.pending.has(exec.token)) tools.unknown = true;
  }

  ctx.on(
    'session/event',
    (session, event) => {
      const previous = turns.get(session);
      if (event.type === 'turn/start' && previous?.number !== event.data.turn) {
        turns.set(session, { number: event.data.turn, agents: new WeakMap() });
        return;
      }
      if (
        !previous ||
        !event.data ||
        typeof event.data !== 'object' ||
        !('turn' in event.data) ||
        event.data.turn !== previous.number
      )
        return;
      if (event.type === 'turn/end') {
        turns.delete(session);
        return;
      }
      if (event.type === 'step/start') {
        previous.step = { number: event.data.step, calls: new Map() };
        return;
      }
      const step = previous.step;
      if (!step || !('step' in event.data) || event.data.step !== step.number)
        return;
      switch (event.type) {
        case 'assistant/message':
          if (!event.data.interrupted) step.assistant = event.data.message.id;
          break;
        case 'tool/call':
          if (step.assistant)
            step.calls.set(event.data.callId, {
              seq: event.seq,
              name: event.data.name,
              argumentsDigest: argumentsDigest(event.data.arguments),
            });
          break;
        case 'tool/result': {
          const { message, error } = event.data;
          const call = step.calls.get(message.toolCallId);
          if (
            !call ||
            event.surfaceOp !== 'append' ||
            event.sourceEventSeqs?.length !== 1 ||
            event.sourceEventSeqs[0] !== call.seq
          )
            break;
          call.result = {
            id: message.id,
            ...(message.isError &&
              error?.code !== unknownCode &&
              error?.code !== 'TOOL_ABORTED_BEFORE_DISPATCH' && {
                failure: error?.code ?? digest(message.content),
              }),
          };
          break;
        }
        case 'step/end': {
          const { agent, signal } = step;
          const calls = [...step.calls.values()];
          if (previous.completed === step) break;
          const prior = previous.completed;
          previous.completed = step;
          if (
            !agent ||
            !signal ||
            signal.aborted ||
            previous.agents.get(agent)?.unknown ||
            !calls.length ||
            calls.some((call) => call.result?.failure === undefined)
          ) {
            previous.streak = undefined;
            break;
          }
          const signature = digest(
            calls
              .map((call) =>
                JSON.stringify([
                  call.name,
                  call.argumentsDigest,
                  call.result!.failure,
                ]),
              )
              .sort(),
          );
          const streak = previous.streak;
          const count =
            streak &&
            prior?.agent === agent &&
            prior.signal === signal &&
            isDeepStrictEqual(prior.authority, step.authority) &&
            (streak.signature === signature || step.erasedPrevious)
              ? streak.count + 1
              : 1;
          previous.streak = { signature, count };
          // The native loop has settled the entire tool batch by step/end
          // and checks the turn's abort signal before entering another step.
          if (count === noProgressSteps) {
            agent.cancel(
              { kind: 'hook', reason: noProgressCode },
              { keepInbox: true },
            );
          }
          break;
        }
      }
    },
    { global: true },
  );

  ctx.on(
    'agent/request',
    ({ agent, turn, step, signal }, next) => {
      const active = turns.get(agent.session);
      if (active?.number === turn && active.step?.number === step) {
        active.step.agent = agent;
        active.step.signal = signal;
      }
      return next();
    },
    { global: true },
  );

  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      const active = turns.get(agent.session);
      if (active?.number === turn && message.source.kind === 'user') {
        active.streak = undefined;
        active.completed = undefined;
      }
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
  return {
    noteOutcome,
    noteDenied(exec: ToolExecution, signal = exec.signal) {
      if (!exec.agent || exec.parent) return;
      const step = turns.get(exec.agent.session)?.step;
      const call = step?.calls.get(exec.callId);
      if (
        step?.agent === exec.agent &&
        step.signal === signal &&
        call?.name === exec.name
      )
        call.denied = true;
    },
    projectRequest(
      agent: Agent,
      request: GenerateOptions,
      authority: readonly (string | undefined)[],
    ): GenerateOptions {
      if (request.purpose || request.sessionId !== agent.id) return request;
      const active = turns.get(agent.session);
      const current = active?.step;
      if (
        !current ||
        current.agent !== agent ||
        current.signal !== request.signal
      )
        return request;
      const prior = active.completed;
      current.authority = authority;
      let outbound = request;
      if (prior?.agent === agent && prior.signal === current.signal) {
        const deniedCalls = new Set<ToolCallId>();
        const deniedResults = new Set<string>();
        for (const [id, call] of prior.calls) {
          if (call.denied && call.result?.failure !== undefined) {
            deniedCalls.add(id);
            deniedResults.add(call.result.id);
          }
        }
        if (deniedResults.size) {
          const messages = request.messages.flatMap(
            (message): GenerateOptions['messages'] => {
              if (message.role === 'tool' && deniedResults.has(message.id))
                return [];
              if (
                message.role !== 'assistant' ||
                message.id !== prior.assistant
              )
                return [message];
              const content = message.content.filter(
                (block) =>
                  block.type === 'tool-call' && !deniedCalls.has(block.id),
              );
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
            },
          );
          // This one-shot input is neither a replayed tool result nor a part
          // of the durable Session. Never attach the call name or arguments.
          if (isDeepStrictEqual(prior.authority, authority))
            messages.push({
              role: 'user',
              content: [{ type: 'text', text: accountCapabilityCorrection }],
            });
          outbound = { ...request, messages };
        }
        current.erasedPrevious = Boolean(
          prior.outbound &&
          !request.messages.some(({ id }) => id === prior.assistant) &&
          sameModelContext(prior.outbound, outbound),
        );
      }
      current.outbound = outbound;
      return outbound;
    },
  };
}
