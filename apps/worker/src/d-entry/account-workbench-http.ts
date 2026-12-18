import { closeUpgradeTransports } from '../worker-shutdown.js';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { on } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  BrandMediaAiRunSchema,
  BrandMediaAiTicketSchema,
  BrandMediaWorkspaceBootstrapInputSchema,
  BrandMediaWorkspaceBootstrapResultSchema,
  DEntryDelegationStatusRequestSchema,
  DEntryDelegationStatusSchema,
  DEntryDelegationStatusesSchema,
  DEntryDelegationTeamRequestSchema,
  DEntryDelegationTeamSchema,
  DEntrySelectionInputSchema,
  DEntrySessionChangeResultSchema,
  DEntryTaskSteerSchema,
  accountAttachmentBinary,
  accountAttachmentMaxBytes,
  accountAttachmentQuerySchema,
  accountAttachmentRequestIdHeader,
  accountBootstrapSchema,
  accountBrowserPresenceCheckMs,
  accountBrowserPresencePing,
  accountBundleSchema,
  accountDirectorySchema,
  accountFirstEntryRequest,
  accountPreparationRequest,
  accountPreparationResult,
  accountStartupSelectionSchema,
  accountStartupTarget,
  type AccountStartupSelection,
  accountFirstEntryResult,
  accountFramePrefix,
  accountPortalDeadlineHeader,
  accountPromptMaxEnvelopeBytes,
  accountRpcSchema,
  accountSelectReceiptSchema,
  accountSelectSchema,
  accountSessionChangeSchema,
  accountSocketQuerySchema,
  accountStatusSchema,
  accountSteerQueuedSchema,
  type DEntryAccountBootstrap,
  type DEntryAccountDirectory,
  type DEntryAccountHostKey,
  type DEntryModelDisclosure,
  type RequestContext,
  type BrandMediaAiTicket,
  type BrandMediaWorkspaceBootstrapInput,
  type BrandMediaWorkspaceBootstrapResult,
  UuidSchema,
} from '@allrice/contracts';
import {
  accountDirectoryPublicationSources,
  accountInjectedRelayHeader,
  accountNavigationClaimPrefix,
  accountNavigationReceiptPrefix,
  accountNavigationReleasePrefix,
  accountPublicationClaimMaxMs,
  accountPublicationClaimPrefix,
  accountPublicationHeader,
  accountPublicationKindHeader,
  accountPublicationPeerHeader,
  accountPublicationStatusHeader,
  dEntryDelegationTeamDigest,
  dEntryAccountPublicationDigest,
  DEntryAccountPublicationSchema,
  authenticateSession,
  BrandContentError,
  ArtifactReviewError,
  EmployeeInstanceError,
  BrandMediaError,
  EmployeeModuleError,
  assertDEntryCutoverOpen,
  DataAccessError,
  databaseErrorCode,
  IdentityError,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  DEntryAccountHostLeaseBusy,
  DEntryAccountBrowserRevoked,
  DEntryAccountModelPolicyBusy,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountPublicationStale,
  DEntryAccountPublicationUnavailable,
  explainDEntryAccountBrowserDenial,
  observeAccountRead,
  publishDEntryAccountOutput,
  publishDEntryAccountSocketOutput,
  publishDEntryBrandMediaLoginReceipt,
  readDEntrySessionPublicationSource,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
  type DEntryAccountPublicationTiming,
  waitForDEntryAccountRead,
  ReferenceRuntimeError,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmError,
} from '@allrice/person-vm';
import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import { TYPERT_REMOTE as SESSION_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  clientRequestSchema,
  serverResponseSchema,
} from '@deepseek-ai/dsh-client-connection';
import { D_ENTRY_PAGE_UPLINK_BYTES } from '@allrice/d-entry-principal/types';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  dEntryBearer,
  dEntryHttpProblem,
  FollowPublicationUnavailable,
  sendDEntryHttpProblem,
} from './http.js';
import { accountResponseGuard } from '../native-web/account-response-guard.js';
import { isAccountPreviewEndpoint } from '../native-web/account-workspace-preview.js';
import type {
  AccountDelegationStatuses,
  AccountDelegationStatusRead,
} from '../native-web/account-host/delegation.js';
import { AccountWorkbenchCarrierLoginDenied } from '../native-web/account-authority-cache.js';
import { AccountSteerUnconfirmedError } from '../native-web/account-host/tasks.js';
import { accountWorkbenchClientDisconnected } from '../native-web/startup-diagnostic.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import { AccountAuthorityReadDeadline } from '../person-vm/model-authorization/authority-read.js';
import {
  awaitAccountAuthorityRead,
  openAccountStreamAuthority,
} from './account-stream-authority.js';
import {
  DEntryNativeHostReplaced,
  DEntryNativeUnavailable,
} from './native-owner.js';
import {
  accountRpcFailures,
  joinsAccountPresentationWrite,
} from '../native-web/account-presentation-rpc.js';
import {
  AccountAttachmentFailure,
  attachmentErrorType,
  logAccountAttachment,
  type AccountAttachmentBody,
} from '../native-web/attachment-diagnostics.js';

const prefix = '/internal/d-entry/account/';
type PublicationOwner = Readonly<{ host: DEntryAccountHostKey; jobId: string }>;
type CapturedPublication = {
  owner?: PublicationOwner;
  selection?: DEntryAccountPublicationSource;
  sources: DEntryAccountPublicationSource[];
  mutable?: true;
  modelDisclosure?: DEntryModelDisclosure;
  delegation?: NonNullable<DEntryAccountPublication['delegation']>;
  delegationTeam?: NonNullable<DEntryAccountPublication['delegationTeam']>;
  delegationBodySources?: DEntryAccountPublicationSource[];
  teamPeerNativeSessionIds?: ReadonlySet<string>;
};
const publicationCapture = new AsyncLocalStorage<CapturedPublication>();
type FrameClaim = (signal: AbortSignal) => Promise<
  | {
      deadline: number;
      observedMs: number;
      validForMs: number;
      frame: string | readonly string[];
      modelDisclosure?: DEntryModelDisclosure;
    }
  | undefined
>;
type ClaimTiming = {
  offerSendMs?: number;
  webWaitMs?: number;
  guestWaitMs?: number;
  guestPreparationMs?: number;
  claimTransportMs?: number;
};
const navigationPublicationMs = 750;

/** Comes from the carrier that the document verified, never a lookup of
 * whichever generation happens to own the VM when the reply is sent. */
export function captureDEntryAccountPublicationOwner(
  owner: PublicationOwner,
  selection?: DEntryAccountPublicationSource,
) {
  const capture = publicationCapture.getStore();
  if (!capture) return;
  capture.owner = owner;
  if (selection) capture.selection = selection;
  else delete capture.selection;
}

export function captureDEntryAccountPublicationSource(
  source: () => DEntryAccountPublicationSource,
) {
  publicationCapture.getStore()?.sources.push(source());
}

export function requireDEntryAccountMutablePublication() {
  const capture = publicationCapture.getStore();
  if (capture) capture.mutable = true;
}

export function captureDEntryModelDisclosure(
  modelDisclosure: DEntryModelDisclosure,
) {
  const capture = publicationCapture.getStore();
  if (!capture?.owner) throw denied();
  capture.modelDisclosure = modelDisclosure;
}

export function hasDEntryAccountPublicationCapture() {
  return publicationCapture.getStore()?.owner !== undefined;
}

export type DEntryAccountDelegationTeamPublication = Readonly<{
  delegation: 'team' | 'team-with-grant';
  sources: DEntryAccountPublicationSource[];
  bodySources: DEntryAccountPublicationSource[];
  delegationTeam?: NonNullable<DEntryAccountPublication['delegationTeam']>;
  peerNativeSessionIds: ReadonlySet<string>;
}>;

export function buildDEntryAccountDelegationTeamPublication(
  selected: DEntryAccountPublicationSource,
  team: z.infer<typeof DEntryDelegationTeamSchema>,
  options: { targetThreadId?: string; a2WriteOpen?: true } = {},
): DEntryAccountDelegationTeamPublication {
  const { targetThreadId, a2WriteOpen } = options;
  const delegation: 'team' | 'team-with-grant' =
    team.lead.threadId === selected.threadId ? 'team-with-grant' : 'team';
  const selectedSource: DEntryAccountPublicationSource = {
    employeeInstanceId: selected.employeeInstanceId,
    threadId: selected.threadId,
    nativeSessionId: selected.nativeSessionId,
    ...(selected.nativeWorkspaceId !== undefined && {
      nativeWorkspaceId: selected.nativeWorkspaceId,
    }),
    ...(a2WriteOpen && { a2WriteOpen: true as const }),
  };
  const toMemberSource = ({
    workspaceId,
    employeeInstanceId,
    threadId,
    nativeSessionId,
  }: typeof team.lead): DEntryAccountPublicationSource => ({
    delegationWorkspaceId: workspaceId,
    employeeInstanceId,
    threadId,
    nativeSessionId,
    ...(a2WriteOpen && { a2WriteOpen: true as const }),
  });
  const sources: DEntryAccountPublicationSource[] = [selectedSource];
  if (team.lead.threadId !== selected.threadId)
    sources.push(toMemberSource(team.lead));
  const members = team.tasks.filter(
    ({ threadId }) =>
      threadId !== selected.threadId &&
      threadId !== team.lead.threadId &&
      (targetThreadId === undefined || threadId === targetThreadId),
  );
  if (
    targetThreadId !== undefined &&
    targetThreadId !== team.lead.threadId &&
    !members.length
  )
    throw denied();
  const delegationTeam = members.length
    ? {
        firstTaskId: (targetThreadId ? members[0] : team.tasks[0])!.id,
        leadNativeSessionId: team.lead.nativeSessionId,
        digest: dEntryDelegationTeamDigest(members),
        ...(targetThreadId && { targetThreadId }),
      }
    : undefined;
  const peerNativeSessionIds = new Set(
    [team.lead, ...members]
      .filter(({ threadId }) => threadId !== selected.threadId)
      .map(({ nativeSessionId }) => nativeSessionId),
  );
  return {
    delegation,
    sources,
    bodySources: targetThreadId ? [] : members.map(toMemberSource),
    ...(delegationTeam && { delegationTeam }),
    peerNativeSessionIds,
  };
}

export function captureDEntryAccountDelegationPublication(
  publication: DEntryAccountDelegationTeamPublication,
) {
  const capture = publicationCapture.getStore();
  if (!capture) return;
  capture.sources = [...publication.sources];
  capture.delegation = publication.delegation;
  capture.delegationTeam = publication.delegationTeam;
  capture.delegationBodySources = publication.bodySources.length
    ? [...publication.bodySources]
    : undefined;
  capture.teamPeerNativeSessionIds = publication.peerNativeSessionIds;
}

function browserPublication(
  context: RequestContext,
  accountId: string | undefined,
  portalExpiresAt: number | undefined,
  sources: DEntryAccountPublicationSource[],
  owner?: PublicationOwner,
  accountKind?: DEntryAccountPublication['accountKind'],
): DEntryAccountPublication {
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    !context.workspaceId ||
    (accountId &&
      (!owner ||
        owner.host.personId !== context.actor.id ||
        owner.host.organizationId !== context.organizationId))
  )
    throw denied();
  const host = owner?.host;
  return DEntryAccountPublicationSchema.parse({
    organizationId: context.organizationId,
    personId: context.actor.id,
    workspaceId: context.workspaceId,
    loginSessionId: context.sessionId,
    ...(accountKind && { accountKind }),
    ...(portalExpiresAt !== undefined && { portalExpiresAt }),
    ...(accountId &&
      host &&
      owner && {
        owner: {
          accountId,
          vmId: host.vmId,
          instanceId: host.instanceId,
          generation: host.generation,
          leaseEpoch: host.leaseEpoch,
          jobId: owner.jobId,
        },
      }),
    sources,
  });
}

const sessionListResult =
  SESSION_REMOTE.methods['session/list'].result.create();

async function readSessionCatalog(
  rpcId: string,
  capture: CapturedPublication,
  invoke: (recheck?: true) => Promise<Response>,
) {
  let proof = { ...capture, sources: [...capture.sources] };
  let reply = await publicationCapture.run(proof, () => invoke());
  let bytes: Buffer | undefined;
  if (
    reply.ok &&
    reply.headers.get('content-type') === 'application/json' &&
    !accountResponseGuard.has(reply)
  ) {
    bytes = Buffer.from(await reply.arrayBuffer());
    const frame = serverResponseSchema.parse(
      JSON.parse(bytes.toString('utf8')),
    );
    if (
      frame.rpcId === rpcId &&
      !frame.result.ok &&
      frame.result.error.code === 'gateway/internal'
    ) {
      // Acquire a new catalog receipt using current authority. The failed
      // read's sources cannot authorize publication of the new snapshot.
      proof = { ...capture, sources: [...capture.sources] };
      reply = await publicationCapture.run(proof, () => invoke(true));
      bytes = undefined;
    }
  }
  Object.assign(capture, proof);
  return { reply, bytes };
}

async function writeObservedSessionList(
  bytes: Buffer,
  loginId: string | undefined,
  signal: AbortSignal,
  readDirectory: (
    signal: AbortSignal,
    ids: string[],
  ) => Promise<DEntryAccountDirectory>,
  write: (body: Buffer) => void,
  verify?: () => Promise<void>,
) {
  const frame = serverResponseSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (!frame.result.ok) return false;
  const list = sessionListResult.parse(frame.result.value);
  const parents = new Set<string>();
  for (const row of list.items) {
    if (row.origin === 'subagent') parents.add(row.parentSessionId ?? '');
    else if (row.projections?.values.subagentCatalog?.length)
      parents.add(row.sessionId);
  }
  if (!parents.size) return false;
  const { roots } = await awaitAccountAuthorityRead(signal, (reading) =>
    readDirectory(reading, [...parents]),
  );
  const candidates = roots.filter((root) => parents.has(root.nativeSessionId));
  let visible = new Set<string>();
  async function writeList(assertObserved?: () => void) {
    const body = Buffer.from(
      JSON.stringify({
        ...frame,
        result: {
          ...frame.result,
          value: {
            items: list.items.filter((row) => {
              const root =
                row.origin === 'subagent'
                  ? (row.parentSessionId ?? '')
                  : row.sessionId;
              return !parents.has(root) || visible.has(root);
            }),
          },
        },
      }),
    );
    if (verify) await verify();
    assertObserved?.();
    write(body);
  }
  if (!candidates.length) {
    await writeList();
    return true;
  }
  const authority = await openAccountStreamAuthority(
    candidates,
    loginId,
    signal,
    async (proof) => {
      const latest = await readDirectory(proof, [...parents]);
      const byId = new Map(
        latest.roots.map((root) => [root.nativeSessionId, root]),
      );
      visible = new Set(
        candidates
          .filter((root) => {
            const fresh = byId.get(root.nativeSessionId);
            return (
              fresh?.threadId === root.threadId &&
              fresh.employeeInstanceId === root.employeeInstanceId &&
              fresh.nativeWorkspaceId === root.nativeWorkspaceId
            );
          })
          .map((root) => root.nativeSessionId),
      );
    },
    undefined,
    { workbenchDelivery: true },
  );
  try {
    await authority.deliver(writeList, signal);
    return true;
  } finally {
    await authority.close();
  }
}

const organizationId = UuidSchema;
const inputs = {
  'brand-media-ai': z.strictObject({
    organizationId,
    ticket: BrandMediaAiTicketSchema,
  }),
  'brand-media-bootstrap': BrandMediaWorkspaceBootstrapInputSchema.extend({
    organizationId,
    selection: DEntrySelectionInputSchema,
    portalExpiresAt: z.int().positive().optional(),
  }),
  bootstrap: z.strictObject({
    organizationId,
    selection: accountStartupSelectionSchema,
  }),
  status: accountStatusSchema.extend({ organizationId }),
  delegation: z.union([
    DEntryDelegationStatusRequestSchema.extend({ organizationId }),
    DEntryDelegationTeamRequestSchema.extend({ organizationId }),
  ]),
  prepare: accountPreparationRequest.extend({ organizationId }),
  'first-entry': accountFirstEntryRequest.extend({ organizationId }),
  retire: accountStatusSchema.omit({ cursor: true }).extend({ organizationId }),
  select: accountSelectSchema.extend({
    organizationId,
    portalExpiresAt: z.int().positive().optional(),
    timingId: z.uuidv4().optional(),
  }),
  rpc: accountRpcSchema.safeExtend({
    organizationId,
    workspaceId: UuidSchema.optional(),
    timingId: z.uuidv4().optional(),
  }),
  'session-change': accountSessionChangeSchema.extend({
    portalExpiresAt: z.int().positive().optional(),
  }),
  'steer-queued': accountSteerQueuedSchema.extend({ organizationId }),
  bundle: accountBundleSchema.extend({ organizationId }),
};
type Frame = ReturnType<typeof parseRemoteStreamClientMessage>;
type Scope = z.infer<typeof accountSocketQuerySchema>;
type AccountMuxProjection = (
  context: RequestContext,
  tx: BusinessTransaction,
  signal: AbortSignal,
) => Promise<void>;

function assertPortalDeadline(expiresAt: number | undefined) {
  if (expiresAt !== undefined && Date.now() >= expiresAt)
    throw new DataAccessError('authentication_required');
}

function publicationPortalDeadline(request: IncomingMessage) {
  return z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().positive())
    .optional()
    .parse(request.headers[accountPortalDeadlineHeader]);
}

const unavailable = () => new DEntryNativeUnavailable();
const denied = () => new DataAccessError('authorization_denied');
function needsBrowserDenialProof(error: unknown) {
  return (
    error instanceof AccountWorkbenchCarrierLoginDenied ||
    (error instanceof PersonVmError && error.code === 'AUTHORIZATION_DENIED')
  );
}
export function accountNeedsPreparation(error: unknown) {
  return (
    error instanceof DEntryNativeUnavailable ||
    (error instanceof PersonVmError &&
      (error.code === 'LEASE_CONFLICT' ||
        error.code === 'LEASE_LOST' ||
        error.code === 'NOT_FOUND' ||
        error.code === 'EGRESS_UNAVAILABLE' ||
        error.code === 'RUNTIME_NOT_READY'))
  );
}

export function accountCarrierLost(reason: unknown) {
  return (
    accountNeedsPreparation(reason) ||
    (reason instanceof PersonVmError && reason.code === 'PROVIDER_FAILED')
  );
}

class AccountDocumentRenewal extends Error {
  constructor(
    readonly login: RequestContext,
    readonly accountId: string,
  ) {
    super('The account carrier needs renewal');
  }
}

class RetiredAccountBrowserRevoked extends DEntryAccountBrowserRevoked {}

type DocumentAddress = Pick<
  DEntryAccountDocument,
  'scope' | 'personId' | 'loginSessionId'
>;

type MaybeAsync<T> = T | Promise<T>;

/** Host-owned document on one exact A3 generation. The native port supplies
 * actual per-operation A1/A4/A5 authorizers and joins its upstream work. */
export interface DEntryAccountDocument {
  readonly scope: Scope;
  readonly personId: string;
  readonly loginSessionId: string;
  readonly vmId: string;
  readonly revoked: AbortSignal;
  setConnected?(connected: boolean): void;
  registerBrowserCarrier?(close: () => void): {
    /** Recheck admission at the synchronous HTTP upgrade boundary. */
    connect(): void;
    [Symbol.dispose](): void;
  };
  browserPresence?: {
    assertEligible(context: RequestContext, signal: AbortSignal): Promise<void>;
    track(
      connection: AbortSignal,
      checking: AbortSignal,
      proof: Promise<unknown>,
    ): Promise<void>;
  };
  retire?(): Promise<void>;
  assertCurrent(
    context: RequestContext,
    signal: AbortSignal,
    observe?: true,
    read?: (tx: BusinessTransaction, signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
  directory(
    context: RequestContext,
    signal: AbortSignal,
    query?: { cursor?: string; nativeSessionIds?: readonly string[] },
  ): Promise<DEntryAccountDirectory>;
  projectDirectory?(
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<DEntryAccountDirectory>;
  didPublishDirectory?(snapshot: DEntryAccountDirectory): void;
  delegationStatus?(
    context: RequestContext,
    request: AccountDelegationStatusRead,
    signal: AbortSignal,
  ): Promise<AccountDelegationStatuses>;
  delegationTeam?(
    context: RequestContext,
    threadId: string,
    signal: AbortSignal,
    deliver?: (
      team: z.infer<typeof DEntryDelegationTeamSchema>,
      assertLive: () => void,
    ) => void,
  ): Promise<z.infer<typeof DEntryDelegationTeamSchema>>;
  readonly selectionChecksCurrent?: true;
  select(
    context: RequestContext,
    input: z.infer<typeof accountSelectSchema> & { timingId?: string },
    signal: AbortSignal,
    publish?: (
      receipt: z.infer<typeof accountSelectReceiptSchema>,
      commitSelection: () => void,
    ) => Promise<void>,
  ): Promise<z.infer<typeof accountSelectReceiptSchema>>;
  brandMediaBootstrap?(
    context: RequestContext,
    input: Pick<BrandMediaWorkspaceBootstrapInput, 'calendar'> & {
      selection: z.infer<typeof DEntrySelectionInputSchema>;
    },
    signal: AbortSignal,
    publish: (
      result: BrandMediaWorkspaceBootstrapResult,
      assertLive: () => void,
    ) => void,
  ): Promise<void>;
  changeSession?(
    context: RequestContext,
    input: z.infer<typeof accountSessionChangeSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof DEntrySessionChangeResultSchema>>;
  steerQueued?(
    context: RequestContext,
    input: z.infer<typeof accountSteerQueuedSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof DEntryTaskSteerSchema>>;
  /** Decodes the native envelope against the actual method descriptor before
   * accepting ingress. Prompt ingress must only enqueue in A4. */
  rpc(
    context: RequestContext,
    input: z.infer<typeof accountRpcSchema>,
    signal: AbortSignal,
    promptReceiptDeadline?: number,
  ): Promise<Response>;
  uploadAttachment?(
    context: RequestContext,
    request: z.infer<typeof accountAttachmentQuerySchema>,
    body: AccountAttachmentBody,
    signal: AbortSignal,
  ): Promise<unknown>;
  bundle(
    input: z.infer<typeof accountBundleSchema>,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  /** Use the rc.2 logical stream parser and per-resource authority. A raw
   * dial to a Guest listener does not implement this contract. */
  mux(input: {
    signal: AbortSignal;
    current(
      signal: AbortSignal,
      options?: { observe: true },
      project?: AccountMuxProjection,
    ): Promise<RequestContext>;
    incoming: AsyncIterable<Frame>;
    send(
      frame: string,
      assertObserved?: () => void,
      caller?: AbortSignal,
      publish?: (write: () => void) => Promise<void>,
      sources?: DEntryAccountPublicationSource[],
      streamId?: string,
      modelDisclosure?: DEntryModelDisclosure,
    ): Promise<void>;
    sendBatch?(
      frames: readonly string[],
      caller?: AbortSignal,
      sources?: DEntryAccountPublicationSource[],
      streamId?: string,
    ): Promise<void>;
    sendPinned?(
      sources: DEntryAccountPublicationSource[],
      caller: AbortSignal,
      claim: FrameClaim,
      streamId: string,
      mode?: 'activity',
    ): Promise<void>;
    finishFollow?(frame: string, caller: AbortSignal): Promise<void>;
    sendPinnedDelegation?(
      sources: DEntryAccountPublicationSource[],
      caller: AbortSignal,
      claim: FrameClaim,
      delegation: {
        delegation: NonNullable<DEntryAccountPublication['delegation']>;
        delegationTeam?: NonNullable<
          DEntryAccountPublication['delegationTeam']
        >;
      },
      streamId: string,
    ): Promise<void>;
    readonly publication?: true;
    publish(
      directory: DEntryAccountDirectory | Promise<DEntryAccountDirectory>,
    ): Promise<DEntryAccountDirectory | null | void>;
  }): Promise<void>;
}

export interface DEntryAccountWorkbenchOwner {
  startBrandMediaAi?(
    context: RequestContext,
    ticket: BrandMediaAiTicket,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrandMediaAiRunSchema>>;
  prepare?(
    context: RequestContext,
    fields: z.infer<typeof accountPreparationRequest>,
    signal: AbortSignal,
    options?: { longPoll?: boolean },
  ): Promise<z.infer<typeof accountPreparationResult>>;
  firstEntry?(
    context: RequestContext,
    fields: z.infer<typeof accountFirstEntryRequest>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof accountFirstEntryResult>>;
  bootstrap(
    context: RequestContext,
    selection: AccountStartupSelection,
    signal: AbortSignal,
  ): Promise<DEntryAccountBootstrap>;
  lookup(id: string): MaybeAsync<DEntryAccountDocument | undefined>;
  expired?(id: string): DocumentAddress | undefined;
}

let activeOwner: DEntryAccountWorkbenchOwner | undefined;

/** Only called by the production account Host assembly. Installation and
 * disposal are worker-local; the durable cutover gate is checked separately. */
export function installDEntryAccountWorkbench(
  owner: DEntryAccountWorkbenchOwner,
) {
  if (activeOwner) throw Error('D_ENTRY_ACCOUNT_OWNER_ALREADY_INSTALLED');
  activeOwner = owner;
  return () => {
    if (activeOwner === owner) activeOwner = undefined;
  };
}

function assertDirectory(
  directory: DEntryAccountDirectory,
  scope: Scope,
  personId: string,
  vmId: string,
) {
  const { workspace, roots } = directory;
  if (
    workspace.organizationId !== scope.organizationId ||
    workspace.workspaceId !== scope.workspaceId ||
    workspace.viewerId !== personId ||
    workspace.sessions.some((thread) => thread.ownerId !== personId) ||
    roots.some(
      (root) =>
        root.organizationId !== scope.organizationId ||
        root.workspaceId !== scope.workspaceId ||
        root.personId !== personId ||
        root.vmId !== vmId,
    )
  )
    throw denied();
}

function json(
  response: ServerResponse,
  value: unknown,
  status = 200,
  assertLive?: () => void,
) {
  const body = JSON.stringify(value);
  assertLive?.();
  writeJson(response, body, status);
}

function writeJson(response: ServerResponse, body: string, status: number) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'private, no-store',
  });
  response.end(body);
}

function brandMediaFailure(
  cause: unknown,
  requestId: string,
  bootstrap = false,
) {
  const archived =
    bootstrap &&
    cause instanceof EmployeeInstanceError &&
    cause.code === 'instance_archived';
  if (
    !archived &&
    !(cause instanceof BrandMediaError || cause instanceof EmployeeModuleError)
  )
    throw cause;
  const revoked =
    cause instanceof EmployeeModuleError && cause.code === 'module_unavailable';
  const status = revoked ? 403 : 409;
  let code = revoked ? 'AUTHORIZATION_DENIED' : 'CONFLICT';
  if (archived) code = 'EMPLOYEE_INSTANCE_ARCHIVED';
  else if (bootstrap && !revoked && cause instanceof EmployeeModuleError)
    code = 'VERSION_CONFLICT';
  const messages: Record<string, string> = {
    generation_busy: '该选题或稿件还有一项生成未结清。',
    image_channel_unavailable:
      '当前员工没有可用的受管配图渠道。请确认平台已启用配图，并使用已授权的 Codex 渠道。',
    source_too_long: '稿件或参考资料超出单次生成的字数上限，请拆分后重试。',
    source_text_unavailable:
      '参考资料的正文暂不可读，请使用含可提取文字的文档或上传纯文本。',
    source_unavailable: '原稿或参考资料已不可用，请重新选择。',
    source_changed: '原稿或参考资料已更新，请核对最新版本。',
    module_unavailable: '当前员工的品牌自媒体授权已撤回。',
    instance_archived: 'AI 员工已归档，请恢复后继续。',
  };
  return {
    status,
    value: {
      error: {
        code,
        message: messages[cause.code] ?? '选题或稿件已有更新，请刷新后重试。',
        requestId,
        retryable: false,
      },
    },
  };
}

async function readBody(
  request: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    signal.throwIfAborted();
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > maxBytes) throw new SyntaxError('Invalid account request size');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function* attachmentBody(request: IncomingMessage, signal: AbortSignal) {
  signal.throwIfAborted();
  if (request.readableEnded && request.complete) return;
  let size = 0;
  // Interrupt a blocked read without destroying the incoming HTTP socket.
  // It still has to carry any definitive rejection back to Web.
  for await (const [chunk] of on(request, 'data', {
    close: ['end', 'close'],
    highWaterMark: 1,
    signal,
  })) {
    signal.throwIfAborted();
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > accountAttachmentMaxBytes)
      throw new AccountAttachmentFailure('byte-limit', 413);
    yield bytes;
  }
  if (!request.complete) throw new AccountAttachmentFailure('transport');
}

export function createDEntryAccountWorkbenchHandlers(
  lifetime: AbortSignal,
  dependencies: {
    owner: () => DEntryAccountWorkbenchOwner | undefined;
    authenticate: typeof authenticateSession;
    assertOpen: (signal?: AbortSignal) => Promise<void>;
    publishAccount?: typeof publishDEntryAccountOutput;
    explainBrowserDenial?: typeof explainDEntryAccountBrowserDenial;
  } = {
    owner: () => activeOwner,
    authenticate: authenticateSession,
    assertOpen: (signal?: AbortSignal) =>
      assertDEntryCutoverOpen('account', signal),
  },
) {
  const publishAccountOutput =
    dependencies.publishAccount ?? publishDEntryAccountOutput;
  const explainBrowserDenial =
    dependencies.explainBrowserDenial ?? explainDEntryAccountBrowserDenial;
  const closing = new AbortController();
  const service = AbortSignal.any([closing.signal, lifetime]);
  const pending = new Set<Promise<unknown>>();
  const sockets = new Set<Duplex>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: D_ENTRY_PAGE_UPLINK_BYTES,
  });
  const peers = new Map<string, WebSocket>();
  let peerEpoch = 0;
  const peerEpochs = new WeakMap<DEntryAccountDocument, number>();
  type NavigationGrant = {
    signal: AbortSignal;
    owner: DEntryAccountWorkbenchOwner;
    connectionId: string;
    scope: Scope;
    document: DEntryAccountDocument;
    loginDigest: string;
    portalExpiresAt: number | undefined;
    publicationPeer: string | undefined;
    claims: Map<string, number>;
    waiters: Set<() => void>;
    sequence: number;
    requestedSequence: number;
  };
  const navigationPeers = new WeakMap<WebSocket, NavigationGrant>();

  function pruneNavigationClaims(
    grant: Pick<NavigationGrant, 'claims'>,
    now = performance.now(),
  ) {
    let maxDeadline = 0;
    for (const [id, deadline] of grant.claims) {
      if (deadline <= now) grant.claims.delete(id);
      else if (deadline > maxDeadline) maxDeadline = deadline;
    }
    return maxDeadline;
  }

  function wakeNavigationWaiters(grant: Pick<NavigationGrant, 'waiters'>) {
    if (grant.waiters.size === 0) return;
    const waiting = [...grant.waiters];
    grant.waiters.clear();
    for (const wake of waiting) wake();
  }

  async function waitForNavigationPublication(
    grant: Pick<NavigationGrant, 'claims' | 'waiters'>,
    signal?: AbortSignal,
  ) {
    for (;;) {
      signal?.throwIfAborted();
      const now = performance.now();
      const maxDeadline = pruneNavigationClaims(grant, now);
      if (grant.claims.size === 0) return;
      const remaining = maxDeadline - now;
      if (remaining <= 0) continue;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          grant.waiters.delete(onWake);
          signal?.removeEventListener('abort', onAbort);
        };
        const onWake = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal!.reason);
        };
        const timer = setTimeout(onWake, Math.ceil(remaining));
        grant.waiters.add(onWake);
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
  }

  function track<T>(task: Promise<T>) {
    pending.add(task);
    const joined = () => pending.delete(task);
    void task.then(joined, joined);
    return task;
  }

  async function context(
    token: string,
    org: string,
    workspace: string | undefined,
    signal: AbortSignal,
    options?: { observe: true } | { recordActivity: true },
  ) {
    signal.throwIfAborted();
    const authenticated = await dependencies.authenticate(
      token,
      {
        organizationId: org,
        ...(workspace && { workspaceId: workspace }),
      },
      undefined,
      options && { recordActivity: 'recordActivity' in options },
    );
    signal.throwIfAborted();
    if (
      !authenticated ||
      authenticated.actor.type !== 'user' ||
      !authenticated.sessionId
    )
      throw new DataAccessError('authentication_required');
    if (
      authenticated.organizationId !== org ||
      (workspace && authenticated.workspaceId !== workspace)
    )
      throw denied();
    return authenticated;
  }

  async function enter(
    owner: DEntryAccountWorkbenchOwner,
    token: string,
    org: string,
    id: string,
    signal: AbortSignal,
    options?: {
      observe?: true;
      cancellableReads?: true;
      delegationWorkspace?: string;
      renew?: { signal: AbortSignal; workspaceId?: string };
    },
  ) {
    const observation = options?.observe
      ? { observe: true as const }
      : undefined;
    const cancellableReads = options?.cancellableReads;
    const delegationWorkspace = options?.delegationWorkspace;
    const read = <T>(active: AbortSignal, load: () => Promise<T>) =>
      cancellableReads ? observeAccountRead(active, load) : load();
    const login = await read(signal, () =>
      context(token, org, delegationWorkspace, signal, observation),
    );
    function matchesLogin(
      facts: DocumentAddress | undefined,
    ): facts is DocumentAddress {
      return Boolean(
        facts &&
        facts.scope.accountId === id &&
        facts.scope.organizationId === org &&
        facts.loginSessionId === login.sessionId &&
        facts.personId === login.actor.id,
      );
    }
    async function renew(facts: DocumentAddress): Promise<never> {
      const caller = options?.renew;
      if (
        !caller ||
        (caller.workspaceId && caller.workspaceId !== facts.scope.workspaceId)
      )
        throw denied();
      return renewDocument(token, facts, caller.signal, cancellableReads);
    }
    const document = await read(signal, async () => owner.lookup(id));
    if (!document && options?.renew) {
      const expired = owner.expired?.(id);
      if (matchesLogin(expired)) await renew(expired);
    }
    if (!matchesLogin(document) || !document) throw denied();
    const lifetime = createLinkedAbortSignal([signal, document.revoked]);
    const active = lifetime.signal;
    function explainAuthorityDenial(
      check: AbortSignal,
      portal?: Pick<
        DEntryAccountPublication,
        'accountKind' | 'portalExpiresAt'
      >,
    ): Promise<never> {
      return explainBrowserDenial(
        {
          organizationId: document!.scope.organizationId,
          workspaceId: document!.scope.workspaceId,
          personId: document!.personId,
          loginSessionId: document!.loginSessionId,
          ...portal,
        },
        token,
        check,
      );
    }
    async function current(
      caller: AbortSignal,
      options?: { observe: true } | { recordActivity: true },
      project?: AccountMuxProjection,
      selecting = false,
    ) {
      using checkLink = createLinkedAbortSignal([active, caller]);
      const check = checkLink.signal;
      check.throwIfAborted();
      if (dependencies.owner() !== owner) throw unavailable();
      await dependencies.assertOpen(cancellableReads ? check : undefined);
      const current = await (
        delegationWorkspace === document!.scope.workspaceId
          ? read(check, () => Promise.resolve(login))
          : read(check, () =>
              context(token, org, document!.scope.workspaceId, check, options),
            )
      ).catch((error: unknown) => {
        if (
          error instanceof IdentityError &&
          error.code === 'tenant_context_invalid'
        )
          throw new DEntryAccountBrowserRevoked();
        if (
          error instanceof DataAccessError &&
          error.code === 'authentication_required'
        )
          return explainAuthorityDenial(check);
        throw error;
      });
      if (
        current.sessionId !== document!.loginSessionId ||
        current.actor.id !== document!.personId
      )
        throw denied();
      if (selecting && document!.selectionChecksCurrent && !project) {
        check.throwIfAborted();
        return current;
      }
      try {
        if (project)
          await document!.assertCurrent(
            current,
            check,
            cancellableReads,
            (tx, active) => project(current, tx, active),
          );
        else await document!.assertCurrent(current, check, cancellableReads);
      } catch (error) {
        if (needsBrowserDenialProof(error)) await explainAuthorityDenial(check);
        throw error;
      }
      check.throwIfAborted();
      return await current;
    }
    return {
      document,
      active,
      current,
      explainAuthorityDenial,
      renew: () => renew(document),
      [Symbol.dispose]: lifetime.dispose,
    };
  }

  async function renewDocument(
    token: string,
    facts: DocumentAddress,
    signal: AbortSignal,
    cancellableReads?: true,
  ): Promise<never> {
    signal.throwIfAborted();
    await dependencies.assertOpen(cancellableReads ? signal : undefined);
    const identify = () =>
      context(
        token,
        facts.scope.organizationId,
        facts.scope.workspaceId,
        signal,
        { observe: true },
      );
    const login = await (
      cancellableReads ? observeAccountRead(signal, identify) : identify()
    ).catch((error: unknown) => {
      if (
        error instanceof IdentityError &&
        error.code === 'tenant_context_invalid'
      )
        throw new RetiredAccountBrowserRevoked();
      if (
        !(error instanceof DataAccessError) ||
        error.code !== 'authentication_required'
      )
        throw error;
      return explainBrowserDenial(
        {
          organizationId: facts.scope.organizationId,
          workspaceId: facts.scope.workspaceId,
          personId: facts.personId,
          loginSessionId: facts.loginSessionId,
        },
        token,
        signal,
      ).catch((cause: unknown) => {
        if (cause instanceof DEntryAccountBrowserRevoked)
          throw new RetiredAccountBrowserRevoked();
        throw cause;
      });
    });
    if (
      login.sessionId !== facts.loginSessionId ||
      login.actor.id !== facts.personId
    )
      throw denied();
    throw new AccountDocumentRenewal(login, facts.scope.accountId);
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    stopping: boolean,
  ) {
    const pathname = request.url ?? '';
    const operation = pathname.slice(prefix.length) as keyof typeof inputs;
    const upload = pathname.startsWith(prefix + 'attachment?');
    if (
      !upload &&
      (!pathname.startsWith(prefix) || !Object.hasOwn(inputs, operation))
    )
      return false;
    const receivedAtPeerEpoch = peerEpoch;
    const receivedAt = performance.now();
    const attachmentRequestId = upload ? randomUUID() : undefined;
    const renewable =
      operation === 'rpc' ||
      operation === 'status' ||
      operation === 'select' ||
      operation === 'brand-media-bootstrap';
    let loss: { revoked: AbortSignal; renew: () => Promise<never> } | undefined;
    let portalExpiresAt: number | undefined;
    let statusBound = false;
    let statusAdmitted = false;
    let explainDocumentDenial: (() => Promise<never>) | undefined;
    let publishRenewal:
      ((renewal: AccountDocumentRenewal) => Promise<void>) | undefined;
    let assertRenewalIntent: (() => void) | undefined;
    function assertPortal() {
      assertPortalDeadline(portalExpiresAt);
    }
    if (attachmentRequestId)
      response.setHeader(accountAttachmentRequestIdHeader, attachmentRequestId);
    const stop = new AbortController();
    let teamRead:
      { began: number; phase: 'document' | 'delivery' | undefined } | undefined;
    const close = () => {
      stop.abort(accountWorkbenchClientDisconnected);
      if (teamRead?.phase && !response.writableFinished)
        console.info('[person-vm] account Team read cancelled', {
          phase: teamRead.phase,
          elapsedMs: Math.round(performance.now() - teamRead.began),
          reason: 'CLIENT_DISCONNECTED',
        });
    };
    response.once('close', close);
    using signalLink = createLinkedAbortSignal([service, stop.signal]);
    const signal = signalLink.signal;
    using bootstrapSignalLink =
      operation === 'brand-media-bootstrap'
        ? createLinkedAbortSignal([signal], { timeoutMs: 4000 })
        : undefined;
    const bootstrapSignal = bootstrapSignalLink?.signal ?? signal;
    // Existing private Worker consumers still receive their native shapes.
    // Production and explicit Web requests carry a browser receipt.
    const catalogReceipt =
      operation === 'rpc' &&
      request.headers[accountPublicationHeader] === 'catalog';
    const requestedPublication =
      catalogReceipt ||
      request.headers[accountPublicationHeader] === '1' ||
      dependencies.authenticate === authenticateSession;
    const cancelBody = () => {
      if (!request.complete) request.destroy();
    };
    signal.addEventListener('abort', cancelBody, { once: true });
    try {
      if (request.method !== 'POST' || request.headers.origin) throw denied();
      signal.throwIfAborted();
      if (stopping) throw unavailable();
      const token = dEntryBearer(request);
      portalExpiresAt = publicationPortalDeadline(request);
      const accountKind =
        DEntryAccountPublicationSchema.shape.accountKind.parse(
          request.headers[accountPublicationKindHeader],
        );
      const publicationWorkspace = UuidSchema.optional().parse(
        request.headers['x-allrice-workspace-id'],
      );
      const capture = publicationCapture.getStore()!;
      async function publishProof(
        proof: DEntryAccountPublication,
        delivery: AbortSignal,
        write:
          | (() => void)
          | {
              kind: 'catalog' | 'history';
              write(proof: DEntryAccountPublication): void;
            },
        bodySources?: DEntryAccountPublicationSource[],
      ) {
        const workerProof = { ...proof, modelDisclosure: undefined };
        await publishAccountOutput(
          bodySources
            ? { ...workerProof, sources: [...proof.sources, ...bodySources] }
            : workerProof,
          token,
          delivery,
          () => {
            if (response.destroyed || response.writableEnded)
              throw accountWorkbenchClientDisconnected;
            // The exact sources of a native catalog can exceed HTTP header
            // limits. Web consumes the proof before forwarding the native frame.
            if (typeof write !== 'function') {
              response.setHeader(accountPublicationHeader, write.kind);
              write.write(proof);
            } else {
              response.setHeader(
                accountPublicationHeader,
                Buffer.from(JSON.stringify(proof)).toString('base64url'),
              );
              write();
            }
          },
        );
      }
      publishRenewal = async ({ login, accountId }) => {
        const write = (assertLogin?: () => void): undefined => {
          json(response, { state: 'renew' }, 409, () => {
            if (response.destroyed) throw accountWorkbenchClientDisconnected;
            assertPortal();
            assertRenewalIntent?.();
            assertLogin?.();
            response.setHeader('x-allrice-account-renew', '1');
          });
        };
        if (requestedPublication || capture.owner) {
          const proof = {
            ...browserPublication(
              login,
              undefined,
              portalExpiresAt,
              [],
              undefined,
              accountKind,
            ),
            renewedAccountId: accountId,
          };
          await publishProof(proof, bootstrapSignal, write);
        } else if (
          operation === 'brand-media-bootstrap' ||
          assertRenewalIntent
        ) {
          await publishDEntryBrandMediaLoginReceipt(
            login,
            bootstrapSignal,
            write,
          );
        } else write();
      };
      async function publishBody(
        login: RequestContext,
        accountId: string | undefined,
        delivery: AbortSignal,
        write:
          | (() => void)
          | {
              kind: 'catalog' | 'history';
              write(proof: DEntryAccountPublication): void;
            },
        sources: DEntryAccountPublicationSource[] | undefined = undefined,
        bodySources?: DEntryAccountPublicationSource[],
        navigationProof?: DEntryAccountPublication['navigation'],
      ) {
        if (publicationWorkspace && login.workspaceId !== publicationWorkspace)
          throw denied();
        if (!capture.owner && !requestedPublication) {
          if (typeof write !== 'function') throw denied();
          write();
          return;
        }
        if (capture.mutable) throw denied();
        const selected = capture.selection ? [capture.selection] : [];
        const proof = {
          ...browserPublication(
            login,
            accountId,
            portalExpiresAt,
            sources ?? (capture.sources.length ? capture.sources : selected),
            capture.owner,
            accountKind,
          ),
          ...(navigationProof && { navigation: navigationProof }),
          ...(capture.modelDisclosure && {
            modelDisclosure: capture.modelDisclosure,
          }),
          ...(capture.delegation && { delegation: capture.delegation }),
          ...(capture.delegationTeam && {
            delegationTeam: capture.delegationTeam,
          }),
        };
        await publishProof(proof, delivery, write, bodySources);
      }
      async function publishJson(
        login: RequestContext,
        accountId: string | undefined,
        delivery: AbortSignal,
        value: unknown,
        options: {
          status?: number;
          sources?: DEntryAccountPublicationSource[];
          bodySources?: DEntryAccountPublicationSource[];
          navigation?: DEntryAccountPublication['navigation'];
          assertLive?: () => void;
        } = {},
      ) {
        const body = JSON.stringify(value);
        await publishBody(
          login,
          accountId,
          delivery,
          () => {
            options.assertLive?.();
            writeJson(response, body, options.status ?? 200);
          },
          options.sources,
          options.bodySources,
          options.navigation,
        );
      }
      const brandMedia =
        operation === 'brand-media-bootstrap'
          ? inputs[operation].parse(
              await readBody(request, 4096, bootstrapSignal),
            )
          : undefined;
      const selectionRequest =
        operation === 'select'
          ? inputs.select.parse(await readBody(request, 4096, signal))
          : undefined;
      if (
        selectionRequest?.draft &&
        (!selectionRequest.navigation ||
          Boolean(selectionRequest.operationId) ===
            Boolean(selectionRequest.selection.threadId))
      )
        throw denied();
      const requestedNavigation = brandMedia ?? selectionRequest;
      if (requestedNavigation?.portalExpiresAt !== undefined)
        portalExpiresAt = Math.min(
          portalExpiresAt ?? Infinity,
          requestedNavigation.portalExpiresAt,
        );
      assertPortal();
      const navigation = requestedNavigation?.navigation;
      const intent = (() => {
        if (!requestedNavigation || !navigation) return;
        const { accountId, organizationId, selection } = requestedNavigation;
        const peer = peers.get(accountId);
        const grant = peer && navigationPeers.get(peer);
        if (
          !peer ||
          !grant ||
          peer.readyState !== WebSocket.OPEN ||
          grant.signal.aborted ||
          dependencies.owner() !== grant.owner ||
          grant.connectionId !== navigation.connectionId ||
          grant.scope.organizationId !== organizationId ||
          grant.scope.workspaceId !== selection.workspaceId ||
          grant.loginDigest !== createHash('sha256').update(token).digest('hex')
        )
          return;
        assertPortalDeadline(grant.portalExpiresAt);
        if (navigation.sequence <= grant.requestedSequence) throw denied();
        // A complete intent from the same authenticated socket takes priority
        // while it waits for the fresh database and target permissions.
        grant.requestedSequence = navigation.sequence;
        const assertCurrentIntent = () => {
          assertPortalDeadline(grant.portalExpiresAt);
          const latest = peers.get(accountId);
          if (
            grant.sequence !== navigation.sequence ||
            dependencies.owner() !== grant.owner ||
            (latest && latest !== peer)
          )
            throw denied();
        };
        assertRenewalIntent = assertCurrentIntent;
        loss = {
          revoked: grant.document.revoked,
          renew: () =>
            renewDocument(token, grant.document, bootstrapSignal, true),
        };
        return {
          signal: grant.signal,
          document: grant.document,
          ...(grant.publicationPeer && {
            proof: { ...navigation, accountId, peer: grant.publicationPeer },
          }),
          async activate() {
            if (grant.claims.size > 0) {
              using waiting = createLinkedAbortSignal([
                bootstrapSignal,
                grant.signal,
              ]);
              await waitForNavigationPublication(grant, waiting.signal).catch(
                (error: unknown) => {
                  if (grant.signal.aborted && !bootstrapSignal.aborted)
                    throw denied();
                  throw error;
                },
              );
            }
            bootstrapSignal.throwIfAborted();
            assertPortal();
            assertPortalDeadline(grant.portalExpiresAt);
            if (
              peer.readyState !== WebSocket.OPEN ||
              peers.get(accountId) !== peer ||
              grant.signal.aborted ||
              dependencies.owner() !== grant.owner ||
              grant.requestedSequence !== navigation.sequence
            )
              throw denied();
            grant.sequence = navigation.sequence;
          },
          assert() {
            assertCurrentIntent();
            if (
              peers.get(accountId) !== peer ||
              peer.readyState !== WebSocket.OPEN
            )
              throw denied();
          },
        };
      })();
      if (navigation && !intent) throw denied();
      await intent?.activate();
      const observedNavigation = Boolean(brandMedia || navigation);
      if (
        !brandMedia &&
        !navigation &&
        operation !== 'delegation' &&
        !(await dependencies.authenticate(token))
      )
        throw new DataAccessError('authentication_required');
      if (attachmentRequestId) {
        if (request.headers['content-type'] !== accountAttachmentBinary)
          throw denied();
        const url = new URL(pathname, 'http://worker.invalid');
        if (url.pathname !== prefix + 'attachment') throw denied();
        const params = Object.fromEntries(url.searchParams);
        if (url.searchParams.size !== Object.keys(params).length)
          throw denied();
        const {
          organizationId: organization,
          accountId,
          ...fields
        } = accountAttachmentQuerySchema
          .extend({ organizationId: UuidSchema, accountId: UuidSchema })
          .parse(params);
        const owner = dependencies.owner();
        if (!owner) throw unavailable();
        using budget = createLinkedAbortSignal([signal], {
          timeoutMs: 120_000,
        });
        using admission = await enter(
          owner,
          token,
          organization,
          accountId,
          budget.signal,
        );
        const { document, active, current } = admission;
        if (
          publicationWorkspace &&
          document.scope.workspaceId !== publicationWorkspace
        )
          throw denied();
        explainDocumentDenial = () =>
          admission.explainAuthorityDenial(signal, {
            accountKind,
            portalExpiresAt,
          });
        if (!document.uploadAttachment) throw denied();
        const login = await current(active, { recordActivity: true });
        active.addEventListener('abort', cancelBody, { once: true });
        try {
          const receipt = await document.uploadAttachment(
            { ...login, requestId: attachmentRequestId },
            fields,
            async function* (intake) {
              using receiving = createLinkedAbortSignal([active, intake]);
              yield* attachmentBody(request, receiving.signal);
            },
            active,
          );
          await current(active);
          logAccountAttachment(attachmentRequestId, 'worker-http', 200);
          await publishJson(login, accountId, active, receipt);
        } finally {
          active.removeEventListener('abort', cancelBody);
        }
        return true;
      }
      // A bounded BrandMedia instruction can use more bytes than the
      // default account RPC, particularly after UTF-8 or JSON escaping.
      const body =
        brandMedia ??
        selectionRequest ??
        (await readBody(
          request,
          operation === 'rpc'
            ? 2 * accountPromptMaxEnvelopeBytes + 4096
            : operation === 'brand-media-ai'
              ? 64 * 1024
              : 16384 + 4096,
          signal,
        ));
      const owner = dependencies.owner();
      if (!owner) throw unavailable();
      if (operation === 'brand-media-ai') {
        const { organizationId, ticket } = inputs[operation].parse(body);
        if (
          !owner.startBrandMediaAi ||
          organizationId !== ticket.identity.organizationId
        )
          throw denied();
        const login = await context(
          token,
          organizationId,
          ticket.identity.workspaceId,
          signal,
        );
        try {
          // The accepted button action owns admission even if its observer closes.
          using budget = createLinkedAbortSignal([service], {
            timeoutMs: 60_000,
          });
          const run = await owner.startBrandMediaAi(
            login,
            ticket,
            budget.signal,
          );
          if (!response.destroyed)
            json(response, BrandMediaAiRunSchema.parse(run));
        } catch (cause) {
          const problem = brandMediaFailure(cause, login.requestId);
          if (!response.destroyed)
            json(response, problem.value, problem.status);
        }
        return true;
      }
      if (operation === 'first-entry') {
        const { organizationId, ...fields } = inputs[operation].parse(body);
        const login = await context(
          token,
          organizationId,
          fields.workspaceId,
          signal,
        );
        await dependencies.assertOpen();
        if (!owner.firstEntry) throw unavailable();
        const value = accountFirstEntryResult.parse(
          await owner.firstEntry(login, fields, signal),
        );
        await context(token, organizationId, fields.workspaceId, signal);
        if (
          value.state === 'created' &&
          value.selection.workspaceId !== fields.workspaceId
        )
          throw denied();
        await publishJson(login, undefined, signal, value, {
          sources:
            value.state === 'created'
              ? [accountStartupTarget(value.selection)]
              : [],
        });
        return true;
      }
      if (operation === 'prepare') {
        const { organizationId, ...fields } = inputs.prepare.parse(body);
        const login = await context(
          token,
          organizationId,
          fields.selection.workspaceId,
          signal,
        );
        await dependencies.assertOpen();
        if (!owner.prepare) throw unavailable();
        const value = accountPreparationResult.parse(
          await owner.prepare(login, fields, signal),
        );
        await context(
          token,
          organizationId,
          fields.selection.workspaceId,
          signal,
        );
        await publishJson(login, undefined, signal, value, {
          sources: [accountStartupTarget(fields.selection)],
        });
        return true;
      }
      if (operation === 'bootstrap') {
        const { organizationId, selection } = inputs.bootstrap.parse(body);
        const target = accountStartupTarget(selection);
        const login = await context(
          token,
          organizationId,
          selection.workspaceId,
          signal,
        );
        await dependencies.assertOpen();
        if (owner.prepare) {
          const fields = accountPreparationRequest.parse({ selection });
          // Bootstrap must return 202 immediately on a cold host rather than
          // holding an 8s long poll without post-wait re-auth or risking
          // accountBootstrapHttpTimeoutMs (15s).
          const value = accountPreparationResult.parse(
            await owner.prepare(login, fields, signal, { longPoll: false }),
          );
          if (value.state !== 'ready') {
            await publishJson(login, undefined, signal, value, {
              status: 202,
              sources: [target],
            });
            return true;
          }
        }
        try {
          const value = accountBootstrapSchema.parse(
            await owner.bootstrap(login, selection, signal),
          );
          using admission = await enter(
            owner,
            token,
            organizationId,
            value.accountId,
            signal,
          );
          const current = await admission.current(signal);
          if (
            value.initial.workspaceId !== selection.workspaceId ||
            value.initial.workspaceId !==
              admission.document.scope.workspaceId ||
            value.initial.employeeInstanceId !== selection.employeeInstanceId ||
            accountStartupTarget(value.initial).threadId !== target.threadId ||
            value.vmId !== admission.document.vmId ||
            (target.threadId
              ? !value.directory.roots.some(
                  (root) =>
                    root.threadId === target.threadId &&
                    root.employeeInstanceId === target.employeeInstanceId,
                )
              : !value.directory.workspace.employees.some(
                  (employee) =>
                    employee.instanceId === target.employeeInstanceId,
                ))
          )
            throw denied();
          assertDirectory(
            value.directory,
            admission.document.scope,
            current.actor.id,
            value.vmId,
          );
          await publishJson(current, value.accountId, signal, value, {
            sources: [],
            bodySources: accountDirectoryPublicationSources(value.directory),
          });
          return true;
        } catch (error) {
          if (!owner.prepare || !accountNeedsPreparation(error)) throw error;
          const fields = accountPreparationRequest.parse({ selection });
          const next = accountPreparationResult.parse(
            await owner.prepare(login, fields, signal, { longPoll: false }),
          );
          if (next.state === 'ready') {
            if (
              !(error instanceof PersonVmError) ||
              (error.code !== 'LEASE_LOST' && error.code !== 'LEASE_CONFLICT')
            )
              throw error;
            // The previous generation lost the document while a replacement
            // became ready. Let the next navigation acquire the current one.
            await publishJson(
              login,
              undefined,
              signal,
              { state: 'preparing' },
              {
                status: 202,
                sources: [target],
              },
            );
          } else {
            await publishJson(login, undefined, signal, next, {
              status: 202,
              sources: [target],
            });
          }
          return true;
        }
      }

      const { organizationId, accountId } = inputs[operation].parse(body);
      const rpc = operation === 'rpc' ? inputs.rpc.parse(body) : undefined;
      const delegation =
        operation === 'delegation' ? inputs.delegation.parse(body) : undefined;
      const rpcMessage =
        rpc && clientRequestSchema.parse(JSON.parse(rpc.envelope));
      if (rpc && rpcMessage?.method !== rpc.endpoint) throw denied();
      if (rpc?.endpoint === 'allrice-delegation/access')
        teamRead = { began: performance.now(), phase: 'document' };
      // Join admitted session and appearance writes even if the browser leaves.
      using writeBudget =
        !brandMedia &&
        (operation === 'session-change' ||
          (rpc && joinsAccountPresentationWrite(rpc)))
          ? createLinkedAbortSignal([service], { timeoutMs: 60_000 })
          : undefined;
      const promptRpc = rpc?.endpoint === 'session/prompt';
      const timingId =
        selectionRequest?.timingId ?? (promptRpc ? rpc.timingId : undefined);
      const measure = (checkpoint: string, status?: number) => {
        if (timingId)
          console.info('[d-entry.action-timing]', {
            timingId,
            stage: promptRpc
              ? rpc.promptReceipt
                ? 'worker-lookup'
                : 'worker-prompt'
              : 'worker-select',
            checkpoint,
            elapsedMs: Math.round(performance.now() - receivedAt),
            ...(status !== undefined && { status }),
          });
      };
      // Leave time within the HTTP budget for final authorization/publication.
      const promptReceiptDeadline = promptRpc
        ? performance.now() + 8_000
        : undefined;
      using promptBudget = promptRpc
        ? createLinkedAbortSignal([signal], { timeoutMs: 12_000 })
        : undefined;
      const operationSignal = brandMedia
        ? bootstrapSignal
        : (promptBudget?.signal ?? writeBudget?.signal ?? signal);
      using observationSignalLink = intent
        ? createLinkedAbortSignal([operationSignal, intent.signal])
        : undefined;
      const observationSignal =
        observationSignalLink?.signal ?? operationSignal;
      signal.throwIfAborted();
      const requestedWorkspace =
        operation === 'status'
          ? inputs.status.parse(body).workspaceId
          : (selectionRequest?.selection.workspaceId ??
            brandMedia?.selection.workspaceId ??
            delegation?.workspaceId ??
            rpc?.workspaceId ??
            publicationWorkspace);
      if (publicationWorkspace && requestedWorkspace !== publicationWorkspace)
        throw denied();
      using admission = await enter(
        owner,
        token,
        organizationId,
        accountId,
        observationSignal,
        renewable
          ? {
              ...(observedNavigation && {
                observe: true as const,
              }),
              ...((observedNavigation || promptRpc) && {
                cancellableReads: true as const,
              }),
              renew: {
                signal: brandMedia
                  ? bootstrapSignal
                  : (promptBudget?.signal ?? signal),
                ...(requestedWorkspace && {
                  workspaceId: requestedWorkspace,
                }),
              },
            }
          : delegation
            ? {
                observe: true,
                cancellableReads: true,
                delegationWorkspace: delegation.workspaceId,
              }
            : undefined,
      );
      const { document, current, active, renew, explainAuthorityDenial } =
        admission;
      if (intent && document !== intent.document) throw denied();
      statusBound =
        operation === 'status' &&
        requestedWorkspace === document.scope.workspaceId;
      if (
        !requestedWorkspace ||
        requestedWorkspace === document.scope.workspaceId
      )
        explainDocumentDenial = () =>
          explainAuthorityDenial(signal, { accountKind, portalExpiresAt });
      if (renewable) loss = { revoked: document.revoked, renew };
      const authorize = (checking: AbortSignal) =>
        current(checking, observedNavigation ? { observe: true } : undefined);
      const login = selectionRequest
        ? await current(
            active,
            observedNavigation ? { observe: true } : undefined,
            undefined,
            true,
          )
        : await authorize(active);
      measure('authorized');
      if (
        requestedWorkspace &&
        requestedWorkspace !== document.scope.workspaceId
      )
        throw denied();
      statusAdmitted = statusBound;
      const directory = (value: unknown) => {
        const result = accountDirectorySchema.parse(value);
        assertDirectory(result, document.scope, login.actor.id, document.vmId);
        return result;
      };
      function bindNavigation() {
        if (intent) {
          const assert = () => {
            active.throwIfAborted();
            assertPortal();
            intent.assert();
          };
          assert();
          return { signal: active, assert };
        }
        if (navigation) throw denied();
        const assert = () => {
          active.throwIfAborted();
          assertPortal();
          const currentPeer = peers.get(accountId);
          if (
            (currentPeer && navigationPeers.has(currentPeer)) ||
            (peerEpochs.get(document) ?? 0) > receivedAtPeerEpoch
          )
            throw denied();
        };
        assert();
        return { signal: active, assert };
      }
      if (operation === 'retire') {
        if (
          inputs.retire.parse(body).workspaceId !== document.scope.workspaceId
        )
          throw denied();
        if (!document.retire) throw unavailable();
        await document.retire();
        if (!response.destroyed)
          response
            .writeHead(204, { 'cache-control': 'private, no-store' })
            .end();
      } else if (operation === 'status') {
        const input = inputs.status.parse(body);
        if (input.workspaceId !== document.scope.workspaceId) throw denied();
        const result = directory(
          await (input.cursor
            ? document.directory(login, active, { cursor: input.cursor })
            : (document.projectDirectory?.(login, active) ??
              document.directory(login, active))),
        );
        await current(active);
        active.throwIfAborted();
        await publishJson(login, accountId, active, result, {
          sources: [],
          bodySources: accountDirectoryPublicationSources(result),
        });
        if (!input.cursor) document.didPublishDirectory?.(result);
      } else if (delegation) {
        const input = delegation;
        if (input.workspaceId !== document.scope.workspaceId) throw denied();
        const selected = capture.selection;
        const publishes = requestedPublication || Boolean(capture.owner);
        const assertLive = () => {
          active.throwIfAborted();
          if (dependencies.owner() !== owner) throw unavailable();
        };
        if (
          publishes &&
          (!capture.owner || !selected?.threadId || !selected.nativeSessionId)
        )
          throw denied();
        if ('id' in input || input.statusIds) {
          if (!document.delegationStatus) throw unavailable();
          if (!('id' in input) && selected?.threadId !== input.threadId)
            throw denied();
          const result = await document.delegationStatus(
            login,
            'id' in input
              ? selected?.threadId
                ? { threadId: selected.threadId, statusIds: [input.id] }
                : input.id
              : { threadId: input.threadId, statusIds: input.statusIds! },
            active,
          );
          const view =
            'id' in input
              ? result.statuses.find((status) => status.id === input.id)
              : DEntryDelegationStatusesSchema.parse({
                  statuses: result.statuses,
                  ...(result.retryableIds && {
                    retryableIds: result.retryableIds,
                  }),
                });
          if (!view) throw denied();
          capture.delegation = 'status';
          const sources: DEntryAccountPublicationSource[] = result.roots.map(
            ({ workspaceId, ...root }) => ({
              ...root,
              delegationWorkspaceId: workspaceId,
            }),
          );
          if (
            selected &&
            !sources.some((source) => source.threadId === selected.threadId)
          )
            sources.push(selected);
          await publishJson(
            login,
            accountId,
            active,
            'id' in input ? DEntryDelegationStatusSchema.parse(view) : view,
            { sources, assertLive },
          );
        } else {
          if (!document.delegationTeam) throw unavailable();
          if (publishes) {
            if (selected?.threadId !== input.threadId) throw denied();
            const team = DEntryDelegationTeamSchema.parse(
              await document.delegationTeam(login, input.threadId, active),
            );
            const publication = buildDEntryAccountDelegationTeamPublication(
              selected,
              team,
            );
            capture.delegation = publication.delegation;
            capture.delegationTeam = publication.delegationTeam;
            await publishJson(login, accountId, active, team, {
              sources: publication.sources,
              bodySources: publication.bodySources,
              assertLive,
            });
            return true;
          }
          const publish = (
            team: z.infer<typeof DEntryDelegationTeamSchema>,
            assertLive: () => void,
          ) => {
            active.throwIfAborted();
            json(
              response,
              DEntryDelegationTeamSchema.parse(team),
              200,
              assertLive,
            );
          };
          await document.delegationTeam(login, input.threadId, active, publish);
        }
      } else if (brandMedia) {
        if (!document.brandMediaBootstrap) throw unavailable();
        const navigation = bindNavigation();
        const { selection, calendar } = brandMedia;
        function assertEligible() {
          navigation.assert();
          assertPortal();
        }
        assertEligible();
        try {
          await document.brandMediaBootstrap(
            login,
            { selection, calendar },
            navigation.signal,
            (result, assertLive) => {
              if (response.destroyed) throw accountWorkbenchClientDisconnected;
              navigation.assert();
              const view =
                BrandMediaWorkspaceBootstrapResultSchema.parse(result);
              const { identity, root } = view;
              if (
                identity.personId !== document.personId ||
                identity.organizationId !== document.scope.organizationId ||
                identity.workspaceId !== document.scope.workspaceId ||
                identity.employeeInstanceId !== selection.employeeInstanceId ||
                (selection.threadId &&
                  identity.threadId !== selection.threadId) ||
                root.vmId !== document.vmId ||
                root.organizationId !== identity.organizationId ||
                root.workspaceId !== identity.workspaceId ||
                root.personId !== identity.personId ||
                root.employeeInstanceId !== identity.employeeInstanceId ||
                root.threadId !== identity.threadId
              )
                throw denied();
              const body = JSON.stringify(view);
              const injectedRelay =
                !requestedPublication && intent && !intent.proof;
              if (!injectedRelay) {
                if (!intent?.proof) throw denied();
                const scope = browserPublication(
                  login,
                  accountId,
                  portalExpiresAt,
                  [
                    {
                      employeeInstanceId: root.employeeInstanceId,
                      employeeRevision: identity.employeeRevision,
                      employeeVersionId: identity.employeeVersionId,
                      threadId: root.threadId,
                      nativeSessionId: root.nativeSessionId,
                      nativeWorkspaceId: root.nativeWorkspaceId,
                    },
                  ],
                  capture.owner,
                  accountKind,
                );
                const proof: DEntryAccountPublication = {
                  ...scope,
                  navigation: intent.proof,
                  brandMedia: {
                    root,
                    calendar,
                    authenticatedAt: login.authenticatedAt,
                    digest: dEntryAccountPublicationDigest(body),
                  },
                };
                response.setHeader(
                  accountPublicationHeader,
                  Buffer.from(JSON.stringify(proof)).toString('base64url'),
                );
              }
              assertEligible();
              assertLive();
              if (injectedRelay)
                response.setHeader(accountInjectedRelayHeader, '1');
              writeJson(response, body, 200);
            },
          );
        } catch (cause) {
          assertEligible();
          if (
            cause instanceof DEntryAccountHostFenceError &&
            !(cause instanceof DEntryAccountHostLeaseBusy)
          ) {
            await renew().catch((error: unknown) => {
              assertEligible();
              throw error;
            });
          }
          let error = cause;
          if (
            error instanceof BrandContentError &&
            error.code === 'authority_denied'
          )
            throw denied();
          if (
            error instanceof ReferenceRuntimeError ||
            error instanceof ArtifactReviewError
          )
            error = new BrandMediaError('source_unavailable');
          if (
            error instanceof BrandContentError &&
            (error.code === 'source_unavailable' ||
              error.code === 'source_changed' ||
              error.code === 'source_reference_invalid')
          )
            error = new BrandMediaError(error.code);
          const problem = brandMediaFailure(error, login.requestId, true);
          if (requestedPublication || capture.owner) {
            if (!intent?.proof) throw denied();
            const source = capture.sources.find(
              (source) =>
                source.employeeInstanceId === selection.employeeInstanceId &&
                source.nativeSessionId !== undefined &&
                source.threadId !== undefined &&
                (selection.threadId === undefined ||
                  source.threadId === selection.threadId),
            );
            if (!source) throw denied();
            await publishBody(
              login,
              accountId,
              navigation.signal,
              () => {
                assertEligible();
                response.setHeader(
                  accountPublicationStatusHeader,
                  problem.status,
                );
                json(response, problem.value);
              },
              [source],
              undefined,
              intent.proof,
            );
          } else {
            await publishDEntryBrandMediaLoginReceipt(
              login,
              navigation.signal,
              (assertLogin) => {
                json(response, problem.value, problem.status, () => {
                  if (response.destroyed)
                    throw accountWorkbenchClientDisconnected;
                  assertEligible();
                  assertLogin();
                });
              },
            );
          }
        }
      } else if (selectionRequest) {
        const { accountId, selection, operationId, timingId, draft } =
          selectionRequest;
        const input = {
          accountId,
          selection,
          operationId,
          ...(draft && { draft }),
          ...(timingId && { timingId }),
          ...(navigation && { navigation }),
        };
        if (input.selection.workspaceId !== document.scope.workspaceId)
          throw denied();
        const focus = bindNavigation();
        if ((requestedPublication || capture.owner) && !intent?.proof)
          throw denied();
        await document.select(
          login,
          input,
          focus.signal,
          async (receipt, commitSelection) => {
            const result = accountSelectReceiptSchema.parse(receipt);
            if (
              (selection.threadId && selection.threadId !== result.threadId) ||
              (operationId && operationId !== result.threadId) ||
              !result.directory.roots.some(
                (root) =>
                  root.threadId === result.threadId &&
                  root.employeeInstanceId === selection.employeeInstanceId,
              )
            )
              throw denied();
            const selected = directory(result.directory);
            await awaitAccountAuthorityRead(focus.signal, authorize);
            await publishJson(
              login,
              accountId,
              focus.signal,
              { threadId: result.threadId, directory: selected },
              {
                sources: [],
                bodySources: accountDirectoryPublicationSources(selected),
                navigation: intent?.proof,
                assertLive: () => {
                  if (response.destroyed)
                    throw accountWorkbenchClientDisconnected;
                  focus.assert();
                  commitSelection();
                  measure('publication-ready');
                },
              },
            );
          },
        );
        if (!response.writableEnded && !response.destroyed) throw unavailable();
      } else if (operation === 'session-change') {
        const input = inputs['session-change'].parse(body);
        if (input.portalExpiresAt !== undefined)
          portalExpiresAt = Math.min(
            portalExpiresAt ?? Infinity,
            input.portalExpiresAt,
          );
        assertPortal();
        if (input.selection.workspaceId !== document.scope.workspaceId)
          throw denied();
        if (!document.changeSession) throw unavailable();
        const documentOwner = capture.owner;
        const snapshot = () =>
          documentOwner &&
          awaitAccountAuthorityRead(active, () =>
            readDEntrySessionPublicationSource(
              {
                organizationId: login.organizationId,
                workspaceId: input.selection.workspaceId,
                personId: document.personId,
              },
              {
                employeeInstanceId: input.selection.employeeInstanceId,
                threadId: input.selection.threadId,
              },
              documentOwner.host.vmId,
            ),
          );
        const original = await snapshot();
        const result = DEntrySessionChangeResultSchema.parse(
          await document.changeSession(login, input, active),
        );
        await awaitAccountAuthorityRead(active, (reading) => current(reading));
        active.throwIfAborted();
        if (!response.destroyed) {
          const archived = result.state === 'employee_archived';
          const source = archived ? await snapshot() : original;
          if (!documentOwner && !requestedPublication) json(response, result);
          else {
            if (
              !source ||
              Boolean(source.employeeArchived) !== archived ||
              (!archived &&
                !source.nativeSessionId &&
                !(
                  'unavailable' in input.change &&
                  result.state === 'changed' &&
                  result.session.archivedAt
                ))
            )
              throw denied();
            await publishJson(login, accountId, active, result, {
              sources: [
                {
                  ...source,
                  ...(result.state === 'changed' && {
                    threadArchivedAt: result.session.archivedAt,
                  }),
                },
              ],
            });
          }
        }
      } else if (operation === 'steer-queued') {
        const input = inputs['steer-queued'].parse(body);
        if (!document.steerQueued) throw unavailable();
        try {
          const result = DEntryTaskSteerSchema.parse(
            await document.steerQueued(login, input, active),
          );
          await awaitAccountAuthorityRead(active, (reading) =>
            current(reading),
          );
          active.throwIfAborted();
          if (!response.destroyed) {
            if (!capture.owner && !requestedPublication) {
              json(response, result);
            } else {
              await publishJson(login, accountId, active, result, {
                sources: [],
              });
            }
          }
        } catch (steerError) {
          if (steerError instanceof AccountSteerUnconfirmedError) {
            if (!response.destroyed && !response.headersSent) {
              response.writeHead(503, {
                'content-type': 'application/json',
                'cache-control': 'private, no-store',
                'retry-after': '1',
              });
              response.end(
                JSON.stringify({
                  error: {
                    code: 'steer_unconfirmed',
                    message: '暂时无法确认插话是否已送达，请稍候查看队列状态。',
                    retryable: true,
                  },
                }),
              );
            }
            return true;
          }
          if (
            steerError instanceof DataAccessError &&
            !(steerError instanceof DEntryAccountBrowserRevoked) &&
            !(steerError instanceof DEntryAccountPublicationSourceDenied)
          ) {
            if (steerError.code === 'not_found') {
              if (!response.destroyed && !response.headersSent) {
                json(
                  response,
                  {
                    error: {
                      code: 'not_found',
                      message: '这条排队消息已不存在。',
                    },
                  },
                  404,
                );
              }
              return true;
            }
            if (steerError.code === 'authorization_denied') {
              if (!response.destroyed && !response.headersSent) {
                json(
                  response,
                  {
                    error: {
                      code: 'authorization_denied',
                      message: '当前登录或权限已变化，请刷新工作台。',
                    },
                  },
                  403,
                );
              }
              return true;
            }
          }
          if (
            !(steerError instanceof DataAccessError) &&
            !(steerError instanceof IdentityError) &&
            !(steerError instanceof DEntryAccountHostFenceError)
          ) {
            let pgCode: string | null = null;
            let cursor: unknown = steerError;
            for (
              let depth = 0;
              depth < 8 && cursor && typeof cursor === 'object' && !pgCode;
              depth++
            ) {
              pgCode = databaseErrorCode(cursor);
              cursor =
                'cause' in cursor
                  ? (cursor as { cause?: unknown }).cause
                  : null;
            }
            if (
              pgCode === '40P01' ||
              pgCode === '55P03' ||
              pgCode === '40001' ||
              pgCode === '23505'
            ) {
              if (!response.destroyed && !response.headersSent) {
                response.writeHead(503, {
                  'content-type': 'application/json',
                  'cache-control': 'private, no-store',
                  'retry-after': '1',
                });
                response.end(
                  JSON.stringify({
                    error: {
                      code: 'queue_busy',
                      message: '任务队列正在并发更新，请稍后重试。',
                      retryable: true,
                    },
                  }),
                );
              }
              return true;
            }
          }
          throw steerError;
        }
      } else if (rpc && rpcMessage) {
        // The Team control records its own phases while it owns the request.
        if (teamRead) teamRead.phase = undefined;
        const { reply, bytes: catalogBytes } =
          rpc.endpoint === 'session/list'
            ? await readSessionCatalog(
                rpcMessage.rpcId,
                capture,
                async (recheck) => {
                  const checked = recheck
                    ? await awaitAccountAuthorityRead(active, (reading) =>
                        current(reading),
                      )
                    : login;
                  return document.rpc(checked, rpc, active);
                },
              )
            : {
                reply:
                  promptReceiptDeadline === undefined
                    ? await document.rpc(login, rpc, active)
                    : await document.rpc(
                        login,
                        rpc,
                        active,
                        promptReceiptDeadline,
                      ),
                bytes: undefined,
              };
        measure('receipt', reply.status);
        if (teamRead) teamRead.phase = 'delivery';
        const guard = accountResponseGuard.get(reply);
        let writing = false;
        const release = () => {
          response.off('close', release);
          if (accountResponseGuard.delete(reply)) guard?.release();
        };
        try {
          // Complete the admitted response before writing bytes. Neither a
          // redirect nor upstream auth material crosses the browser boundary.
          if (reply.status >= 300 && reply.status < 400) throw unavailable();
          const contentType = reply.headers.get('content-type') ?? '';
          if (
            contentType !== 'application/json' &&
            !contentType.startsWith('multipart/form-data; boundary=')
          )
            throw unavailable();
          const bytes = catalogBytes ?? Buffer.from(await reply.arrayBuffer());
          const checked = await awaitAccountAuthorityRead(active, (reading) =>
            current(reading),
          );
          const skillGuard =
            rpc.endpoint === 'skills/list' && guard && 'skillFence' in guard
              ? guard
              : undefined;
          const write = (body: Buffer | string = bytes) => {
            active.throwIfAborted();
            if (response.destroyed) return;
            skillGuard?.assertCurrent();
            if (guard) response.once('close', release);
            response
              .writeHead(reply.status, {
                'content-type': contentType,
                'cache-control': 'private, no-store',
              })
              .end(body, guard ? release : undefined);
            measure('published', reply.status);
            writing = Boolean(guard);
          };
          const previewGuard =
            guard &&
            'verify' in guard &&
            isAccountPreviewEndpoint(rpc.endpoint) &&
            capture.sources.length > 0 &&
            capture.sources.every((source) => source.a2WriteOpen === true);
          const teamDelegation =
            capture.delegation === 'team' ||
            capture.delegation === 'team-with-grant';
          const teamGuard =
            guard &&
            'publish' in guard &&
            Boolean(capture.owner) &&
            teamDelegation &&
            (rpc.endpoint === 'session/page' ||
              rpc.endpoint === 'session/attachment') &&
            capture.sources.length > 0 &&
            capture.sources.every((source) => source.a2WriteOpen === true);
          const pinnedSkill =
            skillGuard &&
            capture.sources.some(
              (source) => source.skillFence === skillGuard.skillFence,
            );
          if (
            guard &&
            capture.owner &&
            !previewGuard &&
            !teamGuard &&
            !pinnedSkill
          ) {
            // These responses rely on a mutable proof local to the producer.
            // Their existing guard cannot cover a Web send.
            throw denied();
          }
          if (capture.owner) {
            await skillGuard?.verify(active);
            // Preview and Team history responses already verified pre-read
            // authority before Guest I/O; publishBody extends the exact root +
            // delegation/colleague + A2 freeze proof through Worker and Web's
            // final send while guard.release holds any local capacity.
            // Both catalogs may prove hundreds of roots. Keep the proof in
            // the bounded response body and preserve the native frame intact.
            const publicationWriter = (
              kind: 'catalog' | 'history',
              frame: unknown,
            ) => ({
              kind,
              write: (publication: DEntryAccountPublication) =>
                write(JSON.stringify({ publication, frame })),
            });
            if (capture.modelDisclosure) {
              if (
                (rpc.endpoint !== 'session/page' &&
                  rpc.endpoint !== 'session/projections') ||
                contentType !== 'application/json' ||
                !reply.ok
              )
                throw denied();
              await publishBody(
                checked,
                accountId,
                active,
                publicationWriter(
                  'history',
                  serverResponseSchema.parse(
                    JSON.parse(bytes.toString('utf8')),
                  ),
                ),
              );
              return true;
            }
            if (
              rpc.endpoint === 'schedule/catalog' &&
              catalogReceipt &&
              reply.ok
            ) {
              if (contentType !== 'application/json') throw unavailable();
              await publishBody(
                checked,
                accountId,
                active,
                publicationWriter(
                  'catalog',
                  JSON.parse(bytes.toString('utf8')),
                ),
              );
              return true;
            }
            if (rpc.endpoint === 'session/list' && reply.ok) {
              if (contentType !== 'application/json') throw unavailable();
              const frame = serverResponseSchema.parse(
                JSON.parse(bytes.toString('utf8')),
              );
              if (frame.result.ok) {
                const list = sessionListResult.parse(frame.result.value);
                const roots = await document.directory(checked, active, {
                  nativeSessionIds: list.items
                    .filter((item) => item.origin !== 'subagent')
                    .map((item) => item.sessionId),
                });
                const allowed = new Set(
                  roots.roots.map((root) => root.nativeSessionId),
                );
                if (teamDelegation && capture.teamPeerNativeSessionIds)
                  for (const id of capture.teamPeerNativeSessionIds)
                    allowed.add(id);
                const catalog = {
                  ...frame,
                  result: {
                    ok: true,
                    value: {
                      items: list.items.filter(
                        (item) =>
                          allowed.has(item.sessionId) &&
                          item.origin !== 'subagent',
                      ),
                    },
                  },
                };
                const capturedThreads = new Set(
                  capture.sources.map((source) => source.threadId),
                );
                const listSources =
                  teamDelegation && capture.sources.length
                    ? [
                        capture.sources[0]!,
                        ...roots.roots.filter(
                          (root) => !capturedThreads.has(root.threadId),
                        ),
                        ...capture.sources.slice(1),
                      ]
                    : roots.roots;
                await publishBody(
                  checked,
                  accountId,
                  active,
                  catalogReceipt
                    ? publicationWriter('catalog', catalog)
                    : () => write(JSON.stringify(catalog)),
                  listSources,
                  teamDelegation ? capture.delegationBodySources : undefined,
                );
                return true;
              }
            }
            await publishBody(
              checked,
              accountId,
              active,
              () => write(),
              rpc.endpoint === 'officeToPdf/generation' ? [] : undefined,
            );
          } else if (guard && 'publish' in guard)
            await guard.publish(write, active);
          else {
            const verify = guard && (() => guard.verify(active));
            const catalog = rpc.endpoint === 'session/list' && reply.ok;
            if (catalog && contentType === 'application/json') {
              const wroteList = await writeObservedSessionList(
                bytes,
                checked.sessionId,
                active,
                async (proof, nativeSessionIds) =>
                  directory(
                    await document.directory(await current(proof), proof, {
                      nativeSessionIds,
                    }),
                  ),
                write,
                verify,
              );
              if (wroteList) return true;
            }
            await verify?.();
            if (catalog && contentType !== 'application/json')
              throw unavailable();
            write();
          }
        } catch (error) {
          if (
            active.aborted &&
            error === active.reason &&
            (error !== loss?.revoked.reason || !accountCarrierLost(error)) &&
            accountRpcFailures.has(reply)
          )
            throw accountRpcFailures.get(reply);
          throw error;
        } finally {
          if (!writing) release();
        }
      } else {
        const { accountId, reference, revision } = inputs.bundle.parse(body);
        const input = { accountId, reference, revision };
        const bytes = await document.bundle(input, active);
        await current(active);
        active.throwIfAborted();
        await publishBody(login, accountId, active, () =>
          response
            .writeHead(200, {
              'content-type': 'application/javascript',
              'cache-control': 'private, no-store',
            })
            .end(Buffer.from(bytes)),
        );
      }
    } catch (error) {
      let failure: unknown = error;
      if (
        !response.destroyed &&
        !response.headersSent &&
        loss?.revoked.aborted &&
        error === loss.revoked.reason &&
        accountCarrierLost(error)
      ) {
        // Recheck cutoff and original login before distinguishing retirement
        // from an unauthorized document. No admitted write is replayed.
        failure = await loss.renew().catch((reason: unknown) => reason);
      }
      if (explainDocumentDenial && needsBrowserDenialProof(failure))
        failure = await explainDocumentDenial().catch(
          (cause: unknown) => cause,
        );
      else if (
        explainDocumentDenial &&
        operation === 'brand-media-bootstrap' &&
        (requestedPublication || publicationCapture.getStore()?.owner) &&
        failure instanceof DataAccessError &&
        (failure.code === 'authorization_denied' ||
          failure.code === 'not_found') &&
        !(failure instanceof DEntryAccountBrowserRevoked) &&
        !(failure instanceof DEntryAccountPublicationSourceDenied)
      ) {
        const cause = await explainDocumentDenial().catch(
          (error: unknown) => error,
        );
        if (
          cause instanceof DEntryAccountBrowserRevoked ||
          (cause instanceof DataAccessError &&
            cause.code === 'authentication_required')
        )
          failure = cause;
      }
      let documentBound =
        explainDocumentDenial !== undefined ||
        failure instanceof RetiredAccountBrowserRevoked;
      if (
        failure instanceof AccountDocumentRenewal &&
        publishRenewal &&
        !response.destroyed &&
        !response.headersSent
      ) {
        documentBound = true;
        try {
          await publishRenewal(failure);
          return true;
        } catch (reason) {
          failure = reason;
        }
      }
      const documentRevoked =
        documentBound && failure instanceof DEntryAccountBrowserRevoked;
      const statusDenied =
        operation === 'status' &&
        (documentRevoked ||
          (statusBound &&
            failure instanceof IdentityError &&
            failure.code === 'tenant_context_invalid') ||
          (statusAdmitted &&
            failure instanceof DataAccessError &&
            !(failure instanceof DEntryA2WriteFrozenError) &&
            !(failure instanceof DEntryAccountPublicationSourceDenied) &&
            (failure.code === 'authorization_denied' ||
              failure.code === 'not_found')));
      if (!statusDenied && !documentRevoked) {
        try {
          assertPortal();
        } catch (cause) {
          failure = cause;
        }
      }
      if (!response.headersSent) {
        response.removeHeader(accountPublicationHeader);
        response.removeHeader(accountPublicationStatusHeader);
        response.removeHeader(accountInjectedRelayHeader);
        response.removeHeader('x-allrice-account-renew');
      }
      if (
        ((teamRead || statusBound) &&
          failure instanceof DEntryA2WriteFrozenError) ||
        (statusBound && failure instanceof DEntryAccountPublicationSourceDenied)
      )
        failure = unavailable();
      const documentDenied = statusDenied
        ? 403
        : documentRevoked
          ? 410
          : undefined;
      if (attachmentRequestId) {
        if (!request.complete && !response.headersSent)
          response.setHeader('connection', 'close');
        logAccountAttachment(
          attachmentRequestId,
          'worker-http',
          documentDenied ?? dEntryHttpProblem(failure).status,
          attachmentErrorType(failure),
        );
      }
      sendDEntryHttpProblem(
        response,
        failure,
        attachmentRequestId,
        documentDenied === undefined ? undefined : { documentDenied },
      );
    } finally {
      response.off('close', close);
      signal.removeEventListener('abort', cancelBody);
    }
    return true;
  }

  const matches = (request: IncomingMessage) =>
    request.url?.split('?')[0] === prefix + 'mux';

  function muxFailureStatus(error: unknown) {
    return error instanceof DEntryA2WriteFrozenError ||
      error instanceof DEntryAccountPublicationSourceDenied
      ? 503
      : dEntryHttpProblem(error).status;
  }

  function closePeer(peer: WebSocket, status: number, revoked?: AbortSignal) {
    if (peer.readyState !== WebSocket.OPEN) return;
    const revokedStatus = revoked?.aborted
      ? muxFailureStatus(revoked.reason)
      : undefined;
    if (status === 404 || revokedStatus === 404) {
      peer.send(accountFramePrefix + JSON.stringify({ type: 'revoked' }));
      peer.close(4403);
    } else if (status === 401 || revokedStatus === 401) peer.close(4401);
    else if (
      revoked?.aborted &&
      revoked.reason instanceof DEntryNativeHostReplaced
    ) {
      peer.close(1012);
    } else peer.close(1011);
  }

  async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    stopping: boolean,
  ) {
    if (service.aborted) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const stop = new AbortController();
    const joined = () => stop.abort();
    socket.once('close', joined).on('error', joined);
    using signalLink = createLinkedAbortSignal([service, stop.signal]);
    const signal = signalLink.signal;
    const connection: { peer?: WebSocket } = {};
    let firstCloseCause: string | undefined;
    function closeMux(cause: string, status: number, revoked?: AbortSignal) {
      firstCloseCause ??= cause;
      if (connection.peer) closePeer(connection.peer, status, revoked);
    }
    let document: DEntryAccountDocument | undefined;
    let admission: Awaited<ReturnType<typeof enter>> | undefined;
    try {
      if (
        !matches(request) ||
        request.method !== 'GET' ||
        request.headers.origin ||
        request.headers['sec-websocket-protocol']
      )
        throw denied();
      if (stopping) throw unavailable();
      const owner = dependencies.owner();
      if (!owner) throw unavailable();
      const query = new URL(request.url!, 'http://worker.invalid').searchParams;
      if ([...query.keys()].some((key) => query.getAll(key).length !== 1))
        throw new SyntaxError('Invalid account mux query');
      const scope = accountSocketQuerySchema
        .extend({
          brandMedia: z.literal('1').optional(),
          displaySnapshots: z.literal('1').optional(),
        })
        .parse(Object.fromEntries(query));
      const publicationPeer = UuidSchema.optional().parse(
        request.headers[accountPublicationPeerHeader],
      );
      if (dependencies.authenticate === authenticateSession && !publicationPeer)
        throw denied();
      const accountKind =
        DEntryAccountPublicationSchema.shape.accountKind.parse(
          request.headers[accountPublicationKindHeader],
        );
      const brandMediaConnectionId = scope.brandMedia && randomUUID();
      const portalExpiresAt = publicationPortalDeadline(request);
      assertPortalDeadline(portalExpiresAt);
      const token = dEntryBearer(request);
      admission = await enter(
        owner,
        token,
        scope.organizationId,
        scope.accountId,
        signal,
        { observe: true },
      );
      const { active } = admission;
      // The shared PostgreSQL listener can have been opened during a previous
      // VM start. Rechecks belong to this socket, including when notified from
      // that finished operation's async context.
      const check = AsyncResource.bind(admission.current);
      const current: typeof check = (caller, options, project) =>
        withLinkedAbortSignal([active, caller], (checking) =>
          awaitAccountAuthorityRead(checking, (reading) =>
            check(reading, options, project),
          ),
        );
      document = admission.document;
      if (scope.workspaceId !== document.scope.workspaceId) throw denied();
      using carrier = document.registerBrowserCarrier?.(() => {
        firstCloseCause ??= 'carrier-retired';
        const { peer } = connection;
        if (peer?.readyState === WebSocket.OPEN) peer.close(1012);
        stop.abort(new PersonVmError('LEASE_CONFLICT'));
      });
      if (peers.has(scope.accountId)) throw denied();
      const captured: CapturedPublication = { sources: [] };
      const initial = await publicationCapture.run(captured, () =>
        awaitAccountAuthorityRead(active, (reading) =>
          admission!.current(reading, { observe: true }),
        ),
      );
      if (publicationPeer && !captured.owner) throw unavailable();
      // The check above has yielded. Re-test at the synchronous upgrade edge.
      if (peers.has(scope.accountId)) throw denied();
      const admitted = document;
      const ws: WebSocket = await new Promise((resolve, reject) => {
        const joined = () => {
          cleanup();
          reject(active.reason ?? unavailable());
        };
        const cleanup = () => active.removeEventListener('abort', joined);
        active.addEventListener('abort', joined, { once: true });
        try {
          active.throwIfAborted();
          assertPortalDeadline(portalExpiresAt);
          carrier?.connect();
          wss.handleUpgrade(request, socket, head, (opened) => {
            cleanup();
            if (active.aborted) {
              opened.terminate();
              reject(active.reason);
              return;
            }
            connection.peer = opened;
            admitted.setConnected?.(true);
            if (brandMediaConnectionId)
              navigationPeers.set(opened, {
                signal: active,
                owner,
                connectionId: brandMediaConnectionId,
                scope,
                document: admitted,
                loginDigest: createHash('sha256').update(token).digest('hex'),
                portalExpiresAt,
                publicationPeer,
                claims: new Map(),
                waiters: new Set(),
                sequence: 0,
                requestedSequence: 0,
              });
            peers.set(scope.accountId, opened);
            if (brandMediaConnectionId) peerEpochs.set(admitted, ++peerEpoch);
            resolve(opened);
          });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      const connectionRef = createHash('sha256')
        .update(publicationPeer ?? randomUUID())
        .digest('hex')
        .slice(0, 16);
      ws.once('close', (code) => {
        if (code === 1000 && !firstCloseCause) return;
        console.info('[d-entry] account mux closed', {
          hop: 'worker',
          connectionRef,
          code,
          cause: firstCloseCause ?? 'peer-close',
        });
      });
      const onRevoke = () =>
        closeMux(
          'owner-revoked',
          muxFailureStatus(admitted.revoked.reason),
          admitted.revoked,
        );
      const onStop = () => {
        firstCloseCause ??= 'service-stop';
        if (ws.readyState === WebSocket.OPEN) ws.close(1012);
      };
      const stream = on(ws, 'message', {
        signal: active,
        close: ['close'],
        highWaterMark: 1,
      });
      async function currentOrClose(
        caller: AbortSignal,
        options?: { observe: true },
        project?: AccountMuxProjection,
      ) {
        let projectionFailure: { error: unknown } | undefined;
        try {
          const login = await current(
            caller,
            options,
            project &&
              (async (...args) => {
                try {
                  await project(...args);
                } catch (error) {
                  projectionFailure = { error };
                  throw error;
                }
              }),
          );
          assertPortalDeadline(portalExpiresAt);
          return login;
        } catch (error) {
          // A failed stream projection belongs to that stream. An invalid
          // browser or carrier still closes the connection.
          if (projectionFailure && projectionFailure.error === error)
            throw error;
          if (!caller.aborted && !active.aborted) {
            closeMux(
              'authority-check',
              muxFailureStatus(error),
              admitted.revoked,
            );
            stop.abort(error);
          }
          throw error;
        }
      }
      const presenceStop = new AbortController();
      using presenceLink = createLinkedAbortSignal([
        active,
        presenceStop.signal,
      ]);
      const presence = presenceLink.signal;
      const browserPresence = admitted.browserPresence;
      let checkingPresence: Promise<void> | undefined;
      const unfinishedPresenceReads = new Set<Promise<unknown>>();
      const onPing = (payload: Buffer) => {
        if (
          presence.aborted ||
          checkingPresence ||
          unfinishedPresenceReads.size >= 2 ||
          !browserPresence ||
          payload.toString() !== accountBrowserPresencePing
        )
          return;
        const presenceBudget = createLinkedAbortSignal([presence], {
          timeoutMs: accountBrowserPresenceCheckMs,
        });
        const checking = presenceBudget.signal;
        const assertPresenceDocument = async () => {
          assertPortalDeadline(portalExpiresAt);
          if (dependencies.owner() !== owner) throw unavailable();
          if ((await owner.lookup(scope.accountId)) !== admitted)
            throw denied();
          checking.throwIfAborted();
        };
        const proof = (async () => {
          await assertPresenceDocument();
          await browserPresence.assertEligible(initial, checking);
          await assertPresenceDocument();
        })();
        // At most one expired physical read may coexist with a new proof.
        unfinishedPresenceReads.add(proof);
        const join = () => unfinishedPresenceReads.delete(proof);
        void proof.then(join, join);
        checkingPresence = browserPresence
          .track(presence, checking, proof)
          .then(() => {
            // A failed refresh retains its invalidation. Retry on a fresh
            // browser heartbeat without tying up the presence proof.
            if (
              directoryNeedsRepair &&
              !repairingDirectory &&
              !checking.aborted
            )
              void repairDirectory().catch(directoryFailure);
          })
          .catch((error: unknown) => {
            if (checking.aborted) return;
            const { status } = dEntryHttpProblem(error);
            // An uncertain read cannot renew presence. Leave recovery of the
            // native connection to its existing owner.
            if (status === 401 || status === 404) {
              closeMux('browser-presence', status, admitted.revoked);
              stop.abort(error);
            }
          })
          .finally(() => {
            presenceBudget.dispose();
            checkingPresence = undefined;
          });
      };
      function send(value: string) {
        assertPortalDeadline(portalExpiresAt);
        return new Promise<void>((resolve, reject) =>
          ws.send(value, (error) => (error ? reject(error) : resolve())),
        );
      }
      const pendingClaims = new Map<string, () => void>();
      const onClaim = (payload: Buffer) => {
        const claim = payload.toString();
        if (claim.startsWith(accountNavigationClaimPrefix)) {
          const grant = navigationPeers.get(ws);
          const [id, connectionId, sequence, extra] = claim
            .slice(accountNavigationClaimPrefix.length)
            .split(' ');
          const parsedId = UuidSchema.safeParse(id);
          if (
            !grant ||
            grant.signal.aborted ||
            dependencies.owner() !== owner ||
            peers.get(scope.accountId) !== ws ||
            ws.readyState !== WebSocket.OPEN ||
            grant.connectionId !== connectionId ||
            !grant.sequence ||
            grant.sequence !== grant.requestedSequence ||
            String(grant.sequence) !== sequence ||
            extra !== undefined ||
            !parsedId.success ||
            (portalExpiresAt !== undefined && portalExpiresAt <= Date.now())
          )
            return;
          const claimId = parsedId.data;
          const now = performance.now();
          pruneNavigationClaims(grant, now);
          if (grant.claims.has(claimId)) return;
          grant.claims.set(claimId, now + navigationPublicationMs);
          ws.pong(
            accountNavigationReceiptPrefix +
              claimId +
              ' ' +
              navigationPublicationMs,
          );
          return;
        }
        if (claim.startsWith(accountNavigationReleasePrefix)) {
          const grant = navigationPeers.get(ws);
          const [id, extra] = claim
            .slice(accountNavigationReleasePrefix.length)
            .split(' ');
          const parsedId = UuidSchema.safeParse(id);
          if (
            !grant ||
            grant.signal.aborted ||
            peers.get(scope.accountId) !== ws ||
            ws.readyState !== WebSocket.OPEN ||
            extra !== undefined ||
            !parsedId.success
          )
            return;
          if (!grant.claims.delete(parsedId.data)) return;
          pruneNavigationClaims(grant);
          wakeNavigationWaiters(grant);
          return;
        }
        if (!claim.startsWith(accountPublicationClaimPrefix)) return;
        const id = claim.slice(accountPublicationClaimPrefix.length);
        const accept = pendingClaims.get(id);
        if (!accept) return;
        pendingClaims.delete(id);
        accept();
      };
      function releaseFrameClaim(id: string) {
        if (ws.readyState === WebSocket.OPEN && !active.aborted)
          void send(
            JSON.stringify({
              type: 'follow-publication-release',
              peer: publicationPeer,
              id,
            }),
          ).catch(() => {});
      }
      async function publishFrame(
        frame: string | readonly string[] | FrameClaim,
        delivery: AbortSignal,
        sources: DEntryAccountPublicationSource[],
        streamId?: string,
        delegation?: {
          delegation: NonNullable<DEntryAccountPublication['delegation']>;
          delegationTeam?: NonNullable<
            DEntryAccountPublication['delegationTeam']
          >;
        },
        options?: {
          activity?: true;
          directory?: true;
          followTerminal?: true;
          modelDisclosure?: DEntryModelDisclosure;
        },
      ) {
        const proof: DEntryAccountPublication = {
          ...browserPublication(
            initial,
            scope.accountId,
            portalExpiresAt,
            sources,
            captured.owner,
            accountKind,
          ),
          ...(delegation?.delegation && { delegation: delegation.delegation }),
          ...(delegation?.delegationTeam && {
            delegationTeam: delegation.delegationTeam,
          }),
          ...(options?.modelDisclosure && {
            modelDisclosure: options.modelDisclosure,
          }),
        };
        let sent: Promise<void> | undefined;
        let pin: Awaited<ReturnType<typeof claimFrame>>;
        const started = performance.now();
        const claimTiming: ClaimTiming = {};
        const timing: DEntryAccountPublicationTiming = {};
        async function claimFrame(
          delivery: AbortSignal,
          claim: FrameClaim,
          streamId?: string,
        ) {
          if (pendingClaims.size >= 32)
            throw new FollowPublicationUnavailable('follow-claim-capacity');
          const started = performance.now();
          let offerSentAt: number | undefined;
          let guestStartedAt: number | undefined;
          const id = randomUUID();
          const ready = new Promise<void>((resolve) => {
            pendingClaims.set(id, resolve);
          });
          using budget = createLinkedAbortSignal([delivery], {
            timeoutMs: accountPublicationClaimMaxMs,
          });
          const checking = budget.signal;
          let issued = false;
          try {
            checking.throwIfAborted();
            await waitForDEntryAccountRead(
              Promise.all([
                send(
                  JSON.stringify({
                    type: 'follow-publication-offer',
                    peer: publicationPeer,
                    id,
                    ...(streamId && { streamId }),
                  }),
                ).then(() => {
                  offerSentAt = performance.now();
                  claimTiming.offerSendMs = Math.round(offerSentAt - started);
                }),
                ready,
              ]),
              checking,
            );
            guestStartedAt = performance.now();
            claimTiming.webWaitMs = Math.round(guestStartedAt - started);
            const held = await waitForDEntryAccountRead(
              claim(checking),
              checking,
            );
            checking.throwIfAborted();
            if (held) {
              claimTiming.guestPreparationMs = held.observedMs;
              claimTiming.claimTransportMs = Math.max(
                0,
                Math.round(performance.now() - guestStartedAt) -
                  held.observedMs,
              );
              issued = true;
              return { id, ...held };
            }
          } catch (error) {
            if (
              checking.aborted &&
              !delivery.aborted &&
              error === checking.reason
            )
              throw new FollowPublicationUnavailable('follow-claim-timeout', {
                ...(offerSentAt !== undefined && {
                  offerSendMs: Math.round(offerSentAt - started),
                }),
                webWaitMs: Math.round(
                  (guestStartedAt ?? performance.now()) - started,
                ),
                ...(guestStartedAt !== undefined && {
                  guestWaitMs: Math.round(performance.now() - guestStartedAt),
                }),
              });
            const remote = remoteErrorOf(error);
            if (
              remote?.code === 'gateway/service-unavailable' &&
              remote.message === 'follow-pin-expired'
            )
              throw new FollowPublicationUnavailable('follow-pin-expired');
            throw error;
          } finally {
            if (guestStartedAt !== undefined)
              claimTiming.guestWaitMs = Math.round(
                performance.now() - guestStartedAt,
              );
            pendingClaims.delete(id);
            if (!issued) releaseFrameClaim(id);
          }
        }
        let pgStarted: number | undefined;
        let enqueueMs: number | undefined;
        let sendStarted: number | undefined;
        let stage = 'publication';
        try {
          // Serialize the reusable envelope before asking the Guest to hold
          // its native ancestry. The claimed item and receipt are added below.
          const envelope = JSON.stringify({
            ...(options?.followTerminal && {
              type: 'follow-publication-terminal',
            }),
            peer: publicationPeer,
            proof,
          }).slice(0, -1);
          if (typeof frame === 'function') {
            stage = 'follow-claim';
            pin = await claimFrame(delivery, frame, streamId);
            if (!pin) return;
          }
          stage = pin ? 'follow-publication' : 'publication';
          const output = pin?.frame ?? frame;
          const batchOutput = Array.isArray(output);
          if (
            batchOutput &&
            (output.length < 1 ||
              output.length > 64 ||
              (pin && !options?.activity))
          )
            throw denied();
          const payload = batchOutput
            ? { frames: output, ...(streamId && { streamId }) }
            : { frame: output };
          const wrapped = envelope + ',' + JSON.stringify(payload).slice(1);
          const receipt =
            pin &&
            JSON.stringify({
              id: pin.id,
              observedMs: pin.observedMs,
              remainingMs: pin.validForMs,
              ...(pin.modelDisclosure && {
                modelDisclosure: pin.modelDisclosure,
              }),
              streamId,
              ...(options?.activity && { activity: true }),
            });
          const enqueue = () => {
            if (
              dependencies.owner() !== owner ||
              peers.get(scope.accountId) !== ws ||
              ws.readyState !== WebSocket.OPEN
            )
              throw unavailable();
            if (pin && performance.now() >= pin.deadline)
              throw new FollowPublicationUnavailable('follow-pin-expired');
            // Web measures the original Guest hold from its own claim ACK.
            sendStarted = performance.now();
            if (receipt) {
              sent = send(wrapped.slice(0, -1) + ',"pin":' + receipt + '}');
            } else {
              sent = send(wrapped);
            }
            enqueueMs = performance.now() - sendStarted;
            void sent.catch(() => {});
          };
          const isolate =
            !options?.followTerminal && Boolean(streamId || options?.directory);
          const publishAccount = (
            publication: DEntryAccountPublication,
            claimToken: string,
            signal: AbortSignal,
            write: () => void,
            terminal?: true,
          ) =>
            publishDEntryAccountSocketOutput(
              publishAccountOutput,
              { ...publication, modelDisclosure: undefined },
              claimToken,
              signal,
              write,
              terminal,
              {
                timing,
                ...(pin && { pinned: true }),
                ...(isolate && { isolate: true }),
              },
            );
          pgStarted = performance.now();
          if (pin) {
            const remaining = Math.floor(pin.deadline - performance.now());
            if (remaining <= 0)
              throw new FollowPublicationUnavailable('follow-pin-expired');
            const expiry = new FollowPublicationUnavailable(
              'follow-pin-expired',
            );
            const expiring = AbortSignal.timeout(remaining);
            const pinned = AbortSignal.any([delivery, expiring]);
            await publishAccount(proof, token, pinned, enqueue).catch(
              (error: unknown) => {
                if (
                  sent === undefined &&
                  expiring.aborted &&
                  error === expiring.reason
                )
                  throw expiry;
                throw error;
              },
            );
          } else
            await publishAccount(
              proof,
              token,
              delivery,
              enqueue,
              options?.followTerminal ? true : undefined,
            );
          await sent;
        } catch (cause) {
          if (pin && sent === undefined) releaseFrameClaim(pin.id);
          const error =
            sent === undefined &&
            typeof frame === 'function' &&
            (cause instanceof DEntryAccountHostLeaseBusy ||
              (cause instanceof DEntryAccountPublicationUnavailable &&
                cause.reason === 'host-busy'))
              ? new FollowPublicationUnavailable('follow-host-busy')
              : cause;
          const remote = remoteErrorOf(error);
          const guestStreamFailure =
            stage === 'follow-claim' && remote?.code === 'remote-access/denied';
          const staleModel =
            (error instanceof DEntryAccountPublicationStale ||
              error instanceof DEntryAccountModelPolicyBusy) &&
            sources.some(
              ({ modelSelectionRevision }) =>
                modelSelectionRevision !== undefined,
            );
          const isolatedStreamLoss =
            Boolean(streamId) &&
            !options?.followTerminal &&
            sent === undefined &&
            (error instanceof DEntryAccountPublicationSourceDenied ||
              error instanceof DEntryA2WriteFrozenError ||
              error instanceof FollowPublicationUnavailable ||
              error instanceof DEntryAccountPublicationUnavailable ||
              staleModel ||
              Boolean(guestStreamFailure));
          const staleDirectory =
            options?.directory === true &&
            sent === undefined &&
            (error instanceof DEntryAccountPublicationSourceDenied ||
              error instanceof DEntryAccountPublicationUnavailable);
          if (!delivery.aborted || sent !== undefined) {
            console.info('[d-entry] account publication failed', {
              hop: 'worker',
              connectionRef,
              streamRef:
                streamId &&
                createHash('sha256')
                  .update(connectionRef)
                  .update(streamId)
                  .digest('hex')
                  .slice(0, 16),
              stage:
                error instanceof FollowPublicationUnavailable
                  ? error.stage
                  : stage,
              budgetConsumedMs: Math.round(performance.now() - started),
              ...(typeof frame === 'function' && { claimTiming }),
              ...(pgStarted !== undefined && {
                pgElapsedMs: Math.round(
                  (sendStarted ?? performance.now()) - pgStarted,
                ),
                ...timing,
              }),
              enqueueMs,
              failure:
                cause instanceof DEntryAccountPublicationUnavailable
                  ? cause.reason
                  : (remote?.code ??
                    (cause instanceof Error ? cause.name : typeof cause)),
              sqlState: databaseErrorCode(
                cause instanceof DEntryAccountPublicationUnavailable
                  ? cause.cause
                  : cause,
              ),
              enqueued: sent !== undefined,
              isolated: isolatedStreamLoss || staleDirectory,
              status: muxFailureStatus(error),
            });
          }
          if (
            options?.activity &&
            isolatedStreamLoss &&
            !(error instanceof DEntryAccountPublicationUnavailable) &&
            (!guestStreamFailure || remote?.code === 'remote-access/denied')
          )
            return;
          // Only unsent source observations can be retried while the account
          // socket continues. The caller must obtain a fresh projection.
          if (
            !isolatedStreamLoss &&
            !staleDirectory &&
            (!delivery.aborted || sent !== undefined) &&
            ws.readyState === WebSocket.OPEN
          ) {
            closeMux('publication', muxFailureStatus(error), admitted.revoked);
            stop.abort(error);
          }
          throw error;
        }
      }
      async function sendPinned(
        sources: DEntryAccountPublicationSource[],
        caller: AbortSignal,
        claim: FrameClaim,
        streamId: string,
        mode?: 'activity',
      ) {
        using delivery = createLinkedAbortSignal([active, caller]);
        await publishFrame(
          claim,
          delivery.signal,
          sources,
          streamId,
          undefined,
          mode === 'activity' ? { activity: true } : undefined,
        );
      }
      async function finishFollow(value: string, caller: AbortSignal) {
        const frame = parseRemoteStreamServerMessage(value);
        if (frame.type !== 'end' && frame.type !== 'error') throw denied();
        using delivery = createLinkedAbortSignal([active, caller]);
        await publishFrame(
          value,
          delivery.signal,
          [],
          frame.streamId,
          undefined,
          {
            followTerminal: true,
          },
        );
      }
      async function sendBatch(
        frames: readonly string[],
        caller?: AbortSignal,
        sources?: DEntryAccountPublicationSource[],
        streamId?: string,
      ) {
        using deliveryLink = caller
          ? createLinkedAbortSignal([active, caller])
          : undefined;
        const delivery = deliveryLink?.signal ?? active;
        if (!sources || !frames.length || frames.length > 64) throw denied();
        for (const frame of frames)
          if (frame.startsWith(accountFramePrefix)) throw denied();
        await publishFrame(frames, delivery, sources, streamId);
      }
      async function sendPinnedDelegation(
        sources: DEntryAccountPublicationSource[],
        caller: AbortSignal,
        claim: FrameClaim,
        delegation: {
          delegation: NonNullable<DEntryAccountPublication['delegation']>;
          delegationTeam?: NonNullable<
            DEntryAccountPublication['delegationTeam']
          >;
        },
        streamId: string,
      ) {
        using delivery = createLinkedAbortSignal([active, caller]);
        await publishFrame(
          claim,
          delivery.signal,
          sources,
          streamId,
          delegation,
        );
      }
      let repairingDirectory:
        Promise<DEntryAccountDirectory | null> | undefined;
      let directoryInvalidation = 0;
      let directoryNeedsRepair = false;
      const readDirectory = (reading: AbortSignal) =>
        admitted.projectDirectory?.(initial, reading) ??
        admitted.directory(initial, reading);
      async function sendDirectory(
        snapshot: DEntryAccountDirectory,
        delivery: AbortSignal,
      ) {
        const login = publicationPeer
          ? initial
          : await current(delivery, { observe: true });
        const directory = accountDirectorySchema.parse(snapshot);
        assertDirectory(directory, scope, login.actor.id, admitted.vmId);
        const frame =
          accountFramePrefix +
          JSON.stringify({
            type: 'directory',
            directory,
            ...(brandMediaConnectionId && { brandMediaConnectionId }),
            ...(scope.displaySnapshots &&
              captured.owner && {
                hostGeneration: captured.owner.host.generation,
              }),
          });
        if (publicationPeer)
          await publishFrame(
            frame,
            delivery,
            accountDirectoryPublicationSources(directory),
            undefined,
            undefined,
            { directory: true },
          );
        else await send(frame);
        if (!directory.taskStatusFor) admitted.didPublishDirectory?.(directory);
        return directory;
      }
      function repairDirectory() {
        directoryInvalidation++;
        directoryNeedsRepair = true;
        return (repairingDirectory ??= (async () => {
          using budget = createLinkedAbortSignal([active], {
            timeoutMs: 5_000,
          });
          const checking = budget.signal;
          try {
            for (;;) {
              checking.throwIfAborted();
              const mark = directoryInvalidation;
              const fresh = await awaitAccountAuthorityRead(
                checking,
                readDirectory,
              );
              if (directoryInvalidation !== mark) continue;
              try {
                const published = await sendDirectory(fresh, checking);
                if (directoryInvalidation === mark) {
                  directoryNeedsRepair = false;
                  return published;
                }
              } catch (error) {
                if (!(error instanceof DEntryAccountPublicationUnavailable))
                  throw error;
                await delay(100, undefined, { signal: checking, ref: false });
              }
            }
          } catch (error) {
            if (
              !active.aborted &&
              (error instanceof AccountAuthorityReadDeadline ||
                (checking.aborted &&
                  (error === checking.reason ||
                    (error instanceof Error &&
                      error.cause === checking.reason))))
            )
              return null;
            throw error;
          }
        })().finally(() => {
          repairingDirectory = undefined;
        }));
      }
      async function directoryFailure(error: unknown) {
        const failure = needsBrowserDenialProof(error)
          ? await admission!
              .explainAuthorityDenial(active)
              .catch((cause: unknown) => cause)
          : error;
        if (!active.aborted && ws.readyState === WebSocket.OPEN) {
          closeMux('directory', muxFailureStatus(failure), admitted.revoked);
          stop.abort(failure);
        }
        return failure;
      }
      async function publish(
        value: DEntryAccountDirectory | Promise<DEntryAccountDirectory>,
      ) {
        try {
          const snapshot = await value;
          if (directoryNeedsRepair) return await repairDirectory();
          try {
            return await sendDirectory(snapshot, active);
          } catch (error) {
            if (
              !publicationPeer ||
              active.aborted ||
              !(
                error instanceof DEntryAccountPublicationSourceDenied ||
                error instanceof DEntryAccountPublicationUnavailable
              )
            )
              throw error;
            return await repairDirectory();
          }
        } catch (error) {
          throw await directoryFailure(error);
        }
      }
      const incoming = (async function* () {
        for await (const [data, binary] of stream) {
          if (binary || !Buffer.isBuffer(data)) throw denied();
          active.throwIfAborted();
          // Opens and input are checked by the owning stream. Cancel can
          // always stop this socket's own stream while a proof is pending.
          yield parseRemoteStreamClientMessage(data.toString('utf8'));
        }
      })();
      service.addEventListener('abort', onStop, { once: true });
      if (browserPresence) ws.on('ping', onPing);
      if (publicationPeer) ws.on('ping', onClaim);
      admitted.revoked.addEventListener('abort', onRevoke, { once: true });
      if (admitted.revoked.aborted) onRevoke();
      try {
        const firstDirectory = await publish(
          awaitAccountAuthorityRead(active, readDirectory),
        );
        if (!firstDirectory) {
          // No navigation ticket reached Web. A half-open mux cannot admit
          // any selection, so let the browser recover the opening connection.
          firstCloseCause ??= 'directory-admission-unavailable';
          if (ws.readyState === WebSocket.OPEN) ws.close(1012);
          return;
        }
        await admitted.mux({
          signal: active,
          current: currentOrClose,
          incoming,
          publish,
          ...(publicationPeer && {
            publication: true as const,
            sendBatch,
            sendPinned,
            sendPinnedDelegation,
            finishFollow,
          }),
          async send(
            frame,
            assertObserved,
            caller,
            publish,
            sources,
            streamId,
            modelDisclosure,
          ) {
            using deliveryLink = caller
              ? createLinkedAbortSignal([active, caller])
              : undefined;
            const delivery = deliveryLink?.signal ?? active;
            if (publicationPeer) {
              if (!sources || publish || assertObserved) throw denied();
              await publishFrame(
                frame,
                delivery,
                sources,
                streamId,
                undefined,
                modelDisclosure ? { modelDisclosure } : undefined,
              );
              return;
            }
            if (modelDisclosure) throw denied();
            if (!assertObserved)
              await currentOrClose(delivery, { observe: true });
            if (frame.startsWith(accountFramePrefix)) throw denied();
            const write = () => {
              delivery.throwIfAborted();
              if (dependencies.owner() !== owner) throw unavailable();
              assertObserved?.();
              return send(frame);
            };
            if (!publish) return await write();
            let pending: Promise<void> | undefined;
            await publish(() => {
              pending = write();
              // Observe a transport failure while the read transaction is
              // still releasing its locks.
              void pending.catch(() => {});
            });
            if (!pending) throw denied();
            await pending;
          },
        });
      } finally {
        stop.abort();
        ws.off('ping', onPing);
        ws.off('ping', onClaim);
        pendingClaims.clear();
        presenceStop.abort();
        service.removeEventListener('abort', onStop);
        admitted.revoked.removeEventListener('abort', onRevoke);
        await checkingPresence;
        await repairingDirectory?.catch(() => {});
        await stream.return?.();
      }
    } catch (error) {
      const { peer } = connection;
      const status = dEntryHttpProblem(error).status;
      if (!peer) {
        if (!socket.destroyed)
          socket.end(
            'HTTP/1.1 ' +
              status +
              ' Account Workbench\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
          );
      } else closeMux('mux', muxFailureStatus(error), document?.revoked);
    } finally {
      // An in-flight select can still observe this peer after mux exits.
      stop.abort();
      admission?.[Symbol.dispose]();
      const { peer } = connection;
      if (document && peer && peers.get(document.scope.accountId) === peer) {
        if (peer.readyState === WebSocket.OPEN) peer.close();
        const grant = navigationPeers.get(peer);
        if (grant) await waitForNavigationPublication(grant);
        peers.delete(document.scope.accountId);
        if (navigationPeers.delete(peer)) peerEpochs.set(document, ++peerEpoch);
        document.setConnected?.(false);
      }
      socket.off('close', joined).off('error', joined);
    }
  }

  return {
    handle: (
      request: IncomingMessage,
      response: ServerResponse,
      stopping = false,
    ) =>
      track(
        publicationCapture.run({ sources: [] }, () =>
          handle(request, response, stopping),
        ),
      ),
    matches,
    upgrade: (
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      stopping = false,
    ) => track(upgrade(request, socket, head, stopping)),
    async close() {
      const clear = closeUpgradeTransports(wss, sockets);
      closing.abort();
      try {
        await Promise.allSettled([...pending]);
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        // Pending handshakes never entered wss.clients.
        for (const socket of sockets) socket.destroy();
      } finally {
        clear();
      }
    },
  };
}
