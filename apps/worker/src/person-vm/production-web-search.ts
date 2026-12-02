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
import { superviseToolAuthority } from '../native-web/account-employee-tool-guard.js';

export const webSearchRoute = 'web-search';
export const webSearchPath = '/v1/web/search';
export const webSearchTimeoutMs = 55_000;

const maxRequestBytes = 8_192;
const maxResponseBytes = 256 * 1024;
const quotaWindowMs = 60_000;
const wireSearch = z
  .object({
    adapterId: z.string().regex(/^[a-f0-9]{64}$/),
    sessionId: z.string().min(1).max(256),
    ticket: z.uuid(),
    query: z
      .string()
      .max(2_000)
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

export type JoinedSearchProvider = {
  search(
    request: Parameters<WebSearchProvider['search']>[0],
    signal: AbortSignal,
    withRequestWrite?: SearchRequestWrite,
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
  search: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  assertCurrent: SearchAuthority['assertCurrent'],
  checkedAt: number,
): Promise<T> {
  const joined = new AbortController();
  const retiring = new AbortController();
  const active = AbortSignal.any([signal, retiring.signal]);
  const watching = AbortSignal.any([active, joined.signal]);
  const ready = superviseToolAuthority(
    () => assertCurrent(watching),
    checkedAt,
    watching,
    retiring,
  );
  try {
    active.throwIfAborted();
    const result = await search(active);
    active.throwIfAborted();
    return result;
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
    const active = AbortSignal.any([caller, signal]);
    active.throwIfAborted();
    const permit = await admission.admit(
      context,
      binding,
      {
        participant: 'gateway',
        operationId: randomUUID(),
      },
      active,
    );
    try {
      if (permit.disposition !== 'queued') throw new EgressError('UNAVAILABLE');
      const outcome = await admission.queued(
        permit,
        async (queued) => {
          let entered = false;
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
                try {
                  const checkedAt = performance.now();
                  await assertCurrent(current);
                  await vm.assertAdmissionBinding(context, binding, current);
                  current.throwIfAborted();
                  spend(binding.personId);
                  const searchAndDeliver = async (active: AbortSignal) => {
                    active.throwIfAborted();
                    transportJoined = false;
                    const request = { query, maxResults };
                    const upstream = withRequestWrite
                      ? await provider.search(request, active, withRequestWrite)
                      : await provider.search(request, active);
                    transportJoined = true;
                    if (!upstream.ok) throw new EgressError('UNAVAILABLE');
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
                    const deliver = async (signal: AbortSignal) => {
                      await assertCurrent(signal);
                      signal.throwIfAborted();
                      await sendEgressResponse(
                        response,
                        { status: 200, contentType: 'application/json', body },
                        signal,
                      );
                    };
                    await vm.assertAdmissionBinding(context, binding, active);
                    if (upstream.authority) {
                      const pinned = AbortSignal.any([
                        active,
                        upstream.authority.revoked,
                      ]);
                      const checkedAt = performance.now();
                      await upstream.authority.assertCurrent(pinned);
                      await searchWhileAuthorized(
                        deliver,
                        pinned,
                        upstream.authority.assertCurrent,
                        checkedAt,
                      );
                    } else await deliver(active);
                  };
                  if (renewWhileRunning)
                    await searchWhileAuthorized(
                      searchAndDeliver,
                      current,
                      assertCurrent,
                      checkedAt,
                    );
                  else await searchAndDeliver(current);
                  return { ok: true as const };
                } catch (error) {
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
    } finally {
      await closeProof();
      await admission.finish(permit);
    }
  };
}
