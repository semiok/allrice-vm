import { addAbortListener } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { EgressError } from '@allrice/egress-gateway';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  resolvePublicAddresses,
  sandboxPublicAddress,
} from '@allrice/project-runtime';

export const SCIENCE_UPSTREAM_TIMEOUT_MS = 6_000;
export const SCIENCE_UPSTREAM_MAX_BODY_BYTES = 256 * 1024;
const MAX_RETRY_AFTER_MS = 60_000;
export const SEMANTIC_SCHOLAR_ORIGIN = 'https://api.semanticscholar.org';
const SEMANTIC_SCHOLAR_MIN_INTERVAL_MS = 1_150;
const SEMANTIC_SCHOLAR_MAX_INTERVAL_MS = 10_000;
const SEMANTIC_SCHOLAR_MAX_QUEUED = 64;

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
  | { readonly kind: 'local_rate_limited' }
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

function sanitizedAbortError(): DOMException {
  return new DOMException('Science upstream request aborted', 'AbortError');
}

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

export interface PinnedDnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

function buildHostInterfaceBlockList(
  interfaces = networkInterfaces(),
): BlockList {
  const host = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const literal = entry.address.split('%', 1)[0]!;
      const detected = isIP(literal);
      if (detected !== 4 && detected !== 6) continue;
      const family = detected === 6 ? 'ipv6' : 'ipv4';
      const prefixText = entry.cidr?.split('/')[1];
      const prefix =
        prefixText !== undefined && /^\d+$/.test(prefixText)
          ? Number(prefixText)
          : undefined;
      const maxPrefix = family === 'ipv6' ? 128 : 32;
      if (prefix !== undefined && prefix >= 1 && prefix <= maxPrefix) {
        host.addSubnet(literal, prefix, family);
      } else {
        host.addAddress(literal, family);
      }
    }
  }
  return host;
}

function isAllowedSciencePublicAddressWithBlockList(
  address: string,
  host: BlockList,
): boolean {
  if (!sandboxPublicAddress(address)) return false;
  const addressFamily = isIP(address);
  if (addressFamily !== 4 && addressFamily !== 6) return false;
  return !host.check(address, addressFamily === 6 ? 'ipv6' : 'ipv4');
}

export function isAllowedSciencePublicAddress(
  address: string,
  interfaces = networkInterfaces(),
): boolean {
  return isAllowedSciencePublicAddressWithBlockList(
    address,
    buildHostInterfaceBlockList(interfaces),
  );
}

export async function resolvePinnedPublicDnsHost(
  hostname: string,
  signal: AbortSignal,
  resolveAddresses: typeof resolvePublicAddresses = resolvePublicAddresses,
): Promise<PinnedDnsAddress> {
  if (signal.aborted) throw sanitizedAbortError();
  const hostBlockList = buildHostInterfaceBlockList(networkInterfaces());
  const allowedAddress = (address: string) =>
    isAllowedSciencePublicAddressWithBlockList(address, hostBlockList);
  let answers: { address: string; family: number }[];
  try {
    // Reuses the sanctioned public-address resolver (same as egress public-proxy):
    // falls back to Cloudflare DoH (1.1.1.1) ONLY when system DNS returns synthetic
    // RFC 2544 fake-ip answers (198.18.0.0/15, e.g. Clash Verge TUN), while still
    // strictly denying private, loopback, own-interface, or mixed DNS responses.
    answers = await resolveAddresses(hostname, allowedAddress, signal);
  } catch (error) {
    if (signal.aborted) throw sanitizedAbortError();
    if (error instanceof Error && error.message === 'PUBLIC_ADDRESS_DENIED') {
      throw new EgressError('DENIED');
    }
    throw error;
  }
  if (signal.aborted) throw sanitizedAbortError();
  if (
    !answers.length ||
    answers.some(
      (answer) =>
        (answer.family !== 4 && answer.family !== 6) ||
        isIP(answer.address) !== answer.family ||
        !allowedAddress(answer.address),
    )
  ) {
    throw new EgressError('DENIED');
  }
  const chosen = answers[0]!;
  return {
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

function executePinnedHttpsJsonRequest(
  url: URL,
  pinned: PinnedDnsAddress,
  headers: Record<string, string>,
  maxBytes: number,
  active: AbortSignal,
): Promise<OwnedHttpsJsonResult> {
  return new Promise<OwnedHttpsJsonResult>((resolve, reject) => {
    if (active.aborted) {
      reject(sanitizedAbortError());
      return;
    }

    let settled = false;
    let requestClosed = false;
    let responseClosed = true;
    let outcome: OwnedHttpsJsonResult | undefined;
    let failure: unknown;

    const trySettle = () => {
      if (settled || !requestClosed || !responseClosed) return;
      settled = true;
      if (failure !== undefined) {
        reject(failure);
      } else if (outcome !== undefined) {
        resolve(outcome);
      } else if (active.aborted) {
        reject(sanitizedAbortError());
      } else {
        resolve({ kind: 'network_error' });
      }
    };

    const fail = (err: unknown) => {
      if (failure === undefined) failure = err;
    };

    const req = httpsRequest(
      {
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'GET',
        agent: false,
        family: pinned.family,
        signal: active,
        headers: {
          ...headers,
          'accept-encoding': 'identity',
        },
        // Pin the exact validated IP address to eliminate DNS rebinding TOCTOU.
        lookup: (_hostname, _options, callback) => {
          callback(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        responseClosed = false;
        const finishResponse = () => {
          responseClosed = true;
          trySettle();
        };
        res.once('close', finishResponse);
        res.once('error', () => {
          if (outcome === undefined) {
            fail(
              active.aborted
                ? sanitizedAbortError()
                : new Error('upstream_response_error'),
            );
          }
        });

        const status = res.statusCode ?? 0;
        const encoding = res.headers['content-encoding'];
        if (encoding && encoding.trim().toLowerCase() !== 'identity') {
          outcome = { kind: 'upstream_error', status };
          res.destroy();
          return;
        }
        if (status === 404) {
          outcome = { kind: 'not_found', status: 404 };
          res.destroy();
          return;
        }
        if (status === 429) {
          const rawRetry = res.headers['retry-after'];
          const retryHeader = Array.isArray(rawRetry) ? rawRetry[0] : rawRetry;
          const retryAfterMs = parseRetryAfterMs(retryHeader);
          outcome = {
            kind: 'rate_limited',
            status: 429,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          };
          res.destroy();
          return;
        }
        // Reject redirects (3xx) and all non-200 status codes without following.
        if (status !== 200) {
          outcome = { kind: 'upstream_error', status };
          res.destroy();
          return;
        }

        const declaredLength = Number(res.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          outcome = { kind: 'body_too_large' };
          res.destroy();
          return;
        }

        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer | string) => {
          if (outcome !== undefined || failure !== undefined) return;
          const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk, 'utf8');
          bytes += buf.byteLength;
          if (bytes > maxBytes) {
            outcome = { kind: 'body_too_large' };
            res.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.once('end', () => {
          if (outcome !== undefined || failure !== undefined) return;
          if (!res.complete) {
            outcome = { kind: 'network_error' };
            return;
          }
          try {
            const data = JSON.parse(
              Buffer.concat(chunks, bytes).toString('utf8'),
            ) as unknown;
            outcome = {
              kind: 'ok',
              status: 200,
              data,
              byteLength: bytes,
            };
          } catch {
            outcome = { kind: 'upstream_error', status: 200 };
          }
        });
      },
    );

    req.once('close', () => {
      requestClosed = true;
      trySettle();
    });
    req.once('error', () => {
      if (outcome === undefined) {
        fail(
          active.aborted
            ? sanitizedAbortError()
            : new Error('upstream_request_error'),
        );
      }
    });
    req.end();
  });
}

function semanticScholarIntervalMs() {
  const configured = process.env.ALLRICE_S2_MIN_INTERVAL_MS?.trim();
  if (!configured) return SEMANTIC_SCHOLAR_MIN_INTERVAL_MS;
  const interval = Number(configured);
  if (
    !Number.isInteger(interval) ||
    interval < SEMANTIC_SCHOLAR_MIN_INTERVAL_MS ||
    interval > SEMANTIC_SCHOLAR_MAX_INTERVAL_MS
  )
    throw Error(
      'ALLRICE_S2_MIN_INTERVAL_MS must be an integer between 1150 and 10000',
    );
  return interval;
}

// Every S2 endpoint and verifier in this process shares this queue. Measure
// from completion so a slow DNS/TLS setup cannot compress wire request spacing.
let semanticScholarTail = Promise.resolve();
let semanticScholarQueued = 0;
let semanticScholarNextAt = 0;

async function requestSemanticScholar(
  signal: AbortSignal,
  intervalMs: number,
  send: () => Promise<OwnedHttpsJsonResult>,
) {
  signal.throwIfAborted();
  if (semanticScholarQueued >= SEMANTIC_SCHOLAR_MAX_QUEUED)
    return { kind: 'local_rate_limited' } as const;
  semanticScholarQueued += 1;
  const result = semanticScholarTail.then(async () => {
    signal.throwIfAborted();
    for (
      let remaining = semanticScholarNextAt - performance.now();
      remaining > 0;
      remaining = semanticScholarNextAt - performance.now()
    )
      await wait(Math.ceil(remaining), undefined, { signal });
    signal.throwIfAborted();
    try {
      return await send();
    } finally {
      semanticScholarNextAt = performance.now() + intervalMs;
    }
  });
  semanticScholarTail = result.then(release, release);
  function release() {
    semanticScholarQueued -= 1;
  }
  // A caller whose batch has ended need not wait for the preceding requests.
  let abort: ReturnType<typeof addAbortListener> | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      abort = addAbortListener(signal, () => reject(signal.reason));
    });
    return await Promise.race([result, aborted]);
  } finally {
    abort?.[Symbol.dispose]();
  }
}

/**
 * Bounded, owned HTTPS JSON GET helper for host-side science integrations
 * (Crossref, OpenAlex, Semantic Scholar, Materials Project).
 *
 * Security guarantees:
 *  - Fixed HTTPS origin allowlist; rejects IP literals, credentials, and redirects.
 *  - Public DNS verification via sandboxPublicAddress with pinned-IP socket
 *    connection (lookup callback + TLS servername) eliminating DNS rebinding TOCTOU.
 *  - Dedicated unpooled HTTPS socket (`agent: false`) joined/closed on settle/abort.
 *  - Strict timeout (default 6s), identity encoding, and streaming cap (default 256 KiB).
 *  - Zero secrets or query-string credentials ever leaked in errors or diagnostics.
 */
type ScienceRequestOptions = {
  allowedOrigins: readonly string[];
  headers?: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  fetcher?: OwnedHttpsJsonFetcher;
};

export async function fetchOwnedScienceJson(
  url: URL,
  options: ScienceRequestOptions,
): Promise<OwnedHttpsJsonResult> {
  assertAllowedScienceHttpsUrl(url, options.allowedOrigins);
  const send = () => fetchScienceJson(url, options);
  return url.origin === SEMANTIC_SCHOLAR_ORIGIN
    ? requestSemanticScholar(options.signal, semanticScholarIntervalMs(), send)
    : send();
}

async function fetchScienceJson(
  url: URL,
  options: ScienceRequestOptions,
): Promise<OwnedHttpsJsonResult> {
  const timeoutMs = options.timeoutMs ?? SCIENCE_UPSTREAM_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? SCIENCE_UPSTREAM_MAX_BODY_BYTES;
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.headers,
  };

  if (options.fetcher) {
    if (options.signal.aborted) throw sanitizedAbortError();
    using budget = createLinkedAbortSignal([options.signal], { timeoutMs });
    try {
      return await options.fetcher(url, {
        headers,
        signal: budget.signal,
        maxBytes,
        timeoutMs,
      });
    } catch (error) {
      if (options.signal.aborted) throw sanitizedAbortError();
      if (budget.signal.aborted) return { kind: 'timeout' };
      if (error instanceof EgressError && error.code === 'LIMIT_EXCEEDED')
        return { kind: 'body_too_large' };
      if (error instanceof EgressError && error.code === 'DENIED') throw error;
      return { kind: 'network_error' };
    }
  }

  if (options.signal.aborted) throw sanitizedAbortError();
  using budget = createLinkedAbortSignal([options.signal], { timeoutMs });
  const active = budget.signal;
  try {
    const pinned = await resolvePinnedPublicDnsHost(url.hostname, active);
    return await executePinnedHttpsJsonRequest(
      url,
      pinned,
      headers,
      maxBytes,
      active,
    );
  } catch (error) {
    if (options.signal.aborted) throw sanitizedAbortError();
    if (error instanceof EgressError && error.code === 'DENIED') throw error;
    if (error instanceof EgressError && error.code === 'LIMIT_EXCEEDED')
      return { kind: 'body_too_large' };
    if (active.aborted) return { kind: 'timeout' };
    return { kind: 'network_error' };
  }
}
