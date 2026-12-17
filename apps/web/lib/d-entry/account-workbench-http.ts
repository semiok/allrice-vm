import { Buffer } from 'node:buffer';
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
  accountModelSelectionRevisionHeader,
  accountFirstEntryRequest,
  accountFirstEntryResult,
  accountPortalDeadlineHeader,
  accountPreparationRequest,
  accountPreparationResult,
  accountPreviewMaxBytes,
  accountSteerQueuedSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountDirectoryPublicationSources,
  accountPublicationHeader,
  accountPublicationKindHeader,
  bindDEntryAccountHttpPublication,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
  DataAccessError,
  DEntryAccountPublicationSchema,
  EmployeeInstanceError,
  IdentityError,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { requireRequestContext, sessionCookieName } from '../identity/session';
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
} from './account-workbench-loading';
import {
  accountBootstrapSchema,
  accountDirectorySchema,
  accountBundleSchema,
  accountRpcSchema,
  accountSelectReceiptSchema,
  accountSelectSchema,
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
import { readReleasedProfileAssets } from './released-profile-assets';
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
  scope: DEntryAccountPublication,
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
    navigation?:
      | Pick<
          NonNullable<DEntryAccountPublication['navigation']>,
          'connectionId' | 'sequence'
        >
      | undefined;
  },
  directory?: AccountDirectory,
  catalogProof?: DEntryAccountPublication,
) {
  const { context } = input;
  const encoded = upstream.headers.get(accountPublicationHeader);
  if (!encoded) return;
  const receipt =
    catalogProof ??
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

/** Decode a replay marker on a selection that already passed Web authentication. */
export function accountDraftSelection<
  T extends z.infer<typeof accountSelectSchema>,
>(fields: T, cookie: string | null | undefined): T {
  const { workspaceId, employeeInstanceId, threadId } = fields.selection;
  if (!fields.navigation || fields.operationId || !threadId) return fields;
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
  };
}

export async function controlAccountWorkbench(
  request: Request,
  operation: string,
) {
  const started = performance.now();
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
    switch (operation) {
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
          return reply(new Response(null, { status: 410 }));
        let upstream: Response;
        try {
          upstream = await requestAccountWorkbench(input, 'bootstrap', {
            selection,
          });
        } catch (error) {
          if (error instanceof DEntryWorkerProblem && error.status === 404) {
            // Bootstrap conceals scoped 404s. Only confirmed loss of this
            // selection retires the displayed document.
            try {
              await requireDEntryNativeIdentity(input.context, selection);
            } catch (authority) {
              if (
                (authority instanceof DataAccessError &&
                  (authority.code === 'authorization_denied' ||
                    authority.code === 'not_found')) ||
                (authority instanceof EmployeeInstanceError &&
                  authority.code === 'instance_archived')
              )
                return reply(new Response(null, { status: 410 }));
              throw authority;
            }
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
            result.state === 'created' ? [result.selection] : [],
          );
        return reply(Response.json(result));
      }
      case 'prepare': {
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
        const upstream = await requestAccountWorkbench(
          input,
          operation,
          fields,
        );
        const result = await readDEntryWorkerJson(
          upstream,
          accountPreparationResult.parse,
        );
        // The existing startup observer reconstructs the small JSON response.
        // Rebind its immutable source to the browser before releasing it.
        bindUnownedBrowserScope(request, input, fields.selection.workspaceId, [
          fields.selection,
        ]);
        return reply(Response.json(result));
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
        const view = await readDEntryWorkerJson(upstream, (value) => {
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
        });
        bindBrowserReply(request, upstream, input, fields);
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
        const upstream = await requestAccountWorkbench(input, operation, {
          ...accountDraftSelection(fields, request.headers.get('cookie')),
          portalExpiresAt,
        });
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
        if (upstream.headers.get(accountPublicationHeader) === 'catalog') {
          if (!('endpoint' in fields) || !isAccountCatalog(fields.endpoint))
            throw new DataAccessError('authorization_denied');
          const { publication, frame } = z
            .strictObject({
              publication: DEntryAccountPublicationSchema,
              frame: z.json(),
            })
            .parse(JSON.parse(new TextDecoder().decode(payload)));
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
      operation === 'renew' &&
      error instanceof IdentityError &&
      (error.code === 'authorization_denied' ||
        (error.code === 'tenant_context_invalid' &&
          UuidSchema.safeParse(request.headers.get('x-allrice-organization-id'))
            .success &&
          UuidSchema.safeParse(request.headers.get('x-allrice-workspace-id'))
            .success))
    )
      return reply(new Response(null, { status: 410 }));
    if (
      operation === 'status' &&
      error instanceof DEntryWorkerProblem &&
      error.status === 403
    )
      return reply(new Response(null, { status: 403 }));
    const response = reply(dEntryErrorResponse(error));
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
  requested: z.infer<typeof DEntrySelectionInputSchema>,
  bootstrap: z.infer<typeof accountBootstrapSchema>,
) {
  const { context } = input;
  const { initial, directory } = bootstrap;
  if (
    (context.workspaceId && context.workspaceId !== requested.workspaceId) ||
    initial.workspaceId !== requested.workspaceId ||
    initial.employeeInstanceId !== requested.employeeInstanceId ||
    (requested.threadId && initial.threadId !== requested.threadId)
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
  const ssrStartedAt = performance.now();
  try {
    const destination = request.headers.get('sec-fetch-dest');
    if (destination && destination !== 'document')
      throw new DataAccessError('authorization_denied');
    const authStartedAt = performance.now();
    const input = await currentAccountRequest(request);
    const authMs = Math.max(0, Math.round(performance.now() - authStartedAt));
    if (new URL(request.url).search === '')
      return reply(
        new Response(null, {
          status: 307,
          headers: { location: '/chatflow/4.0' },
        }),
      );
    const selection = DEntrySelectionInputSchema.parse(
      exactProfileQuery(request.url),
    );
    if (
      input.context.workspaceId &&
      input.context.workspaceId !== selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const waiting = () =>
      reply(
        new Response(null, {
          status: 307,
          headers: {
            location: '/chatflow/4.0?' + new URLSearchParams(selection),
          },
        }),
      );
    if (!selection.threadId) return waiting();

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
      if (
        !input.signal.aborted &&
        (checking.aborted || accountDocumentCanWait(error))
      )
        return waiting();
      throw error;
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
      try {
        opened = await openDocument();
        signal.throwIfAborted();
        break;
      } catch (error) {
        input.signal.throwIfAborted();
        if (readyBudget.aborted || !accountDocumentCanWait(error)) throw error;
        try {
          await delay(retryDelay, undefined, { signal });
        } catch {
          input.signal.throwIfAborted();
          throw error;
        }
      }
    }
    if (!opened) return waiting();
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
      'native/assets/index-BxpfOGf3.css',
      'native/assets/vendor-DV2921Zo.css',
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
    const html = `<!doctype html><html lang="zh-CN"${theme.root}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${theme.head}<title>员工工作区</title>${modules}${styles}${theme.canvas}${accountWorkbenchLoading.styles}</head><body${theme.body}>${theme.beforeApp}<div id="app" style="height:100%"></div>${accountWorkbenchLoading.overlay}<script type="application/json" id="allrice-account-bootstrap">${state}</script>${entry}</body></html>`;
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
    return reply(
      new Response(html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy':
            "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
          'server-timing': serverTiming,
        },
      }),
    );
  } catch (error) {
    const response = dEntryErrorResponse(error);
    if (stage && response.status >= 500 && !request.signal.aborted) {
      console.warn('[d-entry] account document unavailable', {
        stage,
        status: response.status,
        transportTimeout:
          stage !== 'sealed-assets' && accountDocumentTransportTimeout(error),
      });
    }
    const query = new URL(request.url).searchParams;
    if (response.status === 401) {
      const next = '/chatflow/4.0?' + query.toString();
      return reply(
        new Response(null, {
          status: 307,
          headers: { location: '/login?' + new URLSearchParams({ next }) },
        }),
      );
    }
    query.set(
      'openError',
      [403, 404].includes(response.status) ? 'denied' : 'failed',
    );
    return reply(
      new Response(null, {
        status: 307,
        headers: { location: '/chatflow/4.0?' + query.toString() },
      }),
    );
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
