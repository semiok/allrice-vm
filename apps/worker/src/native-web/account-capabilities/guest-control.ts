import { inspectNativeSession } from '../native-session-observation.js';
import type { ReadMaterialHistory } from './history-projection.js';
import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener } from 'node:events';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  DEntryGoalScope,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { HarnessError } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { z as Zod } from 'zod';
import type {
  AntCollabPreference,
  createAccountAntCollab,
} from '../account-ant-collab.js';
import {
  registerAccountCapability,
  type CapabilityToolContext,
  type NativeCompactionInput,
} from './capability-policy.js';
import type { AccountBrandMediaGrantReceipt } from './brand-media-wire.js';
import type { AccountBrandMediaDescriptor } from '../account-brand-media.js';
import {
  createDEntryDelegationToolInput,
  DEntryDelegationToolName,
} from '../account-delegation-wire.js';
import { nativeDelegationIssuer } from './native-proof.js';
import {
  AccountModelSelectionError,
  accountModelReadTimeoutMs,
  accountModelResponseError,
} from './model-wire.js';
import { accountToolGrantReadTimeoutMs } from './team-lease-wire.js';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';
import { readAccountTurnRefusal } from './turn-context.js';
import {
  accountTurnContextReceipts,
  accountTurnProtocolHeader,
  accountTurnProtocolUnconfirmed,
  type AccountTurnBindingPending,
  type AccountTurnPrep,
} from './turn-context-wire.js';
import {
  accountTeamResultMeta,
  accountTeamToolHistory,
} from './team-history.js';

export type AccountGuestReverse = {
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
  (id: string, phase: 'material-dispatch'): ReturnType<NativeHumanOrigin>;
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
  async function read<T>(
    command: 'read-turn-prep' | 'read-turn-dispatch',
    args: { id: string; model: boolean; brandMedia?: boolean; picker?: true },
    caller: AbortSignal,
    decode: (response: Response) => Promise<T>,
  ) {
    // The model budget starts before sending and includes the one allowed
    // connect retry, headers and receipt decoding.
    const deadline = args.model ? new AbortController() : undefined;
    const timeout = new AccountModelSelectionError('timeout');
    const expiresAt = deadline
      ? performance.now() + accountModelReadTimeoutMs
      : Number.POSITIVE_INFINITY;
    const timer = deadline
      ? setTimeout(
          () => deadline.abort(timeout),
          accountModelReadTimeoutMs,
        ).unref()
      : undefined;
    const active = deadline
      ? AbortSignal.any([caller, deadline.signal])
      : caller;
    const send = () => {
      active.throwIfAborted();
      if (performance.now() >= expiresAt) throw timeout;
      return postAccountGuestControl(config, command, args, active);
    };
    let response: Response | undefined;
    try {
      response = await send().catch((error: unknown) => {
        if (!accountGuestConnectRefused(error)) throw error;
        // Only a failed TCP connect proves no request could have reached Host.
        return send();
      });
      active.throwIfAborted();
      if (performance.now() >= expiresAt) throw timeout;
      const value = await decode(response);
      active.throwIfAborted();
      if (performance.now() >= expiresAt) throw timeout;
      return value;
    } catch (error) {
      active.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      if (response?.body && !response.bodyUsed)
        await response.body.cancel().catch(() => {});
    }
  }

  return {
    readPrep(
      id: string,
      caller: AbortSignal,
      brandMedia: boolean,
      select = true,
      picker?: true,
    ) {
      const model = config.modelSelection === true && select;
      return read<
        | AccountTurnPrep
        | AccountTurnBindingPending
        | typeof accountTurnProtocolUnconfirmed
      >(
        'read-turn-prep',
        { id, brandMedia, model, ...(picker && { picker }) },
        caller,
        async (response) => {
          if (response.ok)
            return receipts.prepReply.parse(await response.json());
          if (
            response.status === 502 &&
            !response.headers.has(accountTurnProtocolHeader)
          ) {
            const failure: unknown = await response.json().catch(() => null);
            if (
              failure &&
              typeof failure === 'object' &&
              'code' in failure &&
              failure.code === 'UNAVAILABLE'
            )
              return accountTurnProtocolUnconfirmed;
          }
          throw await turnReadFailure(response, model);
        },
      );
    },
    readDispatch(
      id: string,
      caller: AbortSignal,
      select = true,
      picker?: true,
    ) {
      const model = config.modelSelection === true && select;
      return read(
        'read-turn-dispatch',
        { id, model, ...(picker && { picker }) },
        caller,
        async (response) => {
          if (!response.ok) throw await turnReadFailure(response, model);
          const value = receipts.dispatchReply.parse(await response.json());
          return 'status' in value ? undefined : value;
        },
      );
    },
  };

  async function turnReadFailure(response: Response, model: boolean) {
    return (
      (await readAccountTurnRefusal(response, z, model)) ??
      (model
        ? accountModelResponseError(response)
        : Error(
            response.status >= 500
              ? 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE'
              : 'D_ENTRY_ACCOUNT_GUEST_REVOKED',
          ))
    );
  }
}

function accountGuestConnectRefused(error: unknown) {
  const cause = error instanceof TypeError ? error.cause : undefined;
  return (
    cause instanceof Error &&
    'code' in cause &&
    cause.code === 'ECONNREFUSED' &&
    'syscall' in cause &&
    cause.syscall === 'connect'
  );
}

export function accountGuestReadTransportFailed(error: unknown) {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    if (error.name === 'AbortError') return true;
    if ('code' in error && typeof error.code === 'string')
      return [
        'CONNECTION_CLOSED',
        'ECONNREFUSED',
        'ECONNRESET',
        'EPIPE',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(error.code);
    error = error.cause;
  }
  return false;
}

export class AccountGuestReadError extends Error {
  constructor(
    readonly code: 'DENIED' | 'UNAVAILABLE' | 'CANCELLED' | 'INVALID_RESPONSE',
    cause?: unknown,
  ) {
    super(
      code === 'DENIED'
        ? 'D_ENTRY_ACCOUNT_GUEST_REVOKED'
        : code === 'UNAVAILABLE'
          ? 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE'
          : 'D_ENTRY_ACCOUNT_GUEST_' + code,
      { cause },
    );
  }
}

async function accountGuestReadFailure(response: Response) {
  if (response.status === 499) {
    await response.body?.cancel();
    return new AccountGuestReadError('CANCELLED');
  }
  if (
    response.status === 409 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    await response.body?.cancel();
    return new AccountGuestReadError('UNAVAILABLE');
  }
  if (
    response.status === 403 &&
    response.headers.get('content-type')?.startsWith('application/json')
  ) {
    const error: unknown = await response.json();
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'DENIED' || error.code === 'STALE_BINDING')
    )
      return new AccountGuestReadError('DENIED');
  } else await response.body?.cancel();
  return new AccountGuestReadError('INVALID_RESPONSE');
}

export async function authorizeAccountGuestGoalRound(
  config: AccountGuestReverse,
  scope: DEntryGoalScope,
  signal: AbortSignal,
  ToolError: typeof HarnessError,
) {
  const active = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  try {
    const response = await postAccountGuestControl(
      config,
      'authorize-goal-round',
      { scope },
      active,
    );
    if (response.status !== 204) throw await accountGuestReadFailure(response);
    active.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    const code =
      error instanceof AccountGuestReadError
        ? error.code
        : active.aborted || accountGuestReadTransportFailed(error)
          ? 'UNAVAILABLE'
          : 'INVALID_RESPONSE';
    throw new ToolError('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED', code, {
      cause: error,
    });
  }
}

/** The two read-only A2 session projections share the egress error contract.
 * A proxy status alone does not prove that the bound Guest was revoked. */
async function fetchAccountGuestSessionProjection(
  config: AccountGuestReverse,
  command: 'read-session' | 'read-sessions',
  args: object,
  active: AbortSignal,
  onProbe?: () => void,
) {
  let retried = false;
  for (;;) {
    try {
      onProbe?.();
      const response = await postAccountGuestControl(
        config,
        command,
        args,
        active,
      );
      active.throwIfAborted();
      if (command === 'read-session' && isAccountGuestWriteFrozen(response)) {
        await response.body?.cancel();
        await waitForAccountGuestControlRetry(active);
        continue;
      }
      if (response.status === 502 && !retried) {
        await response.body?.cancel();
        retried = true;
        continue;
      }
      if (!response.ok) throw await accountGuestReadFailure(response);
      const value: unknown = await response.json();
      active.throwIfAborted();
      return { value, headers: response.headers };
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof AccountGuestReadError) throw error;
      const transportFailure = accountGuestReadTransportFailed(error);
      if (!retried && transportFailure) {
        retried = true;
        continue;
      }
      throw new AccountGuestReadError(
        transportFailure ? 'UNAVAILABLE' : 'INVALID_RESPONSE',
        error,
      );
    }
  }
}

type SessionProjection = Awaited<
  ReturnType<typeof fetchAccountGuestSessionProjection>
>;
type SessionProjectionRead = (
  caller: AbortSignal,
) => Promise<SessionProjection>;
const sessionProjectionReads = new WeakMap<
  AccountGuestReverse,
  WeakMap<AbortSignal, Map<string, SessionProjectionRead>>
>();

function startSessionProjectionRead(
  config: AccountGuestReverse,
  args: object,
  revoked: AbortSignal,
  forget: () => void,
): SessionProjectionRead {
  const controller = new AbortController();
  type Waiter = {
    resolve(result: SessionProjection): void;
    reject(error: unknown): void;
  };
  const waiters = new Set<Waiter>();
  let probe = new Set<Waiter>();
  let reading = false;
  const guest = addAbortListener(revoked, () => stop(revoked.reason));
  const timer = setTimeout(
    () => stop(new AccountGuestReadError('UNAVAILABLE')),
    accountModelReadTimeoutMs,
  ).unref();

  function close() {
    guest[Symbol.dispose]();
    clearTimeout(timer);
    forget();
  }
  function stop(reason: unknown) {
    close();
    controller.abort(reason);
    for (const waiter of waiters) waiter.reject(reason);
    waiters.clear();
    probe.clear();
  }
  function settle(deliver: (waiter: Waiter) => void) {
    for (const waiter of probe) if (waiters.delete(waiter)) deliver(waiter);
    probe.clear();
    if (!waiters.size) close();
    else read();
  }
  function read() {
    reading = true;
    void fetchAccountGuestSessionProjection(
      config,
      'read-session',
      args,
      controller.signal,
      () => {
        // The next probe can include frozen waiters and late arrivals.
        // A reply already in flight may have been authorized before they joined.
        probe = new Set(waiters);
      },
    ).then(
      (result) => settle((waiter) => waiter.resolve(result)),
      (error: unknown) => settle((waiter) => waiter.reject(error)),
    );
  }
  return async (caller) => {
    let waiter!: Waiter;
    const pending = new Promise<SessionProjection>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    waiters.add(waiter);
    const canceled = addAbortListener(caller, () => {
      if (!waiters.delete(waiter)) return;
      waiter.reject(caller.reason);
      probe.delete(waiter);
      if (!waiters.size) stop(caller.reason);
    });
    try {
      if (!reading) read();
      const result = await pending;
      caller.throwIfAborted();
      return {
        value: structuredClone(result.value),
        headers: new Headers(result.headers),
      };
    } finally {
      canceled[Symbol.dispose]();
    }
  };
}

function joinAccountGuestSessionProjection(
  config: AccountGuestReverse,
  args: object,
  caller: AbortSignal,
  revoked: AbortSignal,
) {
  caller.throwIfAborted();
  revoked.throwIfAborted();
  const byLifetime =
    sessionProjectionReads.get(config) ??
    new WeakMap<AbortSignal, Map<string, SessionProjectionRead>>();
  sessionProjectionReads.set(config, byLifetime);
  const pending =
    byLifetime.get(revoked) ?? new Map<string, SessionProjectionRead>();
  byLifetime.set(revoked, pending);
  const key = JSON.stringify(args);
  const existing = pending.get(key);
  if (existing) return existing(caller);
  const read = startSessionProjectionRead(config, args, revoked, () => {
    if (pending.get(key) === read) pending.delete(key);
  });
  pending.set(key, read);
  return read(caller);
}

export async function readAccountGuestSessionProjection<T>(
  config: AccountGuestReverse,
  command: 'read-session' | 'read-sessions',
  args: object,
  caller: AbortSignal,
  revoked: AbortSignal,
  parse: (value: unknown) => T,
): Promise<{ value: T; headers: Headers }> {
  const active = AbortSignal.any([caller, revoked]);
  const { value, headers } =
    command === 'read-session'
      ? await joinAccountGuestSessionProjection(config, args, caller, revoked)
      : await fetchAccountGuestSessionProjection(config, command, args, active);
  active.throwIfAborted();
  try {
    return { value: parse(value), headers };
  } catch (error) {
    if (error instanceof AccountGuestReadError) throw error;
    throw new AccountGuestReadError('INVALID_RESPONSE', error);
  }
}

async function readAccountGuestToolGrant(
  config: AccountGuestReverse,
  command: 'read-ant-collab-grant' | 'read-subagent-grant',
  args: { id: string; forExecution?: true; withTeamAvailability?: true },
  caller: AbortSignal,
  firstTimeoutMs = accountToolGrantReadTimeoutMs,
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
      deadline = AbortSignal.timeout(firstTimeoutMs);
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

export async function readAccountGuestTeamGrantReceipt(
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
  withTeamAvailability?: true,
) {
  const active = AbortSignal.any([caller, lifetime]);
  const response = await readAccountGuestToolGrant(
    config,
    'read-ant-collab-grant',
    { id, forExecution, withTeamAvailability },
    active,
  );
  active.throwIfAborted();
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) return null;
    throw Error('ANT_COLLAB_ADMISSION_REFUSED');
  }
  return z
    .strictObject({
      epoch: z.uuid().nullable(),
      delegationActive: z.literal(true).optional(),
      teamAvailable: z.boolean().optional(),
    })
    .parse(response.value);
}

export async function readAccountGuestTeamGrant(
  ...args: Parameters<typeof readAccountGuestTeamGrantReceipt>
) {
  const receipt = await readAccountGuestTeamGrantReceipt(...args);
  return receipt?.delegationActive ? undefined : (receipt?.epoch ?? null);
}

export async function readAccountGuestSubagentGrant(
  config: AccountGuestReverse,
  id: string,
  caller: AbortSignal,
  z: typeof Zod,
  forExecution?: true,
  returnProjection?: true,
) {
  const response = await readAccountGuestToolGrant(
    config,
    'read-subagent-grant',
    { id, ...(returnProjection && !forExecution && { returnProjection }) },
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

/** Uses the legacy source-proof wire for authorized enterprise material only. */
export function createAccountGuestMaterialHistory(
  config: AccountGuestReverse,
  lifetime: AbortSignal,
  getOrigin: () => BrandMediaOrigin | undefined,
  z: typeof Zod,
): ReadMaterialHistory {
  const receipt = z.strictObject({ result: z.unknown() });
  return async (id, history, signal) => {
    const source = getOrigin()?.(id, 'material-dispatch');
    if (source?.rootSessionId !== id) return [];
    const active = AbortSignal.any([signal, source.signal, lifetime]);
    const response = await postAccountGuestControl(
      config,
      'brand-media',
      {
        id,
        requestId: source.requestId,
        messageId: source.messageId,
        cursor: source.cursor,
        read: { input: { history } },
      },
      active,
    );
    if (response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_SOURCE_HISTORY_UNAVAILABLE');
    }
    const { result } = receipt.parse(await response.json());
    active.throwIfAborted();
    return result;
  };
}

/** Use the same authenticated account-control request as the rest of the
 * Guest. Native proof identifies the accepted input independently of tool args. */
export async function createAccountGuestBrandMedia(
  ctx: Context,
  config: AccountGuestReverse & { brandMedia: AccountBrandMediaDescriptor },
  lifetime: AbortSignal,
  getOrigin: () => BrandMediaOrigin | undefined,
  z: typeof Zod,
  prepared?: (
    context: CapabilityToolContext,
  ) => AccountBrandMediaGrantReceipt | undefined,
) {
  const {
    accountBrandMediaUnavailable,
    BrandMediaAuthorityUnconfirmed,
    createAccountBrandMedia,
    logAccountBrandMediaUnavailable,
  } = await import('../account-brand-media.js');
  function requestOrigin(id: string) {
    const source = getOrigin()?.(id, 'dispatch');
    return source?.rootSessionId === id ? source : null;
  }
  function historyOrigin(agent: Agent, compaction?: NativeCompactionInput) {
    const adopted = requestOrigin(agent.id);
    if (adopted || compaction?.sessionId !== agent.id) return adopted;
    // The native adapter forwards the already verified direct prompt before
    // user/message exists. Its single-claim lifetime still owns this read.
    const signal = getOrigin()?.(agent.id, 'assembly');
    return signal && !signal.aborted
      ? { ...compaction, rootSessionId: agent.id, signal }
      : null;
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
  const brand = createAccountBrandMedia(
    ctx,
    {
      input: (agent) => requestOrigin(agent.id)?.messageId,
      async grant(agent, signal, phase, prepared, compaction) {
        if (agent.session.header.parentSession !== undefined) return null;
        const claimed =
          phase === 'assembly'
            ? getOrigin()?.(agent.id, 'assembly')
            : historyOrigin(agent, compaction)?.signal;
        if (!rootKinds.has(agent)) rootKinds.set(agent, 'unconfirmed');
        const active = AbortSignal.any([signal, claimed ?? signal, lifetime]);
        if (prepared?.aiRoot) rootKinds.set(agent, 'brand-media');

        const read = async (): Promise<AccountBrandMediaGrantReceipt> => {
          const checking = AbortSignal.any([active, AbortSignal.timeout(750)]);
          const response = await postAccountGuestControl(
            config,
            'read-brand-media-grant',
            { id: agent.id },
            checking,
          );
          if (!response.ok) {
            await response.body?.cancel();
            logAccountBrandMediaUnavailable('grant-http', response.status);
            if ([401, 403, 404].includes(response.status))
              return { grant: null };
            throw new BrandMediaAuthorityUnconfirmed();
          }
          const receipt = grantReceipt.parse(await response.json());
          checking.throwIfAborted();
          if (receipt.unconfirmed) throw new BrandMediaAuthorityUnconfirmed();
          return receipt;
        };
        const unresolved = (error: unknown) =>
          error instanceof BrandMediaAuthorityUnconfirmed ||
          error instanceof TypeError ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError ||
          (error instanceof DOMException && error.name === 'TimeoutError');

        let value = prepared;
        if (!value || value.unconfirmed) {
          try {
            value = await read();
          } catch (error) {
            active.throwIfAborted();
            if (!unresolved(error)) throw error;
            try {
              value = await read();
            } catch (retryError) {
              active.throwIfAborted();
              if (!unresolved(retryError)) throw retryError;
              throw new BrandMediaAuthorityUnconfirmed();
            }
          }
        }
        active.throwIfAborted();
        const { grant, aiRoot } = value;
        // Only a positive root classification can advance an unknown kind.
        // An isolated AI root remains isolated when a live grant is denied.
        if (aiRoot) rootKinds.set(agent, 'brand-media');
        else if (rootKinds.get(agent) !== 'brand-media')
          rootKinds.set(agent, 'ordinary');
        return claimed ? grant : null;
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
      async read(agent, grant, input, signal, compaction) {
        const history =
          input && typeof input === 'object' && 'history' in input;
        const source = history
          ? historyOrigin(agent, compaction)
          : requestOrigin(agent.id);
        if (!source) throw accountBrandMediaUnavailable('read-origin');
        const active = AbortSignal.any([signal, source.signal, lifetime]);
        async function read(checking: AbortSignal) {
          const response = await postAccountGuestControl(
            config,
            'brand-media',
            {
              id: agent.id,
              requestId: source!.requestId,
              messageId: source!.messageId,
              cursor: source!.cursor,
              read: { ...(grant && { grant }), input },
            },
            checking,
          );
          if (!response.ok) {
            await response.body?.cancel();
            if (response.status >= 500)
              throw new BrandMediaAuthorityUnconfirmed();
            throw accountBrandMediaUnavailable('read-http', response.status);
          }
          const value = readReceipt.parse(await response.json());
          checking.throwIfAborted();
          return value.result;
        }
        if (!history) return read(active);
        const unresolved = (error: unknown) =>
          error instanceof BrandMediaAuthorityUnconfirmed ||
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'TimeoutError');
        const attempt = () =>
          read(AbortSignal.any([active, AbortSignal.timeout(750)]));
        try {
          return await attempt();
        } catch (error) {
          active.throwIfAborted();
          if (!unresolved(error)) throw error;
        }
        try {
          return await attempt();
        } catch (error) {
          active.throwIfAborted();
          if (unresolved(error)) throw new BrandMediaAuthorityUnconfirmed();
          throw error;
        }
      },
    },
    lifetime,
    config.brandMedia,
  );
  const { createBrandMediaPolicy } = await import('./brand-media/policy.js');
  registerAccountCapability(ctx, createBrandMediaPolicy(brand, prepared));
  return brand;
}

export async function readAccountGuestSessionBinding(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  peers?: readonly string[],
  vocational?: true | 'projection',
) {
  const { value, headers } = await readAccountGuestSessionProjection(
    config,
    'read-session',
    { id, peers, vocational },
    signal,
    revoked,
    (raw) => {
      if (
        !raw ||
        typeof raw !== 'object' ||
        !('binding' in raw) ||
        !('peerEmployeeIds' in raw) ||
        !Array.isArray(raw.peerEmployeeIds) ||
        !raw.peerEmployeeIds.every(
          (peer: unknown) =>
            typeof peer === 'string' &&
            /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(peer),
        )
      )
        throw new AccountGuestReadError('INVALID_RESPONSE');
      const binding = raw.binding as DEntryEmployeeSessionBinding | undefined;
      if (binding?.nativeSessionId !== id)
        throw new AccountGuestReadError('INVALID_RESPONSE');
      return {
        binding,
        peerEmployeeIds: raw.peerEmployeeIds as string[],
        revoked,
        tools: 'vocational' in raw ? raw.vocational : undefined,
      };
    },
  );
  return {
    ...value,
    ...(headers.get(accountTurnProtocolHeader) === '1' && {
      supportsTurnContext: true as const,
    }),
  };
}

export async function readAccountGuestVocationalTools(
  config: AccountGuestReverse,
  revoked: AbortSignal,
  id: string,
  signal: AbortSignal,
  assertBinding?: (binding: DEntryEmployeeSessionBinding) => void,
  mode?: 'projection',
) {
  const session = await readAccountGuestSessionBinding(
    config,
    revoked,
    id,
    signal,
    undefined,
    mode ?? true,
  );
  if (!session || session.binding.parentNativeSessionId !== null)
    throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
  assertBinding?.(session.binding);
  return session.tools;
}

export const accountDelegationRolledBack = 'delegation-admission-rolled-back';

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
  return (
    grantEpoch: string,
    revision: number | (() => number | 'built-in' | undefined),
  ): ToolDefinition => ({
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
      const refuse = (reason: string, guidance?: string) => {
        ctx.logger.warn('Account delegation refused', {
          stage: 'guest-tool',
          reason,
        });
        const code = 'D_ENTRY_DELEGATION_' + reason;
        return Error(guidance ? code + '. ' + guidance : code);
      };
      const preferenceRevision =
        typeof revision === 'function' ? revision() : revision;
      if (preferenceRevision === undefined) throw refuse('ORIGIN_DENIED');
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
        await inspectNativeSession(ctx, agent.id, active),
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
              ...(attested.source.returnFileProofIds?.length && {
                returnFileProofIds: attested.source.returnFileProofIds,
              }),
              ...(attested.source.derivedFileMentions?.length && {
                derivedFileMentions: attested.source.derivedFileMentions,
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
            ...(preferenceRevision !== 'built-in' && { preferenceRevision }),
            request,
            ...(history &&
              (history.teamSubjects?.length ||
                history.teamReturns?.length ||
                history.returnFileProofIds?.length ||
                history.derivedFileMentions?.length ||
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
        if (
          request.operation === 'delegate' &&
          response?.status === 503 &&
          response.headers.get('x-allrice-account-retry') ===
            accountDelegationRolledBack
        ) {
          if (attempt > 0) break;
          throw refuse(
            'RETRYABLE',
            'This attempt did not enqueue the delegation. Retry the same request once the conversation is available.',
          );
        }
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
