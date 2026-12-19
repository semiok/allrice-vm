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
import type { z as Zod } from 'zod';

/** Creator attribution may precede the activation event. Execution requires
 * the second check, which proves current native membership as well. */
export function isDirectCreator(
  ctx: Pick<Context, 'agents'>,
  child: Agent,
  parent: Agent,
) {
  return (
    child !== parent &&
    child.session.header.origin === 'subagent' &&
    child.session.header.parentSession === parent.id &&
    ctx.agents.get(child.id) === child &&
    ctx.agents.get(parent.id) === parent
  );
}

export function isLiveDirectSubagent(
  ctx: Pick<Context, 'agents' | 'get'>,
  child: Agent,
  parent: Agent,
) {
  if (!isDirectCreator(ctx, child, parent)) return false;
  const runtime = ctx.get('subagents');
  if (!runtime) return false;
  try {
    const root = runtime.rootOf(child);
    return root !== child && root === runtime.rootOf(parent);
  } catch {
    return false;
  }
}

/** An ordinary activation carries its original grant only for the lifetime
 * of the exact live native child. Team mounts have their own authority. */
export function createAccountSubagentAuthority(
  ctx: Context,
  z: typeof Zod,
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
    ({ id, runId, local, parentSessionId }) => {
      if (!local) return;
      const child = ctx.agents.get(id);
      if (child?.session.header.parentSession !== parentSessionId) return;
      const parent = ctx.agents.get(parentSessionId);
      const epoch = parent && spawningEpoch(parent.id);
      if (child && parent && epoch && isLiveDirectSubagent(ctx, child, parent))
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
  const catalog = nativeSubagentCatalog(z);
  return {
    readGrant,
    projectCatalog(
      agent: Agent,
      value: unknown,
      signal: AbortSignal,
      projectLabels: Parameters<typeof projectNativeSubagentCatalog>[5],
    ) {
      return projectNativeSubagentCatalog(
        ctx,
        catalog,
        agent,
        value,
        signal,
        projectLabels,
      );
    },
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
        isDirectCreator(ctx, recipient, call.agent)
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
        isDirectCreator(ctx, recipient, call.agent)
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
  // r1-exempt(external-text): Match the complete stock DSH system guidance before sending a retained prompt.
  return text
    .replace(
      /^Start independent delegations with `subagent` together in one assistant message and continue useful work while they run\. The concurrency limit of all the subagents is \d+\. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn\. Collect the subagent results required to complete the task before giving the user a final answer\.\n\nBash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly\. The agent integrating the work must review the final diff and run relevant tests\./gm,
      '',
    )
    .replaceAll(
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

function nativeSubagentCatalog(z: typeof Zod) {
  return z.strictObject({
    running: z.int().nonnegative(),
    limit: z.int().positive(),
    agents: z.array(
      z.strictObject({
        name: z.string().min(1),
        status: z.enum([
          'running',
          'inactive',
          'corrupt',
          'unsupported',
          'unavailable',
        ]),
        description: z.string().optional(),
      }),
    ),
  });
}

/** The native catalog now sees the entire tree. Employee delegation can
 * publish only children proved by the caller's own catalog edges. */
async function projectNativeSubagentCatalog(
  ctx: Context,
  nativeCatalog: ReturnType<typeof nativeSubagentCatalog>,
  agent: Agent,
  value: unknown,
  signal: AbortSignal,
  projectLabels: (
    rows: ToolExecutionSuccess['value'][],
  ) => Promise<ToolExecutionSuccess['value'][]>,
) {
  const tree = ctx.subagents.rootOf(agent);
  const catalog = nativeCatalog.parse(value);
  const children = new Map(
    (await ctx.subagents.listDescendants(tree.id, signal))
      .filter((entry) => entry.parentId === agent.id)
      .map((entry) => [entry.path ?? entry.id, entry]),
  );
  const rows = catalog.agents.flatMap((row) => {
    const child = children.get(row.name);
    if (!child) return [];
    if (child.kind === 'diagnostic') {
      if (row.status !== child.reason) return [];
      return [{ row, label: undefined, id: child.id }];
    }
    if (child.mode !== 'continuable') return [];
    return [
      {
        row: { name: row.name, status: row.status },
        label: row.description === child.label ? child.label : undefined,
        id: child.id,
      },
    ];
  });
  const labels = await projectLabels(
    rows.map(({ id, label }) => ({
      kind: 'child',
      id,
      ...(label !== undefined && { label }),
    })),
  );
  signal.throwIfAborted();
  if (
    ctx.agents.get(agent.id) !== agent ||
    ctx.subagents.rootOf(agent) !== tree
  )
    throw Error('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
  return {
    ...catalog,
    agents: rows.map(({ row, label }, index) => {
      const projected = labels[index];
      return {
        name: row.name,
        status: row.status,
        ...(label !== undefined &&
          projected &&
          typeof projected === 'object' &&
          'label' in projected &&
          typeof projected.label === 'string' && {
            description: projected.label,
          }),
      };
    }),
  };
}
