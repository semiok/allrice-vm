import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import { isTeamReturnVocationalToolName } from '../account-delegation-wire.js';
import type { VocationalRegistration } from './registry.js';
import type { ActiveAccountTeamReturn } from './team-history.js';
import type { classifyAccountToolTurn } from './turn-facts.js';

export function resolveVocationalReturn(
  agent: Agent,
  returning: ActiveAccountTeamReturn | undefined,
  depth: number | undefined,
  visibility: ReturnType<typeof classifyAccountToolTurn>,
) {
  if (
    returning &&
    agent.session.header.parentSession === undefined &&
    depth === 0 &&
    !visibility.aiRoot &&
    visibility.turn === 'other'
  )
    return returning;
}

export function permitsReturnTool(
  ctx: Context,
  agent: Agent,
  name: string,
  returning: () => ActiveAccountTeamReturn | undefined,
  vocational: VocationalRegistration | undefined,
) {
  if (!isTeamReturnVocationalToolName(name) || !returning()) return false;
  const definition = vocational?.definition(agent, name);
  return definition !== undefined && ctx.tools.get(name, agent) === definition;
}

export function readVocationalReturnReplies(
  events: readonly SessionEvent[],
  messageId: string,
) {
  const returnReplies = new Set<string>();
  let turnNumber: number | undefined;
  let returnTurn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') turnNumber = event.data.turn;
    if (event.type === 'user/message' && event.data.id === messageId)
      returnTurn = turnNumber;
    if (event.type === 'assistant/message' && event.data.turn === returnTurn)
      returnReplies.add(event.data.message.id);
  }

  return returnReplies;
}
