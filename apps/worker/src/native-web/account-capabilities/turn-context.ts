import { nativeAccountEffort } from './model-wire.js';
import { accountNativePromptRequestId } from '../native-inbox-facts.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { DEntryEmployeeSessionBinding as Binding } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
import type { LlmRetryEventData } from '@deepseek-ai/dsh-llm-retry';
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session';
import type { z as Zod } from 'zod';
import { accountPromptAssemblySource } from '../account-system-prompt.js';
import {
  accountModelReadFailureHeader,
  accountModelResponseError,
  type AccountPickerReceipt,
} from './model-wire.js';
import { isNativeTurnAdvisory } from './tool-disclosure.js';
import { isNativeContinuationInput } from './session-binding-wire.js';
import {
  accountTurnBindingPending,
  accountTurnContextReceipts,
  accountTurnProtocolUnconfirmed,
  type AccountTurnBindingPending,
  type AccountTurnCandidate,
  type AccountTurnDispatch,
  type AccountTurnLocator,
  type AccountTurnNativeReceipt,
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
  pushed?: ClaimedPreparation;
};
type Dispatch = Turn & { configuring: boolean };
type LegacyBinding = { binding: Binding; supportsTurnContext?: true };
type NativeInput = Pick<UserMessage, 'id' | 'source'>;
type Step = { turn: number; step: number };
type StepDispatch = Step & {
  model: ModelRoute;
  picker: AccountPickerReceipt | null;
  retry?: InvokedModel;
};
type SpentDispatch = StepDispatch & {
  attemptId?: string;
  invoked: InvokedModel;
  failure?: LlmFailure | false;
  recovering?: {
    provider: string;
    failure: LlmFailure;
    scheduled?: LlmRetryEventData;
    started?: number;
  };
  retryStarted?: number;
};
type InvokedModel = {
  provider: string;
  model: string;
  reasoningEffort?: string;
};
type ClaimedPreparation = {
  candidate: AccountTurnCandidate;
  messageId: string;
  verified?: Promise<void>;
  caller?: AbortSignal;
  entered?: true;
  dispatched?: 'push' | 'pull';
  receipt?: AccountTurnNativeReceipt;
  step?: StepDispatch;
  used?: SpentDispatch;
  next?: { afterStep: number; caller: AbortSignal; value: AccountTurnPrep };
};
type Claim = {
  session: Agent['session'];
  turn: number;
  preparation?: ClaimedPreparation;
  managed?: ClaimedPreparation;
  preparationRejected?: string;
};
const legacyPreparationMs = 6_000;
const stagedPreparationLimit = 32;
const preparationMissing = 'D_ENTRY_ACCOUNT_TURN_PREPARATION_MISSING';
export const accountTurnBindingMismatch =
  'D_ENTRY_ACCOUNT_TURN_BINDING_MISMATCH';
export class AccountTurnAdmissionError extends Error {}

async function readTurnAdmission<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AccountTurnAdmissionError) throw error;
    throw new AccountTurnAdmissionError(
      error instanceof Error &&
        error.message === 'D_ENTRY_ACCOUNT_GUEST_REVOKED'
        ? error.message
        : 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
      { cause: error },
    );
  }
}

export async function readAccountTurnRefusal(
  reply: Response,
  z: typeof Zod,
  selectingModel = false,
) {
  if (reply.status !== 403) return;
  if (
    selectingModel &&
    reply.headers.get(accountModelReadFailureHeader) === 'denied'
  ) {
    const cause = accountModelResponseError(reply);
    return new AccountTurnAdmissionError(cause.message, { cause });
  }
  const refusal = z
    .object({ code: z.enum(['DENIED', 'STALE_BINDING']) })
    .safeParse(await reply.json().catch(() => null));
  if (refusal.success)
    return new AccountTurnAdmissionError(
      refusal.data.code === 'STALE_BINDING'
        ? accountTurnBindingMismatch
        : 'D_ENTRY_ACCOUNT_GUEST_REVOKED',
    );
}

export async function readAccountTurnClaimBinding(
  reply: Response,
  signal: AbortSignal,
  z: typeof Zod,
): Promise<Binding> {
  const unavailable = 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE';
  try {
    if (reply.ok) {
      const current = accountTurnContextReceipts(z).dispatchReply.parse(
        await reply.json(),
      );
      signal.throwIfAborted();
      if (!('status' in current)) return current.sessionBinding.binding;
    } else if (reply.status === 403) {
      const denial = await readAccountTurnRefusal(reply, z);
      signal.throwIfAborted();
      if (denial) throw denial;
    } else await reply.body?.cancel();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AccountTurnAdmissionError) throw error;
    throw Error(unavailable, { cause: error });
  }
  signal.throwIfAborted();
  throw Error(unavailable);
}

function isManagedOccurrence(message: NativeInput) {
  const { source } = message;
  return (
    (source.kind === 'user' || isNativeContinuationInput(message)) &&
    'rpcId' in source &&
    'principal' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'managedTurn' in source.principal &&
    source.principal.managedTurn === 2
  );
}

function matchesOccurrence(
  candidate: AccountTurnCandidate,
  message: NativeInput,
) {
  const { source } = message;
  return (
    (candidate.locator.continuation
      ? isNativeContinuationInput(message)
      : source.kind === 'user') &&
    accountNativePromptRequestId(source) === candidate.locator.requestId &&
    'principal' in source &&
    source.principal?.kind === 'allrice-d-entry' &&
    'scopeId' in source.principal &&
    source.principal.scopeId === candidate.locator.scopeId &&
    ('authority' in candidate
      ? 'managedTurn' in source.principal && source.principal.managedTurn === 2
      : !('managedTurn' in source.principal))
  );
}

export function createGuestTurnContext(input: {
  lifetime: AbortSignal;
  eligible(agent: Agent): boolean;
  assertBinding(agent: Agent, binding: Binding): void;
  assertCarrier?(candidate: AccountTurnCandidate): void;
  watchBinding?(binding: Binding): void;
  modelSelection?: boolean;
  readPrep(
    id: string,
    active: AbortSignal,
    model?: boolean,
    picker?: true,
  ): Promise<
    | AccountTurnPrep
    | AccountTurnBindingPending
    | typeof accountTurnProtocolUnconfirmed
  >;
  readDispatch(
    id: string,
    active: AbortSignal,
    model?: boolean,
    picker?: true,
  ): Promise<AccountTurnDispatch | undefined>;
  readLegacyBinding(
    id: string,
    active: AbortSignal,
  ): Promise<LegacyBinding | null>;
  readClaimBinding(
    locator: AccountTurnLocator,
    active: AbortSignal,
  ): Promise<Binding>;
}) {
  const prep = new WeakMap<object, Preparation>();
  const legacyTurns = new WeakMap<
    AbortSignal,
    Pick<Turn, 'agent' | 'session'>
  >();
  const dispatch = new AsyncLocalStorage<Dispatch>();
  // Managed preparation belongs to an offer until DSH inserts it, then to
  // that exact inbox message until claim/discard. The sender drops unsent
  // offers. The optional legacy optimization still expires before a pull.
  const staged = new Map<
    string,
    {
      expiresAt?: number;
      agent?: Agent;
      session?: Agent['session'];
      messageId?: string;
      candidate: AccountTurnCandidate;
    }
  >();
  input.lifetime.addEventListener('abort', () => staged.clear(), {
    once: true,
  });
  const claimed = new WeakMap<Agent, Claim>();

  function currentClaim(agent: Agent) {
    const claim = claimed.get(agent);
    return claim?.session === agent.session ? claim : undefined;
  }

  function matchesAgent(
    pending: NonNullable<ReturnType<typeof staged.get>>,
    agent: Agent,
  ) {
    return (
      !pending.agent ||
      (pending.agent === agent && pending.session === agent.session)
    );
  }

  function needsCurrentModel(wantsModel?: boolean) {
    // A database picker write does not advance the Guest's projection.
    return input.modelSelection === true && wantsModel !== false;
  }

  function canUsePreparation(
    prepared: ClaimedPreparation,
    wantsModel?: boolean,
  ) {
    if ('authority' in prepared.candidate) {
      input.assertCarrier?.(prepared.candidate);
      return (
        !needsCurrentModel(wantsModel) ||
        !!prepared.candidate.preparation.modelRoute
      );
    }
    return !needsCurrentModel(wantsModel) && !prepared.dispatched;
  }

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

  function assertPushed(turn: Turn, pushed?: ClaimedPreparation) {
    if (pushed && currentClaim(turn.agent)?.preparation !== pushed)
      throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    if (pushed) input.assertCarrier?.(pushed.candidate);
  }

  function begin(agent: Agent, caller: AbortSignal, owner?: AbortSignal): Turn {
    const active = AbortSignal.any(
      owner ? [caller, input.lifetime, owner] : [caller, input.lifetime],
    );
    active.throwIfAborted();
    return { agent, session: agent.session, caller, active };
  }

  async function readCurrentBinding(turn: Turn) {
    const current = await readTurnAdmission(turn.active, () =>
      input.readLegacyBinding(turn.session.id, turn.active),
    );
    assertTurn(turn);
    if (!current)
      throw new AccountTurnAdmissionError('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    input.assertBinding(turn.agent, current.binding);
    return current;
  }

  async function verifyClaim(turn: Turn, claim: Claim | undefined) {
    if (claim?.preparationRejected)
      throw new AccountTurnAdmissionError(claim.preparationRejected);
    const prepared = claim?.managed;
    if (!prepared || !('authority' in prepared.candidate)) return;
    const { candidate } = prepared;
    const binding = candidate.preparation.sessionBinding.binding;
    input.assertCarrier?.(candidate);
    input.assertBinding(turn.agent, binding);
    prepared.verified ??= (async () => {
      const current = await readTurnAdmission(turn.active, () =>
        input.readClaimBinding(candidate.locator, turn.active),
      );
      if (!isDeepStrictEqual(current, binding))
        throw new AccountTurnAdmissionError(accountTurnBindingMismatch);
    })();
    await prepared.verified;
    assertTurn(turn);
    if (currentClaim(turn.agent) !== claim)
      throw new AccountTurnAdmissionError(accountTurnBindingMismatch);
    input.assertCarrier?.(candidate);
    input.assertBinding(turn.agent, binding);
  }

  return {
    stage(
      agent: Agent | undefined,
      candidate: AccountTurnCandidate,
      signal: AbortSignal,
    ) {
      input.lifetime.throwIfAborted();
      signal.throwIfAborted();
      const { locator, preparation } = candidate;
      const binding = preparation.sessionBinding.binding;
      if (
        locator.sessionId !== binding.nativeSessionId ||
        (agent && locator.sessionId !== agent.session.id)
      )
        throw Error(accountTurnBindingMismatch);
      if (agent) input.assertBinding(agent, binding);
      const now = performance.now();
      for (const [id, pending] of staged)
        if (pending.expiresAt !== undefined && pending.expiresAt <= now)
          staged.delete(id);
      const existing = staged.get(locator.sessionId);
      if (
        existing?.candidate.locator.scopeId === locator.scopeId ||
        (agent &&
          currentClaim(agent)?.preparation?.candidate.locator.scopeId ===
            locator.scopeId)
      )
        throw Error(accountTurnBindingMismatch);
      if (
        existing?.messageId ||
        (!existing && staged.size >= stagedPreparationLimit)
      )
        return false;
      staged.set(locator.sessionId, {
        ...(!('authority' in candidate) && {
          expiresAt: now + legacyPreparationMs,
        }),
        agent,
        session: agent?.session,
        candidate,
      });
      return true;
    },
    drop(locator: AccountTurnLocator) {
      const pending = staged.get(locator.sessionId);
      if (
        pending &&
        !pending.messageId &&
        pending.candidate.locator.scopeId === locator.scopeId &&
        pending.candidate.locator.requestId === locator.requestId
      )
        staged.delete(locator.sessionId);
    },
    inserted(agent: Agent, message: NativeInput) {
      const pending = staged.get(agent.session.id);
      if (
        !pending ||
        !('authority' in pending.candidate) ||
        pending.messageId ||
        !matchesAgent(pending, agent) ||
        !matchesOccurrence(pending.candidate, message)
      )
        return;
      pending.agent = agent;
      pending.session = agent.session;
      pending.messageId = message.id;
    },
    claim(agent: Agent, message: NativeInput, turn: number) {
      if (isNativeTurnAdvisory(message)) return;
      const prior = currentClaim(agent);
      const occurrence = staged.get(agent.session.id);
      const managed = isManagedOccurrence(message);
      const expired =
        occurrence?.expiresAt !== undefined &&
        occurrence.expiresAt <= performance.now();
      const pending =
        occurrence &&
        !expired &&
        matchesAgent(occurrence, agent) &&
        (!managed || occurrence.messageId === message.id)
          ? occurrence.candidate
          : undefined;
      const matching = pending && matchesOccurrence(pending, message);
      const rejected =
        managed && !matching
          ? occurrence
            ? accountTurnBindingMismatch
            : preparationMissing
          : undefined;
      if (matching || expired) staged.delete(agent.session.id);
      const preparation = matching
        ? { candidate: pending, messageId: message.id }
        : undefined;
      if (prior?.turn === turn) {
        // A turn with more than one claimed input has its own read path.
        prior.preparation = undefined;
        prior.preparationRejected ??= rejected;
        if (managed && preparation) {
          if (prior.managed)
            prior.preparationRejected ??= accountTurnBindingMismatch;
          else prior.managed = preparation;
        }
        return;
      }
      claimed.set(agent, {
        session: agent.session,
        turn,
        ...(rejected && { preparationRejected: rejected }),
        preparation,
        ...(managed && { managed: preparation }),
      });
    },
    async verifyClaim(agent: Agent, turn: number, caller: AbortSignal) {
      const claim = currentClaim(agent);
      if (claim?.turn === turn) await verifyClaim(begin(agent, caller), claim);
    },
    enter(
      agent: Agent,
      turn: number,
      caller: AbortSignal,
      messages: readonly NativeInput[],
    ) {
      const claim = currentClaim(agent);
      const prep = claim?.preparation;
      const inputs = messages.filter(
        (message) => !isNativeTurnAdvisory(message),
      );
      const [message] = inputs;
      if (claim?.turn !== turn || !prep || caller.aborted) return;
      if (
        'authority' in prep.candidate &&
        (inputs.length > 1 || (prep.receipt && inputs.length > 0))
      ) {
        // A new input joined the step. Check the mixed turn through its own
        // native proof instead of extending the earlier human occurrence.
        claim.preparation = undefined;
        return;
      }
      if (
        ('authority' in prep.candidate || prep.caller === caller) &&
        inputs.length === 1 &&
        message &&
        message.id === prep.messageId &&
        matchesOccurrence(prep.candidate, message)
      ) {
        input.assertCarrier?.(prep.candidate);
        prep.caller = caller;
        prep.entered = true;
      }
    },
    recordAdoption(agent: Agent, message: NativeInput, sequence: number) {
      const claim = currentClaim(agent);
      const prep = claim?.preparation;
      if (
        claim &&
        prep?.entered &&
        prep.dispatched === 'push' &&
        !prep.receipt &&
        prep.caller &&
        !prep.caller.aborted &&
        !input.lifetime.aborted &&
        message.id === prep.messageId &&
        matchesOccurrence(prep.candidate, message)
      )
        prep.receipt = {
          ...prep.candidate.locator,
          messageId: message.id,
          turn: claim.turn,
          sequence,
        };
    },
    receipt(agent: Agent, caller: AbortSignal) {
      const prep = currentClaim(agent)?.preparation;
      if (
        prep?.receipt &&
        prep.caller === caller &&
        !caller.aborted &&
        !input.lifetime.aborted
      ) {
        input.assertBinding(
          agent,
          prep.candidate.preparation.sessionBinding.binding,
        );
        return prep.receipt;
      }
    },
    takeManagedReceipt(
      agent: Agent,
      caller: AbortSignal | undefined,
      position: (Step & { id?: string }) | undefined,
      model: InvokedModel,
    ) {
      const claim = currentClaim(agent);
      if (claim?.preparationRejected) throw Error(claim.preparationRejected);
      const prepared = claim?.preparation;
      if (
        !prepared ||
        !('authority' in prepared.candidate) ||
        !input.eligible(agent)
      )
        return;
      const { receipt, step } = prepared;
      const selected = step?.model;
      const expected = step?.retry ?? selected;
      input.assertCarrier?.(prepared.candidate);
      if (
        !receipt ||
        !caller ||
        !position ||
        prepared.caller !== caller ||
        caller.aborted ||
        input.lifetime.aborted ||
        !step ||
        step.turn !== position.turn ||
        step.step !== position.step ||
        (step.retry &&
          (!position.id || position.id === prepared.used?.attemptId)) ||
        (expected &&
          (expected.provider !== model.provider ||
            expected.model !== model.model ||
            nativeAccountEffort(expected.reasoningEffort) !==
              model.reasoningEffort))
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      input.assertBinding(
        agent,
        prepared.candidate.preparation.sessionBinding.binding,
      );
      delete prepared.step;
      delete prepared.next;
      prepared.used = {
        ...step,
        attemptId: position.id,
        invoked: { ...model },
      };
      return {
        locator: receipt,
        modelChoice:
          selected && step.picker
            ? { ...step.picker, reasoningEffort: selected.reasoningEffort }
            : null,
      };
    },
    recordManagedFailure(
      agent: Agent,
      caller: AbortSignal,
      position: Step & { id: string },
      failure: LlmFailure,
    ) {
      const prepared = currentClaim(agent)?.preparation;
      const used = prepared?.used;
      if (
        used?.attemptId === position.id &&
        used.turn === position.turn &&
        used.step === position.step &&
        used.failure === undefined &&
        prepared?.caller === caller &&
        !caller.aborted &&
        !input.lifetime.aborted
      )
        used.failure = failure;
    },
    observeRetry(agent: Agent, event: SessionEvent) {
      if (event.type !== 'llm/retry' && event.type !== 'llm/retry-started')
        return;
      const used = currentClaim(agent)?.preparation?.used;
      const recovering = used?.recovering;
      if (
        !recovering ||
        event.data.turn !== used.turn ||
        event.data.step !== used.step
      )
        return;
      if (
        event.type === 'llm/retry' &&
        !recovering.scheduled &&
        event.data.provider === recovering.provider &&
        isDeepStrictEqual(event.data.failure, recovering.failure)
      )
        recovering.scheduled = event.data;
      else if (
        event.type === 'llm/retry-started' &&
        recovering.started === undefined &&
        recovering.scheduled &&
        event.data.retryId === recovering.scheduled.retryId &&
        event.data.retry === recovering.scheduled.retry
      )
        recovering.started = event.seq;
      else delete used.recovering;
    },
    async withManagedRetry<T extends { kind: string } | undefined>(
      request: Step & {
        agent: Agent;
        signal: AbortSignal;
        provider: string;
        failure: LlmFailure;
      },
      recover: () => Promise<T>,
    ): Promise<T | undefined> {
      const { agent, turn, step, signal, failure, provider } = request;
      const claim = currentClaim(agent);
      const prepared = claim?.managed;
      const used = prepared?.used;
      if (!used || used.turn !== turn || used.step !== step) return recover();
      const previous = used.failure;
      if (
        claim?.preparation !== prepared ||
        prepared?.caller !== signal ||
        !input.eligible(agent) ||
        signal.aborted ||
        input.lifetime.aborted
      )
        return;
      if (!previous || !isDeepStrictEqual(failure, previous)) {
        // These public DSH handlers can repair the conversation for the next
        // request. Their recovery decision carries no model-dispatch proof.
        if (
          previous === undefined &&
          (failure.code === 'CONTEXT_WINDOW_EXCEEDED' ||
            (failure.code === 'IMAGE_OFFLOAD_REQUIRED' &&
              failure.offloadImages !== undefined))
        ) {
          used.failure = false;
          await recover();
        }
        return;
      }
      used.failure = false;
      const recovering: NonNullable<SpentDispatch['recovering']> = {
        failure,
        provider,
      };
      used.recovering = recovering;
      try {
        const result = await recover();
        if (
          result?.kind !== 'retry' ||
          recovering.started === undefined ||
          used.recovering !== recovering ||
          currentClaim(agent)?.preparation !== prepared ||
          prepared.used !== used ||
          !input.eligible(agent) ||
          signal.aborted ||
          input.lifetime.aborted
        )
          return;
        used.retryStarted = recovering.started;
        return result;
      } finally {
        delete used.recovering;
      }
    },
    assertManagedRetryRoute(agent: Agent) {
      const prepared = currentClaim(agent)?.managed;
      if (prepared?.step?.retry) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
    },
    discard(agent: Agent, message: NativeInput) {
      const pending = staged.get(agent.session.id);
      if (
        pending &&
        matchesAgent(pending, agent) &&
        (!pending.messageId || pending.messageId === message.id) &&
        matchesOccurrence(pending.candidate, message)
      )
        staged.delete(agent.session.id);
    },
    retire(agent: Agent) {
      if (staged.get(agent.session.id)?.agent === agent)
        staged.delete(agent.session.id);
      claimed.delete(agent);
    },
    finishTurn(agent: Agent, turn: number) {
      if (currentClaim(agent)?.turn === turn) claimed.delete(agent);
    },
    async withPrep<T>(
      context: Assembly,
      assemble: (model?: ModelRoute) => Promise<T>,
      owner?: AbortSignal,
      wantsModel?: boolean,
    ) {
      const { agent, scope, signal } = context;
      if (!agent || scope !== agent || !signal || !input.eligible(agent))
        return assemble();
      const source = accountPromptAssemblySource(context);
      const enclosing = prep.get(source);
      if (enclosing) {
        assertAssembly(enclosing, context);
        assertPushed(enclosing, enclosing.pushed);
        input.assertBinding(agent, enclosing.binding);
        return assemble(enclosing.value?.modelRoute);
      }
      const turn = begin(agent, signal, owner);
      const claim = currentClaim(agent);
      await verifyClaim(turn, claim);
      const candidate = claim?.preparation;
      const pushed =
        candidate &&
        canUsePreparation(candidate, wantsModel) &&
        ('authority' in candidate.candidate ||
          !candidate.caller ||
          candidate.caller === turn.caller)
          ? candidate
          : undefined;
      if (pushed && !('authority' in pushed.candidate))
        pushed.caller = turn.caller;
      const staged =
        pushed && 'authority' in pushed.candidate
          ? pushed.candidate
          : undefined;
      const afterStep = staged ? pushed?.used?.step : undefined;
      const includePicker = staged?.authority.route ? true : undefined;
      function readPreparation(includePicker?: true) {
        return readTurnAdmission(turn.active, () =>
          input.readPrep(
            turn.session.id,
            turn.active,
            wantsModel,
            ...(includePicker ? ([includePicker] as const) : []),
          ),
        );
      }
      let receipt =
        afterStep !== undefined
          ? await readPreparation(includePicker)
          : (pushed?.candidate.preparation ?? (await readPreparation()));
      assertAssembly(turn, context);
      assertPushed(turn, pushed);
      let recoveredBinding: LegacyBinding | undefined;
      if (
        receipt !== accountTurnProtocolUnconfirmed &&
        'status' in receipt &&
        !pushed
      ) {
        recoveredBinding = await readCurrentBinding(turn);
        assertAssembly(turn, context);
        if (recoveredBinding.supportsTurnContext) {
          receipt = await readPreparation();
          assertAssembly(turn, context);
          if (receipt === accountTurnProtocolUnconfirmed || 'status' in receipt)
            throw new AccountTurnAdmissionError(
              'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
            );
          if (
            !isDeepStrictEqual(
              receipt.sessionBinding.binding,
              recoveredBinding.binding,
            )
          )
            throw new AccountTurnAdmissionError(accountTurnBindingMismatch);
        }
      }
      const unconfirmed = receipt === accountTurnProtocolUnconfirmed;
      const value =
        receipt === accountTurnProtocolUnconfirmed || 'status' in receipt
          ? undefined
          : receipt;
      if (pushed && afterStep !== undefined) {
        if (!value || (includePicker && (!value.picker || !value.modelRoute)))
          throw new AccountTurnAdmissionError(
            'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
          );
        if (
          !isDeepStrictEqual(
            pushed.candidate.preparation.sessionBinding.binding,
            value.sessionBinding.binding,
          )
        )
          throw new AccountTurnAdmissionError(accountTurnBindingMismatch);
        pushed.next = { afterStep, caller: signal, value };
      }
      legacyTurns.delete(signal);
      const current: LegacyBinding =
        value?.sessionBinding ??
        recoveredBinding ??
        (await readCurrentBinding(turn));
      const { binding } = current;
      assertAssembly(turn, context);
      if (unconfirmed) {
        // An older Worker cannot mark a successful authenticated read-session.
        // A generic failure alone is not a protocol negotiation.
        if (current.supportsTurnContext)
          throw new AccountTurnAdmissionError(
            'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
          );
        legacyTurns.set(signal, { agent, session: turn.session });
      }
      input.assertBinding(agent, binding);
      if (pushed && 'authority' in pushed.candidate)
        input.watchBinding?.(binding);
      prep.set(source, {
        ...turn,
        binding,
        value,
        supportsProjection:
          value !== undefined || current.supportsTurnContext === true,
        pushed,
      });
      try {
        const result = await assemble(value?.modelRoute);
        assertAssembly(turn, context);
        assertPushed(turn, pushed);
        input.assertBinding(agent, binding);
        return result;
      } finally {
        prep.delete(source);
      }
    },
    prepFor(context: Assembly) {
      const outcome = prep.get(accountPromptAssemblySource(context));
      if (!outcome) return;
      assertAssembly(outcome, context);
      assertPushed(outcome, outcome.pushed);
      input.assertBinding(outcome.agent, outcome.binding);
      return (
        outcome.value ??
        (outcome.supportsProjection ? accountTurnBindingPending : undefined)
      );
    },
    assemblyReadSignal(context: Assembly) {
      const turn = prep.get(accountPromptAssemblySource(context));
      if (!turn) return;
      assertAssembly(turn, context);
      assertPushed(turn, turn.pushed);
      return turn.active;
    },
    async withDispatch<T, R>(
      agent: Agent,
      signal: AbortSignal,
      configure: () => Promise<T>,
      finish: (config: T, model?: ModelRoute) => R | Promise<R>,
      owner?: AbortSignal,
      wantsModel?: boolean,
      position?: Step,
    ) {
      const initialClaim = currentClaim(agent);
      const initial = initialClaim?.preparation;
      const used = initialClaim?.managed?.used;
      const sameStep = !!used && position?.step === used.step;
      if (!input.eligible(agent)) {
        if (sameStep) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        return finish(await configure());
      }
      const turn = { ...begin(agent, signal, owner), configuring: true };
      if (sameStep) {
        if (
          used.retryStarted === undefined ||
          position?.turn !== used.turn ||
          initial?.caller !== signal ||
          initial.used !== used ||
          !initial.receipt ||
          initial.next
        )
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        delete used.retryStarted;
      }
      await verifyClaim(turn, initialClaim);
      let config: T;
      try {
        config = await dispatch.run(turn, configure);
      } finally {
        turn.configuring = false;
      }
      // DSH publishes the request header after this waterfall returns.
      // Complete binding and model authorization after inner configuration.
      assertTurn(turn);
      const claim = currentClaim(agent);
      if (claim?.preparationRejected) throw Error(claim.preparationRejected);
      const prepared = claim?.preparation;
      const pushed =
        prepared?.caller === signal &&
        prepared.entered &&
        canUsePreparation(prepared, wantsModel) &&
        input.eligible(agent)
          ? prepared
          : undefined;
      if (
        prepared &&
        'authority' in prepared.candidate &&
        !pushed &&
        input.eligible(agent)
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      if (prepared?.caller === signal)
        prepared.dispatched = pushed ? 'push' : 'pull';
      const legacy = legacyTurns.get(signal);
      const staged =
        pushed && 'authority' in pushed.candidate
          ? pushed.candidate
          : undefined;
      // Keep a later step's prompt snapshot and its dispatch on the same
      // authorized choice. Only the native occurrence crosses step boundaries.
      const fresh = !!staged && pushed?.used !== undefined;
      const next = pushed?.next;
      if (
        sameStep
          ? !fresh || pushed !== initial || pushed?.used !== used
          : fresh &&
            (!next ||
              next.afterStep !== pushed?.used?.step ||
              next.caller !== signal)
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      const readPicker = staged?.authority.route ? true : undefined;
      const outcome = fresh
        ? await input.readDispatch(
            turn.session.id,
            turn.active,
            wantsModel,
            readPicker,
          )
        : (pushed?.candidate.preparation ??
          (legacy?.agent === agent && legacy.session === turn.session
            ? undefined
            : await input.readDispatch(
                turn.session.id,
                turn.active,
                wantsModel,
              )));
      const picker = fresh ? outcome?.picker : staged?.authority.route;
      if (
        fresh &&
        (!outcome ||
          !isDeepStrictEqual(
            outcome.sessionBinding.binding,
            sameStep
              ? staged.preparation.sessionBinding.binding
              : next?.value.sessionBinding.binding,
          ) ||
          !isDeepStrictEqual(
            outcome.modelRoute,
            sameStep ? used.model : next?.value.modelRoute,
          ) ||
          !isDeepStrictEqual(
            outcome.picker ?? null,
            sameStep ? used.picker : (next?.value.picker ?? null),
          ))
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      assertTurn(turn);
      assertPushed(turn, pushed);
      const binding = outcome
        ? outcome.sessionBinding.binding
        : (await readCurrentBinding(turn)).binding;
      assertTurn(turn);
      input.assertBinding(agent, binding);
      const result = await finish(config, outcome?.modelRoute);
      assertTurn(turn);
      assertPushed(turn, pushed);
      input.assertBinding(agent, binding);
      if (pushed && staged) {
        if (
          !position ||
          position.turn !== currentClaim(agent)?.turn ||
          (sameStep
            ? pushed.used !== used || pushed.step !== undefined
            : pushed.used !== undefined && position.step <= pushed.used.step)
        )
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        pushed.step = {
          ...position,
          model: outcome?.modelRoute ?? null,
          picker: picker ?? null,
          ...(sameStep && { retry: used.invoked }),
        };
      }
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
