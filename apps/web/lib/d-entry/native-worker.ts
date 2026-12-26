import { addAbortListener } from 'node:events';
import {
  ApiErrorSchema,
  accountAttachmentBinary,
  accountDraftModelCatalogEndpoint,
  accountPortalDeadlineHeader,
  type AccountAttachmentQuery,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountPublicationHeader,
  IdentityError,
  readAccountDisabledLogin,
  accountPublicationKindHeader,
  type DEntryAccountPublication,
} from '@allrice/database';
import { DEntryDependencyUnavailable } from './release-policy';
import { accountDisabledLoginId } from '../api-problem';

const prewarmHttpTimeoutMs = 15_000;
// Worker preparation endpoints long-poll up to 8s before returning 'preparing'.
// Allow 12s for Next.js observation (8s long-poll + 4s re-auth/RTT headroom),
// staying strictly inside prewarmHttpTimeoutMs (15s) and browser prepare (13s).
const accountPreparationObserveTimeoutMs = 12_000;
const accountBootstrapHttpTimeoutMs = 15_000;
const accountCreateHttpTimeoutMs = 15_000;
const accountPromptHttpTimeoutMs = 15_000;

type WorkerRequest = {
  token: string;
  context: RequestContext;
  selection: DEntrySelectionInput;
  signal: AbortSignal;
};

type AccountWorkerRequest = Pick<
  WorkerRequest,
  'token' | 'context' | 'signal'
> & {
  publication?: Pick<
    DEntryAccountPublication,
    'accountKind' | 'portalExpiresAt'
  >;
};

export function isAccountCatalog(endpoint: unknown) {
  return (
    endpoint === 'session/list' ||
    endpoint === 'schedule/catalog' ||
    endpoint === 'models/catalog' ||
    endpoint === accountDraftModelCatalogEndpoint
  );
}

function accountPublicationHeaders(
  input: AccountWorkerRequest,
  catalog = false,
) {
  const publication = input.publication;
  if (!publication) return {};
  return {
    // Catalog proofs can include more rows than fit in HTTP response headers.
    // Existing direct Worker clients continue to receive the v1 header.
    [accountPublicationHeader]: catalog ? 'catalog' : '1',
    ...(input.context.workspaceId && {
      'x-allrice-workspace-id': input.context.workspaceId,
    }),
    ...(publication.accountKind && {
      [accountPublicationKindHeader]: publication.accountKind,
    }),
    ...(publication.portalExpiresAt !== undefined && {
      [accountPortalDeadlineHeader]: String(publication.portalExpiresAt),
    }),
  };
}

export class DEntryWorkerProblem extends Error {
  constructor(
    readonly status: number,
    readonly problem: ReturnType<typeof ApiErrorSchema.parse>,
  ) {
    super('The selected entry is not available');
  }
}

export class DEntryWorkerTransportUnavailable extends DEntryDependencyUnavailable {
  constructor(cause: unknown) {
    super('native-route', { cause });
  }
}

/** Original login Bearer only to the fixed existing Worker deployment address.
 * Never forwards a browser URL, Cookie, supplied identity or redirect. */
export async function requestDEntryWorker(
  input: WorkerRequest,
  path:
    | 'native-owner'
    | 'native-resource'
    | 'native-rpc'
    | 'native-rpc?carrier=page'
    | 'native-root'
    | 'session-change'
    | 'native-prewarm',
  fields: Record<string, unknown> = {},
) {
  input.signal.throwIfAborted();
  const prewarm = path === 'native-prewarm';
  const response = await requestWorker(
    input.signal,
    new URL(`/internal/d-entry/${path}`, workerBase()),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.token}`,
      },
      body: JSON.stringify({
        ...fields,
        organizationId: input.context.organizationId,
        selection: input.selection,
      }),
    },
    {
      short: prewarm,
      allowExpired: prewarm,
      loginSessionId: input.context.sessionId,
    },
  );
  return response;
}

export function requestScienceCitationRecheck(
  input: AccountWorkerRequest,
  fields: Record<string, unknown>,
) {
  return requestWorker(
    input.signal,
    new URL('/internal/d-entry/science-citations/recheck', workerBase()),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.token}`,
      },
      body: JSON.stringify({
        ...fields,
        organizationId: input.context.organizationId,
      }),
    },
    { timeoutMs: 32_000, loginSessionId: input.context.sessionId },
  );
}

export function requestDEntryPrewarmStatus(
  input: WorkerRequest,
  operationId: string,
  method: 'GET' | 'DELETE' = 'GET',
) {
  const target = new URL(
    '/internal/d-entry/native-prewarm/status',
    workerBase(),
  );
  target.search = new URLSearchParams({
    ...input.selection,
    organizationId: input.context.organizationId,
    operationId,
  }).toString();
  return requestWorker(
    input.signal,
    target,
    { method, headers: { authorization: `Bearer ${input.token}` } },
    {
      short: true,
      allowExpired: true,
      loginSessionId: input.context.sessionId,
    },
  );
}

function workerBase() {
  let base: URL;
  try {
    base = new URL(
      process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
        `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
    );
  } catch (error) {
    throw new DEntryDependencyUnavailable('native-route', { cause: error });
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new DEntryDependencyUnavailable('native-route');
  return base;
}

/** Account controls share the configured Worker and the original login
 * credential. The Worker checks the account admission on every request. */
export function requestAccountWorkbench(
  input: AccountWorkerRequest,
  operation:
    | 'bootstrap'
    | 'first-entry'
    | 'prepare'
    | 'select'
    | 'rpc'
    | 'bundle'
    | 'status'
    | 'delegation'
    | 'brand-media-ai'
    | 'brand-media-bootstrap'
    | 'retire'
    | 'session-change'
    | 'steer-queued',
  fields: Record<string, unknown>,
  options?: { allowAuthorityRejection: true },
) {
  const preparation =
    operation === 'prepare' ||
    (operation === 'first-entry' && fields.phase === 'prepare');
  if (!preparation) input.signal.throwIfAborted();
  const target = new URL(
    '/internal/d-entry/account/' + operation,
    workerBase(),
  );
  const init = {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + input.token,
      'content-type': 'application/json',
      ...accountPublicationHeaders(
        input,
        operation === 'rpc' && isAccountCatalog(fields.endpoint),
      ),
    },
    body: JSON.stringify({
      ...fields,
      organizationId: input.context.organizationId,
      ...(operation === 'rpc' &&
        input.context.workspaceId && {
          workspaceId: input.context.workspaceId,
        }),
    }),
  };
  const onUnauthorized = async () => {
    const loginSessionId = input.context.sessionId;
    if (!loginSessionId || input.context.actor.type !== 'user') return;
    const frozen = await readAccountDisabledLogin({
      loginSessionId,
      personId: input.context.actor.id,
    }).catch(() => undefined);
    if (frozen) throw new IdentityError('account_disabled', frozen);
  };
  if (preparation) {
    // Once the Web entry has sent the admitted request, a tab disconnect or a
    // short status deadline (such as SSR primeAccountEntry's 800 ms abort) ends
    // only the Next.js observer, not the upstream request bound to
    // AbortSignal.timeout(prewarmHttpTimeoutMs). This is intentional so the
    // Worker can verify authority and take ownership of the physical startup;
    // the bounded trade-off is at most one extra 8 s in-memory long-poll wait
    // on the Worker per page load when an attempt is already preparing.
    const upstream = requestWorker(
      AbortSignal.timeout(prewarmHttpTimeoutMs),
      target,
      init,
      { onUnauthorized, loginSessionId: input.context.sessionId },
    );
    const observing = AbortSignal.any([
      input.signal,
      AbortSignal.timeout(accountPreparationObserveTimeoutMs),
    ]);
    return new Promise<Response>((resolve, reject) => {
      const listener = addAbortListener(observing, () => {
        reject(
          new DEntryDependencyUnavailable('native-route', {
            cause: observing.reason,
          }),
        );
      });
      void upstream
        .then(async (response) => {
          if (observing.aborted) {
            await response.body?.cancel().catch(() => {});
            return;
          }
          // This short endpoint returns a small, complete JSON acknowledgement.
          // Keep the observer deadline until the response body has arrived.
          const body = await readWorkerBody(response);
          if (!observing.aborted)
            resolve(
              new Response(body, {
                status: response.status,
                headers: { 'content-type': 'application/json' },
              }),
            );
        })
        .catch(reject)
        .finally(() => listener[Symbol.dispose]());
    });
  }
  return requestWorker(input.signal, target, init, {
    onUnauthorized,
    loginSessionId: input.context.sessionId,
    timeoutMs:
      operation === 'bootstrap'
        ? accountBootstrapHttpTimeoutMs
        : operation === 'first-entry'
          ? accountCreateHttpTimeoutMs
          : operation === 'rpc' && fields.endpoint === 'session/prompt'
            ? accountPromptHttpTimeoutMs
            : undefined,
    allowExpired: operation === 'rpc',
    allowAuthorityRejection: options?.allowAuthorityRejection === true,
    allowSteerErrors: operation === 'steer-queued',
    allowAccountRenewal:
      operation === 'rpc' ||
      operation === 'status' ||
      operation === 'select' ||
      operation === 'brand-media-bootstrap',
  });
}

export function requestAccountAttachment(
  input: AccountWorkerRequest,
  fields: AccountAttachmentQuery & { accountId: string },
  body: ReadableStream<Uint8Array>,
) {
  const url = new URL('/internal/d-entry/account/attachment', workerBase());
  url.search = new URLSearchParams({
    organizationId: input.context.organizationId,
    accountId: fields.accountId,
    sessionId: fields.sessionId,
    ...(fields.name !== undefined && { name: fields.name }),
    ...(fields.mediaType !== undefined && { mediaType: fields.mediaType }),
  }).toString();
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + input.token,
      'content-type': accountAttachmentBinary,
      ...accountPublicationHeaders(input),
    },
    body,
    duplex: 'half',
  };
  return requestWorker(input.signal, url, init, {
    loginSessionId: input.context.sessionId,
  });
}

export function requestDEntryProfile(
  input: {
    token: string;
    context: RequestContext;
    selection: DEntrySelectionInput;
    signal: AbortSignal;
  },
  type: 'bootstrap' | 'assets' | 'events' | 'switch',
  selectors: Record<string, string>,
  request?: 'document' | 'inline-document' | 'static',
) {
  input.signal.throwIfAborted();
  const target = new URL(`/internal/d-entry/profile/${type}`, workerBase());
  target.search = new URLSearchParams({
    ...selectors,
    ...input.selection,
    organizationId: input.context.organizationId,
  }).toString();
  return requestWorker(
    input.signal,
    target,
    {
      method: type === 'switch' ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${input.token}`,
        ...(request && { 'x-allrice-profile-request': request }),
      },
    },
    { loginSessionId: input.context.sessionId },
  );
}

export function accountRenewal(response: Response) {
  return (
    response.status === 409 &&
    response.headers.get('x-allrice-account-renew') === '1'
  );
}

async function requestWorker(
  signal: AbortSignal,
  url: URL,
  init: RequestInit,
  options: {
    short?: boolean;
    timeoutMs?: number | undefined;
    allowExpired?: boolean;
    allowAccountRenewal?: boolean;
    allowAuthorityRejection?: boolean;
    allowSteerErrors?: boolean;
    loginSessionId?: string | null | undefined;
    onUnauthorized?: () => Promise<void>;
  } = {},
) {
  const timeoutMs =
    options.timeoutMs ?? (options.short ? prewarmHttpTimeoutMs : undefined);
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    cache: 'no-store',
    signal: timeoutMs
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : signal,
  }).catch((error) => {
    signal.throwIfAborted();
    throw new DEntryWorkerTransportUnavailable(error);
  });
  const frozen = accountDisabledLoginId(response);
  if (frozen && frozen === options.loginSessionId) {
    await response.body?.cancel().catch(() => undefined);
    throw new IdentityError('account_disabled', frozen);
  }
  if (response.status === 401 && options.onUnauthorized) {
    try {
      await options.onUnauthorized();
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
  }
  if (
    !response.ok &&
    !(options.allowExpired && response.status === 410) &&
    !(
      options.allowAuthorityRejection &&
      [401, 403, 404].includes(response.status)
    ) &&
    !(
      options.allowSteerErrors && [403, 404, 410, 503].includes(response.status)
    ) &&
    !(options.allowAccountRenewal && accountRenewal(response))
  ) {
    const problem = await readDEntryWorkerJson(response, (value) => value);
    const parsed = ApiErrorSchema.safeParse(problem);
    if (parsed.success) {
      throw new DEntryWorkerProblem(response.status, parsed.data);
    }
    throw new DEntryDependencyUnavailable('native-route');
  }
  return response;
}

function readWorkerBody(response: Response) {
  return response.text().catch((error) => {
    throw new DEntryWorkerTransportUnavailable(error);
  });
}

export async function readDEntryWorkerJson<T>(
  response: Response,
  parse: (value: unknown) => T,
): Promise<T> {
  const body = await readWorkerBody(response);
  try {
    return parse(JSON.parse(body));
  } catch (error) {
    throw new DEntryDependencyUnavailable('native-route', { cause: error });
  }
}
