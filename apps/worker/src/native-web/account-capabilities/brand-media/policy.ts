import type { Agent } from '@deepseek-ai/dsh-agent';
import type { createAccountBrandMedia } from '../../account-brand-media.js';
import type { AccountBrandMediaGrantReceipt } from '../brand-media-wire.js';
import type {
  CapabilityPolicy,
  CapabilityToolContext,
} from '../capability-policy.js';
import { hasRecordedBrandHistory } from '../history-projection.js';

export function createBrandMediaPolicy(
  brand: ReturnType<typeof createAccountBrandMedia>,
  prepared?: (
    context: CapabilityToolContext,
  ) => AccountBrandMediaGrantReceipt | undefined,
): CapabilityPolicy {
  const usesBrand = (agent: Agent) =>
    agent.session.header.parentSession === undefined &&
    (brand.isAiRoot(agent) ||
      hasRecordedBrandHistory(agent.session.snapshotEvents()));

  return {
    isolates: brand.isAiRoot,
    async observeTools({ agent, context, readSignal, human, retain }) {
      const receipt = prepared?.(context);
      if (prepared && !receipt?.aiRoot && !usesBrand(agent)) return false;
      return brand.observe(
        agent,
        context.signal,
        !retain,
        receipt,
        readSignal,
        human,
        human,
      );
    },
    permitsTool: brand.permitsTool,
    definition: brand.definition,
    guardsTool: brand.requiresGrant,
    permitsExecution: brand.hasDispatchGrant,
    execute: brand.execute,
    protectsContext: brand.hasProtectedContext,
    blocksTransfer: (agent, signal) =>
      brand.blocksProtectedTransfer(agent, signal),
    assertVocationalAllowed: brand.assertVocationalAllowed,
    async projectHistory({
      original,
      request,
      agent,
      join,
      automationInputId,
      personalMemoryInput,
      signal,
    }) {
      if (!agent || automationInputId) return;
      if (
        prepared &&
        !brand.isAiRoot(agent) &&
        !brand.hasAssemblyGrant(agent, request.signal)
      )
        return;
      brand.noteTeamProjection(original, request);
      const history = await brand.prepare(
        request,
        join,
        automationInputId,
        signal,
        personalMemoryInput,
      );
      return !prepared || history.grant ? history : undefined;
    },
  };
}
