import type { CapabilityPolicy } from './capability-policy.js';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { matchesSchema } from './execution-policy.js';
import { requiresRootAgent } from './registry.js';
import { requiresHumanAccountInput } from './tool-disclosure.js';

export function readPublishedHumanSchemas(
  ctx: Context,
  agent: Agent,
  isAdmitted: (name: string, definition: ToolDefinition) => boolean,
) {
  return (
    agent.session.requestHeader()?.tools?.filter((schema) => {
      if (!requiresHumanAccountInput(schema.name)) return false;
      const definition = ctx.tools.get(schema.name, agent);
      return (
        definition &&
        isAdmitted(schema.name, definition) &&
        matchesSchema(schema, definition)
      );
    }) ?? []
  );
}
type Definition = (agent: Agent, name: string) => ToolDefinition | undefined;
type Definitions = { definition: Definition };

export function selectAccountTool(
  ctx: Context,
  agent: Agent,
  name: string,
  policy: {
    definition: Definition;
    goal?: Definition | undefined;
    goalRound(agent: Agent): boolean;
    depth(agent: Agent): number;
    permitsInput(agent: Agent, name: string): boolean;
    vocational?: Definitions | undefined;
    capabilities: readonly CapabilityPolicy[];
    hasTeamReturn(agent: Agent): boolean;
    subagent: Definition;
    team?: Definitions | undefined;
  },
) {
  if (
    policy.capabilities.some(
      (capability) => !capability.permitsTool(agent, name),
    )
  )
    return null;
  if (!policy.permitsInput(agent, name)) return null;
  if (requiresRootAgent(name) && policy.depth(agent) > 0) return null;
  const definition = ctx.tools.get(name, agent);
  if (!definition) return null;
  if (
    policy.definition(agent, name) === definition ||
    policy.goal?.(agent, name) === definition ||
    (!policy.goalRound(agent) &&
      policy.depth(agent) === 0 &&
      policy.vocational?.definition(agent, name) === definition) ||
    policy.capabilities.some(
      (capability) => capability.definition(agent, name) === definition,
    )
  )
    return { agent, definition, ant: false, subagent: false };
  if (policy.hasTeamReturn(agent)) return null;
  if (policy.subagent(agent, name) === definition)
    return { agent, definition, ant: false, subagent: true };
  if (
    policy.goalRound(agent) ||
    policy.team?.definition(agent, name) !== definition
  )
    return null;
  return { agent, definition, ant: true, subagent: false };
}
