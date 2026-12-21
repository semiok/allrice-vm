import type { Agent } from '@deepseek-ai/dsh-agent';
import type { createAccountBrandMedia } from '../../account-brand-media.js';
import type { AccountBrandMediaGrantReceipt } from '../brand-media-wire.js';
import type {
  CapabilityPolicy,
  CapabilityToolContext,
} from '../capability-policy.js';

export function createBrandMediaPolicy(
  brand: ReturnType<typeof createAccountBrandMedia>,
  prepared?: (
    context: CapabilityToolContext,
  ) => AccountBrandMediaGrantReceipt | undefined,
): CapabilityPolicy {
  return {
    isolates: brand.isAiRoot,
    canPrepareOrdinaryTools: prepared
      ? (agent) => !brand.isAiRoot(agent)
      : brand.isOrdinaryRoot,
    async observeTools({ agent, context, readSignal, human, memory, retain }) {
      const receipt = prepared?.(context);
      if (prepared && !receipt && !brand.isAiRoot(agent)) {
        brand.withdrawTools(agent, context.signal, retain);
        return false;
      }
      return brand.observe(
        agent,
        context.signal,
        !retain,
        receipt,
        readSignal,
        human,
        memory,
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
      events,
      human,
      join,
      automationInputId,
      personalMemoryInput,
      compactionInput,
      signal,
    }) {
      if (!agent || automationInputId) return;
      const historyOnly = Boolean(
        !brand.isAiRoot(agent) &&
        (request.purpose === 'compaction' ||
          (prepared &&
            (!brand.hasAssemblyGrant(agent, request.signal) ||
              request.purpose))),
      );
      if (
        historyOnly &&
        (!human ||
          request.purpose === 'session-title' ||
          agent.session.header.parentSession !== undefined ||
          !events ||
          !brand.hasRestorableHistory(request, events))
      )
        return;
      brand.noteTeamProjection(original, request);
      const history = await brand.prepare(
        request,
        join,
        automationInputId,
        signal,
        personalMemoryInput,
        events && {
          events,
          ...(historyOnly && { restoreFor: agent, compactionInput }),
        },
      );
      return !prepared || history.grant ? history : undefined;
    },
  };
}
