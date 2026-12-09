import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import type { RequestContext } from '@allrice/contracts';
import { EgressError, sendEgressResponse } from '@allrice/egress-gateway';
import { runWithOwnedNativeFetch } from '@allrice/model-gateway';
import type {
  PersonVmAdmissionBindingPort,
  PersonVmAdmissionBoundary,
  PersonVmBinding,
} from '@allrice/person-vm';
import {
  DeepSeekSearchProvider,
  DEEPSEEK_DEFAULT_API_VERSION,
  DEEPSEEK_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_MAX_TOKENS,
  DEEPSEEK_DEFAULT_MAX_USES,
  DEEPSEEK_DEFAULT_MODEL,
} from '@deepseek-ai/dsh-web-search-deepseek';
import type { WebSearchProvider } from '@deepseek-ai/dsh-web';
import { z } from 'zod';
import { awaitAccountAuthorityRead } from '../d-entry/account-stream-authority.js';
import { HandlerError } from '../errors.js';
import { DshClientCleanupError } from '../harness/dsh-client-cleanup.js';
import { superviseToolAuthority } from '../native-web/account-employee-tool-guard.js';

export const webSearchRoute = 'web-search';
export const webSearchPath = '/v1/web/search';
export const webSearchTimeoutMs = 55_000;

// Keep synchronized with the Guest's managed-search preflight.
const maxRequestBytes = 8_192;
const maxQueryLength = 2_000;
const maxResponseBytes = 256 * 1024;
const quotaWindowMs = 60_000;
const wireSearch = z
  .object({
    adapterId: z.string().regex(/^[a-f0-9]{64}$/),
    sessionId: z.string().min(1).max(256),
    ticket: z.uuid(),
    query: z
      .string()
      .max(maxQueryLength)
      .refine((query) => query.trim().length > 0),
    maxResults: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export async function readGuestSearch(
  request: IncomingMessage,
  signal: AbortSignal,
) {
  const length = request.headers['content-length'];
  if (
    request.headers['content-type'] !== 'application/json' ||
    request.headers['transfer-encoding'] ||
    typeof length !== 'string' ||
    !/^[1-9][0-9]{0,3}$/.test(length) ||
    Number(length) > maxRequestBytes
  )
    throw new EgressError('DENIED');

  signal.throwIfAborted();
  const abort = () => request.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      signal.throwIfAborted();
      size += Buffer.byteLength(chunk);
      if (size > Number(length)) throw new EgressError('DENIED');
      chunks.push(Buffer.from(chunk));
    }
    signal.throwIfAborted();
    try {
      if (size !== Number(length)) throw new EgressError('DENIED');
      return wireSearch.parse(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
      );
    } catch {
      throw new EgressError('DENIED');
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type GuestSearchRequest = z.infer<typeof wireSearch>;
type SearchRequestWrite = NonNullable<
  Parameters<typeof runWithOwnedNativeFetch>[4]
>;
type SearchFailureStage =
  | 'authority_init'
  | 'authority_renew'
  | 'slot_resolve'
  | 'slot_renew'
  | 'codex_broker'
  | 'deliver';
type SearchFailure = Readonly<{
  stage: SearchFailureStage;
  error: unknown;
  aborted: boolean;
}>;

const diagnosticCodes = new Set([
  'ADMISSION_CLOSED',
  'AUTHORIZATION_DENIED',
  'BINDING_INVALID',
  'DENIED',
  'LIMIT_EXCEEDED',
  'PROVIDER_FAILED',
  'STALE_BINDING',
  'UNAVAILABLE',
  'authorization_denied',
  'authentication_required',
  'not_found',
  'DSH_CLIENT_CLEANUP_UNCONFIRMED',
  'DSH_PROTOCOL_MISMATCH',
  'DSH_REQUEST_FAILED',
  'DSH_REQUEST_TIMEOUT',
  'DSH_RUNTIME_CLOSED',
  'DSH_RUNTIME_UNAVAILABLE',
  'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
  'D_ENTRY_ACCOUNT_HOST_FENCE',
  'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
  'LEASE_LOST',
  'LEASE_CONFLICT',
  'ABORT_ERR',
  'WEB_SEARCH_AUTHORITY_EXPIRED',
  'AbortError',
  'TimeoutError',
  '55P03',
  '57014',
  '57P01',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'ECONNRESET',
]);

export function logSearchFailure(
  { stage, error, aborted }: SearchFailure,
  started: number,
) {
  let errorCode = 'UNKNOWN';
  let httpStatus: number | undefined;
  for (
    let cause = error, depth = 0;
    cause instanceof Error && depth < 4;
    cause =
      cause instanceof DshClientCleanupError ? cause.errors[0] : cause.cause,
      depth++
  ) {
    if (cause instanceof HandlerError && cause.code === 'DSH_REQUEST_FAILED') {
      // The RPC error preserves the broker's fixed HTTP status message.
      const status = /^Codex search failed with HTTP ([1-5][0-9]{2})$/.exec(
        cause.message,
      );
      if (status) httpStatus = Number(status[1]);
    }
    const code = 'code' in cause ? cause.code : cause.message;
    if (typeof code === 'string' && diagnosticCodes.has(code)) errorCode = code;
    if (cause instanceof DOMException && diagnosticCodes.has(cause.name))
      errorCode = cause.name;
  }
  console.warn('[person-vm.web-search] failed', {
    stage,
    errorCode: error instanceof DshClientCleanupError ? error.code : errorCode,
    ...(httpStatus !== undefined && { httpStatus }),
    elapsedMs: Math.round(performance.now() - started),
    aborted,
  });
}

export type JoinedSearchProvider = {
  readonly codex?: true;
  search(
    request: Parameters<WebSearchProvider['search']>[0],
    signal: AbortSignal,
    withRequestWrite?: SearchRequestWrite,
    reportFailure?: (failure: SearchFailure) => void,
  ): Promise<
    | {
        ok: true;
        value: Awaited<ReturnType<WebSearchProvider['search']>>;
        authority?: {
          revoked: AbortSignal;
          assertCurrent(signal: AbortSignal): Promise<void>;
        };
      }
    | { ok: false; error: unknown }
  >;
};

export function createHostSearchProvider(
  key: string | undefined,
): JoinedSearchProvider | undefined {
  if (!key?.trim()) return undefined;
  const provider = new DeepSeekSearchProvider(() => ({
    apiKey: key,
    baseURL: DEEPSEEK_DEFAULT_BASE_URL,
    apiVersion: DEEPSEEK_DEFAULT_API_VERSION,
    model: DEEPSEEK_DEFAULT_MODEL,
    maxTokens: DEEPSEEK_DEFAULT_MAX_TOKENS,
    maxUses: DEEPSEEK_DEFAULT_MAX_USES,
  }));
  const endpoint = new URL(DEEPSEEK_DEFAULT_BASE_URL + '/messages');
  return {
    search(request, signal, withRequestWrite) {
      return runWithOwnedNativeFetch(
        endpoint,
        maxResponseBytes,
        signal,
        () => provider.search(request, signal),
        withRequestWrite,
      );
    },
  };
}

type SearchAuthority = {
  context: RequestContext;
  binding: PersonVmBinding;
  signal: AbortSignal;
  assertCurrent(signal: AbortSignal): Promise<void>;
  closeProof(): Promise<void>;
  renewWhileRunning?: boolean;
  withRequestWrite?: SearchRequestWrite;
};

export async function searchWhileAuthorized<T>(
  search: (signal: AbortSignal, assertLease: () => void) => Promise<T>,
  signal: AbortSignal,
  assertCurrent: SearchAuthority['assertCurrent'],
  checkedAt: number,
  onRenewalFailure?: (error: unknown, reason: unknown) => void,
): Promise<T> {
  const joined = new AbortController();
  const retiring = new AbortController();
  const active = AbortSignal.any([signal, retiring.signal]);
  const watching = AbortSignal.any([active, joined.signal]);
  let lastReadError: unknown;
  let expiresAt = Infinity;
  const assertLease = () => {
    if (performance.now() >= expiresAt)
      retiring.abort(Error('WEB_SEARCH_AUTHORITY_EXPIRED'));
    active.throwIfAborted();
  };
  const ready = superviseToolAuthority(
    // A temporary read failure can recover within the original proof lease.
    // Retirement aborts the retry at the same deadline as the running search.
    () =>
      awaitAccountAuthorityRead(watching, async () => {
        try {
          await assertCurrent(watching);
          lastReadError = undefined;
        } catch (error) {
          if (!watching.aborted) lastReadError = error;
          throw error;
        }
      }),
    checkedAt,
    watching,
    retiring,
    (expiry) => {
      expiresAt = expiry;
    },
  );
  try {
    assertLease();
    const result = await search(active, assertLease);
    assertLease();
    return result;
  } catch (error) {
    if (retiring.signal.aborted && active.reason === retiring.signal.reason)
      onRenewalFailure?.(
        lastReadError ?? retiring.signal.reason,
        retiring.signal.reason,
      );
    throw error;
  } finally {
    joined.abort();
    await ready;
  }
}

export function createHostSearch({
  provider,
  vm,
  admission,
  requestsPerPersonPerMinute,
}: {
  provider: JoinedSearchProvider;
  vm: PersonVmAdmissionBindingPort;
  admission: PersonVmAdmissionBoundary;
  requestsPerPersonPerMinute: number;
}) {
  if (
    !Number.isSafeInteger(requestsPerPersonPerMinute) ||
    requestsPerPersonPerMinute <= 0
  )
    throw new EgressError('POLICY_INVALID');
  const quota = new Map<string, number>();
  let window = -1;
  function spend(personId: string) {
    const now = Math.floor(performance.now() / quotaWindowMs);
    if (now !== window) {
      quota.clear();
      window = now;
    }
    const used = quota.get(personId) ?? 0;
    if (used >= requestsPerPersonPerMinute)
      throw new EgressError('LIMIT_EXCEEDED');
    quota.set(personId, used + 1);
  }
  return async function dispatch(
    {
      context,
      binding,
      signal,
      assertCurrent,
      closeProof,
      renewWhileRunning,
      withRequestWrite,
    }: SearchAuthority,
    { query, maxResults }: GuestSearchRequest,
    response: ServerResponse,
    caller: AbortSignal,
  ) {
    const started = performance.now();
    const active = AbortSignal.any([caller, signal]);
    let reported = false;
    function report(diagnostic: SearchFailure) {
      if (reported || !provider.codex) return;
      reported = true;
      logSearchFailure(diagnostic, started);
    }
    let permit: Awaited<ReturnType<typeof admission.admit>>;
    try {
      active.throwIfAborted();
      permit = await admission.admit(
        context,
        binding,
        {
          participant: 'gateway',
          operationId: randomUUID(),
        },
        active,
      );
    } catch (error) {
      report({ stage: 'authority_init', error, aborted: active.aborted });
      throw error;
    }
    let entered = false;
    try {
      if (permit.disposition !== 'queued') throw new EgressError('UNAVAILABLE');
      const outcome = await admission.queued(
        permit,
        async (queued) => {
          try {
            return await admission.activate(
              permit,
              async (owned) => {
                entered = true;
                const current = AbortSignal.any([
                  active,
                  permit.signal,
                  queued,
                  owned,
                ]);
                let transportJoined = true;
                let stage: SearchFailureStage = 'authority_init';
                let failure: SearchFailure | undefined;
                let slotRevoked: AbortSignal | undefined;
                let effective = current;
                let delivered = false;
                const observeRenewal =
                  (renewalStage: 'slot_renew' | 'authority_renew') =>
                  (error: unknown, reason: unknown) => {
                    if (!effective.aborted || effective.reason === reason)
                      failure ??= { stage: renewalStage, error, aborted: true };
                  };
                try {
                  const checkedAt = performance.now();
                  await assertCurrent(current);
                  await vm.assertAdmissionBinding(context, binding, current);
                  current.throwIfAborted();
                  spend(binding.personId);
                  stage = 'deliver';
                  const searchAndDeliver = async (
                    active: AbortSignal,
                    assertLease = () => active.throwIfAborted(),
                  ) => {
                    effective = active;
                    active.throwIfAborted();
                    transportJoined = false;
                    const request = { query, maxResults };
                    const upstream = await provider.search(
                      request,
                      active,
                      withRequestWrite,
                      (diagnostic) => {
                        failure = diagnostic;
                      },
                    );
                    transportJoined = true;
                    if (!upstream.ok) {
                      if (!active.aborted)
                        failure ??= {
                          stage,
                          error: upstream.error,
                          aborted: false,
                        };
                      throw new EgressError('UNAVAILABLE');
                    }
                    slotRevoked = upstream.authority?.revoked;
                    const result = upstream.value;
                    const sources = result.sources.slice(0, maxResults ?? 20);
                    const body = Buffer.from(
                      JSON.stringify({
                        ...result,
                        sources,
                        truncated:
                          result.truncated ||
                          sources.length < result.sources.length,
                      }),
                    );
                    if (body.byteLength > maxResponseBytes)
                      throw new EgressError('LIMIT_EXCEEDED');
                    const deliver = async (
                      signal: AbortSignal,
                      assertSlotLease?: () => void,
                    ) => {
                      effective = signal;
                      await assertCurrent(signal);
                      assertLease();
                      assertSlotLease?.();
                      signal.throwIfAborted();
                      await sendEgressResponse(
                        response,
                        { status: 200, contentType: 'application/json', body },
                        signal,
                      );
                      delivered = true;
                    };
                    const pinned = slotRevoked
                      ? AbortSignal.any([active, slotRevoked])
                      : active;
                    effective = pinned;
                    await vm.assertAdmissionBinding(context, binding, pinned);
                    if (upstream.authority) {
                      const checkedAt = performance.now();
                      stage = 'slot_renew';
                      await upstream.authority.assertCurrent(pinned);
                      stage = 'deliver';
                      await searchWhileAuthorized(
                        deliver,
                        pinned,
                        upstream.authority.assertCurrent,
                        checkedAt,
                        observeRenewal('slot_renew'),
                      );
                    } else await deliver(active);
                  };
                  if (renewWhileRunning)
                    await searchWhileAuthorized(
                      searchAndDeliver,
                      current,
                      assertCurrent,
                      checkedAt,
                      observeRenewal('authority_renew'),
                    );
                  else await searchAndDeliver(current);
                  return { ok: true as const };
                } catch (error) {
                  // A normal HTTP close can abort the gateway's caller signal
                  // after the response has already finished successfully.
                  if (delivered) return { ok: true as const };
                  if (
                    !failure &&
                    stage !== 'authority_init' &&
                    effective.aborted
                  ) {
                    const reason = effective.reason;
                    if (slotRevoked?.aborted && slotRevoked.reason === reason)
                      stage = 'slot_renew';
                    else if (caller.aborted && caller.reason === reason)
                      stage = 'deliver';
                    else if (current.aborted && current.reason === reason)
                      stage = 'authority_renew';
                    failure = { stage, error: reason, aborted: true };
                  }
                  report(
                    failure ?? { stage, error, aborted: effective.aborted },
                  );
                  if (!transportJoined) throw error;
                  return { ok: false as const, error };
                }
              },
              queued,
            );
          } catch (error) {
            if (entered) throw error;
            return { ok: false as const, error };
          }
        },
        active,
      );
      if (!outcome.ok) throw outcome.error;
    } catch (error) {
      report({
        stage: entered ? 'deliver' : 'authority_init',
        error,
        aborted: active.aborted || permit.signal.aborted,
      });
      throw error;
    } finally {
      await closeProof()
        .then(() => admission.finish(permit))
        .catch((error: unknown) => {
          report({ stage: 'deliver', error, aborted: active.aborted });
          throw error;
        });
    }
  };
}
