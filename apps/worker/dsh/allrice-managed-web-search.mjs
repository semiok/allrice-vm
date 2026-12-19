import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ReadableStream } from 'node:stream/web';
import { URL } from 'node:url';
import { TextEncoder } from 'node:util';

export const name = 'allrice-managed-web-search';
export const inject = ['web'];

const calls = new AsyncLocalStorage();
// Match the Worker parser. The UTF-16 cap and the encoded body cap are
// independent because JSON can escape one input character into several bytes.
const maxQueryLength = 2_000;
const maxRequestBytes = 8_192;
const placeholderTicket = '00000000-0000-4000-8000-000000000000';

function searchInputProblem(queries, request, capability) {
  if (queries.some((query) => query.includes(capability)))
    return 'Search query contains a credential';
  if (queries.some((query) => query.length > maxQueryLength))
    return `queries 中每条查询最多 ${maxQueryLength} 个 UTF-16 字符，请缩短后重试。`;
  if (
    queries.some(
      (query) =>
        Buffer.byteLength(JSON.stringify({ ...request, query })) >
        maxRequestBytes,
    )
  )
    return `每条查询编码后的 JSON 请求最多 ${maxRequestBytes} 字节，请缩短查询或去掉不必要的转义字符。`;
}

function withManagedSearchLimits(schema) {
  if (schema.name !== 'web_search') return schema;
  const parameters = schema.parameters;
  const queries = parameters.properties?.queries;
  if (queries?.items?.type !== 'string') return schema;
  return {
    ...schema,
    parameters: {
      ...parameters,
      properties: {
        ...parameters.properties,
        queries: {
          ...queries,
          description:
            (queries.description ?? '') +
            ` Each query is limited to ${maxQueryLength} UTF-16 code units and an encoded request of ${maxRequestBytes} bytes.`,
          items: { ...queries.items, maxLength: maxQueryLength },
        },
      },
    },
  };
}

export function limitManagedSearchRequest(request) {
  if (!request.tools && !request.toolHistory) return request;
  const history = request.toolHistory;
  return {
    ...request,
    ...(request.tools && { tools: request.tools.map(withManagedSearchLimits) }),
    ...(history && {
      toolHistory: {
        ...history,
        tools: history.tools.map(withManagedSearchLimits),
        updates: history.updates.map((update) => ({
          ...update,
          additions: update.additions.map(withManagedSearchLimits),
        })),
      },
    }),
  };
}

/** One proof per invocation of the native provider, owned by its tool body. */
export function observeManagedSearchCalls(
  scope,
  adapterId,
  lifetime,
  readOrigin,
  readBrandMediaGrant,
) {
  const pending = new Map();
  scope.on(
    'tools/execute',
    async (exec, next) => {
      const sessionId = exec.agent?.session?.id;
      if (exec.name !== 'web_search' || !sessionId) return next();
      const origin = readOrigin(sessionId);
      if (!origin) return next();
      const brandMediaGrant = readBrandMediaGrant?.(
        exec.agent,
        origin.proof.claims[0]?.messageId,
      );
      const stop = new globalThis.AbortController();
      const active = globalThis.AbortSignal.any([
        lifetime,
        stop.signal,
        exec.signal,
        origin.signal,
      ]);
      const queries = Array.isArray(exec.arguments?.queries)
        ? exec.arguments.queries.filter((query) => typeof query === 'string')
        : [];
      let checked = false;
      try {
        return await calls.run(
          {
            issue(query, maxResults, signal, requestedAdapter, capability) {
              const index = queries.indexOf(query);
              if (
                index === -1 ||
                active.aborted ||
                requestedAdapter !== adapterId
              )
                return null;
              const current = signal
                ? globalThis.AbortSignal.any([active, signal])
                : active;
              if (current.aborted) return null;
              const request = {
                adapterId,
                sessionId,
                ticket: placeholderTicket,
                maxResults,
              };
              // DSH fans out the native batch using the same maxResults for
              // every query. Validate the whole batch before its first ticket.
              if (!checked) {
                const problem = searchInputProblem(
                  queries,
                  request,
                  capability,
                );
                if (problem) return { problem };
                checked = true;
              }
              queries.splice(index, 1);
              const id = randomUUID();
              pending.set(id, {
                query,
                maxResults,
                sessionId,
                signal: current,
                expires: performance.now() + 10_000,
                proof: {
                  ...origin.proof,
                  callId: exec.callId,
                  sessionId,
                  ...(brandMediaGrant && { brandMediaGrant }),
                },
              });
              return {
                body: JSON.stringify({ ...request, ticket: id, query }),
                signal: current,
                dispose: () => pending.delete(id),
              };
            },
          },
          next,
        );
      } finally {
        stop.abort();
      }
    },
    { global: true },
  );
  return (wanted, request) => {
    const entry = pending.get(wanted.ticket);
    const notFound = () => new globalThis.Response(null, { status: 404 });
    if (
      !entry ||
      entry.signal.aborted ||
      entry.expires < performance.now() ||
      entry.sessionId !== wanted.sessionId ||
      entry.query !== wanted.query ||
      entry.maxResults !== wanted.maxResults
    )
      return notFound();
    pending.delete(wanted.ticket);
    const active = globalThis.AbortSignal.any([entry.signal, request.signal]);
    if (active.aborted) return notFound();
    let detach;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        const close = () => {
          controller.enqueue(encoder.encode('ended\n'));
          controller.close();
        };
        detach = () => active.removeEventListener('abort', close);
        active.addEventListener('abort', close, { once: true });
        controller.enqueue(encoder.encode(JSON.stringify(entry.proof) + '\n'));
      },
      cancel() {
        detach?.();
      },
    });
    return new globalThis.Response(body, {
      headers: {
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
      },
    });
  };
}

export async function apply(
  ctx,
  { origin, capability, adapterId, enabled },
  WebError,
) {
  const endpoint = new URL('/v1/web/search', origin);
  return ctx.web.registerSearchProvider({
    id: 'deepseek-official',
    available: () => enabled === true,
    async search({ query, maxResults }, signal) {
      if (enabled !== true)
        throw new WebError(
          'Managed search is unavailable',
          'WEB_PROVIDER_ERROR',
        );
      if (query.includes(capability))
        throw new WebError(
          'Search query contains a credential',
          'WEB_PROVIDER_ERROR',
        );
      const ticket = calls
        .getStore()
        ?.issue(query, maxResults, signal, adapterId, capability);
      if (!ticket)
        throw new WebError(
          'Search needs an active conversation',
          'WEB_PROVIDER_ERROR',
        );
      if (ticket.problem)
        throw new WebError(ticket.problem, 'WEB_PROVIDER_ERROR');
      try {
        ticket.signal.throwIfAborted();
        const response = await globalThis
          .fetch(endpoint, {
            method: 'POST',
            signal: ticket.signal,
            redirect: 'error',
            headers: {
              authorization: 'Bearer ' + capability,
              'content-type': 'application/json',
            },
            body: ticket.body,
          })
          .catch(() => {
            ticket.signal.throwIfAborted();
            throw new WebError(
              'Managed search is unavailable',
              'WEB_PROVIDER_ERROR',
            );
          });
        if (!response.ok) {
          const code = (await response.json().catch(() => null))?.code;
          throw new WebError(
            code === 'LIMIT_EXCEEDED'
              ? 'Search limit reached. Try again later.'
              : 'Managed search is unavailable',
            code === 'LIMIT_EXCEEDED'
              ? 'WEB_SEARCH_LIMIT_EXCEEDED'
              : 'WEB_PROVIDER_ERROR',
          );
        }
        return await response.json();
      } finally {
        ticket.dispose();
      }
    },
  });
}
