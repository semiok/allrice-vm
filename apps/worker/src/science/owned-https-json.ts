import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { EgressError } from '@allrice/egress-gateway';
import { createOwnedModelTransport } from '@allrice/model-gateway';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import { sandboxPublicAddress } from '@allrice/project-runtime';

export const SCIENCE_UPSTREAM_TIMEOUT_MS = 6_000;
export const SCIENCE_UPSTREAM_MAX_BODY_BYTES = 256 * 1024;
const MAX_RETRY_AFTER_MS = 60_000;

export type OwnedHttpsJsonResult =
  | {
      readonly kind: 'ok';
      readonly status: 200;
      readonly data: unknown;
      readonly byteLength: number;
    }
  | { readonly kind: 'not_found'; readonly status: 404 }
  | {
      readonly kind: 'rate_limited';
      readonly status: 429;
      readonly retryAfterMs?: number;
    }
  | { readonly kind: 'upstream_error'; readonly status: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'body_too_large' }
  | { readonly kind: 'network_error' };

export type OwnedHttpsJsonFetcher = (
  url: URL,
  options: {
    headers: Record<string, string>;
    signal: AbortSignal;
    maxBytes: number;
    timeoutMs: number;
  },
) => Promise<OwnedHttpsJsonResult>;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isSafeInteger(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
    }
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.min(timestamp - nowMs, MAX_RETRY_AFTER_MS));
  }
  return undefined;
}

export function assertAllowedScienceHttpsUrl(
  url: URL,
  allowedOrigins: readonly string[],
): void {
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && url.port !== '443') ||
    isIP(url.hostname.replace(/^\[|\]$/g, '')) ||
    !allowedOrigins.includes(url.origin)
  ) {
    throw new EgressError('DENIED');
  }
}

async function assertPublicDnsHost(
  hostname: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const answers = await lookup(hostname, { all: true, verbatim: true });
  signal.throwIfAborted();
  const ownAddresses = new Set(
    Object.values(networkInterfaces()).flatMap(
      (items) => items?.map((item) => item.address) ?? [],
    ),
  );
  if (
    !answers.length ||
    answers.some(
      (answer) =>
        !sandboxPublicAddress(answer.address) ||
        ownAddresses.has(answer.address),
    )
  ) {
    throw new EgressError('DENIED');
  }
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new EgressError('LIMIT_EXCEEDED');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new EgressError('LIMIT_EXCEEDED');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

/**
 * Bounded, owned HTTPS JSON GET helper for host-side science integrations
 * (Crossref, OpenAlex, Semantic Scholar, Materials Project).
 *
 * Security guarantees:
 *  - Fixed HTTPS origin allowlist; rejects IP literals, credentials, and redirects.
 *  - Public DNS verification via sandboxPublicAddress before socket open.
 *  - Owned Undici transport via createOwnedModelTransport joined/closed on settle/abort.
 *  - Strict timeout (default 6s) and streaming response cap (default 256 KiB).
 *  - Zero secrets returned in errors or diagnostics.
 */
export async function fetchOwnedScienceJson(
  url: URL,
  options: {
    allowedOrigins: readonly string[];
    headers?: Record<string, string>;
    signal: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
    fetcher?: OwnedHttpsJsonFetcher;
  },
): Promise<OwnedHttpsJsonResult> {
  assertAllowedScienceHttpsUrl(url, options.allowedOrigins);
  const timeoutMs = options.timeoutMs ?? SCIENCE_UPSTREAM_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? SCIENCE_UPSTREAM_MAX_BODY_BYTES;
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.headers,
  };

  if (options.fetcher) {
    options.signal.throwIfAborted();
    using budget = createLinkedAbortSignal([options.signal], { timeoutMs });
    try {
      return await options.fetcher(url, {
        headers,
        signal: budget.signal,
        maxBytes,
        timeoutMs,
      });
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (budget.signal.aborted) return { kind: 'timeout' };
      if (error instanceof EgressError && error.code === 'LIMIT_EXCEEDED')
        return { kind: 'body_too_large' };
      if (error instanceof EgressError && error.code === 'DENIED') throw error;
      return { kind: 'network_error' };
    }
  }

  options.signal.throwIfAborted();
  using budget = createLinkedAbortSignal([options.signal], { timeoutMs });
  const active = budget.signal;
  await assertPublicDnsHost(url.hostname, active);

  const owner = createOwnedModelTransport(randomUUID(), 1);
  try {
    const request = new Request(url, {
      method: 'GET',
      headers,
      redirect: 'error',
    });
    const response = await owner.fetchOwned(globalThis.fetch, request, {
      signal: active,
      redirect: 'error',
    });

    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'not_found', status: 404 };
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
      );
      await response.body?.cancel().catch(() => {});
      return {
        kind: 'rate_limited',
        status: 429,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'upstream_error', status: response.status };
    }

    const buffer = await readBoundedResponseBuffer(response, maxBytes, active);
    let data: unknown;
    try {
      data = JSON.parse(buffer.toString('utf8')) as unknown;
    } catch {
      return { kind: 'upstream_error', status: 200 };
    }
    return {
      kind: 'ok',
      status: 200,
      data,
      byteLength: buffer.byteLength,
    };
  } catch (error) {
    if (options.signal.aborted) throw error;
    if (error instanceof EgressError && error.code === 'DENIED') throw error;
    if (error instanceof EgressError && error.code === 'LIMIT_EXCEEDED')
      return { kind: 'body_too_large' };
    if (active.aborted) return { kind: 'timeout' };
    return { kind: 'network_error' };
  } finally {
    await owner.close().catch(() => {});
  }
}
