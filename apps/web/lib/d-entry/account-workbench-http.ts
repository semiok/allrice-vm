import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { draftReplayCookie } from '../../app/chatflow/employee-navigation';
import {
  DEntryDelegationStatusRequestSchema,
  DEntryDelegationStatusSchema,
  DEntryDelegationStatusesSchema,
  DEntryDelegationTeamRequestSchema,
  DEntryDelegationTeamSchema,
  DEntrySelectionInputSchema,
  DEntryTaskSteerSchema,
  UuidSchema,
  accountAttachmentBinary,
  accountAttachmentMaxBytes,
  accountAttachmentQuerySchema,
  accountAttachmentRequestIdHeader,
  accountDraftModelCatalogEndpoint,
  accountDraftModelCatalogInput,
  accountDraftStartupSchema,
  accountEntryDraftScopeHeader,
  accountEntrySessionHeader,
  accountModelSelectionRevisionHeader,
  accountFirstEntryRequest,
  accountFirstEntryResult,
  accountPortalDeadlineHeader,
  accountPreparationRequest,
  accountPreparationResult,
  accountStartupSelectionSchema,
  accountStartupTarget,
  type AccountEntryDraftScope,
  type AccountStartupSelection,
  accountPreviewMaxBytes,
  accountSteerQueuedSchema,
  dEntrySavedThreadUnavailable,
  DSH_INSTALLED_DISTRIBUTION,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountDirectoryPublicationSources,
  accountPublicationHeader,
  accountPublicationKindHeader,
  bindDEntryAccountHttpPublication,
  hasDEntryAccountHttpPublication,
  type DEntryAccountPublication,
  type DEntryAccountHttpPublication,
  type DEntryAccountPublicationSource,
  DataAccessError,
  DEntryAccountPublicationSchema,
  EmployeeInstanceError,
  IdentityError,
  readContentPrincipal,
  readDEntryOrganizationRelease,
  requireDEntryAccountStartupIdentity,
  requireDEntryNativeIdentity,
  findExistingDEntryAccountThread,
  isDEntryFirstEmployee,
  prepareDEntryEntryAssignments,
} from '@allrice/database';
import { cookies } from 'next/headers';
import { z } from 'zod';
import {
  getRequestContext,
  requireRequestContext,
  sessionCookieName,
  sessionCookieOptions,
} from '../identity/session';
import {
  extractPgConcurrencyError,
  retryPgConcurrency,
} from '../execution/responses';
import { sameOriginBrowserWrite } from '../identity/request-origin';
import { portalAccountKind } from '../portal/config';
import {
  brandMediaPortalDeadline,
  browserAccountPublication,
} from './brand-media-portal';
import {
  accountWorkbenchAppearanceMarkup,
  readAccountWorkbenchAppearance,
} from './account-workbench-appearance';
import {
  accountWorkbenchEntryScript,
  accountWorkbenchLoading,
  accountWorkspaceStartMarkup,
} from './account-workbench-loading';
import { workspaceStartScope } from './account-workbench-timing';
import {
  accountBootstrapSchema,
  accountDirectorySchema,
  accountBundleSchema,
  accountRpcSchema,
  accountSelectReceiptSchema,
  accountSelectSchema,
  accountSelectionDeniedHeader,
  accountSocketQuerySchema,
  accountStatusSchema,
  type AccountDirectory,
} from './account-workbench-wire';
import {
  DEntryWorkerProblem,
  DEntryWorkerTransportUnavailable,
  accountRenewal,
  isAccountCatalog,
  readDEntryWorkerJson,
  requestAccountAttachment,
  requestAccountWorkbench,
} from './native-worker';
import { exactProfileQuery } from './profile';
import { DEntryDependencyUnavailable } from './release-policy';
import {
  findDEntryCreationWorkspace,
  findDEntryEmployee,
} from './entry-threads';
import {
  readReleasedProfileAssets,
  readStartupProfileAssetUrls,
} from './released-profile-assets';
import { publicProfileModules } from './public-profile-warmup';
import { dEntryErrorResponse } from './responses';

async function currentAccountRequest(request: Request) {
  const context = await requireRequestContext(request);
  const token = (await cookies()).get(sessionCookieName)?.value;
  if (!token || context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  return {
    context,
    token,
    signal: request.signal,
    publication: browserAccountPublication(request, context),
  };
}

type BrowserRequest = Awaited<ReturnType<typeof currentAccountRequest>>;

function bindBrowserScope(
  request: Request,
  input: Pick<BrowserRequest, 'context'>,
  scope: DEntryAccountHttpPublication,
) {
  const deadline = brandMediaPortalDeadline(
    request,
    input.context,
    scope.workspaceId,
  );
  const kind = portalAccountKind(request.headers.get('host'));
  const expires = Math.min(
    deadline ?? Infinity,
    scope.portalExpiresAt ?? Infinity,
  );
  bindDEntryAccountHttpPublication({
    ...scope,
    ...(kind && { accountKind: kind }),
    ...(Number.isFinite(expires) && { portalExpiresAt: expires }),
  });
}

function bindUnownedBrowserScope(
  request: Request,
  input: BrowserRequest,
  workspaceId: string,
  sources: DEntryAccountPublicationSource[] = [],
) {
  const { context } = input;
  if (context.actor.type !== 'user' || !context.sessionId)
    throw new DataAccessError('authentication_required');
  bindBrowserScope(request, input, {
    organizationId: context.organizationId,
    personId: context.actor.id,
    workspaceId,
    loginSessionId: context.sessionId,
    sources,
  });
}

export function bindBrowserReply(
  request: Request,
  upstream: Response,
  input: Pick<BrowserRequest, 'context'>,
  selection: {
    workspaceId?: string | null | undefined;
    accountId?: string | undefined;
    renewing?: true;
    selectionTarget?: DEntryAccountHttpPublication['selectionTarget'];
    navigation?:
      | Pick<
          NonNullable<DEntryAccountPublication['navigation']>,
          'connectionId' | 'sequence'
        >
      | undefined;
  },
  directory?: AccountDirectory,
  bodyProof?: DEntryAccountPublication,
) {
  const { context } = input;
  const encoded = upstream.headers.get(accountPublicationHeader);
  if (!encoded) return;
  const receipt =
    bodyProof ??
    DEntryAccountPublicationSchema.parse(
      JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')),
    );
  if (
    receipt.loginSessionId !== context.sessionId ||
    receipt.personId !== context.actor.id ||
    receipt.organizationId !== context.organizationId ||
    ((selection.workspaceId ?? context.workspaceId) &&
      receipt.workspaceId !== (selection.workspaceId ?? context.workspaceId)) ||
    (selection.renewing
      ? !selection.accountId ||
        receipt.renewedAccountId !== selection.accountId ||
        receipt.owner !== undefined ||
        receipt.navigation !== undefined ||
        receipt.brandMedia !== undefined ||
        receipt.sources.length > 0
      : receipt.renewedAccountId !== undefined ||
        (selection.accountId &&
          receipt.owner?.accountId !== selection.accountId)) ||
    (selection.navigation &&
      (receipt.navigation?.accountId !== selection.accountId ||
        receipt.navigation?.connectionId !==
          selection.navigation.connectionId ||
        receipt.navigation?.sequence !== selection.navigation.sequence))
  )
    throw new DataAccessError('authorization_denied');
  bindBrowserScope(request, input, {
    ...receipt,
    ...(selection.selectionTarget && {
      selectionTarget: selection.selectionTarget,
    }),
    sources: directory
      ? [...receipt.sources, ...accountDirectoryPublicationSources(directory)]
      : receipt.sources,
  });
  return receipt;
}

export function accountPublishedModelRevision(
  proof: DEntryAccountPublication | undefined,
  envelope: string,
) {
  if (!proof) return;
  const { payload } = z
    .object({
      payload: z.object({
        args: z.object({
          request: z.object({ sessionId: z.string() }),
        }),
      }),
    })
    .parse(JSON.parse(envelope));
  return (
    proof.sources.find(
      (source) =>
        source.nativeSessionId === payload.args.request.sessionId &&
        source.modelSelectionRevision != null,
    )?.modelSelectionRevision ?? undefined
  );
}

function assertDirectoryIdentity(
  { context }: Awaited<ReturnType<typeof currentAccountRequest>>,
  directory: AccountDirectory,
  workspaceId: string,
  vmId?: string,
) {
  if (
    directory.workspace.organizationId !== context.organizationId ||
    directory.workspace.viewerId !== context.actor.id ||
    directory.workspace.workspaceId !== workspaceId ||
    directory.workspace.sessions.some(
      ({ ownerId }) => ownerId !== context.actor.id,
    ) ||
    directory.roots.some(
      (root) =>
        root.organizationId !== context.organizationId ||
        root.personId !== context.actor.id ||
        root.workspaceId !== workspaceId ||
        (vmId && root.vmId !== vmId),
    )
  )
    throw new DataAccessError('authorization_denied');
}

export async function renewedDocument(
  request: Request,
  upstream: Response,
  input: Pick<BrowserRequest, 'context'>,
  selection: { accountId: string; workspaceId?: string | null | undefined },
) {
  const value = await readDEntryWorkerJson(
    upstream,
    z.strictObject({ state: z.literal('renew') }).parse,
  );
  if (
    !bindBrowserReply(request, upstream, input, {
      ...selection,
      renewing: true,
    })
  )
    throw new DataAccessError('authorization_denied');
  return reply(
    Response.json(value, {
      status: 409,
      headers: {
        'x-allrice-account-renew': '1',
      },
    }),
  );
}

class AccountAppearanceDocumentLost extends Error {}

const privateHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

const accountRpcEnvelopeOverheadBytes = 2 * 1024 * 1024;
const accountBodyPublicationSchema = z.strictObject({
  publication: DEntryAccountPublicationSchema,
  frame: z.json(),
});

const maxBufferedAccountRpcBytes =
  accountPreviewMaxBytes + accountRpcEnvelopeOverheadBytes;
const maxBufferedAccountAttachmentBytes =
  accountAttachmentMaxBytes + accountRpcEnvelopeOverheadBytes;

async function readBoundedAccountRpcPayload(
  upstream: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const headerLength = upstream.headers.get('content-length');
  const declared = headerLength === null ? NaN : Number(headerLength);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await upstream.body?.cancel().catch(() => {});
    throw new DEntryWorkerTransportUnavailable(
      Error('D_ENTRY_ACCOUNT_RPC_BODY_TOO_LARGE'),
    );
  }
  if (!upstream.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = upstream.body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => {});
      throw new DEntryWorkerTransportUnavailable(signal.reason);
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DEntryWorkerTransportUnavailable(
          Error('D_ENTRY_ACCOUNT_RPC_BODY_TOO_LARGE'),
        );
      }
      chunks.push(value);
    }
    if (signal.aborted)
      throw new DEntryWorkerTransportUnavailable(signal.reason);
  } catch (error) {
    if (error instanceof DEntryWorkerTransportUnavailable) throw error;
    throw new DEntryWorkerTransportUnavailable(error);
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const single = chunks.length === 1 ? chunks[0] : undefined;
  if (
    single &&
    single.buffer instanceof ArrayBuffer &&
    single.byteOffset === 0 &&
    single.byteLength === single.buffer.byteLength
  )
    return single as Uint8Array<ArrayBuffer>;
  const combined = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function reply(response: Response, options?: { noTransform?: true }) {
  for (const [key, value] of Object.entries(privateHeaders))
    response.headers.set(
      key,
      options?.noTransform && key === 'cache-control'
        ? `${value}, no-transform`
        : value,
    );
  return response;
}

export async function probeAccountWorkbench(request: Request) {
  try {
    const query = accountSocketQuerySchema.parse(
      exactProfileQuery(request.url),
    );
    const input = await currentAccountRequest(request);
    const { context } = input;
    if (
      context.organizationId !== query.organizationId ||
      (context.workspaceId && context.workspaceId !== query.workspaceId)
    )
      throw new DataAccessError('authorization_denied');
    const portalExpiresAt = brandMediaPortalDeadline(
      request,
      context,
      query.workspaceId,
    );
    const kind = portalAccountKind(request.headers.get('host'));
    bindUnownedBrowserScope(request, input, query.workspaceId);
    return reply(
      new Response(null, {
        status: 204,
        headers: {
          ...(portalExpiresAt !== undefined && {
            [accountPortalDeadlineHeader]: String(portalExpiresAt),
          }),
          ...(kind && { [accountPublicationKindHeader]: kind }),
        },
      }),
    );
  } catch (error) {
    return reply(dEntryErrorResponse(error));
  }
}

/** The admitted page gives the Worker a chance to claim startup before it
 * hands the short observation loop to the browser. */
export async function primeAccountEntry(
  context: RequestContext,
  fields:
    | { workspaceId: string; phase: 'prepare' }
    | z.infer<typeof accountPreparationRequest>,
) {
  const token = (await cookies()).get(sessionCookieName)?.value;
  if (!token || !context.sessionId || context.actor.type !== 'user') return;
  try {
    const response = await requestAccountWorkbench(
      { context, token, signal: AbortSignal.timeout(800) },
      'phase' in fields ? 'first-entry' : 'prepare',
      fields,
    );
    await response.body?.cancel();
  } catch {
    // The browser rechecks authorization and readiness on the same route.
  }
}

const entryPath = '/';
const entryAttemptCookie = 'allrice_entry_attempt';
const entryLookupRetry = { delaysMs: [60, 120] };

export function parseAccountEntryQuery(query: URLSearchParams) {
  if (query.size !== new Set(query.keys()).size) return null;
  const selectors = new URLSearchParams(query);
  const openError = selectors.get('openError');
  const proof = selectors.get('openProof');
  selectors.delete('openError');
  selectors.delete('openProof');
  if (
    (openError !== null &&
      !['denied', 'failed', 'missing'].includes(openError)) ||
    (proof !== null &&
      (openError !== 'missing' || !/^[0-9a-f]{64}$/.test(proof))) ||
    (openError === 'missing' && proof === null)
  )
    return null;
  if (selectors.has('prepare')) {
    if (selectors.get('prepare') !== '1') return null;
    selectors.delete('prepare');
    if (
      !accountStartupSelectionSchema.safeParse(Object.fromEntries(selectors))
        .success
    )
      return null;
  }
  if (selectors.has('mode')) {
    const draft = accountDraftStartupSchema.safeParse(
      Object.fromEntries(selectors),
    );
    if (!draft.success || openError === 'missing') return null;
    return {
      selectors,
      openError,
      proof,
      workspaceId: draft.data.workspaceId,
      selection: accountStartupTarget(draft.data),
    };
  }
  if (!selectors.size)
    return openError === 'missing' ? null : { selectors, openError, proof };
  if (selectors.size === 1 && selectors.has('workspaceId')) {
    if (openError === 'missing') return null;
    const workspace = UuidSchema.safeParse(selectors.get('workspaceId'));
    return workspace.success
      ? { selectors, openError, proof, workspaceId: workspace.data }
      : null;
  }
  const selected = DEntrySelectionInputSchema.safeParse(
    Object.fromEntries(selectors),
  );
  return selected.success && (openError !== 'missing' || selected.data.threadId)
    ? {
        selectors,
        openError,
        proof,
        workspaceId: selected.data.workspaceId,
        selection: selected.data,
      }
    : null;
}

export function stripLegacyWorkbenchSelectors(query: URLSearchParams) {
  const selection = new URLSearchParams(query);
  for (const alias of ['employee', 'session', 'organizationId']) {
    if (selection.getAll(alias).length > 1) return query;
    selection.delete(alias);
  }
  const parsed = parseAccountEntryQuery(selection)?.selection;
  return parsed && ('mode' in parsed || parsed.threadId) ? selection : query;
}

export function accountEntryFailureStatus(error: unknown) {
  if (error instanceof DataAccessError) {
    if (error.code === 'authentication_required') return 'sign-in';
    if (error.code === 'authorization_denied' || error.code === 'not_found')
      return 'denied';
  }
  if (error instanceof IdentityError) {
    if (error.code === 'authentication_failed') return 'sign-in';
    if (
      error.code === 'tenant_context_invalid' ||
      error.code === 'authorization_denied'
    )
      return 'denied';
  }
  if (
    error instanceof EmployeeInstanceError &&
    error.code === 'instance_archived'
  )
    return 'denied';
  const pg = extractPgConcurrencyError(error);
  if (pg)
    console.warn('4.0 entry read hit PostgreSQL concurrency error', {
      sqlState: pg.code,
      ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
      ...(pg.tableName ? { tableName: pg.tableName } : {}),
    });
  return 'failed';
}

function draftDenialHeaders(scope: AccountEntryDraftScope) {
  return {
    [accountEntryDraftScopeHeader]: JSON.stringify(scope),
    [accountSelectionDeniedHeader]:
      scope === 'account'
        ? scope
        : 'organizationId' in scope
          ? 'organization'
          : scope.threadId
            ? 'thread'
            : scope.employeeInstanceId
              ? 'employee'
              : 'workspace',
  };
}

async function accountWorkspaceDenial(context: RequestContext) {
  const release = await readDEntryOrganizationRelease({
    organizationId: context.organizationId,
    personId: context.actor.id,
  });
  if (!release.released)
    return context.memberships.some(
      (member) =>
        member.active && member.organizationId !== context.organizationId,
    )
      ? { organizationId: context.organizationId }
      : ('account' as const);
  if (context.workspaceId && !(await readContentPrincipal(context))?.writable)
    return { workspaceId: context.workspaceId };
}

/** Reauthorize the target independently of a rejected directory or URL marker. */
async function accountStartupDenial(
  context: RequestContext,
  { workspaceId, employeeInstanceId, threadId }: DEntrySelectionInput,
): Promise<AccountEntryDraftScope | undefined> {
  try {
    await requireDEntryNativeIdentity(context, {
      workspaceId,
      employeeInstanceId,
      ...(threadId && { threadId }),
    });
    return;
  } catch (error) {
    if (accountEntryFailureStatus(error) !== 'denied') throw error;
  }
  if (threadId) {
    try {
      await requireDEntryNativeIdentity(context, {
        workspaceId,
        employeeInstanceId,
      });
      return { workspaceId, employeeInstanceId, threadId };
    } catch (error) {
      if (accountEntryFailureStatus(error) !== 'denied') throw error;
    }
  }
  const denied = await accountWorkspaceDenial(context);
  if (denied) return denied;
  if (
    context.workspaceId === workspaceId ||
    (await readContentPrincipal({ ...context, workspaceId }))?.writable
  )
    return { workspaceId, employeeInstanceId };
}

function entryProof(token: string, value: string) {
  return createHmac('sha256', token)
    .update('d-entry:' + value)
    .digest('hex');
}

function matchesEntryProof(proof: string | null | undefined, expected: string) {
  return Boolean(
    proof &&
    proof.length === expected.length &&
    Buffer.byteLength(proof) === expected.length &&
    timingSafeEqual(Buffer.from(proof), Buffer.from(expected)),
  );
}

function missingThreadProof(token: string, selection: DEntrySelectionInput) {
  return entryProof(
    token,
    'missing:' +
      new URLSearchParams({
        workspaceId: selection.workspaceId,
        employeeInstanceId: selection.employeeInstanceId,
        threadId: selection.threadId ?? '',
      }),
  );
}

function markAccountEntryAttempt(response: Response, token: string) {
  // The marker can settle an error only for the cookie session that issued it.
  response.headers.append(
    'set-cookie',
    `${entryAttemptCookie}=${entryProof(token, 'attempt')}; Path=/; HttpOnly; SameSite=Lax${sessionCookieOptions.secure ? '; Secure' : ''}`,
  );
  return response;
}

type AccountEntryIdentity = { organizationId: string; sessionId: string };
export type AccountEntryView = AccountEntryIdentity & {
  replace?: true;
} & (
    | {
        kind: 'initial-setup';
        workspaceId: string;
        startupAssets: readonly string[];
      }
    | { kind: 'first-employee'; workspaceId: string; viewerId: string }
    | {
        kind: 'opening';
        selection: AccountStartupSelection;
        href: string;
        startupAssets: readonly string[];
      }
  );

async function renderAccountEntry(request: Request, input: BrowserRequest) {
  const parsed = parseAccountEntryQuery(new URL(request.url).searchParams);
  if (!parsed) return reply(new Response(null, { status: 400 }));
  const { context, token, signal } = input;
  const { organizationId, sessionId } = context;
  const {
    workspaceId,
    selection: requested,
    openError,
    proof,
    selectors,
  } = parsed;
  const identity = { organizationId, sessionId };
  async function entryDenial() {
    try {
      const selected =
        workspaceId && workspaceId !== context.workspaceId
          ? await getRequestContext(
              request,
              { organizationId, workspaceId },
              signal,
            )
          : context;
      if (!selected || selected.sessionId !== sessionId) return;
      return await (requested
        ? accountStartupDenial(selected, requested)
        : accountWorkspaceDenial(selected));
    } catch (error) {
      if (
        error instanceof IdentityError &&
        error.tenantDenial?.loginSessionId === sessionId
      )
        return error.tenantDenial?.scope;
      if (accountEntryFailureStatus(error) === 'failed') throw error;
    }
  }
  const entryFailure = async (
    status: ReturnType<typeof accountEntryFailureStatus>,
  ) => {
    const scope = status === 'denied' ? await entryDenial() : undefined;
    return reply(
      new Response(null, {
        status: status === 'sign-in' ? 401 : status === 'denied' ? 403 : 503,
        headers: {
          ...(status !== 'failed' && {
            [accountEntrySessionHeader]: sessionId,
          }),
          ...(scope && draftDenialHeaders(scope)),
        },
      }),
    );
  };
  const attempt = openError && (await cookies()).get(entryAttemptCookie)?.value;
  const reported =
    (openError === 'failed' || openError === 'denied') &&
    matchesEntryProof(attempt, entryProof(token, 'attempt'))
      ? openError
      : null;
  if (!selectors.size && reported) return entryFailure(reported);

  async function recoverDefault() {
    try {
      // Probe only the original cookie scope and leave setup to the clean URL.
      const found =
        (await findDEntryEmployee(context)) ??
        (await findDEntryCreationWorkspace(context));
      signal.throwIfAborted();
      if (!found) return entryFailure('denied');
      const scope = await entryDenial();
      return reply(
        new Response(null, {
          status: 409,
          headers: {
            'x-allrice-entry-recover': '1',
            ...(scope && {
              [accountEntrySessionHeader]: sessionId,
              ...draftDenialHeaders(scope),
            }),
          },
        }),
      );
    } catch (error) {
      return entryFailure(accountEntryFailureStatus(error));
    }
  }

  async function view(
    data: AccountEntryView,
    workspace: string,
    sources: DEntryAccountPublicationSource[] = [],
    denied?: AccountEntryDraftScope,
  ) {
    signal.throwIfAborted();
    // Protected entry props are published through the same final ServerResponse
    // gate as the workbench document. RSC never carries these values.
    bindUnownedBrowserScope(request, input, workspace, sources);
    return reply(
      Response.json(
        data,
        denied && {
          headers: {
            [accountEntrySessionHeader]: sessionId,
            ...draftDenialHeaders(denied),
          },
        },
      ),
    );
  }

  if (workspaceId && context.workspaceId && context.workspaceId !== workspaceId)
    return recoverDefault();

  let selection: DEntrySelectionInput | null = requested ?? null;
  try {
    if (!selection) {
      const scope =
        workspaceId && workspaceId !== context.workspaceId
          ? { ...context, workspaceId }
          : context;
      selection = await findDEntryEmployee(scope);
      if (!selection) {
        const creationWorkspace = await findDEntryCreationWorkspace(scope);
        if (!creationWorkspace)
          return scope === context ? entryFailure('denied') : recoverDefault();
        if (reported) return entryFailure(reported);
        signal.throwIfAborted();
        selection = await retryPgConcurrency(
          () => prepareDEntryEntryAssignments(scope),
          { delaysMs: [80, 160, 240], retryOnUniqueConflict: true },
        );
        if (
          !selection &&
          (await isDEntryFirstEmployee(scope, creationWorkspace))
        ) {
          const [startupAssets] = await Promise.all([
            readStartupProfileAssetUrls(undefined, 'account'),
            primeAccountEntry(
              { ...scope, workspaceId: creationWorkspace },
              { workspaceId: creationWorkspace, phase: 'prepare' },
            ),
          ]);
          return await view(
            {
              ...identity,
              kind: 'initial-setup',
              workspaceId: creationWorkspace,
              startupAssets,
            },
            creationWorkspace,
          );
        }
        // Setup may have completed while this request was resolving access.
        selection ??= await findDEntryEmployee(scope);
        if (!selection)
          return await view(
            {
              ...identity,
              kind: 'first-employee',
              workspaceId: creationWorkspace,
              viewerId: context.actor.id,
            },
            creationWorkspace,
          );
      }
    }

    const draft = {
      mode: 'draft' as const,
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
    };
    const employeeTarget = accountStartupTarget(draft);
    let startup: AccountStartupSelection = draft;
    let replace: true | undefined;
    if (requested?.threadId) {
      const exact = {
        ...employeeTarget,
        threadId: requested.threadId,
      };
      try {
        if (
          openError === 'missing' &&
          matchesEntryProof(proof, missingThreadProof(token, exact))
        )
          throw new DataAccessError('not_found');
        await retryPgConcurrency(
          () => requireDEntryAccountStartupIdentity(context, exact),
          entryLookupRetry,
        );
        startup = exact;
      } catch (error) {
        if (accountEntryFailureStatus(error) !== 'denied') throw error;
        // Recover within the same employee. With no usable saved thread,
        // authorize the employee independently before opening a draft.
        const threadId = await retryPgConcurrency(
          () =>
            findExistingDEntryAccountThread(context, employeeTarget, signal, {
              excludeThreadId: exact.threadId,
            }),
          entryLookupRetry,
        );
        if (threadId) startup = { ...employeeTarget, threadId };
        else
          await retryPgConcurrency(
            () => requireDEntryAccountStartupIdentity(context, draft),
            entryLookupRetry,
          );
        replace = true;
      }
    } else if (selectors.has('mode')) {
      await retryPgConcurrency(
        () => requireDEntryAccountStartupIdentity(context, draft),
        entryLookupRetry,
      );
    } else {
      const threadId = await retryPgConcurrency(
        () => findExistingDEntryAccountThread(context, employeeTarget, signal),
        entryLookupRetry,
      );
      if (threadId) startup = { ...employeeTarget, threadId };
    }
    if (reported && !replace) return entryFailure(reported);

    signal.throwIfAborted();
    const [startupAssets] = await Promise.all([
      readStartupProfileAssetUrls(undefined, 'account'),
      'mode' in startup
        ? primeAccountEntry(
            { ...context, workspaceId: startup.workspaceId },
            { selection: startup },
          )
        : undefined,
    ]);
    return await view(
      {
        ...identity,
        kind: 'opening',
        selection: startup,
        href: entryPath + '?' + new URLSearchParams(startup),
        startupAssets,
        ...(replace && { replace }),
      },
      startup.workspaceId,
      [accountStartupTarget(startup)],
      replace ? await entryDenial() : undefined,
    );
  } catch (error) {
    if (signal.aborted) return reply(new Response(null, { status: 499 }));
    const status = accountEntryFailureStatus(error);
    if (status === 'denied' && workspaceId) return recoverDefault();
    return entryFailure(status);
  }
}

/** Decode a replay marker on a selection that already passed Web authentication. */
export function accountDraftSelection<
  T extends z.infer<typeof accountSelectSchema>,
>(fields: T, cookie: string | null | undefined): T {
  const { workspaceId, employeeInstanceId, threadId } = fields.selection;
  if (!fields.navigation || fields.operationId || fields.draft || !threadId)
    return fields;
  const marker = draftReplayCookie(
    fields.accountId,
    workspaceId,
    employeeInstanceId,
    threadId,
  );
  if (
    !cookie
      ?.split(';')
      .some((value) => value.trim() === `${marker.name}=${marker.value}`)
  )
    return fields;
  // Use the normal creation admission with the original ID and the fresh
  // navigation ticket from exact selection. The marker grants no access.
  return {
    ...fields,
    selection: { workspaceId, employeeInstanceId },
    operationId: threadId,
    draft: true,
  };
}

export async function controlAccountWorkbench(
  request: Request,
  operation: string,
) {
  const started = performance.now();
  const expectedSession = request.headers.get('x-allrice-expected-session-id');
  let entryToken: string | undefined;
  function measure(timingId: string | undefined, checkpoint: string) {
    if (timingId)
      console.info('[d-entry.action-timing]', {
        timingId,
        stage: operation === 'select' ? 'web-select' : 'web-prompt',
        checkpoint,
        elapsedMs: Math.round(performance.now() - started),
      });
  }
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const input = await currentAccountRequest(request);
    if (expectedSession && expectedSession !== input.context.sessionId)
      throw new DataAccessError('authentication_required');
    switch (operation) {
      case 'entry':
        if (!hasDEntryAccountHttpPublication())
          return reply(new Response(null, { status: 503 }));
        return await renderAccountEntry(request, input);
      case 'renew': {
        if (
          request.headers.get('x-allrice-expected-session-id') !==
          input.context.sessionId
        )
          throw new DataAccessError('authentication_required');
        const { selection, vmId, manifestSha256 } = z
          .strictObject({
            selection: accountBootstrapSchema.shape.initial,
            vmId: UuidSchema,
            manifestSha256:
              accountBootstrapSchema.shape.profile.shape.manifestSha256,
          })
          .parse(await request.json());
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== selection.workspaceId
        )
          return reply(
            new Response(null, {
              status: 410,
              headers: draftDenialHeaders({
                workspaceId: selection.workspaceId,
              }),
            }),
          );
        let upstream: Response;
        try {
          upstream = await requestAccountWorkbench(input, 'bootstrap', {
            selection,
          });
        } catch (error) {
          if (
            error instanceof DEntryWorkerProblem &&
            [403, 404].includes(error.status)
          ) {
            const denied = await accountStartupDenial(input.context, selection);
            return reply(
              new Response(
                null,
                denied
                  ? { status: 410, headers: draftDenialHeaders(denied) }
                  : { status: 503 },
              ),
            );
          }
          throw error;
        }
        if (upstream.status === 202) {
          const preparation = await readDEntryWorkerJson(
            upstream,
            accountPreparationResult.parse,
          );
          if (
            !bindBrowserReply(request, upstream, input, {
              workspaceId: selection.workspaceId,
            })
          )
            return reply(new Response(null, { status: 503 }));
          return reply(Response.json(preparation, { status: 202 }));
        }
        const renewed = await readDEntryWorkerJson(
          upstream,
          accountBootstrapSchema.parse,
        );
        assertInitialScope(input, selection, renewed);
        if (
          renewed.vmId !== vmId ||
          renewed.profile.manifestSha256 !== manifestSha256
        )
          throw new DEntryDependencyUnavailable('native-route');
        if (
          !bindBrowserReply(
            request,
            upstream,
            input,
            {
              workspaceId: selection.workspaceId,
              accountId: renewed.accountId,
            },
            renewed.directory,
          )
        )
          return reply(new Response(null, { status: 503 }));
        return reply(Response.json(renewed));
      }
      case 'first-entry': {
        entryToken = input.token;
        const fields = accountFirstEntryRequest.parse(await request.json());
        if (
          request.headers.get('x-allrice-expected-session-id') !==
          input.context.sessionId
        )
          throw new DataAccessError('authentication_required');
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        const upstream = await requestAccountWorkbench(
          input,
          operation,
          fields,
        );
        const result = await readDEntryWorkerJson(
          upstream,
          accountFirstEntryResult.parse,
        );
        if (
          result.state === 'created' &&
          result.selection.workspaceId !== fields.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        if (upstream.headers.has(accountPublicationHeader))
          bindBrowserReply(request, upstream, input, fields);
        else
          bindUnownedBrowserScope(
            request,
            input,
            fields.workspaceId,
            result.state === 'created'
              ? [accountStartupTarget(result.selection)]
              : [],
          );
        return markAccountEntryAttempt(
          reply(Response.json(result)),
          input.token,
        );
      }
      case 'prepare': {
        entryToken = input.token;
        const fields = accountPreparationRequest.parse(await request.json());
        if (
          request.headers.get('x-allrice-expected-session-id') !==
          input.context.sessionId
        )
          throw new DataAccessError('authentication_required');
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.selection.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        let upstream: Response;
        try {
          upstream = await requestAccountWorkbench(input, operation, fields);
        } catch (error) {
          if (
            error instanceof DEntryWorkerProblem &&
            [403, 404].includes(error.status)
          ) {
            const denied = await accountStartupDenial(
              input.context,
              fields.selection,
            );
            return reply(
              new Response(
                null,
                denied
                  ? {
                      status: error.status,
                      headers: draftDenialHeaders(denied),
                    }
                  : { status: 503 },
              ),
            );
          }
          throw error;
        }
        const result = await readDEntryWorkerJson(
          upstream,
          accountPreparationResult.parse,
        );
        // The existing startup observer reconstructs the small JSON response.
        // Rebind its immutable source to the browser before releasing it.
        bindUnownedBrowserScope(request, input, fields.selection.workspaceId, [
          accountStartupTarget(fields.selection),
        ]);
        return markAccountEntryAttempt(
          reply(Response.json(result)),
          input.token,
        );
      }
      case 'attachment': {
        if (
          !request.body ||
          request.headers.get('content-type') !== accountAttachmentBinary
        )
          throw new DataAccessError('authorization_denied');
        const query = accountAttachmentQuerySchema
          .extend({ accountId: UuidSchema })
          .parse(exactProfileQuery(request.url));
        const upload = await requestAccountAttachment(
          input,
          query,
          request.body,
        );
        const requestId = upload.headers.get(accountAttachmentRequestIdHeader);
        bindBrowserReply(request, upload, input, query);
        return reply(
          new Response(upload.body, {
            status: upload.status,
            headers: {
              'content-type': 'application/json',
              ...(requestId && {
                [accountAttachmentRequestIdHeader]: requestId,
              }),
            },
          }),
        );
      }
      case 'retire': {
        const fields = accountStatusSchema
          .omit({ cursor: true })
          .parse(await request.json());
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        const applied = await requestAccountWorkbench(input, operation, fields);
        return reply(new Response(null, { status: applied.status }));
      }
      case 'delegation': {
        const fields = z
          .union([
            DEntryDelegationStatusRequestSchema,
            DEntryDelegationTeamRequestSchema,
          ])
          .parse(await request.json());
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        const upstream = await requestAccountWorkbench(
          input,
          operation,
          fields,
        );
        const receipt = upstream.headers.get(accountPublicationHeader);
        const wrapped =
          receipt === 'delegation'
            ? accountBodyPublicationSchema.parse(
                JSON.parse(
                  new TextDecoder().decode(
                    await readBoundedAccountRpcPayload(
                      upstream,
                      request.signal,
                      maxBufferedAccountRpcBytes,
                    ),
                  ),
                ),
              )
            : undefined;
        function readView(value: unknown) {
          if ('id' in fields) return DEntryDelegationStatusSchema.parse(value);
          if (fields.statusIds)
            return DEntryDelegationStatusesSchema.parse(value);
          const team = DEntryDelegationTeamSchema.parse(value);
          if (new URL(request.url).searchParams.get('metrics') === '1')
            return team;
          // Keep the original shape for installed clients with strict decoders.
          const omittedMetrics = {
            tokenUsage: undefined,
            durationMs: undefined,
          };
          return {
            ...team,
            lead: { ...team.lead, ...omittedMetrics },
            tasks: team.tasks.map((task) => ({ ...task, ...omittedMetrics })),
          };
        }
        const view = wrapped
          ? readView(wrapped.frame)
          : await readDEntryWorkerJson(upstream, readView);
        const proof = bindBrowserReply(
          request,
          upstream,
          input,
          fields,
          undefined,
          wrapped?.publication,
        );
        const statuses =
          'statuses' in view ? view.statuses : 'id' in view ? [view] : [];
        const artifactIds = new Set(
          statuses.flatMap(({ delegatedArtifacts }) =>
            (delegatedArtifacts ?? []).map(({ id }) => id),
          ),
        );
        if (wrapped || artifactIds.size) {
          const artifacts = proof?.sources.filter(
            ({ delegatedArtifactIds }) => delegatedArtifactIds,
          );
          const [recipient] = artifacts ?? [];
          const ids = new Set(recipient?.delegatedArtifactIds);
          const hasFileSources = proof?.sources.some(
            ({ returnFileProofIds }) => returnFileProofIds?.length,
          );
          if (
            !hasDEntryAccountHttpPublication() ||
            proof?.delegation !== 'status' ||
            !proof.owner ||
            (!artifactIds.size && !hasFileSources) ||
            (artifacts?.length ?? 0) !== Number(artifactIds.size > 0) ||
            ids.size !== artifactIds.size ||
            [...artifactIds].some((id) => !ids.has(id)) ||
            (recipient &&
              'threadId' in fields &&
              recipient.threadId !== fields.threadId)
          )
            throw new DataAccessError('authorization_denied');
        }
        return reply(Response.json(view));
      }
      case 'status': {
        const fields = accountStatusSchema.parse(await request.json());
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        const upstream = await requestAccountWorkbench(
          input,
          operation,
          fields,
        );
        if (accountRenewal(upstream))
          return await renewedDocument(request, upstream, input, fields);
        const directory = await readDEntryWorkerJson(
          upstream,
          accountDirectorySchema.parse,
        );
        assertDirectoryIdentity(input, directory, fields.workspaceId);
        bindBrowserReply(request, upstream, input, fields, directory);
        return reply(Response.json(directory));
      }
      case 'select': {
        const fields = accountSelectSchema
          .extend({ timingId: z.uuidv4().optional() })
          .parse(await request.json());
        if (
          input.context.workspaceId &&
          input.context.workspaceId !== fields.selection.workspaceId
        )
          throw new DataAccessError('authorization_denied');
        const portalExpiresAt = brandMediaPortalDeadline(
          request,
          input.context,
          fields.selection.workspaceId,
        );
        measure(fields.timingId, 'forward');
        let upstream: Response;
        try {
          upstream = await requestAccountWorkbench(input, operation, {
            ...accountDraftSelection(fields, request.headers.get('cookie')),
            portalExpiresAt,
          });
        } catch (error) {
          if (
            !(error instanceof DEntryWorkerProblem) ||
            ![403, 404].includes(error.status)
          )
            throw error;
          const denied = await accountStartupDenial(
            input.context,
            fields.selection,
          );
          if (!denied) return reply(new Response(null, { status: 503 }));
          const response = dEntryErrorResponse(error);
          for (const [name, value] of Object.entries(
            draftDenialHeaders(denied),
          ))
            response.headers.set(name, value);
          return reply(response);
        }
        if (accountRenewal(upstream))
          return await renewedDocument(request, upstream, input, {
            accountId: fields.accountId,
            workspaceId: fields.selection.workspaceId,
          });
        if (!fields.navigation) {
          await upstream.body?.cancel().catch(() => {});
          throw new DataAccessError('authorization_denied');
        }
        const receipt = await readDEntryWorkerJson(
          upstream,
          accountSelectReceiptSchema.parse,
        );
        assertDirectoryIdentity(
          input,
          receipt.directory,
          fields.selection.workspaceId,
        );
        if (
          fields.selection.threadId &&
          fields.selection.threadId !== receipt.threadId
        )
          throw new DataAccessError('authorization_denied');
        if (
          !bindBrowserReply(
            request,
            upstream,
            input,
            {
              accountId: fields.accountId,
              workspaceId: fields.selection.workspaceId,
              navigation: fields.navigation,
              selectionTarget: {
                employeeInstanceId: fields.selection.employeeInstanceId,
                threadId: receipt.threadId,
              },
            },
            receipt.directory,
          )
        )
          throw new DataAccessError('authorization_denied');
        measure(fields.timingId, 'verified-reply');
        return reply(Response.json(receipt));
      }
      case 'rpc':
      case 'bundle': {
        const body: unknown = await request.json();
        const fields =
          operation === 'rpc'
            ? accountRpcSchema
                .safeExtend({ timingId: z.uuidv4().optional() })
                .parse(body)
            : accountBundleSchema.parse(body);
        const timingId =
          'timingId' in fields && fields.endpoint === 'session/prompt'
            ? fields.timingId
            : undefined;
        measure(timingId, 'forward');
        const upstream = await requestAccountWorkbench(
          input,
          operation,
          fields,
        );
        if (operation === 'rpc' && accountRenewal(upstream))
          return await renewedDocument(request, upstream, input, fields);
        const maxBytes =
          operation === 'rpc' &&
          'endpoint' in fields &&
          fields.endpoint === 'session/attachment'
            ? maxBufferedAccountAttachmentBytes
            : maxBufferedAccountRpcBytes;
        let payload = await readBoundedAccountRpcPayload(
          upstream,
          request.signal,
          maxBytes,
        );
        const contentType =
          operation === 'rpc'
            ? (upstream.headers.get('content-type') ?? 'application/json')
            : 'application/javascript';
        let selectionRevision: number | undefined;
        const receiptKind = upstream.headers.get(accountPublicationHeader);
        if (receiptKind === 'catalog' || receiptKind === 'history') {
          if (
            !('endpoint' in fields) ||
            (receiptKind === 'catalog'
              ? !isAccountCatalog(fields.endpoint)
              : (fields.endpoint !== 'session/events' &&
                  fields.endpoint !== 'session/projections') ||
                !hasDEntryAccountHttpPublication())
          )
            throw new DataAccessError('authorization_denied');
          const { publication, frame } = accountBodyPublicationSchema.parse(
            JSON.parse(new TextDecoder().decode(payload)),
          );
          if (
            (receiptKind === 'history') !==
            Boolean(publication.modelDisclosure)
          )
            throw new DataAccessError('authorization_denied');
          bindBrowserReply(
            request,
            upstream,
            input,
            fields,
            undefined,
            publication,
          );
          payload = new TextEncoder().encode(JSON.stringify(frame));
        } else {
          const proof = bindBrowserReply(request, upstream, input, fields);
          if (
            upstream.ok &&
            'endpoint' in fields &&
            fields.endpoint === 'session/selectModel'
          )
            selectionRevision = accountPublishedModelRevision(
              proof,
              fields.envelope,
            );
          if (
            upstream.ok &&
            'endpoint' in fields &&
            fields.endpoint === accountDraftModelCatalogEndpoint
          ) {
            const { payload } = z
              .object({
                payload: z.object({ args: accountDraftModelCatalogInput }),
              })
              .parse(JSON.parse(fields.envelope));
            const { workspaceId, employeeInstanceId, employeeVersionId } =
              payload.args;
            if (
              proof?.workspaceId !== workspaceId ||
              !proof.sources.some(
                (source) =>
                  source.employeeInstanceId === employeeInstanceId &&
                  source.employeeVersionId === employeeVersionId &&
                  !source.threadId &&
                  !source.nativeSessionId,
              )
            )
              throw new DataAccessError('authorization_denied');
          }
        }
        measure(timingId, 'verified-reply');
        return reply(
          new Response([204, 304].includes(upstream.status) ? null : payload, {
            status: upstream.status,
            headers: {
              'content-type': contentType,
              ...(selectionRevision && {
                [accountModelSelectionRevisionHeader]:
                  String(selectionRevision),
              }),
            },
          }),
          // Prevent Next.js compression middleware from re-chunking the
          // buffered body into 16 KiB chunks (each triggering a separate
          // publishDEntryAccountOutput transaction in server.mjs).
          { noTransform: true },
        );
      }
      case 'steer-queued': {
        if (
          request.headers.get('x-allrice-expected-viewer-id') !==
            input.context.actor.id ||
          request.headers.get('x-allrice-expected-session-id') !==
            input.context.sessionId ||
          request.headers.get('x-allrice-expected-organization-id') !==
            input.context.organizationId ||
          request.headers.get('x-allrice-expected-workspace-id') !==
            (input.context.workspaceId ?? '')
        ) {
          return reply(
            Response.json(
              { error: { code: 'identity_changed' } },
              { status: 409 },
            ),
          );
        }
        const fields = accountSteerQueuedSchema.parse(await request.json());
        let upstream: Response;
        try {
          upstream = await requestAccountWorkbench(
            input,
            'steer-queued',
            fields,
          );
        } catch (error) {
          if (
            error instanceof DEntryWorkerTransportUnavailable ||
            error instanceof DEntryDependencyUnavailable
          ) {
            return reply(
              Response.json(
                { error: { code: 'steer_unconfirmed', retryable: true } },
                { status: 503, headers: { 'retry-after': '1' } },
              ),
            );
          }
          throw error;
        }
        if (upstream.status === 404) {
          const problem = await readDEntryWorkerJson(
            upstream,
            (value) => value,
          ).catch(() => null);
          const rawCode =
            problem &&
            typeof problem === 'object' &&
            'error' in problem &&
            problem.error &&
            typeof problem.error === 'object' &&
            'code' in problem.error
              ? (problem.error as { code?: unknown }).code
              : null;
          if (rawCode === 'not_found') {
            return reply(
              Response.json({ error: { code: 'not_found' } }, { status: 404 }),
            );
          }
          // Pre-handler Worker 404s (e.g. RESOURCE_NOT_FOUND from enter() auth
          // or retired account document denial) indicate withdrawn access, never
          // a missing queue row (S1, D3).
          return reply(
            Response.json(
              { error: { code: 'authorization_denied' } },
              { status: 403 },
            ),
          );
        }
        if (upstream.status === 410) {
          await upstream.body?.cancel().catch(() => {});
          return reply(
            Response.json(
              { error: { code: 'authorization_denied' } },
              { status: 410 },
            ),
          );
        }
        if (upstream.status === 403) {
          await upstream.body?.cancel().catch(() => {});
          return reply(
            Response.json(
              { error: { code: 'authorization_denied' } },
              { status: 403 },
            ),
          );
        }
        if (upstream.status === 503) {
          const problem = await readDEntryWorkerJson(
            upstream,
            (value) => value,
          ).catch(() => null);
          const rawCode =
            problem &&
            typeof problem === 'object' &&
            'error' in problem &&
            problem.error &&
            typeof problem.error === 'object' &&
            'code' in problem.error
              ? (problem.error as { code?: unknown }).code
              : null;
          const code =
            rawCode === 'steer_unconfirmed'
              ? 'steer_unconfirmed'
              : 'queue_busy';
          return reply(
            Response.json(
              { error: { code, retryable: true } },
              { status: 503, headers: { 'retry-after': '1' } },
            ),
          );
        }
        const result = await readDEntryWorkerJson(
          upstream,
          DEntryTaskSteerSchema.parse,
        );
        if (upstream.headers.has(accountPublicationHeader))
          bindBrowserReply(request, upstream, input, {
            accountId: fields.accountId,
          });
        return reply(Response.json(result));
      }
      default:
        return reply(new Response(null, { status: 404 }));
    }
  } catch (error) {
    if (
      ['entry', 'renew', 'prepare', 'first-entry', 'status', 'select'].includes(
        operation,
      ) &&
      error instanceof IdentityError &&
      error.tenantDenial
    ) {
      if (
        expectedSession &&
        expectedSession !== error.tenantDenial.loginSessionId
      )
        return reply(new Response(null, { status: 401 }));
      return reply(
        new Response(null, {
          status: operation === 'renew' ? 410 : 403,
          headers: {
            ...draftDenialHeaders(error.tenantDenial.scope),
            ...(operation === 'entry' && {
              [accountEntrySessionHeader]: error.tenantDenial.loginSessionId,
            }),
          },
        }),
      );
    }
    if (
      error instanceof DEntryWorkerProblem &&
      ((operation === 'status' && error.status === 403) || error.status === 410)
    )
      return reply(
        new Response(null, {
          status: error.status,
          ...(error.draftScope && {
            headers:
              error.draftScope === 'workspace'
                ? { [accountSelectionDeniedHeader]: error.draftScope }
                : draftDenialHeaders(error.draftScope),
          }),
        }),
      );
    const response = reply(dEntryErrorResponse(error));
    if (entryToken) markAccountEntryAttempt(response, entryToken);
    if (operation === 'attachment' && error instanceof DEntryWorkerProblem)
      response.headers.set(
        accountAttachmentRequestIdHeader,
        error.problem.error.requestId,
      );
    return response;
  }
}

function assertInitialScope(
  input: Awaited<ReturnType<typeof currentAccountRequest>>,
  requested: AccountStartupSelection,
  bootstrap: z.infer<typeof accountBootstrapSchema>,
) {
  const { context } = input;
  const { initial, directory } = bootstrap;
  if (
    (context.workspaceId && context.workspaceId !== requested.workspaceId) ||
    initial.workspaceId !== requested.workspaceId ||
    initial.employeeInstanceId !== requested.employeeInstanceId ||
    accountStartupTarget(initial).threadId !==
      accountStartupTarget(requested).threadId ||
    ('threadId' in initial
      ? !directory.roots.some(
          (root) =>
            root.threadId === initial.threadId &&
            root.employeeInstanceId === initial.employeeInstanceId,
        )
      : !directory.workspace.employees.some(
          (employee) => employee.instanceId === initial.employeeInstanceId,
        ))
  )
    throw new DataAccessError('authorization_denied');
  assertDirectoryIdentity(
    input,
    directory,
    requested.workspaceId,
    bootstrap.vmId,
  );
}

export async function renderAccountWorkbenchDocument(request: Request) {
  let stage: 'prepare' | 'bootstrap' | 'sealed-assets' | undefined;
  let entryToken: string | undefined;
  let requested: DEntrySelectionInput | undefined;
  const ssrStartedAt = performance.now();
  try {
    const destination = request.headers.get('sec-fetch-dest');
    if (destination && destination !== 'document')
      throw new DataAccessError('authorization_denied');
    const authStartedAt = performance.now();
    const input = await currentAccountRequest(request);
    entryToken = input.token;
    request.signal.throwIfAborted();
    const authMs = Math.max(0, Math.round(performance.now() - authStartedAt));
    if (new URL(request.url).search === '')
      return reply(
        new Response(null, {
          status: 307,
          headers: { location: entryPath },
        }),
      );
    const query = exactProfileQuery(request.url);
    const parsed = accountStartupSelectionSchema.safeParse(query);
    const requestedTarget: DEntrySelectionInput = parsed.success
      ? accountStartupTarget(parsed.data)
      : DEntrySelectionInputSchema.omit({ threadId: true }).parse(query);
    requested = requestedTarget;
    if (
      input.context.workspaceId &&
      input.context.workspaceId !== requestedTarget.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const waiting = () => {
      const query = new URLSearchParams(
        requestedTarget as Record<string, string>,
      );
      if (requestedTarget.threadId) query.set('prepare', '1');
      else if (parsed.success && 'mode' in parsed.data) {
        query.set('mode', 'draft');
        query.set('prepare', '1');
      }
      return reply(
        new Response(null, {
          status: 307,
          headers: {
            location: entryPath + '?' + query,
          },
        }),
      );
    };
    if (!parsed.success) return waiting();
    const selection = parsed.data;

    const checking = AbortSignal.timeout(1100);
    const preparationSignal = AbortSignal.any([input.signal, checking]);
    const prepareStartedAt = performance.now();
    stage = 'prepare';
    try {
      const prepared = await readDEntryWorkerJson(
        await requestAccountWorkbench(
          { ...input, signal: preparationSignal },
          'prepare',
          { selection },
        ),
        accountPreparationResult.parse,
      );
      if (prepared.state !== 'ready') return waiting();
    } catch (error) {
      input.signal.throwIfAborted();
      if (!checking.aborted && !accountDocumentCanWait(error)) throw error;
      // Bootstrap performs its own short preparation check. A slow or lost
      // preliminary reply must not bounce a ready Host back to the page.
    }
    const prepareMs = Math.max(
      0,
      Math.round(performance.now() - prepareStartedAt),
    );
    // A ready Host can still need to enroll the first employee and bind the
    // native root. The Worker adapter bounds this separately from cold wake.
    const bootstrapStartedAt = performance.now();
    stage = 'bootstrap';
    const readyBudget = AbortSignal.timeout(25_000);
    const signal = AbortSignal.any([input.signal, readyBudget]);
    async function openDocument() {
      const upstream = await requestAccountWorkbench(
        { ...input, signal },
        'bootstrap',
        { selection },
      );
      if (upstream.status === 202) {
        await readDEntryWorkerJson(upstream, accountPreparationResult.parse);
        return;
      }
      return {
        value: await readDEntryWorkerJson(
          upstream,
          accountBootstrapSchema.parse,
        ),
        upstream,
      };
    }
    // Each attempt rechecks authority and uses the existing business thread.
    // Bound retries through the brief gap before a ready Host can open it.
    let opened: Awaited<ReturnType<typeof openDocument>>;
    for (let retryDelay = 1_000; ; retryDelay = 3_000) {
      let observationFailure: unknown;
      try {
        opened = await openDocument();
        signal.throwIfAborted();
        if (opened) break;
      } catch (error) {
        input.signal.throwIfAborted();
        if (readyBudget.aborted || !accountDocumentCanWait(error)) throw error;
        observationFailure = error;
      }
      await delay(retryDelay, undefined, { signal }).catch(() => {
        input.signal.throwIfAborted();
        if (observationFailure) throw observationFailure;
        readyBudget.throwIfAborted();
      });
      readyBudget.throwIfAborted();
    }
    const bootstrapMs = Math.max(
      0,
      Math.round(performance.now() - bootstrapStartedAt),
    );
    const { value: bootstrap, upstream } = opened;
    assertInitialScope(input, selection, bootstrap);
    stage = 'sealed-assets';
    let assetsMs = 0;
    let appearanceMs = 0;
    const assetsStartedAt = performance.now();
    const appearanceStartedAt = performance.now();
    const appearanceProbe = AbortSignal.timeout(1_000);
    const appearanceSignal = AbortSignal.any([input.signal, appearanceProbe]);
    const resolved = await Promise.all([
      readReleasedProfileAssets(
        bootstrap.profile.manifestSha256,
        undefined,
        'account',
      ).finally(() => {
        assetsMs = Math.max(0, Math.round(performance.now() - assetsStartedAt));
      }),
      readAccountWorkbenchAppearance(bootstrap.accountId, async (rpc) => {
        const upstream = await requestAccountWorkbench(
          { ...input, signal: appearanceSignal },
          'rpc',
          { ...rpc, workspaceId: selection.workspaceId },
          { allowAuthorityRejection: true },
        );
        if (!upstream.ok) {
          void upstream.body?.cancel().catch(() => {});
          if (accountRenewal(upstream))
            throw new AccountAppearanceDocumentLost();
          if (upstream.status === 401)
            throw new DataAccessError('authentication_required');
          if ([403, 404, 410].includes(upstream.status))
            throw new DataAccessError('authorization_denied');
          return;
        }
        return readDEntryWorkerJson(upstream, (reply) => reply);
      })
        .catch((error: unknown) => {
          input.signal.throwIfAborted();
          if (
            accountDocumentCanWait(error) ||
            error instanceof DEntryDependencyUnavailable
          )
            return undefined;
          throw error;
        })
        .finally(() => {
          appearanceMs = Math.max(
            0,
            Math.round(performance.now() - appearanceStartedAt),
          );
        }),
    ]).catch((error: unknown) => {
      if (error instanceof AccountAppearanceDocumentLost) return undefined;
      throw error;
    });
    request.signal.throwIfAborted();
    if (!resolved) return waiting();
    const [assets, appearance] = resolved;
    const required = [
      ...DSH_INSTALLED_DISTRIBUTION.webFrontend.styles.map(
        (path) => 'native/' + path,
      ),
      'managed/employee-account-entry.css',
      'managed/employee-account-entry.js',
    ];
    if (!assets || required.some((path) => !assets.paths.has(path)))
      throw new DEntryDependencyUnavailable('native-route');
    const state = JSON.stringify({
      bootstrap,
      loginSessionId: input.context.sessionId,
      assets: { root: assets.root, bundles: assets.bundles },
    }).replaceAll('<', '\\u003c');
    const styles = required
      .slice(0, -1)
      .map((path) => `<link rel="stylesheet" href="${assets.root}${path}">`)
      .join('');
    const modules = publicProfileModules(assets.startup)
      .map((url) => `<link rel="modulepreload" href="${url}">`)
      .join('');
    request.signal.throwIfAborted();
    const theme = accountWorkbenchAppearanceMarkup(
      appearance,
      input.context.actor.id,
    );
    const entry = accountWorkbenchEntryScript(assets.root + required.at(-1));
    bindBrowserReply(
      request,
      upstream,
      input,
      {
        workspaceId: selection.workspaceId,
        accountId: bootstrap.accountId,
      },
      bootstrap.directory,
    );
    const starting =
      'mode' in selection
        ? accountWorkspaceStartMarkup(
            workspaceStartScope(input.context.sessionId, selection),
          )
        : '';
    const html = `<!doctype html><html lang="zh-CN"${theme.root}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${theme.head}<title>员工工作区</title>${modules}${styles}${theme.canvas}${accountWorkbenchLoading.styles}</head><body${theme.body}>${theme.beforeApp}${starting}<div id="app" style="height:100%"></div>${accountWorkbenchLoading.overlayFor('mode' in selection)}<script type="application/json" id="allrice-account-bootstrap">${state}</script>${entry}</body></html>`;
    const totalSsrMs = Math.max(
      0,
      Math.round(performance.now() - ssrStartedAt),
    );
    const serverTiming = [
      `auth;dur=${authMs}`,
      `prepare;dur=${prepareMs}`,
      `bootstrap;dur=${bootstrapMs}`,
      `assets;dur=${assetsMs}`,
      `appearance;dur=${appearanceMs}`,
      `ssr;dur=${totalSsrMs}`,
    ].join(', ');
    return markAccountEntryAttempt(
      reply(
        new Response(html, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy':
              "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
            'server-timing': serverTiming,
          },
        }),
      ),
      input.token,
    );
  } catch (error) {
    if (request.signal.aborted)
      return reply(new Response(null, { status: 499 }));
    const response = dEntryErrorResponse(error);
    if (stage && response.status >= 500) {
      console.warn('[d-entry] account document unavailable', {
        stage,
        status: response.status,
        transportTimeout:
          stage !== 'sealed-assets' && accountDocumentTransportTimeout(error),
      });
    }
    const query = new URL(request.url).searchParams;
    // The draft mode is internal to the account document. Entry and login
    // continue to accept the original public deep-link selectors.
    if (
      query.size === new Set(query.keys()).size &&
      accountDraftStartupSchema.safeParse(Object.fromEntries(query)).success
    )
      query.delete('mode');
    if (response.status === 401) {
      const next = entryPath + '?' + query.toString();
      return reply(
        new Response(null, {
          status: 307,
          headers: { location: '/login?' + new URLSearchParams({ next }) },
        }),
      );
    }
    // Only an authenticated Worker response can confirm loss of a native root.
    // Bind this evidence to the current login and its exact selection.
    if (
      entryToken &&
      requested?.threadId &&
      error instanceof DEntryWorkerProblem &&
      error.problem.error.code === dEntrySavedThreadUnavailable
    ) {
      query.append('openError', 'missing');
      query.append('openProof', missingThreadProof(entryToken, requested));
    } else {
      // Appending preserves invalid duplicate keys instead of repairing them.
      query.append(
        'openError',
        [403, 404].includes(response.status) ? 'denied' : 'failed',
      );
    }
    const redirect = reply(
      new Response(null, {
        status: 307,
        headers: { location: entryPath + '?' + query },
      }),
    );
    return entryToken
      ? markAccountEntryAttempt(redirect, entryToken)
      : redirect;
  }
}

function accountDocumentCanWait(error: unknown) {
  return (
    (error instanceof DEntryWorkerProblem && error.status === 503) ||
    error instanceof DEntryWorkerTransportUnavailable ||
    accountDocumentTransportTimeout(error)
  );
}

function accountDocumentTransportTimeout(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof DEntryDependencyUnavailable &&
      error.cause instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.cause.name))
  );
}
