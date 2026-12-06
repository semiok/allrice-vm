import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { z as Zod } from 'zod';
import type {
  AntCollabPreference,
  createAccountAntCollab,
} from '../account-ant-collab.js';
import {
  accountBrandMediaUnavailable,
  createAccountBrandMedia,
  logAccountBrandMediaUnavailable,
  type AccountBrandMediaDescriptor,
} from '../account-brand-media.js';
import {
  createDEntryDelegationToolInput,
  DEntryDelegationToolName,
} from '../account-delegation-wire.js';
import { nativeDelegationIssuer } from './native-proof.js';
import { accountModelReadTimeoutMs } from './model-wire.js';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';
import {
  accountLegacyTurnProtocol,
  accountTurnContextReceipts,
  accountTurnClockHeader,
  parseAccountTurnClock,
  accountTurnPrepFallback,
} from './turn-context-wire.js';
import {
  accountTeamResultMeta,
  accountTeamToolHistory,
} from './team-history.js';

type AccountGuestReverse = {
  host: DEntryAccountHostKey;
  secret: string;
  reverseOrigin: string;
  egressCapability: string;
};

export type NativeHumanOrigin = (id: string) => {
  signal: AbortSignal;
  rootSessionId: string;
  requestId: string;
  messageId: string;
  cursor: number;
} | null;

export type BrandMediaOrigin = {
  (id: string, phase: 'assembly'): AbortSignal | null;
  (id: string, phase: 'dispatch'): ReturnType<NativeHumanOrigin>;
};

export function postAccountGuestControl(
  config: AccountGuestReverse,
  command: string,
  args: object,
  signal: AbortSignal,
) {
  const { host, secret, reverseOrigin, egressCapability } = config;
  signal.throwIfAborted();
  return fetch(new URL('/v1/account-control', reverseOrigin), {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + egressCapability,
      'x-allrice-account-control': secret,
    },
    body: JSON.stringify({ generation: host.generation, command, args }),
  });
}

function isAccountGuestWriteFrozen(response: Response) {
  return (
    response.status === 503 &&
    response.headers.get('x-allrice-account-retry') === 'a2-write-frozen'
  );
}

function waitForAccountGuestControlRetry(signal: AbortSignal, waitMs = 100) {
  return delay(waitMs, undefined, { signal, ref: false }).catch(
    (error: unknown) => {
      signal.throwIfAborted();
      throw error;
    },
  );
}

export function createAccountGuestTurnReader(
  config: AccountGuestReverse & { modelSelection?: true },
  z: typeof Zod,
) {
  const receipts = accountTurnContextReceipts(z);
  const model = config.modelSelection === true;
  const clockSamples = new WeakMap<
    AbortSignal,
    { id: string; clock: string; offsetUpper: number }
  >();
  async function read<T>(
    command: 'read-turn-prep' | 'read-turn-dispatch',
    args: { id: string; brandMedia?: boolean },
    caller: AbortSignal,
    schema: Zod.ZodType<T>,
    turn?: AbortSignal,
  ): Promise<T | typeof accountLegacyTurnProtocol | undefined> {
    const preparing = command === 'read-turn-prep';
    const dynamicDispatch = model && !preparing;
    const deadline =
      preparing || dynamicDispatch ? new AbortController() : undefined;
    const active = deadline
      ? AbortSignal.any([caller, deadline.signal])
      : caller;
    let retried = false;
    for (;;) {
      try {
        const sentAt = performance.now();
        const response = await postAccountGuestControl(
          config,
          command,
          { ...args, model },
          active,
        );
        const stamp = parseAccountTurnClock(
          response.headers.get(accountTurnClockHeader),
        );
        if (preparing && turn && stamp) {
          clockSamples.set(turn, {
            id: args.id,
            clock: stamp.clock,
            offsetUpper: stamp.receivedAt - sentAt,
          });
        }
        if (response.ok) {
          if (dynamicDispatch && stamp?.modelStartedAt === undefined) {
            await response.body?.cancel().catch(() => {});
            throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
          }
          const now = performance.now();
          let expiresAt = preparing ? now + 3_000 : Number.POSITIVE_INFINITY;
          if (dynamicDispatch && stamp?.modelStartedAt !== undefined) {
            // Either request's send precedes the corresponding Host receive.
            // A same-turn prep sample keeps dispatch's ingress wait outside
            // the model budget, while either bound rejects late receipts.
            const sample = turn && clockSamples.get(turn);
            const offsetUpper = Math.min(
              stamp.receivedAt - sentAt,
              sample?.clock === stamp.clock && sample.id === args.id
                ? sample.offsetUpper
                : Number.POSITIVE_INFINITY,
            );
            expiresAt =
              stamp.modelStartedAt - offsetUpper + accountModelReadTimeoutMs;
          }
          const remaining = Math.ceil(expiresAt - now);
          const timeout = () => Error('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
          if (remaining <= 0) {
            deadline?.abort(timeout());
            throw timeout();
          }
          const timer = deadline
            ? setTimeout(() => deadline?.abort(timeout()), remaining).unref()
            : undefined;
          try {
            const value = schema.parse(await response.json());
            active.throwIfAborted();
            if (performance.now() >= expiresAt)
              throw Error('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
            return value;
          } catch (error) {
            caller.throwIfAborted();
            if (
              preparing &&
              (deadline?.signal.aborted ||
                performance.now() >= expiresAt ||
                accountGuestReadTransportFailed(error))
            )
              return undefined;
            throw error;
          } finally {
            clearTimeout(timer);
          }
        }
        await response.body?.cancel().catch(() => {});
        active.throwIfAborted();
        if (isAccountGuestWriteFrozen(response)) {
          await waitForAccountGuestControlRetry(active);
          continue;
        }
        if (
          command === 'read-turn-prep' &&
          response.status === 503 &&
          response.headers.get('x-allrice-account-retry') ===
            accountTurnPrepFallback
        )
          return undefined;
        if (response.status === 502 && !dynamicDispatch) {
          if (!retried) {
            retried = true;
            continue;
          }
          // Only prep detects a retained Guest's older Worker. Dispatch
          // never interprets an ambiguous failure as a new selection budget.
          return preparing ? accountLegacyTurnProtocol : undefined;
        }
        if (response.status >= 500)
          throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      } catch (error) {
        active.throwIfAborted();
        if (
          dynamicDispatch ||
          retried ||
          !accountGuestReadTransportFailed(error)
        )
          throw error;
        retried = true;
      }
    }
  }
  return {
    readPrep(
      id: string,
      active: AbortSignal,
      brandMedia: boolean,
      turn?: AbortSignal,
    ) {
      return read(
        'read-turn-prep',
        { id, brandMedia },
        active,
        receipts.prep,
        turn,
      );
    },
    async readDispatch(id: string, active: AbortSignal, turn?: AbortSignal) {
      active.throwIfAborted();
      const value = await read(
        'read-turn-dispatch',
        { id },
        active,
        receipts.dispatchReply,
        turn,
      );
      if (value === accountLegacyTurnProtocol)
        throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
      if (value && 'failure' in value)
        throw Error(
          value.failure === 'denied'
            ? 'D_ENTRY_ACCOUNT_GUEST_REVOKED'
            : 'D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE',
        );
      return value;
    },
  };
}

function accountGuestReadTransportFailed(error: unknown) {
  const cause = error instanceof TypeError ? error.cause : undefined;
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (cause instanceof Error &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      [
        'ECONNREFUSED',
        'ECONNRESET',
        'EPIPE',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(cause.code))
  );
}

async function readAccountGuestToolGrant(
  config: AccountGuestReverse,
  command: 'read-ant-collab-grant' | 'read-subagent-grant',
  args: { id: string; forExecution?: true },
  caller: AbortSignal,
  firstTimeoutMs = 1_000,
) {
  const read = async (deadline: AbortSignal) => {
    const signal = AbortSignal.any([caller, deadline]);
    for (;;) {
      const response = await postAccountGuestControl(
        config,
        command,
        args,
        signal,
      );
      if (response.ok) {
        const value: unknown = await response.json();
        signal.throwIfAborted();
        return { ok: true as const, value };
      }
      await response.body?.cancel().catch(() => {});
      caller.throwIfAborted();
      if (!isAccountGuestWriteFrozen(response))
        return { ok: false as const, status: response.status };
      await waitForAccountGuestControlRetry(signal);
    }
  };
  const liveTeam = command === 'read-ant-collab-grant' && args.forExecution;
  const lastAttempt = liveTeam ? 2 : 1;
  let deadline = AbortSignal.timeout(firstTimeoutMs);
  let recoveryStarted = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await read(deadline);
      // A generic 502 did not confirm the grant. Check it again using the
      // exact same authenticated scope. A definitive reply ends the read.
      if (result.ok || result.status !== 502 || attempt === lastAttempt)
        return result;
    } catch (error) {
      caller.throwIfAborted();
      if (
        attempt === lastAttempt ||
        (!(attempt === 0 && deadline.aborted && error === deadline.reason) &&
          !accountGuestReadTransportFailed(error))
      )
        throw error;
    }
    caller.throwIfAborted();
    if (attempt === 0) {
      // A live Team recheck can contend with native child startup and
      // settlement. Let the Worker complete its bounded 1.5 s shared read.
      recoveryStarted = performance.now();
      deadline = AbortSignal.timeout(liveTeam ? 2_000 : 1_000);
    }
    // Concurrent streams can lose several replies in the same short burst.
    // Space recovery attempts from the start of the window so an already
    // slow reply leaves the remaining time available for one fresh read.
    const waitMs =
      recoveryStarted + (attempt === 0 ? 100 : 500) - performance.now();
    if (liveTeam && waitMs > 0)
      await waitForAccountGuestControlRetry(
        AbortSignal.any([caller, deadline]),
        waitMs,
      );
  }
}

export async function readAccountGuestTeamGrant(
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
) {
  const active = AbortSignal.any([caller, lifetime]);
  const response = await readAccountGuestToolGrant(
    config,
    'read-ant-collab-grant',
    { id, forExecution },
    active,
  );
  active.throwIfAborted();
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) return null;
    throw Error('ANT_COLLAB_ADMISSION_REFUSED');
  }
  const { epoch, delegationActive } = z
    .strictObject({
      epoch: z.uuid().nullable(),
      delegationActive: z.literal(true).optional(),
    })
    .parse(response.value);
  return delegationActive ? undefined : epoch;
}

export async function readAccountGuestSubagentGrant(
  config: AccountGuestReverse,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
) {
  const response = await readAccountGuestToolGrant(
    config,
    'read-subagent-grant',
    { id },
    caller,
    // A live tool keeps its existing, shorter authority lease. Let a healthy
    // read finish within that lease, even if little time remains for retry.
    forExecution ? 1_000 : 2_000,
  );
  caller.throwIfAborted();
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) return null;
    throw Error('D_ENTRY_ACCOUNT_SUBAGENT_GRANT_UNAVAILABLE');
  }
  const { epoch } = z
    .strictObject({ epoch: z.uuid().nullable() })
    .parse(response.value);
  return epoch;
}

/** Use the same authenticated account-control request as the rest of the
 * Guest. Native proof identifies the accepted input independently of tool args. */
export function createAccountGuestBrandMedia(
  ctx: Context,
  config: AccountGuestReverse & { brandMedia: AccountBrandMediaDescriptor },
  lifetime: AbortSignal,
  getOrigin: () => BrandMediaOrigin | undefined,
  z: typeof Zod,
) {
  function requestOrigin(id: string) {
    const source = getOrigin()?.(id, 'dispatch');
    return source?.rootSessionId === id ? source : null;
  }
  const grantReceipt = accountBrandMediaGrantReceipt(z);
  const rootKinds = new WeakMap<
    Agent,
    'ordinary' | 'brand-media' | 'unconfirmed'
  >();
  const readReceipt = z.strictObject({ result: z.unknown() });
  async function ai(agent: Agent, signal: AbortSignal, output?: unknown) {
    const source = requestOrigin(agent.id);
    if (!source || rootKinds.get(agent) !== 'brand-media')
      throw accountBrandMediaUnavailable('read-origin');
    const active = AbortSignal.any([signal, source.signal, lifetime]);
    const response = await postAccountGuestControl(
      config,
      'brand-media-ai',
      {
        id: agent.id,
        requestId: source.requestId,
        messageId: source.messageId,
        cursor: source.cursor,
        ...(output === undefined ? {} : { output }),
      },
      active,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw accountBrandMediaUnavailable('read-http', response.status);
    }
    const { result } = readReceipt.parse(await response.json());
    active.throwIfAborted();
    return result;
  }
  return createAccountBrandMedia(
    ctx,
    {
      input: (agent) => requestOrigin(agent.id)?.messageId,
      async grant(agent, signal, phase, prepared) {
        if (agent.session.header.parentSession !== undefined) return null;
        const claimed =
          phase === 'assembly'
            ? getOrigin()?.(agent.id, 'assembly')
            : requestOrigin(agent.id)?.signal;
        if (!rootKinds.has(agent)) rootKinds.set(agent, 'unconfirmed');
        const active = AbortSignal.any([signal, claimed ?? signal, lifetime]);
        try {
          let value = prepared;
          if (!value) {
            const response = await postAccountGuestControl(
              config,
              'read-brand-media-grant',
              { id: agent.id },
              active,
            );
            if (!response.ok) {
              await response.body?.cancel();
              logAccountBrandMediaUnavailable('grant-http', response.status);
              return null;
            }
            value = grantReceipt.parse(await response.json());
          }
          active.throwIfAborted();
          const { grant, aiRoot } = value;
          rootKinds.set(agent, aiRoot ? 'brand-media' : 'ordinary');
          return claimed ? grant : null;
        } catch (error) {
          active.throwIfAborted();
          if (!(error instanceof TypeError || error instanceof SyntaxError))
            throw error;
          logAccountBrandMediaUnavailable('grant-http');
          return null;
        }
      },
      rootKind: (agent) =>
        rootKinds.get(agent) ??
        (agent.session.header.parentSession === undefined
          ? 'unconfirmed'
          : 'ordinary'),
      async pendingAi(agent, signal) {
        const status = z
          .strictObject({
            operation: z
              .enum(['topics', 'draft', 'rewrite', 'image'])
              .nullable(),
          })
          .parse(await ai(agent, signal));
        return status.operation !== null;
      },
      submit: (agent, output, signal) => ai(agent, signal, output),
      async read(agent, grant, input, signal) {
        const source = requestOrigin(agent.id);
        if (!source) throw accountBrandMediaUnavailable('read-origin');
        const active = AbortSignal.any([signal, source.signal, lifetime]);
        const response = await postAccountGuestControl(
          config,
          'brand-media',
          {
            id: agent.id,
            requestId: source.requestId,
            messageId: source.messageId,
            cursor: source.cursor,
            read: { grant, input },
          },
          active,
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw accountBrandMediaUnavailable('read-http', response.status);
        }
        const value = readReceipt.parse(await response.json());
        active.throwIfAborted();
        return value.result;
      },
    },
    lifetime,
    config.brandMedia,
  );
}

export async function readAccountGuestSessionBinding(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  peers?: readonly string[],
  vocational?: true,
) {
  // Periodic A2 reads must release their listeners on the Guest lifetime.
  signal.throwIfAborted();
  revoked.throwIfAborted();
  const active = new AbortController();
  const cancel = () => active.abort(signal.reason);
  const revoke = () => active.abort(revoked.reason);
  signal.addEventListener('abort', cancel, { once: true });
  revoked.addEventListener('abort', revoke, { once: true });
  try {
    let retried = false;
    for (;;) {
      try {
        const response = await postAccountGuestControl(
          config,
          'read-session',
          { id, peers, vocational },
          active.signal,
        );
        active.signal.throwIfAborted();
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          active.signal.throwIfAborted();
          if (isAccountGuestWriteFrozen(response)) {
            await waitForAccountGuestControlRetry(active.signal);
            continue;
          }
          if (response.status === 502 && !retried) {
            retried = true;
            continue;
          }
          if (response.status === 404) return null;
          if (response.status >= 500)
            throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        }
        const {
          binding,
          peerEmployeeIds,
          vocational: tools,
        } = (await response.json()) as {
          binding?: DEntryEmployeeSessionBinding;
          peerEmployeeIds?: unknown;
          vocational?: unknown;
        };
        active.signal.throwIfAborted();
        if (
          binding?.nativeSessionId !== id ||
          !Array.isArray(peerEmployeeIds) ||
          !peerEmployeeIds.every(
            (peer: unknown) =>
              typeof peer === 'string' &&
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(peer),
          )
        )
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        return { binding, peerEmployeeIds, revoked, tools };
      } catch (error) {
        active.signal.throwIfAborted();
        if (retried || !accountGuestReadTransportFailed(error)) throw error;
        retried = true;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    revoked.removeEventListener('abort', revoke);
  }
}

export async function readAccountGuestVocationalTools(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  assertBinding?: (binding: DEntryEmployeeSessionBinding) => void,
) {
  const session = await readAccountGuestSessionBinding(
    config,
    revoked,
    id,
    signal,
    undefined,
    true,
  );
  if (!session || session.binding.parentNativeSessionId !== null)
    throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  assertBinding?.(session.binding);
  return session.tools;
}

export function createAccountGuestDelegationTool(
  ctx: Context,
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  z: typeof Zod,
  input: {
    readOrigin: NativeHumanOrigin;
    assertAgent(agent: Agent, binding: DEntryEmployeeSessionBinding): void;
  },
) {
  const delegationInput = createDEntryDelegationToolInput(z);
  const delegationRoster = z.strictObject({
    colleagues: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  });
  const delegationReceipt = z.strictObject({
    delegationId: z.uuid(),
    state: z.string().min(1).max(16),
  });
  return (grantEpoch: string, preferenceRevision: number): ToolDefinition => ({
    name: DEntryDelegationToolName,
    description:
      'First use operation=list to find real colleagues in this account. Use operation=delegate with a listed employee ID and a self-contained task. Each colleague works in their own conversation, workspace, memory, and permissions. Accepted tasks are queued and can run in parallel. After you finish this turn, the results will be returned to this conversation together. Summarize the returned results before giving the final answer.',
    parameters: {
      type: 'object',
      required: ['operation'],
      additionalProperties: false,
      properties: {
        operation: { enum: ['list', 'delegate'] },
        employeeInstanceId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        instructions: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (args, value) => {
        const roster = delegationRoster.safeParse(value);
        const request = delegationInput.parse(args);
        const subjects = roster.success
          ? roster.data.colleagues.map(({ id }) => id)
          : request.employeeInstanceId
            ? [request.employeeInstanceId]
            : [];
        return accountTeamResultMeta(
          value,
          grantEpoch,
          subjects,
          roster.success,
        );
      },
    },
    async execute(args, { agent, callId, parent, signal }) {
      const refuse = (reason: string) => {
        ctx.logger.warn('Account delegation refused', {
          stage: 'guest-tool',
          reason,
        });
        return Error('D_ENTRY_DELEGATION_' + reason);
      };
      const parsed = delegationInput.safeParse(args);
      if (!parsed.success) throw refuse('INVALID_ARGUMENTS');
      const request = parsed.data;
      const origin =
        agent &&
        (await readAccountGuestSessionBinding(
          config,
          lifetime,
          agent.id,
          signal,
        ));
      if (
        parent ||
        !agent ||
        !origin ||
        origin.binding.parentNativeSessionId !== null
      )
        throw refuse('SOURCE_DENIED');
      input.assertAgent(agent, origin.binding);
      const active = AbortSignal.any([
        signal,
        lifetime,
        AbortSignal.timeout(12_000),
      ]);
      const messageId = nativeDelegationIssuer(
        await ctx.sessionController.inspect(agent.id, active),
        callId,
      );
      const proof = input.readOrigin(agent.id);
      if (
        !messageId ||
        proof?.messageId !== messageId ||
        proof.rootSessionId !== agent.id
      )
        throw refuse('ORIGIN_DENIED');
      const attested = accountTeamToolHistory.getStore();
      const history =
        request.operation === 'delegate' &&
        attested?.agent === agent &&
        attested.callId === callId
          ? {
              ...(attested.source.teamSubjects?.length && {
                teamSubjects: attested.source.teamSubjects,
              }),
              ...(attested.source.teamReturns?.length && {
                teamReturns: attested.source.teamReturns,
              }),
              subagentEpoch: attested.source.subagentEpoch,
            }
          : undefined;
      const result =
        request.operation === 'list' ? delegationRoster : delegationReceipt;
      for (let attempt = 0; attempt < 2 && !active.aborted; attempt++) {
        // Leave budget for the same idempotency key if a fetch or its body stalls.
        const attemptSignal = AbortSignal.any([
          active,
          AbortSignal.timeout(5_000),
        ]);
        const response = await postAccountGuestControl(
          config,
          'delegate',
          {
            id: agent.id,
            callId,
            messageId,
            grantEpoch,
            preferenceRevision,
            request,
            ...(history &&
              (history.teamSubjects?.length ||
                history.teamReturns?.length ||
                history.subagentEpoch) && { history }),
          },
          attemptSignal,
        ).catch(() => undefined);
        if (response?.ok) {
          try {
            return result.parse(await response.json());
          } catch {
            continue;
          }
        }
        await response?.body?.cancel().catch(() => {});
        if (response && response.status < 500) {
          if (attempt === 0) throw refuse('AUTHORITY_DENIED');
          break;
        }
      }
      ctx.logger.warn('Account delegation unconfirmed', {
        stage: 'guest-tool',
        reason: 'RECEIPT_UNAVAILABLE',
      });
      if (request.operation === 'list')
        throw Error('D_ENTRY_DELEGATION_ROSTER_UNAVAILABLE');
      return {
        state: 'uncertain',
        message:
          'Could not confirm acceptance. The same task may already be queued. Do not change or resend the task to force another delivery.',
      };
    },
  });
}

export async function readAccountAntCollabStatus(
  args: { id: string; grantEpoch: string },
  signal: AbortSignal,
  ant: Pick<ReturnType<typeof createAccountAntCollab>, 'read' | 'restore'>,
  available: () => boolean,
  z: typeof Zod,
) {
  if (typeof args.id !== 'string') throw Error('ANT_COLLAB_UNAVAILABLE');
  const epoch = z.uuid().parse(args.grantEpoch);
  // This authenticated Worker command already fences the exact root
  // and grant before dispatch and again before delivering the status.
  // A second reverse session lookup would re-enter physical admission.
  await ant.restore(args.id, signal, epoch);
  signal.throwIfAborted();
  if (!available()) throw Error('ANT_COLLAB_UNAVAILABLE');
  return ant.read(args.id, epoch, true);
}

export async function setAccountAntCollabStatus(
  args: { id: string; state: AntCollabPreference; grantEpoch: string },
  signal: AbortSignal,
  ant: Pick<ReturnType<typeof createAccountAntCollab>, 'set'>,
  z: typeof Zod,
) {
  if (typeof args.id !== 'string') throw Error('ANT_COLLAB_UNAVAILABLE');
  const state = z
    .strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() })
    .parse(args.state);
  signal.throwIfAborted();
  // set rechecks this exact root's live grant before touching the preference.
  // Its authenticated Worker reverse command rejects child sessions and
  // checks writability, so a separate full session projection is redundant.
  return ant.set(args.id, state, z.uuid().parse(args.grantEpoch), signal);
}

/** Only the original positive A2 join reaches this reporter. Keep delivering
 * that exact receipt while the Guest is alive, including after a lost response
 * to a committed acknowledgement. A failed send does not authorize any write. */
export async function submitAccountWriteReceipt(
  send: (signal: AbortSignal) => Promise<void>,
  lifetime: AbortSignal,
  waitForRetries = false,
): Promise<void> {
  async function resend() {
    for (let wait = 125; ; wait = Math.min(wait * 2, 5_000)) {
      try {
        await delay(wait, undefined, { signal: lifetime, ref: false });
      } catch (error) {
        if (lifetime.aborted) return;
        throw error;
      }
      try {
        await send(AbortSignal.any([lifetime, AbortSignal.timeout(3_000)]));
        return;
      } catch {
        if (lifetime.aborted) return;
        // The same receipt is still pending. Back off before trying again.
      }
    }
  }

  try {
    // One final delivery can still use the original egress during retirement.
    await send(AbortSignal.timeout(3_000));
  } catch (error) {
    if (waitForRetries && !lifetime.aborted) {
      await resend();
      lifetime.throwIfAborted();
      return;
    }
    if (!lifetime.aborted)
      void resend().catch(() =>
        console.warn('[d-entry-a2] namespace receipt delivery unconfirmed'),
      );
    throw error;
  }
}
