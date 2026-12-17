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
import type { SessionSeq } from '@deepseek-ai/dsh-session';
import { admittedAccountSteerTarget } from './account-capabilities/tool-disclosure.js';
import type { AppendSkillHistory } from './account-capabilities/skill-history.js';

const unknownCode = 'TOOL_OUTCOME_UNKNOWN';
const stoppedMessage = '本轮已停止。请核对失败的工具结果后再继续。';
export const accountCapabilityCorrection =
  '当前任务无法使用该能力。请改用本轮可用工具完成任务，或说明缺少的条件。';
export const accountTeamReturnToolCorrection =
  '上一步有工具调用在执行前被拒绝。被拒绝的调用没有修改或发布内容，其他工具的成功回执仍然有效。请查看本轮工具列表，只用当前可用的工具读取已授权资料或生成交付稿。若所需能力缺失，请继续汇总可用资料并说明缺项。';
const noProgressCode = 'ACCOUNT_STEP_NO_PROGRESS';
const noProgressSteps = 12;
const listAgentsArguments =
  /^\s*\{\s*(?:"scope"\s*:\s*"(?:children|descendants)"\s*)?\}\s*$/u;

type Call = {
  seq: SessionSeq;
  name: string;
  argumentsDigest: string;
  publicCatalogArguments: boolean;
  denied?: true;
  result?: {
    seq: SessionSeq;
    messageId: string;
    failure?: string;
    interrupted?: true;
  };
};
type Step = {
  number: number;
  agent?: Agent;
  signal?: AbortSignal;
  assistant?: { id: string; seq: SessionSeq; toolCalls: number };
  calls: Map<ToolCallId, Call>;
  outbound?: GenerateOptions;
  sealedMemory?: string;
  authority?: readonly (string | undefined)[];
  erasedPrevious?: boolean;
};
type Turn = {
  number: number;
  agents: WeakMap<Agent, InFlightTools>;
  step?: Step;
  completed?: Step;
  inputs: Set<string>;
  streak?: { invocation: string; failure: string; count: number };
  erasedStreak?: number;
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

function recordModelContext(
  turn: Turn,
  step: Step,
  outbound: GenerateOptions,
  sealedMemory?: string,
) {
  const prior = turn.completed;
  const assistantId = prior?.assistant?.id;
  step.erasedPrevious = Boolean(
    prior?.agent === step.agent &&
    prior?.signal === step.signal &&
    prior?.outbound &&
    prior.sealedMemory === sealedMemory &&
    assistantId &&
    !outbound.messages.some(({ id }) => id === assistantId) &&
    sameModelContext(prior.outbound, outbound),
  );
  step.outbound = outbound;
  step.sealedMemory = sealedMemory;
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

export function installAccountToolFailureBudget(
  ctx: Context,
  appendHistory?: AppendSkillHistory,
) {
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
        turns.set(session, {
          number: event.data.turn,
          agents: new WeakMap(),
          inputs: new Set(),
        });
        return;
      }
      if (
        event.type === 'user/message' &&
        previous &&
        event.data.source.kind === 'user'
      )
        previous.inputs.add(event.data.id);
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
          if (!event.data.interrupted)
            step.assistant = {
              id: event.data.message.id,
              seq: event.seq,
              toolCalls: event.data.message.content.filter(
                ({ type }) => type === 'tool-call',
              ).length,
            };
          break;
        case 'tool/call':
          if (step.assistant)
            step.calls.set(event.data.callId, {
              seq: event.seq,
              name: event.data.name,
              argumentsDigest: argumentsDigest(event.data.arguments),
              publicCatalogArguments:
                event.data.name === 'list_agents' &&
                listAgentsArguments.test(event.data.arguments),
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
          const interrupted =
            message.isError &&
            (error?.code === unknownCode ||
              error?.code === 'TOOL_NOT_STARTED' ||
              error?.code === 'ABORTED_BEFORE_DISPATCH');
          call.result = {
            seq: event.seq,
            messageId: message.id,
            ...(interrupted
              ? { interrupted: true }
              : message.isError && {
                  failure: error?.code ?? digest(message.content),
                }),
          };
          break;
        }
        case 'step/end': {
          const { agent, signal } = step;
          if (previous.completed === step) break;
          const prior = previous.completed;
          const calls = [...step.calls.values()];
          // DSH also emits step/end when a stream or tool scheduler throws.
          // Only a committed assistant and its normally settled batch can loop.
          if (
            !agent ||
            !signal ||
            signal.aborted ||
            previous.agents.get(agent)?.unknown ||
            !calls.length ||
            step.assistant?.toolCalls !== calls.length ||
            calls.some(({ result }) => !result || result.interrupted) ||
            agent.inbox.nextStep.some((input) => {
              const target = admittedAccountSteerTarget(input);
              return target !== undefined && previous.inputs.has(target);
            })
          ) {
            previous.streak = undefined;
            previous.erasedStreak = undefined;
            previous.completed = undefined;
            break;
          }
          previous.completed = step;
          const sameAuthority =
            prior?.agent === agent &&
            prior.signal === signal &&
            isDeepStrictEqual(prior.authority, step.authority);
          // The first confirmed erasure joins two completed steps at the
          // same context. Count both so cancellation occurs at step 12.
          previous.erasedStreak =
            step.erasedPrevious && sameAuthority
              ? (previous.erasedStreak ?? 1) + 1
              : undefined;
          if (calls.every((call) => call.result?.failure !== undefined)) {
            const invocation = digest(
              calls
                .map(({ name, argumentsDigest }) =>
                  JSON.stringify([name, argumentsDigest]),
                )
                .sort(),
            );
            const failure = digest(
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
              sameAuthority &&
              streak.invocation === invocation &&
              (streak.failure === failure || step.erasedPrevious)
                ? streak.count + 1
                : 1;
            previous.streak = { invocation, failure, count };
          } else previous.streak = undefined;
          // The native loop has settled the entire tool batch by step/end
          // and checks the turn's abort signal before entering another step.
          if (
            previous.erasedStreak === noProgressSteps ||
            previous.streak?.count === noProgressSteps
          ) {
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
        active.erasedStreak = undefined;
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
    noteDenied(
      exec: ToolExecution,
      { signal = exec.signal, allowCatalogRefusal = false } = {},
    ) {
      if (!exec.agent || exec.parent) return;
      const step = turns.get(exec.agent.session)?.step;
      const call = step?.calls.get(exec.callId);
      if (
        step?.agent === exec.agent &&
        step.signal === signal &&
        call?.name === exec.name &&
        !call.denied &&
        step.assistant
      ) {
        // The existing scoped history projection may retain the fixed
        // list_agents refusal with its argument-free or enum-only call.
        if (!allowCatalogRefusal || !call.publicCatalogArguments)
          // Persist only the protected occurrence so a later grant cannot
          // make its arguments or result visible.
          appendHistory?.(exec.agent.session, {
            version: 1,
            phase: 'tool-denial',
            assistantSeq: step.assistant.seq,
            callSeq: call.seq,
          });
        call.denied = true;
      }
    },
    projectRequest(
      agent: Agent,
      request: GenerateOptions,
      authority: readonly (string | undefined)[],
      teamReturn = false,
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
        if (
          isDeepStrictEqual(prior.authority, authority) &&
          [...prior.calls.values()].some(
            ({ denied, result }) =>
              denied &&
              result?.failure !== undefined &&
              agent.session.surface.nodes.includes(result.seq) &&
              !request.messages.some(({ id }) => id === result.messageId),
          )
        )
          outbound = {
            ...request,
            messages: [
              ...request.messages,
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: teamReturn
                      ? accountTeamReturnToolCorrection
                      : accountCapabilityCorrection,
                  },
                ],
              },
            ],
          };
      }
      recordModelContext(active, current, outbound);
      return outbound;
    },
    recordModelMemory(
      agent: Agent,
      signal: AbortSignal | undefined,
      digest: string | undefined,
      messages: GenerateOptions['messages'],
    ) {
      const active = turns.get(agent.session);
      const step = active?.step;
      const outbound = step?.outbound;
      if (
        !active ||
        step?.agent !== agent ||
        step.signal !== signal ||
        !outbound
      )
        return;
      recordModelContext(
        active,
        step,
        messages === outbound.messages ? outbound : { ...outbound, messages },
        digest,
      );
    },
  };
}
