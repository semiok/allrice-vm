import { AsyncLocalStorage } from 'node:async_hooks';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  AccountTurnDispatch,
  AccountTurnPrep,
} from './turn-context-wire.js';

type Assembly = { agent?: Agent; scope?: unknown; signal?: AbortSignal };
type ModelRoute = AccountTurnDispatch['modelRoute'];
type Decision<T> = {
  agent: Agent;
  session: Agent['session'];
  caller: AbortSignal;
  active: AbortSignal;
  value: T;
  live: boolean;
};

export function createGuestTurnContext(input: {
  lifetime: AbortSignal;
  eligible(agent: Agent): boolean;
  assertBinding(
    agent: Agent,
    binding: AccountTurnDispatch['sessionBinding']['binding'],
  ): void;
  readPrep(
    id: string,
    active: AbortSignal,
  ): Promise<AccountTurnPrep | undefined>;
  readDispatch(
    id: string,
    active: AbortSignal,
  ): Promise<AccountTurnDispatch | undefined>;
}) {
  const prep = new WeakMap<Assembly, Decision<AccountTurnPrep>>();
  const dispatch = new AsyncLocalStorage<Decision<AccountTurnDispatch>>();

  function assertDecision<T extends AccountTurnDispatch>(
    decision: Decision<T>,
    agent: Agent,
  ) {
    decision.active.throwIfAborted();
    if (
      !decision.live ||
      decision.agent !== agent ||
      decision.session !== agent.session
    )
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    input.assertBinding(agent, decision.value.sessionBinding.binding);
  }

  function assertAssembly(
    decision: Decision<AccountTurnPrep>,
    context: Assembly,
  ) {
    if (
      context.agent !== decision.agent ||
      context.scope !== decision.agent ||
      context.signal !== decision.caller
    )
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    assertDecision(decision, decision.agent);
  }

  async function read<T extends AccountTurnDispatch>(
    agent: Agent,
    caller: AbortSignal,
    load: (id: string, active: AbortSignal) => Promise<T | undefined>,
    owner?: AbortSignal,
  ): Promise<Decision<T> | undefined> {
    const active = AbortSignal.any(
      owner ? [caller, input.lifetime, owner] : [caller, input.lifetime],
    );
    active.throwIfAborted();
    const session = agent.session;
    const value = await load(session.id, active);
    active.throwIfAborted();
    if (agent.session !== session) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    if (!value) return;
    const decision = { agent, session, caller, active, value, live: true };
    assertDecision(decision, agent);
    return decision;
  }

  return {
    async withPrep<T>(
      context: Assembly,
      assemble: (model?: ModelRoute) => Promise<T>,
      owner?: AbortSignal,
    ) {
      const { agent, scope, signal } = context;
      if (!agent || scope !== agent || !signal || !input.eligible(agent))
        return assemble();
      const enclosing = prep.get(context);
      if (enclosing) {
        assertAssembly(enclosing, context);
        return assemble(enclosing.value.modelRoute);
      }
      const outcome = await read(agent, signal, input.readPrep, owner);
      if (!outcome) return assemble();
      prep.set(context, outcome);
      try {
        const result = await assemble(outcome.value.modelRoute);
        assertAssembly(outcome, context);
        return result;
      } finally {
        outcome.live = false;
        prep.delete(context);
      }
    },
    prepFor(context: Assembly) {
      const outcome = prep.get(context);
      if (!outcome) return;
      assertAssembly(outcome, context);
      return outcome.value;
    },
    async withDispatch<T>(
      agent: Agent,
      signal: AbortSignal,
      run: (model?: ModelRoute) => Promise<T>,
      owner?: AbortSignal,
    ) {
      if (!input.eligible(agent)) return run();
      const outcome = await read(agent, signal, input.readDispatch, owner);
      if (!outcome) return run();
      try {
        const result = await dispatch.run(outcome, () =>
          run(outcome.value.modelRoute),
        );
        assertDecision(outcome, agent);
        return result;
      } finally {
        outcome.live = false;
      }
    },
    dispatchFor(agent: Agent, caller: AbortSignal) {
      const outcome = dispatch.getStore();
      if (
        outcome?.agent !== agent ||
        outcome.caller !== caller ||
        !outcome.live
      )
        return;
      assertDecision(outcome, agent);
      return outcome.value.sessionBinding.binding;
    },
  };
}
