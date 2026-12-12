import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  assertDEntryAccountHostWriter,
  assertDEntryBusinessRunOrigin,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  readEmployeeMaterialsSciencePackState,
  withDEntryBusinessAuthority,
  withQueuedDatabaseRead,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import {
  EgressError,
  sendEgressResponse,
  type ManagedHostService,
} from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  PersonVmError,
  sameVmBinding,
  withLinkedAbortSignal,
  type LinkedAbortSignal,
  type PersonVmAdmissionBindingPort,
  type PersonVmAdmissionBoundary,
  type PersonVmBinding,
} from '@allrice/person-vm';
import { z } from 'zod';
import { searchWhileAuthorized } from '../person-vm/production-web-search.js';
import type { NativeWebOwner } from '../native-web/owner.js';
import type { NativePromptOccurrence } from '../native-web/prompt-observation.js';
import type {
  NativeModelSelection,
  PromptOwner,
  RunInTurn,
  SelectedPrompt,
} from '../person-vm/native-model-turn/types.js';
import {
  SCIENCE_UPSTREAM_MAX_BODY_BYTES,
  SCIENCE_UPSTREAM_TIMEOUT_MS,
  fetchOwnedScienceJson,
  type OwnedHttpsJsonFetcher,
} from './owned-https-json.js';

export const materialsProjectProxyRoute = 'science-mp-proxy';
export const materialsProjectProxyPath = '/v1/science/materials-project/query';
export const MATERIALS_PROJECT_ORIGIN = 'https://api.materialsproject.org';
export const MATERIALS_PROJECT_TIMEOUT_MS = SCIENCE_UPSTREAM_TIMEOUT_MS;
export const MATERIALS_PROJECT_MAX_REQUEST_BYTES = 8_192;
export const MATERIALS_PROJECT_MAX_RESPONSE_BYTES =
  SCIENCE_UPSTREAM_MAX_BODY_BYTES;
export const MATERIALS_PROJECT_SERVICE_TIMEOUT_MS = 15_000;
const QUOTA_WINDOW_MS = 60_000;
const DEFAULT_REQUESTS_PER_TENANT_PER_MINUTE = 30;

export const OFFLINE_MATERIALS_FALLBACK_VOLUMES = Object.freeze([
  {
    id: 'cod-snapshot',
    artifactId: 'materials-cod',
    guestMount: '/opt/refdata/materials-cod',
    license: 'CC0',
    description:
      'Crystallography Open Database (COD) offline read-only snapshot',
  },
  {
    id: 'oqmd-alexandria',
    artifactId: 'materials-oqmd',
    guestMount: '/opt/refdata/materials-oqmd',
    license: 'CC BY 4.0',
    description: 'OQMD 1.8 offline formation energy reference snapshot',
  },
  {
    id: 'alexandria',
    artifactId: 'materials-alexandria',
    guestMount: '/opt/refdata/materials-alexandria',
    license: 'CC BY 4.0',
    description: 'Alexandria PBE 3D offline reference volume',
  },
] as const);

export const MaterialsProjectEndpointSchema = z.enum([
  'materials/summary',
  'materials/core',
  'materials/thermo',
]);
export type MaterialsProjectEndpoint = z.infer<
  typeof MaterialsProjectEndpointSchema
>;

const materialsProjectQueryShape = {
  endpoint: MaterialsProjectEndpointSchema,
  materialIds: z
    .array(z.string().regex(/^mp-\d{1,10}$/))
    .min(1)
    .max(20)
    .optional(),
  formula: z
    .string()
    .regex(/^[A-Za-z0-9().,\-\s]{1,80}$/)
    .refine((value) => value.trim().length > 0)
    .optional(),
  elements: z
    .array(z.string().regex(/^[A-Z][a-z]?$/))
    .min(1)
    .max(8)
    .optional(),
  fields: z
    .array(z.string().regex(/^[a-z0-9_]{1,64}$/))
    .min(1)
    .max(25)
    .optional(),
  limit: z.number().int().min(1).max(50).optional(),
} as const;

const hasSelector = (value: {
  materialIds?: readonly string[];
  formula?: string;
  elements?: readonly string[];
}) =>
  Boolean(
    value.materialIds?.length ||
    value.formula?.trim() ||
    value.elements?.length,
  );

export const MaterialsProjectQueryPayloadSchema = z
  .object(materialsProjectQueryShape)
  .strict()
  .refine(hasSelector, {
    message: 'At least one of materialIds, formula, or elements is required',
  });
export type MaterialsProjectQueryPayload = z.infer<
  typeof MaterialsProjectQueryPayloadSchema
>;

export const WireMaterialsProjectRequestSchema = z
  .object({
    ...materialsProjectQueryShape,
    adapterId: z.string().regex(/^[a-f0-9]{64}$/),
    sessionId: z.string().min(1).max(256),
    ticket: z.uuid(),
  })
  .strict()
  .refine(hasSelector, {
    message: 'At least one of materialIds, formula, or elements is required',
  });
export type GuestMaterialsProjectRequest = z.infer<
  typeof WireMaterialsProjectRequestSchema
>;

export interface MaterialsProjectProxyMetricEvent {
  readonly name: 'science.mp_proxy.request';
  readonly organizationId: string;
  readonly endpoint: MaterialsProjectEndpoint;
  readonly outcome:
    | 'ok'
    | 'key_not_configured'
    | 'rate_limited'
    | 'not_found'
    | 'timeout'
    | 'body_too_large'
    | 'upstream_error'
    | 'network_error'
    | 'denied'
    | 'tenant_limit_exceeded';
  readonly status: number;
  readonly responseBytes: number;
  readonly elapsedMs: number;
}

/**
 * Reads Materials Project API key strictly inside host worker memory.
 * Never written to Guest VM files, env, logs, receipts, or error bodies.
 */
export function resolveMaterialsProjectApiKey(
  override?: string,
): string | undefined {
  if (override !== undefined) {
    const trimmed = override.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const fromAllrice = process.env.ALLRICE_MP_API_KEY?.trim();
  if (fromAllrice) return fromAllrice;
  const fromFullName = process.env.ALLRICE_MATERIALS_PROJECT_API_KEY?.trim();
  if (fromFullName) return fromFullName;
  const fromStandard = process.env.MP_API_KEY?.trim();
  if (fromStandard) return fromStandard;
  return undefined;
}

export function buildMaterialsProjectUpstreamUrl(
  query: MaterialsProjectQueryPayload,
): URL {
  const parsed = MaterialsProjectQueryPayloadSchema.parse(query);
  const url = new URL(`/${parsed.endpoint}/`, MATERIALS_PROJECT_ORIGIN);
  if (parsed.materialIds?.length) {
    url.searchParams.set('material_ids', parsed.materialIds.join(','));
  }
  if (parsed.formula?.trim()) {
    url.searchParams.set('formula', parsed.formula.trim());
  }
  if (parsed.elements?.length) {
    url.searchParams.set('elements', parsed.elements.join(','));
  }
  if (parsed.fields?.length) {
    url.searchParams.set('_fields', parsed.fields.join(','));
  }
  url.searchParams.set('_limit', String(parsed.limit ?? 10));
  return url;
}

const ALLOWED_WIRE_MATERIALS_PROJECT_KEYS = new Set([
  'adapterId',
  'sessionId',
  'ticket',
  'endpoint',
  'materialIds',
  'formula',
  'elements',
  'fields',
  'limit',
]);

function normalizeRawMaterialsProjectRequest(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const source = raw as Record<string, unknown>;
  const normalized = Object.create(null) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(source)) {
    if (!ALLOWED_WIRE_MATERIALS_PROJECT_KEYS.has(key)) {
      throw new EgressError('DENIED');
    }
    const val = source[key];
    if (key === 'materialIds' || key === 'elements' || key === 'fields') {
      if (
        val === undefined ||
        val === null ||
        (Array.isArray(val) && val.length === 0)
      ) {
        continue;
      }
    } else if (key === 'formula') {
      if (
        val === undefined ||
        val === null ||
        (typeof val === 'string' && val.trim().length === 0)
      ) {
        continue;
      }
    } else if (key === 'limit') {
      if (val === undefined || val === null) {
        continue;
      }
    }
    normalized[key] = val;
  }
  return normalized;
}

export async function readGuestMaterialsProjectRequest(
  request: IncomingMessage,
  signal: AbortSignal,
): Promise<GuestMaterialsProjectRequest> {
  const length = request.headers['content-length'];
  if (
    request.headers['content-type'] !== 'application/json' ||
    request.headers['transfer-encoding'] ||
    typeof length !== 'string' ||
    !/^[1-9][0-9]{0,3}$/.test(length) ||
    Number(length) > MATERIALS_PROJECT_MAX_REQUEST_BYTES
  ) {
    throw new EgressError('DENIED');
  }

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
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return WireMaterialsProjectRequestSchema.parse(
        normalizeRawMaterialsProjectRequest(raw),
      );
    } catch {
      throw new EgressError('DENIED');
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function buildMaterialsProjectKeyMissingPayload() {
  return {
    ok: false as const,
    error: {
      code: 'MP_API_KEY_NOT_CONFIGURED' as const,
      message:
        'Materials Project API key is not configured on the host worker. Fall back to the pre-mounted read-only offline reference volumes (COD, OQMD, Alexandria).',
      retryable: false as const,
      fallback: {
        volumes: OFFLINE_MATERIALS_FALLBACK_VOLUMES,
        hint: 'Use pre-mounted read-only offline volumes under /opt/refdata/materials-cod, /opt/refdata/materials-oqmd, and /opt/refdata/materials-alexandria.',
      },
    },
  };
}

export interface MaterialsProjectAuthority {
  readonly context: RequestContext;
  readonly binding: PersonVmBinding;
  readonly employeeInstanceId: string;
  readonly signal: AbortSignal;
  assertCurrent(signal: AbortSignal): Promise<void>;
  closeProof(): Promise<void>;
  readonly renewWhileRunning?: boolean;
}

export interface CreateHostMaterialsProjectProxyOptions {
  readonly vm: PersonVmAdmissionBindingPort;
  readonly admission: PersonVmAdmissionBoundary;
  readonly requestsPerTenantPerMinute?: number;
  readonly apiKey?: string;
  readonly fetcher?: OwnedHttpsJsonFetcher;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly assertSciencePackEnabled?: (
    scope: {
      organizationId: string;
      workspaceId: string;
      ownerId: string;
      employeeInstanceId: string;
    },
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly onMetric?: (event: MaterialsProjectProxyMetricEvent) => void;
  readonly now?: () => number;
}

function isAuthorizationDenialError(error: unknown, depth = 0): boolean {
  if (depth > 4 || !error) return false;
  if (
    error instanceof EgressError &&
    (error.code === 'DENIED' || error.code === 'STALE_BINDING')
  )
    return true;
  if (error instanceof PersonVmError && error.code === 'AUTHORIZATION_DENIED')
    return true;
  if (
    error instanceof DataAccessError &&
    (error.code === 'authorization_denied' ||
      error.code === 'authentication_required' ||
      error.code === 'not_found')
  )
    return true;
  if (
    error instanceof Error &&
    error.message === 'PRINCIPAL_EMPLOYEE_SESSION_DENIED'
  )
    return true;
  if (error instanceof Error && 'cause' in error && error.cause !== undefined) {
    return isAuthorizationDenialError(error.cause, depth + 1);
  }
  return false;
}

function defaultEmitMpMetric(event: MaterialsProjectProxyMetricEvent): void {
  console.info('[science.mp_proxy.request]', event);
}

export function createHostMaterialsProjectProxy(
  options: CreateHostMaterialsProjectProxyOptions,
) {
  const requestsPerTenantPerMinute =
    options.requestsPerTenantPerMinute ??
    DEFAULT_REQUESTS_PER_TENANT_PER_MINUTE;
  if (
    !Number.isSafeInteger(requestsPerTenantPerMinute) ||
    requestsPerTenantPerMinute <= 0
  ) {
    throw new EgressError('POLICY_INVALID');
  }
  const timeoutMs = options.timeoutMs ?? MATERIALS_PROJECT_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? MATERIALS_PROJECT_MAX_RESPONSE_BYTES;
  const now = options.now ?? (() => performance.now());
  const emitMetric = options.onMetric ?? defaultEmitMpMetric;
  const assertSciencePackEnabled =
    options.assertSciencePackEnabled ??
    (async (scope, signal) => {
      signal.throwIfAborted();
      const state = await withQueuedDatabaseRead(signal, () =>
        readEmployeeMaterialsSciencePackState(scope, undefined, false, signal),
      );
      return state.enabled;
    });

  const tenantQuota = new Map<string, number>();
  let quotaWindow = -1;

  function spendTenantQuota(organizationId: string) {
    const currentWindow = Math.floor(now() / QUOTA_WINDOW_MS);
    if (currentWindow !== quotaWindow) {
      tenantQuota.clear();
      quotaWindow = currentWindow;
    }
    const used = tenantQuota.get(organizationId) ?? 0;
    if (used >= requestsPerTenantPerMinute) {
      throw new EgressError('LIMIT_EXCEEDED');
    }
    tenantQuota.set(organizationId, used + 1);
  }

  return async function dispatch(
    authority: MaterialsProjectAuthority,
    query: MaterialsProjectQueryPayload,
    response: ServerResponse,
    caller: AbortSignal,
  ) {
    const started = now();
    const parsedQuery = MaterialsProjectQueryPayloadSchema.parse(query);
    const {
      context,
      binding,
      employeeInstanceId,
      signal,
      assertCurrent,
      closeProof,
    } = authority;
    const active = AbortSignal.any([caller, signal]);

    const emitDeniedMetric = () => {
      emitMetric({
        name: 'science.mp_proxy.request',
        organizationId: context.organizationId,
        endpoint: parsedQuery.endpoint,
        outcome: 'denied',
        status: 403,
        responseBytes: 0,
        elapsedMs: Math.max(0, Math.round(now() - started)),
      });
    };

    if (!context.workspaceId) {
      emitDeniedMetric();
      throw new EgressError('DENIED');
    }
    const packScope = {
      organizationId: context.organizationId,
      workspaceId: context.workspaceId,
      ownerId: context.actor.id,
      employeeInstanceId,
    };

    const permit = await options.admission.admit(
      context,
      binding,
      {
        participant: 'gateway',
        operationId: randomUUID(),
      },
      active,
    );

    let entered = false;
    try {
      if (permit.disposition !== 'queued') throw new EgressError('UNAVAILABLE');
      const outcome = await options.admission.queued(
        permit,
        async (queued) => {
          try {
            return await options.admission.activate(
              permit,
              async (owned) => {
                entered = true;
                const current = AbortSignal.any([
                  active,
                  permit.signal,
                  queued,
                  owned,
                ]);
                let delivered = false;
                let metricEmitted = false;
                let renewalDenied = false;
                const emitDeniedOnce = () => {
                  if (metricEmitted) return;
                  metricEmitted = true;
                  emitDeniedMetric();
                };
                try {
                  const checkedAt = performance.now();
                  await assertCurrent(current);
                  await options.vm.assertAdmissionBinding(
                    context,
                    binding,
                    current,
                  );
                  if (!(await assertSciencePackEnabled(packScope, current))) {
                    emitDeniedOnce();
                    throw new EgressError('DENIED');
                  }
                  current.throwIfAborted();

                  const executeAndDeliver = async (
                    runSignal: AbortSignal,
                    assertLease = () => runSignal.throwIfAborted(),
                  ) => {
                    runSignal.throwIfAborted();
                    const apiKey = resolveMaterialsProjectApiKey(
                      options.apiKey,
                    );

                    if (!apiKey) {
                      const body = Buffer.from(
                        JSON.stringify(
                          buildMaterialsProjectKeyMissingPayload(),
                        ),
                      );
                      await assertCurrent(runSignal);
                      await options.vm.assertAdmissionBinding(
                        context,
                        binding,
                        runSignal,
                      );
                      if (
                        !(await assertSciencePackEnabled(packScope, runSignal))
                      ) {
                        emitDeniedOnce();
                        throw new EgressError('DENIED');
                      }
                      assertLease();
                      runSignal.throwIfAborted();
                      await sendEgressResponse(
                        response,
                        {
                          status: 503,
                          contentType: 'application/json',
                          body,
                        },
                        runSignal,
                      );
                      delivered = true;
                      metricEmitted = true;
                      emitMetric({
                        name: 'science.mp_proxy.request',
                        organizationId: context.organizationId,
                        endpoint: parsedQuery.endpoint,
                        outcome: 'key_not_configured',
                        status: 503,
                        responseBytes: body.byteLength,
                        elapsedMs: Math.max(0, Math.round(now() - started)),
                      });
                      return;
                    }

                    // Only debit tenant quota when an upstream call will actually run.
                    try {
                      spendTenantQuota(context.organizationId);
                    } catch (error) {
                      metricEmitted = true;
                      emitMetric({
                        name: 'science.mp_proxy.request',
                        organizationId: context.organizationId,
                        endpoint: parsedQuery.endpoint,
                        outcome: 'tenant_limit_exceeded',
                        status: 429,
                        responseBytes: 0,
                        elapsedMs: Math.max(0, Math.round(now() - started)),
                      });
                      throw error;
                    }

                    const upstreamUrl =
                      buildMaterialsProjectUpstreamUrl(parsedQuery);
                    const upstream = await fetchOwnedScienceJson(upstreamUrl, {
                      allowedOrigins: [MATERIALS_PROJECT_ORIGIN],
                      headers: {
                        'x-api-key': apiKey,
                        'user-agent': 'AllRice-Science-Proxy/1.0',
                      },
                      signal: runSignal,
                      timeoutMs,
                      maxBytes: maxResponseBytes,
                      fetcher: options.fetcher,
                    });

                    let status = 200;
                    let metricOutcome: MaterialsProjectProxyMetricEvent['outcome'] =
                      'ok';
                    let payload: unknown;

                    if (upstream.kind === 'ok') {
                      payload = {
                        ok: true,
                        source: 'materials-project',
                        endpoint: parsedQuery.endpoint,
                        data: upstream.data,
                      };
                    } else if (upstream.kind === 'not_found') {
                      status = 404;
                      metricOutcome = 'not_found';
                      payload = {
                        ok: false,
                        error: {
                          code: 'MP_RESOURCE_NOT_FOUND',
                          message:
                            'No matching Materials Project records were found.',
                          retryable: false,
                        },
                      };
                    } else if (upstream.kind === 'rate_limited') {
                      status = 429;
                      metricOutcome = 'rate_limited';
                      payload = {
                        ok: false,
                        error: {
                          code: 'MP_UPSTREAM_RATE_LIMITED',
                          message:
                            'Materials Project API rate limit reached. Retry later or use pre-mounted offline volumes.',
                          retryable: true,
                          ...(upstream.retryAfterMs !== undefined
                            ? { retryAfterMs: upstream.retryAfterMs }
                            : {}),
                          fallback: {
                            volumes: OFFLINE_MATERIALS_FALLBACK_VOLUMES,
                          },
                        },
                      };
                    } else if (upstream.kind === 'timeout') {
                      status = 504;
                      metricOutcome = 'timeout';
                      payload = {
                        ok: false,
                        error: {
                          code: 'MP_UPSTREAM_TIMEOUT',
                          message:
                            'Materials Project API timed out after 6s. Retry or use pre-mounted offline volumes.',
                          retryable: true,
                          fallback: {
                            volumes: OFFLINE_MATERIALS_FALLBACK_VOLUMES,
                          },
                        },
                      };
                    } else if (upstream.kind === 'body_too_large') {
                      status = 502;
                      metricOutcome = 'body_too_large';
                      payload = {
                        ok: false,
                        error: {
                          code: 'MP_RESPONSE_TOO_LARGE',
                          message:
                            'Materials Project response exceeded the 256 KiB bound. Narrow materialIds, fields, or limit.',
                          retryable: false,
                        },
                      };
                    } else {
                      status = 502;
                      metricOutcome =
                        upstream.kind === 'network_error'
                          ? 'network_error'
                          : 'upstream_error';
                      payload = {
                        ok: false,
                        error: {
                          code: 'MP_UPSTREAM_UNAVAILABLE',
                          message:
                            'Materials Project API is temporarily unavailable. Retry or use pre-mounted offline volumes.',
                          retryable: true,
                          fallback: {
                            volumes: OFFLINE_MATERIALS_FALLBACK_VOLUMES,
                          },
                        },
                      };
                    }

                    const body = Buffer.from(JSON.stringify(payload));
                    if (body.byteLength > maxResponseBytes) {
                      const limitBody = Buffer.from(
                        JSON.stringify({
                          ok: false,
                          error: {
                            code: 'MP_RESPONSE_TOO_LARGE',
                            message:
                              'Materials Project response exceeded the 256 KiB bound. Narrow materialIds, fields, or limit.',
                            retryable: false,
                          },
                        }),
                      );
                      status = 502;
                      metricOutcome = 'body_too_large';
                      await assertCurrent(runSignal);
                      await options.vm.assertAdmissionBinding(
                        context,
                        binding,
                        runSignal,
                      );
                      if (
                        !(await assertSciencePackEnabled(packScope, runSignal))
                      ) {
                        emitDeniedOnce();
                        throw new EgressError('DENIED');
                      }
                      assertLease();
                      runSignal.throwIfAborted();
                      await sendEgressResponse(
                        response,
                        {
                          status,
                          contentType: 'application/json',
                          body: limitBody,
                        },
                        runSignal,
                      );
                      delivered = true;
                      metricEmitted = true;
                      emitMetric({
                        name: 'science.mp_proxy.request',
                        organizationId: context.organizationId,
                        endpoint: parsedQuery.endpoint,
                        outcome: metricOutcome,
                        status,
                        responseBytes: limitBody.byteLength,
                        elapsedMs: Math.max(0, Math.round(now() - started)),
                      });
                      return;
                    }

                    // Final revocation & admission re-check immediately prior to delivery (S1).
                    await assertCurrent(runSignal);
                    await options.vm.assertAdmissionBinding(
                      context,
                      binding,
                      runSignal,
                    );
                    if (
                      !(await assertSciencePackEnabled(packScope, runSignal))
                    ) {
                      emitDeniedOnce();
                      throw new EgressError('DENIED');
                    }
                    assertLease();
                    runSignal.throwIfAborted();

                    await sendEgressResponse(
                      response,
                      {
                        status,
                        contentType: 'application/json',
                        body,
                      },
                      runSignal,
                    );
                    delivered = true;
                    metricEmitted = true;
                    emitMetric({
                      name: 'science.mp_proxy.request',
                      organizationId: context.organizationId,
                      endpoint: parsedQuery.endpoint,
                      outcome: metricOutcome,
                      status,
                      responseBytes: body.byteLength,
                      elapsedMs: Math.max(0, Math.round(now() - started)),
                    });
                  };

                  if (authority.renewWhileRunning) {
                    await searchWhileAuthorized(
                      executeAndDeliver,
                      current,
                      async (renewSignal) => {
                        try {
                          await assertCurrent(renewSignal);
                        } catch (error) {
                          if (isAuthorizationDenialError(error)) {
                            renewalDenied = true;
                          }
                          throw error;
                        }
                      },
                      checkedAt,
                    );
                  } else {
                    await executeAndDeliver(current);
                  }
                  return { ok: true as const };
                } catch (error) {
                  if (delivered) return { ok: true as const };
                  if (renewalDenied || isAuthorizationDenialError(error)) {
                    emitDeniedOnce();
                  }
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
      try {
        await closeProof();
      } finally {
        await options.admission.finish(permit);
      }
    }
  };
}

function extractQueryPayload(
  wanted: GuestMaterialsProjectRequest,
): MaterialsProjectQueryPayload {
  return {
    endpoint: wanted.endpoint,
    ...(wanted.materialIds ? { materialIds: wanted.materialIds } : {}),
    ...(wanted.formula ? { formula: wanted.formula } : {}),
    ...(wanted.elements ? { elements: wanted.elements } : {}),
    ...(wanted.fields ? { fields: wanted.fields } : {}),
    ...(wanted.limit !== undefined ? { limit: wanted.limit } : {}),
  };
}

function assertNoCapabilityInQuery(
  query: GuestMaterialsProjectRequest,
  assertNoCapability: (value: string) => void,
): void {
  assertNoCapability(query.endpoint);
  if (query.formula) assertNoCapability(query.formula);
  for (const id of query.materialIds ?? []) assertNoCapability(id);
  for (const el of query.elements ?? []) assertNoCapability(el);
  for (const field of query.fields ?? []) assertNoCapability(field);
}

export interface GuestScienceProxyProofRequest {
  readonly adapterId: string;
  readonly sessionId: string;
  readonly ticket: string;
  readonly endpoint: MaterialsProjectEndpoint;
}

type AccountScienceProxyGuest = Pick<
  NativeWebOwner,
  'modelAdapterId' | 'revoked'
> &
  Partial<Pick<NativeWebOwner, 'observeNativeScienceProxyCallFor'>>;

type AccountScienceProxyOwner = {
  currentModel(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<{
    key: DEntryAccountHostKey;
    guest: AccountScienceProxyGuest;
    sessions: DEntryEmployeeSessionNativePort;
  }>;
};

function makeIdempotentClose(fn: () => Promise<void>): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => {
    promise ??= fn();
    return promise;
  };
}

/**
 * Dedicated account-backed authority for Materials Project host proxy calls.
 * Completely decoupled from `web_search` and `DEEPSEEK_API_KEY`: verifies the
 * A3 writer, A1 employee session, A4 human task admission, and Guest single-use
 * `observe-science-proxy-call` proof directly.
 */
export function createProductionAccountMaterialsProjectAuthority(
  owner: AccountScienceProxyOwner,
) {
  const store = createDEntryAccountHostStore(undefined, undefined, {
    requireCutover: true,
  });
  const queue = createDEntryTaskQueue(undefined, store, {
    requireCutover: true,
  });
  const deny = () => new EgressError('DENIED');

  return async (
    binding: PersonVmBinding,
    wanted: GuestScienceProxyProofRequest,
    caller: AbortSignal,
  ) => {
    const { key, guest, sessions } = await owner.currentModel(binding, caller);
    if (
      !sameDEntryAccountVm(key, binding) ||
      guest.modelAdapterId !== wanted.adapterId ||
      !guest.observeNativeScienceProxyCallFor
    )
      throw deny();
    const lifetime = createLinkedAbortSignal([caller, guest.revoked]);
    const scope = lifetime.signal;
    let watch:
      | Awaited<
          ReturnType<NonNullable<typeof guest.observeNativeScienceProxyCallFor>>
        >
      | undefined;
    let observation: LinkedAbortSignal | undefined;
    const closeProof = makeIdempotentClose(async () => {
      try {
        await watch?.close();
      } finally {
        observation?.dispose();
        lifetime.dispose();
      }
    });
    try {
      scope.throwIfAborted();
      const address = {
        organizationId: key.organizationId,
        personId: key.personId,
        vmId: key.vmId,
        nativeSessionId: wanted.sessionId,
      };
      const entry = await readDEntryEmployeeSessionOrigin(address);
      scope.throwIfAborted();
      if (!entry || entry.binding.parentNativeSessionId !== null) throw deny();
      const session = entry.binding;
      const requestId = randomUUID();
      const selector: RequestContext = {
        requestId,
        sessionId: requestId,
        actor: { type: 'user', id: key.personId },
        organizationId: key.organizationId,
        workspaceId: session.workspaceId,
        memberships: [],
        authenticatedAt: new Date().toISOString(),
      };
      watch = await guest.observeNativeScienceProxyCallFor(
        selector,
        wanted,
        scope,
      );
      const { proof } = watch;
      const [claim] = proof.claims;
      const { cursor } = proof;
      if (
        proof.sessionId !== wanted.sessionId ||
        proof.rootSessionId !== wanted.sessionId ||
        proof.claims.length !== 1 ||
        !claim ||
        claim.parentSessionId !== undefined ||
        claim.sessionId !== proof.rootSessionId ||
        typeof cursor !== 'number' ||
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        proof.turn !== claim.turn
      )
        throw deny();
      const rootCursor = cursor;
      const { requestId: nativeRequestId, messageId } = claim;
      observation = createLinkedAbortSignal([scope, watch.signal]);
      const signal = observation.signal;
      signal.throwIfAborted();
      const task = await queue.readModelAdmission(
        key,
        session,
        'prompt',
        messageId,
        rootCursor,
      );
      if (!task?.loginSessionId || task.requestId !== nativeRequestId)
        throw deny();
      const { id: taskId, claimId } = task;
      const context = await readCurrentWorkspaceWriteContext(
        { ...selector, sessionId: task.loginSessionId },
        session.workspaceId,
      );
      const gate = createDEntryEmployeeSessionGate(sessions);
      const source = { kind: 'human' as const, context };
      async function assertCurrent(current: AbortSignal) {
        using checking = createLinkedAbortSignal([current, signal]);
        const active = checking.signal;
        active.throwIfAborted();
        const now = await owner.currentModel(binding, active);
        if (!sameDEntryAccountHost(now.key, key) || now.guest !== guest)
          throw deny();
        await gate.assertPreset(session, active);
        await withDEntryBusinessAuthority(
          {
            address: session,
            host: binding,
            source,
          },
          active,
          async (business, tx, verifying) => {
            await assertDEntryAccountHostWriter(tx, key, true);
            const leaf = await readDEntryEmployeeSessionOrigin(address, tx);
            const renewed = await queue.readModelAdmission(
              key,
              session,
              'prompt',
              messageId,
              rootCursor,
              tx,
            );
            if (
              !isDeepStrictEqual(leaf?.binding, session) ||
              renewed?.id !== taskId ||
              renewed.claimId !== claimId ||
              renewed.loginSessionId !== context.sessionId ||
              renewed.requestId !== nativeRequestId
            )
              throw deny();
            await assertDEntryBusinessRunOrigin(tx, business, taskId, source);
            verifying.throwIfAborted();
          },
        );
        active.throwIfAborted();
      }
      return {
        context,
        binding,
        employeeInstanceId: session.employeeInstanceId,
        signal,
        assertCurrent,
        closeProof,
        renewWhileRunning: true,
      };
    } catch (error) {
      await closeProof();
      throw error;
    }
  };
}

export interface MaterialsProjectTurnServiceDependencies {
  readonly bind: (
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
    assertCurrent: (signal: AbortSignal) => Promise<void>,
  ) => void;
  readonly vm: PersonVmAdmissionBindingPort;
  readonly admission: PersonVmAdmissionBoundary;
  readonly scopedApplies?: (binding: PersonVmBinding) => boolean;
  readonly authorizeAccountScienceProxy?: (
    binding: PersonVmBinding,
    wanted: GuestScienceProxyProofRequest,
    caller: AbortSignal,
  ) => Promise<{
    context: RequestContext;
    binding: PersonVmBinding;
    employeeInstanceId: string;
    signal: AbortSignal;
    assertCurrent(signal: AbortSignal): Promise<void>;
    closeProof(): Promise<void>;
    renewWhileRunning?: boolean;
  }>;
  readonly run: RunInTurn;
  readonly selected: ReadonlyMap<string, SelectedPrompt>;
  readonly live: AbortSignal;
  readonly resolveLiveSession: (
    scope: NativeModelSelection,
    sessionId: string,
    signal: AbortSignal,
    requireRunning: boolean,
  ) => Promise<{
    profile: { owner: NativeWebOwner; revoked: AbortSignal };
    resource: { rootNativeSessionId: string };
  }>;
  readonly findPromptContributors: (
    adapterId: string,
    root: string,
    binding: PersonVmBinding,
    prompts: readonly NativePromptOccurrence[],
    signal: AbortSignal,
  ) => Promise<{
    first: PromptOwner;
    contributors: PromptOwner[];
  } | null>;
  readonly proxyOptions?: Omit<
    CreateHostMaterialsProjectProxyOptions,
    'vm' | 'admission'
  >;
}

/**
 * Registers the host-controlled `science-mp-proxy` ManagedHostService
 * independently of `web_search`, following the exact VM capability, session
 * proof, and single-use egress authority binding contract.
 */
export function createTurnMaterialsProjectProxyServices(
  dependencies: MaterialsProjectTurnServiceDependencies,
): ManagedHostService[] {
  const {
    bind,
    vm,
    admission,
    scopedApplies,
    authorizeAccountScienceProxy,
    run,
    selected,
    live,
    resolveLiveSession,
    findPromptContributors,
    proxyOptions,
  } = dependencies;

  const dispatchQuery = createHostMaterialsProjectProxy({
    vm,
    admission,
    ...proxyOptions,
  });

  return [
    {
      id: materialsProjectProxyRoute,
      path: materialsProjectProxyPath,
      method: 'POST',
      timeoutMs: MATERIALS_PROJECT_SERVICE_TIMEOUT_MS,
      admissionOwner: 'service',
      async resolve(request, binding, signal, assertNoCapability) {
        if (!authorizeAccountScienceProxy && scopedApplies?.(binding)) {
          throw new EgressError('DENIED');
        }
        return run(signal, async (active) => {
          const wanted = await withLinkedAbortSignal(
            [active],
            (reading) => readGuestMaterialsProjectRequest(request, reading),
            { timeoutMs: 5_000 },
          );
          if (!assertNoCapability) throw new EgressError('DENIED');
          assertNoCapabilityInQuery(wanted, assertNoCapability);
          const queryPayload = extractQueryPayload(wanted);

          if (authorizeAccountScienceProxy) {
            const transfer = createLinkedAbortSignal([live, signal]);
            let authority:
              | Awaited<ReturnType<typeof authorizeAccountScienceProxy>>
              | undefined;
            const closeProof = makeIdempotentClose(async () => {
              try {
                await authority?.closeProof();
              } finally {
                transfer.dispose();
              }
            });
            try {
              const proofRequest: GuestScienceProxyProofRequest = {
                adapterId: wanted.adapterId,
                sessionId: wanted.sessionId,
                ticket: wanted.ticket,
                endpoint: wanted.endpoint,
              };
              authority = await authorizeAccountScienceProxy(
                binding,
                proofRequest,
                transfer.signal,
              );
              bind(authority.context, binding, signal, authority.assertCurrent);
              return {
                context: authority.context,
                close: closeProof,
                dispatch: (response, caller) =>
                  dispatchQuery(
                    {
                      ...authority!,
                      closeProof,
                    },
                    queryPayload,
                    response,
                    caller,
                  ),
              };
            } catch (error) {
              await closeProof();
              throw error;
            }
          }

          const checked = new Set<string>();
          for (const { scope: probe, observation } of selected.values()) {
            if (
              probe.adapterId !== wanted.adapterId ||
              probe.revoked.aborted ||
              !observation.inserted() ||
              !sameVmBinding(probe.binding, binding) ||
              checked.has(probe.authorityKey)
            ) {
              continue;
            }
            checked.add(probe.authorityKey);
            const fact = await resolveLiveSession(
              probe,
              wanted.sessionId,
              active,
              true,
            ).catch((error: unknown) => {
              if (
                probe.revoked.aborted ||
                (error instanceof DataAccessError &&
                  (error.code === 'not_found' ||
                    error.code === 'authorization_denied'))
              ) {
                return null;
              }
              throw error;
            });
            if (
              !fact ||
              fact.profile.owner.modelAdapterId !== wanted.adapterId ||
              fact.resource.rootNativeSessionId !== probe.root
            ) {
              continue;
            }
            const { owner } = fact.profile;
            const transfer = createLinkedAbortSignal([live, signal]);
            let watch:
              | Awaited<
                  ReturnType<typeof owner.observeNativeScienceProxyCallFor>
                >
              | undefined;
            let queryLifetime: LinkedAbortSignal | undefined;
            const closeProof = makeIdempotentClose(async () => {
              try {
                await watch?.close();
              } finally {
                queryLifetime?.dispose();
                transfer.dispose();
              }
            });
            try {
              watch = await owner.observeNativeScienceProxyCallFor(
                probe.context,
                {
                  adapterId: wanted.adapterId,
                  sessionId: wanted.sessionId,
                  ticket: wanted.ticket,
                  endpoint: wanted.endpoint,
                },
                transfer.signal,
              );
              const { claims, rootSessionId } = watch.proof;
              if (
                rootSessionId !== probe.root ||
                claims.some(
                  (claim) =>
                    claim.sessionId !== rootSessionId ||
                    claim.parentSessionId !== undefined,
                )
              ) {
                throw new EgressError('DENIED');
              }
              const proven = await findPromptContributors(
                wanted.adapterId,
                rootSessionId,
                binding,
                claims,
                active,
              );
              if (!proven) throw new EgressError('DENIED');
              const { first, contributors } = proven;
              const context = structuredClone(first.context);
              queryLifetime = createLinkedAbortSignal([
                live,
                watch.signal,
                fact.profile.revoked,
                ...contributors.map((member) => member.revoked),
              ]);
              const revoked = queryLifetime.signal;
              async function assertCurrent(caller: AbortSignal) {
                using checking = createLinkedAbortSignal([caller, revoked]);
                const current = checking.signal;
                current.throwIfAborted();
                await Promise.all(
                  contributors.map(async (member, index) => {
                    await member.assertClaimed(current, claims[index]!);
                    await member.assertCurrent(current);
                  }),
                );
                current.throwIfAborted();
              }
              bind(context, binding, signal, assertCurrent);
              return {
                context,
                close: closeProof,
                dispatch: (response, caller) =>
                  dispatchQuery(
                    {
                      context,
                      binding,
                      employeeInstanceId: probe.identity.employeeInstanceId,
                      signal: revoked,
                      assertCurrent,
                      closeProof,
                    },
                    queryPayload,
                    response,
                    caller,
                  ),
              };
            } catch (error) {
              await closeProof();
              throw error;
            }
          }
          throw new EgressError('DENIED');
        });
      },
    },
  ];
}
