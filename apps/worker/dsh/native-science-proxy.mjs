import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { URL } from 'node:url';
import { TextEncoder } from 'node:util';
import { isNativeOrdinaryRoot } from './native-object-identity.mjs';

const SCIENCE_MP_PROXY_ENDPOINTS = new Set([
  'materials/summary',
  'materials/core',
  'materials/thermo',
]);

/**
 * Independent Guest-side single-use proof observer and optional tool bridge for
 * host-controlled Materials Project proxy calls (`POST /v1/science/materials-project/query`).
 * Completely decoupled from `web_search` / `DEEPSEEK_API_KEY`.
 */
export function observeScienceProxyCalls(
  scope,
  adapterId,
  lifetime,
  readOrigin,
  options = {},
) {
  const pending = new Map();
  const originUrl = options.origin;
  const capability = options.capability;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function call({ sessionId, callId, endpoint, query = {}, signal }) {
    if (options.enabled !== true || !originUrl || !capability) {
      throw new Error('Materials Project host proxy is unavailable');
    }
    if (
      typeof endpoint !== 'string' ||
      !SCIENCE_MP_PROXY_ENDPOINTS.has(endpoint)
    ) {
      throw new Error('Unsupported Materials Project endpoint');
    }
    const originInfo = readOrigin(sessionId);
    if (!originInfo) {
      throw new Error(
        'Materials Project proxy requires an active root conversation turn',
      );
    }
    const active = signal
      ? globalThis.AbortSignal.any([lifetime, originInfo.signal, signal])
      : globalThis.AbortSignal.any([lifetime, originInfo.signal]);
    if (active.aborted) {
      throw new Error('Materials Project proxy request aborted');
    }
    const ALLOWED_QUERY_KEYS = new Set([
      'materialIds',
      'formula',
      'elements',
      'fields',
      'limit',
    ]);
    const MATERIAL_ID_PATTERN = /^mp-\d{1,10}$/;
    const ELEMENT_PATTERN = /^[A-Z][a-z]?$/;
    const FIELD_PATTERN = /^[a-z0-9_]{1,64}$/;
    const FORMULA_PATTERN = /^[A-Za-z0-9().,\-\s]{1,80}$/;
    const normalizedQuery = Object.create(null);
    if (query !== undefined) {
      if (!query || typeof query !== 'object' || Array.isArray(query)) {
        throw new Error(
          'Invalid Materials Project query: expected an object with optional selectors (materialIds, formula, elements, fields, limit).',
        );
      }
      for (const key of Object.getOwnPropertyNames(query)) {
        if (!ALLOWED_QUERY_KEYS.has(key)) {
          throw new Error(
            `Invalid Materials Project query parameter "${key}". Allowed parameters: endpoint, materialIds, formula, elements, fields, limit.`,
          );
        }
        const value = query[key];
        if (value === undefined) continue;
        if (key === 'materialIds' || key === 'elements' || key === 'fields') {
          if (value === null || (Array.isArray(value) && value.length === 0)) {
            continue;
          }
          const maxItems =
            key === 'materialIds' ? 20 : key === 'elements' ? 8 : 25;
          const pattern =
            key === 'materialIds'
              ? MATERIAL_ID_PATTERN
              : key === 'elements'
                ? ELEMENT_PATTERN
                : FIELD_PATTERN;
          const hint =
            key === 'materialIds'
              ? 'IDs matching /^mp-\\d{1,10}$/ (e.g. "mp-149")'
              : key === 'elements'
                ? 'element symbols matching /^[A-Z][a-z]?$/ (e.g. "Si", "Li", "O")'
                : 'snake_case field names matching /^[a-z0-9_]{1,64}$/ (e.g. "band_gap")';
          if (
            !Array.isArray(value) ||
            value.length > maxItems ||
            value.some(
              (item) => typeof item !== 'string' || !pattern.test(item),
            )
          ) {
            throw new Error(
              `Invalid Materials Project query parameter "${key}": expected 1 to ${maxItems} ${hint}.`,
            );
          }
          normalizedQuery[key] = value;
          continue;
        }
        if (key === 'formula') {
          if (
            value === null ||
            (typeof value === 'string' && value.trim().length === 0)
          ) {
            continue;
          }
          if (typeof value !== 'string' || !FORMULA_PATTERN.test(value)) {
            throw new Error(
              'Invalid Materials Project query parameter "formula": expected 1 to 80 ASCII formula characters matching /^[A-Za-z0-9().,\\-\\s]{1,80}$/ (e.g. "Si", "LiFePO4").',
            );
          }
          normalizedQuery[key] = value;
          continue;
        }
        if (key === 'limit') {
          if (value === null) continue;
          if (!Number.isSafeInteger(value) || value < 1 || value > 50) {
            throw new Error(
              'Invalid Materials Project query parameter "limit": expected an integer between 1 and 50.',
            );
          }
          normalizedQuery[key] = value;
        }
      }
    }
    if (
      !normalizedQuery.materialIds &&
      !normalizedQuery.formula &&
      !normalizedQuery.elements
    ) {
      throw new Error(
        'Invalid Materials Project query: provide at least one non-empty selector (materialIds, formula, or elements).',
      );
    }
    const ticket = randomUUID();
    const wirePayload = Object.assign(Object.create(null), normalizedQuery, {
      adapterId,
      sessionId,
      ticket,
      endpoint,
    });
    const body = JSON.stringify(wirePayload);
    if (body.includes(capability)) {
      throw new Error('Materials Project query contains a host credential');
    }
    if (Buffer.byteLength(body, 'utf8') > 8_192) {
      throw new Error('Materials Project query payload exceeds 8 KiB limit');
    }
    pending.set(ticket, {
      endpoint,
      sessionId,
      signal: active,
      expires: globalThis.performance.now() + 10_000,
      proof: {
        ...originInfo.proof,
        callId:
          typeof callId === 'string' && callId.trim()
            ? callId
            : `mp-proxy:${ticket}`,
        sessionId,
      },
    });
    try {
      const target = new URL('/v1/science/materials-project/query', originUrl);
      const response = await fetchImpl(target, {
        method: 'POST',
        signal: active,
        redirect: 'error',
        headers: {
          authorization: 'Bearer ' + capability,
          'content-type': 'application/json',
        },
        body,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const errorCode =
          payload?.error?.code ?? payload?.code ?? `HTTP_${response.status}`;
        const baseMessage =
          payload?.error?.message ??
          `Materials Project proxy failed (${errorCode})`;
        const fallbackHint =
          typeof payload?.error?.fallback?.hint === 'string' &&
          payload.error.fallback.hint.trim()
            ? payload.error.fallback.hint.trim()
            : '';
        const fallbackPaths = Array.isArray(payload?.error?.fallback?.volumes)
          ? payload.error.fallback.volumes
              .map((v) => v?.guestMount)
              .filter((p) => typeof p === 'string' && p.length > 0)
              .join(', ')
          : '';
        const message = [
          `[${errorCode}] ${baseMessage}`,
          fallbackHint,
          fallbackPaths ? `Offline volumes: ${fallbackPaths}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        const err = new Error(message);
        err.code = errorCode;
        err.status = response.status;
        if (payload?.error?.fallback) err.fallback = payload.error.fallback;
        throw err;
      }
      return payload;
    } finally {
      pending.delete(ticket);
    }
  }

  let disposeTool;
  let disposePromptFilter;
  let toolDefinition;
  if (
    options.enabled === true &&
    typeof scope?.tools?.register === 'function' &&
    originUrl &&
    capability
  ) {
    disposeTool = scope.tools.register({
      name: 'materials_project_query',
      description:
        'Query the host-proxied Materials Project API without exposing MP_API_KEY in the sandbox. Provide at least one non-empty selector (materialIds, formula, or elements); empty optional arrays/strings are omitted. When MP_API_KEY is unconfigured, returns offline COD/OQMD/Alexandria fallback guidance.',
      timeoutMs: 15_000,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint'],
        properties: {
          endpoint: {
            type: 'string',
            enum: [...SCIENCE_MP_PROXY_ENDPOINTS],
          },
          materialIds: {
            type: 'array',
            items: { type: 'string', pattern: '^mp-\\d{1,10}$' },
            maxItems: 20,
          },
          formula: {
            type: 'string',
            maxLength: 80,
            pattern: '^[A-Za-z0-9().,\\-\\s]{1,80}$',
          },
          elements: {
            type: 'array',
            items: { type: 'string', pattern: '^[A-Z][a-z]?$' },
            maxItems: 8,
          },
          fields: {
            type: 'array',
            items: { type: 'string', pattern: '^[a-z0-9_]{1,64}$' },
            maxItems: 25,
          },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_ctx, text) => [{ type: 'text', text }],
      },
      async execute(args, context) {
        const sessionId =
          context?.agent?.session?.id ?? context?.session?.id ?? '';
        const { endpoint, ...rest } = args ?? {};
        const result = await call({
          sessionId,
          callId: context?.callId,
          endpoint,
          query: rest,
          signal: context?.signal,
        });
        return JSON.stringify(result);
      },
    });
    toolDefinition =
      typeof scope.tools.get === 'function'
        ? scope.tools.get('materials_project_query')
        : undefined;
    if (typeof scope.on === 'function') {
      disposePromptFilter = scope.on(
        'system-prompt/assemble',
        async (_assembly, context, next) => {
          const prompt = await next();
          if (
            context.agent &&
            isNativeOrdinaryRoot(context.agent.session.header)
          )
            return prompt;
          return {
            ...prompt,
            tools: prompt.tools.filter(
              ({ name }) => name !== 'materials_project_query',
            ),
          };
        },
        { global: true, prepend: true },
      );
    }
  }

  function observe(wanted, request) {
    const entry = pending.get(wanted.ticket);
    const notFound = () => new globalThis.Response(null, { status: 404 });
    if (
      !entry ||
      entry.signal.aborted ||
      entry.expires < globalThis.performance.now() ||
      entry.sessionId !== wanted.sessionId ||
      entry.endpoint !== wanted.endpoint
    ) {
      return notFound();
    }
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
  }

  return {
    observe,
    call,
    definition: toolDefinition,
    dispose() {
      pending.clear();
      if (typeof disposePromptFilter === 'function') disposePromptFilter();
      if (typeof disposeTool === 'function') disposeTool();
    },
  };
}
