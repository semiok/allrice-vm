import type { AssistantMessage } from '@deepseek-ai/dsh-llm';
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools';
import {
  accountHistoryCovers,
  combineAccountHistory,
  type observeAccountTeamHistory,
} from './team-history.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import type { SessionId } from '@deepseek-ai/dsh-session';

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

export type SubagentAuthority = ReturnType<
  typeof createAccountSubagentAuthority
>;
export type SubagentModelOrigin = {
  tools: boolean;
  epoch?: string;
};

export function withoutSubagentPolicy(text: string) {
  return text.replaceAll(
    'Start independent delegations with `subagent` together in one assistant message and continue useful work while they run.',
    '',
  );
}

export async function projectSubagentLabels(
  ctx: Context,
  readTeamHistory: ReturnType<typeof observeAccountTeamHistory>,
  agent: Agent,
  assistant: AssistantMessage | undefined,
  rows: ToolExecutionSuccess['value'][],
  epoch: string,
  signal: AbortSignal,
) {
  const origin = await readTeamHistory(agent.id, agent.session, signal);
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
          : await readTeamHistory(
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
