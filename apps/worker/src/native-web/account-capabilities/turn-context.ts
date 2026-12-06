import { AsyncLocalStorage } from 'node:async_hooks';
import type { DEntryEmployeeSessionBinding as Binding } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  accountTurnBindingPending,
  accountTurnProtocolUnconfirmed,
  type AccountTurnBindingPending,
  type AccountTurnDispatch,
  type AccountTurnPrep,
} from './turn-context-wire.js';

type Assembly = { agent?: Agent; scope?: unknown; signal?: AbortSignal };
type ModelRoute = AccountTurnDispatch['modelRoute'];
type Turn = {
  agent: Agent;
  session: Agent['session'];
  caller: AbortSignal;
  active: AbortSignal;
};
type Preparation = Turn & {
  binding: Binding;
  value?: AccountTurnPrep;
  supportsProjection: boolean;
};
type Dispatch = Turn & { configuring: boolean };
type LegacyBinding = { binding: Binding; supportsTurnContext?: true };

export function createGuestTurnContext(input: {
  lifetime: AbortSignal;
  eligible(agent: Agent): boolean;
  assertBinding(agent: Agent, binding: Binding): void;
  readPrep(
    id: string,
    active: AbortSignal,
    model?: boolean,
  ): Promise<
    | AccountTurnPrep
    | AccountTurnBindingPending
    | typeof accountTurnProtocolUnconfirmed
  >;
  readDispatch(
    id: string,
    active: AbortSignal,
    model?: boolean,
  ): Promise<AccountTurnDispatch | undefined>;
  readLegacyBinding(
    id: string,
    active: AbortSignal,
  ): Promise<LegacyBinding | null>;
}) {
  const prep = new WeakMap<Assembly, Preparation>();
  const legacyTurns = new WeakMap<
    AbortSignal,
    Pick<Turn, 'agent' | 'session'>
  >();
  const dispatch = new AsyncLocalStorage<Dispatch>();

  function assertTurn(turn: Turn) {
    turn.active.throwIfAborted();
    if (turn.session !== turn.agent.session)
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  }

  function assertAssembly(turn: Turn, context: Assembly) {
    assertTurn(turn);
    if (
      context.agent !== turn.agent ||
      context.scope !== turn.agent ||
      context.signal !== turn.caller
    )
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  }

  function begin(agent: Agent, caller: AbortSignal, owner?: AbortSignal): Turn {
    const active = AbortSignal.any(
      owner ? [caller, input.lifetime, owner] : [caller, input.lifetime],
    );
    active.throwIfAborted();
    return { agent, session: agent.session, caller, active };
  }

  async function readCurrentBinding(turn: Turn) {
    const current = await input.readLegacyBinding(turn.session.id, turn.active);
    assertTurn(turn);
    if (!current) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    input.assertBinding(turn.agent, current.binding);
    return current;
  }

  return {
    async withPrep<T>(
      context: Assembly,
      assemble: (model?: ModelRoute) => Promise<T>,
      owner?: AbortSignal,
      wantsModel?: boolean,
    ) {
      const { agent, scope, signal } = context;
      if (!agent || scope !== agent || !signal || !input.eligible(agent))
        return assemble();
      const enclosing = prep.get(context);
      if (enclosing) {
        assertAssembly(enclosing, context);
        input.assertBinding(agent, enclosing.binding);
        return assemble(enclosing.value?.modelRoute);
      }
      const turn = begin(agent, signal, owner);
      const receipt = await input.readPrep(
        turn.session.id,
        turn.active,
        wantsModel,
      );
      assertAssembly(turn, context);
      const unconfirmed = receipt === accountTurnProtocolUnconfirmed;
      const value = unconfirmed || 'status' in receipt ? undefined : receipt;
      legacyTurns.delete(signal);
      const current: LegacyBinding =
        value?.sessionBinding ?? (await readCurrentBinding(turn));
      const { binding } = current;
      assertAssembly(turn, context);
      if (unconfirmed) {
        // An older Worker cannot mark a successful authenticated read-session.
        // A generic failure alone is not a protocol negotiation.
        if (current.supportsTurnContext)
          throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
        legacyTurns.set(signal, { agent, session: turn.session });
      }
      input.assertBinding(agent, binding);
      prep.set(context, {
        ...turn,
        binding,
        value,
        supportsProjection:
          value !== undefined || current.supportsTurnContext === true,
      });
      try {
        const result = await assemble(value?.modelRoute);
        assertAssembly(turn, context);
        input.assertBinding(agent, binding);
        return result;
      } finally {
        prep.delete(context);
      }
    },
    prepFor(context: Assembly) {
      const outcome = prep.get(context);
      if (!outcome) return;
      assertAssembly(outcome, context);
      input.assertBinding(outcome.agent, outcome.binding);
      return (
        outcome.value ??
        (outcome.supportsProjection ? accountTurnBindingPending : undefined)
      );
    },
    assemblyReadSignal(context: Assembly) {
      const turn = prep.get(context);
      if (!turn) return;
      assertAssembly(turn, context);
      return turn.active;
    },
    async withDispatch<T, R>(
      agent: Agent,
      signal: AbortSignal,
      configure: () => Promise<T>,
      finish: (config: T, model?: ModelRoute) => R | Promise<R>,
      owner?: AbortSignal,
      wantsModel?: boolean,
    ) {
      if (!input.eligible(agent)) return finish(await configure());
      const turn = { ...begin(agent, signal, owner), configuring: true };
      let config: T;
      try {
        config = await dispatch.run(turn, configure);
      } finally {
        turn.configuring = false;
      }
      // DSH publishes the request header after this waterfall returns.
      // Complete binding and model authorization after inner configuration.
      assertTurn(turn);
      const legacy = legacyTurns.get(signal);
      const outcome =
        legacy?.agent === agent && legacy.session === turn.session
          ? undefined
          : await input.readDispatch(turn.session.id, turn.active, wantsModel);
      assertTurn(turn);
      const binding = outcome
        ? outcome.sessionBinding.binding
        : (await readCurrentBinding(turn)).binding;
      assertTurn(turn);
      input.assertBinding(agent, binding);
      const result = await finish(config, outcome?.modelRoute);
      assertTurn(turn);
      input.assertBinding(agent, binding);
      return result;
    },
    finishesDispatchBinding(agent: Agent, caller: AbortSignal) {
      const turn = dispatch.getStore();
      if (turn?.agent !== agent || turn.caller !== caller || !turn.configuring)
        return false;
      assertTurn(turn);
      return true;
    },
  };
}
