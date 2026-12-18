import { once } from 'node:events';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  PLATFORM_WORK_MODEL_LABELS,
  DEntryGoalMutationSchema,
  DEntryModelDisclosureSchema,
  accountAntCollabEndpointSchema,
  accountAntCollabRootProofSchema,
  accountAntCollabStateSchema,
  accountDraftModelCatalogEndpoint,
  accountDraftModelCatalogInput,
  accountDraftModelCatalogResult,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  dEntryModelProjectionKeys,
  DEntryPageRpcRequestSchema,
  projectDEntryModelHistory,
  sameDEntryIdentity,
  type DEntryAccountDirectory,
  type DEntryIdentity,
  type DEntryModelDisclosure,
  UuidSchema,
  type RequestContext,
} from '@allrice/contracts';
import type {
  DEntryPageInput,
  DEntryPrincipalControlScope,
  DEntryScopeIssue,
} from '@allrice/d-entry-principal/types';
import {
  accountDirectoryPublicationSources,
  accountPublicationClaimMaxMs,
  accountPublicationPinMaxMs,
  assertDEntryAccountActiveRootOpen,
  createDEntryAccountReadBudget,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryAccountModelPolicyBusy,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountPublicationStale,
  DEntryAccountPublicationUnavailable,
  type DEntryAccountPublicationSource,
  DEntryDelegationHistoryUnavailable,
  getDatabase,
  hasDEntryAccountSourcesA2Freeze,
  readDEntryAccountDirectory,
  readDEntryAccountModelSelection,
  readDEntryDelegationTeam,
  publishDEntryAccountHistoryCatalog,
  readDEntryEmployeeSessionOriginWithRoot,
  readDEntryEmployeeSessionOriginsWithRoots,
  requireDEntryAccountSessionChangeRoot,
  saveDEntryAccountModelSelection,
  subscribeDEntryScopedChanges,
  waitForDEntryAccountRead,
  watchDEntryNativeAuthority,
  watchDEntryPrincipalAuthority,
  withDatabaseShortRead,
  writeDEntryAccountSessionMetadata,
} from '@allrice/database';
import {
  isRemoteEventClientId,
  REMOTE_EVENT_STREAM_PAYLOAD,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { TYPERT_REMOTE as JOB_REMOTE } from '@deepseek-ai/dsh-api-job-controller/remote';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { TYPERT_REMOTE as TYPERT_COMMANDS } from '@deepseek-ai/dsh-commands/remote';
import { TYPERT_REMOTE as TYPERT_GOAL } from '@deepseek-ai/dsh-goal/remote';
import { TYPERT_REMOTE as TYPERT_SCHEDULE } from '@deepseek-ai/dsh-schedule/remote';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import {
  isRemoteJsonValue,
  RemoteError,
  remoteErrorOf,
} from '@deepseek-ai/dsh-typert-protocol';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { z } from 'zod';
import {
  awaitAccountAuthorityRead,
  openAccountStreamAuthority,
} from '../d-entry/account-stream-authority.js';
import { FollowAuthorityPending } from '../d-entry/follow-authority.js';
import {
  buildDEntryAccountDelegationTeamPublication,
  captureDEntryAccountDelegationPublication,
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
  captureDEntryModelDisclosure,
  hasDEntryAccountPublicationCapture,
  type DEntryAccountDelegationTeamPublication,
  type DEntryAccountDocument,
} from '../d-entry/account-workbench-http.js';
import type { OpenAccountNativeCarrier } from '../d-entry/account-workbench-owner.js';
import {
  controlTitleTargets,
  snapshotTitleTarget,
} from '../d-entry/native-title.js';
import {
  authorizeDEntryNativeInvocation,
  parseDEntryNativeInvocation,
} from '../d-entry/native-invocation.js';
import {
  encodeResult,
  encodeScopedResult,
} from '../d-entry/principal-page-rpc.js';
import { terminalCreateUnallocated } from '../d-entry/principal-control.js';
import { pageRemoteFailure } from '../d-entry/principal-profile-mux.js';
import {
  holdReleasedProfile,
  readWorkerEmployeeWebSeal,
} from '../d-entry/released-profile.js';
import { scheduleEndpoints } from '../d-entry/schedules.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import { awaitAccountVmShortRead } from '../person-vm/model-authorization/authority-read.js';
import { sameModelRoute } from '@allrice/model-gateway';
import { readTeamTaskPluginGrant } from '@allrice/database/team-task-plugin';
import {
  accountModelSelectionEnabled,
  pinnedAccountModelRoute,
  readAccountModelSelection,
  readAccountModelChoices,
} from './account-model-selection.js';
import { readProductionAccountSchedule } from './production-account-schedules.js';
import type { createProductionStageAAccountControl } from './production-account-control.js';
import {
  accountRpcFailures,
  accountPresentationInvalidationArgs,
  accountPresentationMutationArgs,
  accountPresentationNamespace,
  renameAccountSession,
  writeAccountPresentation,
} from './account-presentation-rpc.js';

import {
  accountTerminalInput,
  accountTerminalUplink,
  accountTerminalRequest,
  isAccountTerminalEndpoint,
} from './account-terminal-rpc.js';
import {
  accountOfficePreviewRequest,
  accountPreviewPath,
  accountPreviewRequest,
  accountPreviewResult,
  isAccountOfficePreviewEndpoint,
  isAccountPreviewEndpoint,
} from './account-workspace-preview.js';
import { accountResponseGuard } from './account-response-guard.js';
import { accountDirectoryRequest } from './account-workspace-sidebar.js';

const denied = () => new DataAccessError('authorization_denied');
function rpcFailure(rpcId: string, error: unknown) {
  const result = Response.json({
    type: 'server-response',
    rpcId,
    result: { ok: false, error: pageRemoteFailure(error) },
  });
  accountRpcFailures.set(result, error);
  return result;
}
const jsonObject = z.record(z.string(), z.json());
const jsonRows = z.array(jsonObject);
const ids = z.array(z.string());
const jobList = JOB_REMOTE.methods['job/list'];
const jobListArgs = jobList.input({ strict: true }).create();
const jobListResult = jobList.result.create();
const stopTurn = TYPERT_REMOTE.methods['session/cancel'];
const stopTurnInput = stopTurn.input({ strict: true }).create();
const stopTurnResult = stopTurn.result.create();
const stopRequestId = z.string().min(1).max(128);
const stopRequestLimit = 1024;
const noArgs = z.strictObject({ args: z.strictObject({}) });
const accountCommands = new Set(['file', 'model']);
const commandCatalogRows = z.array(z.record(z.string(), z.json()));
const commandCatalogArgs = z.strictObject({
  agentId: z.string().min(1).max(256),
});
const localeMutationArgs = z.strictObject({
  ns: z.literal('locale'),
  ops: z.tuple([
    z.strictObject({
      op: z.literal('set'),
      path: z.tuple([z.literal('preference')]),
      value: z.string().min(1).max(64),
    }),
  ]),
  expectedRevision: z.int().nonnegative().optional(),
});
const presentationCorrection = {
  'ui-theme': 'Use a supported appearance or typography setting.',
  'ui-chat':
    'Use compact, standard, detailed or verbose for transcriptView, completion or next-input for collapseTiming, or compact or detailed for performanceUsage.',
  'ui-conversation': 'Set busyEnter to queue.',
  'ui-settings': 'Set enabled to a boolean.',
};
const goalCommandPlan = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mutation'),
    mutation: DEntryGoalMutationSchema,
  }),
  z.strictObject({
    kind: z.literal('pause'),
    expected: z.strictObject({ id: z.string(), revision: z.int().positive() }),
  }),
  z.strictObject({
    kind: z.literal('clear'),
    expected: z.strictObject({ id: z.string(), revision: z.int().positive() }),
  }),
  z.strictObject({
    kind: z.literal('native-result'),
    value: z.json().optional(),
  }),
]);
const streamEndpoints = new Set([
  '$events',
  'session/control',
  'session/follow',
  'workspace/follow',
  'remoteAccess/follow',
]);
const focusedCatalogStreams = new Set([
  '$events',
  'session/control',
  'workspace/follow',
]);
const readSession = new Set([
  'session/attachment',
  'session/page',
  'session/projections',
  'skills/list',
]);
const delegationHistoryReads = new Set([
  'session/follow',
  'session/page',
  'session/attachment',
]);
const metadata = new Set([
  'session/list',
  'session/modelCatalog',
  'settings/describe',
  'settings/read',
]);
const sessionEvents = new Set([
  'api-session/removed',
  'api-session/status',
  'api-session/activity',
  'api-session/error',
]);
const nativeStatusArgs = z.tuple([z.string().min(1), z.boolean()]);
const nativeRemovalArgs = z.tuple([z.string().min(1)]);
const nativeSettledTimingFrame = z.object({
  type: z.literal('projection'),
  key: z.literal('subagentTiming'),
  value: z.object({
    active: z.undefined().optional(),
    lastTurnCompleted: z.boolean(),
  }),
  seq: z.int().nonnegative(),
});
const scheduleChanged = { type: 'emit', event: 'schedule/changed', args: [] };
const nativeSessionList = TYPERT_REMOTE.methods['session/list'].result.create();
type NativeSessionRow = ReturnType<
  typeof nativeSessionList.parse
>['items'][number];
type AccountRoot = DEntryAccountDirectory['roots'][number];

function rootSource(root: AccountRoot): DEntryAccountPublicationSource {
  return {
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    nativeSessionId: root.nativeSessionId,
    nativeWorkspaceId: root.nativeWorkspaceId,
  };
}

function catalogEventSession(frame: Record<string, JsonValue>) {
  if (typeof frame.event !== 'string' || !Array.isArray(frame.args)) return;
  const id =
    frame.event === 'api-session/added'
      ? jsonObject.parse(frame.args[0]).sessionId
      : sessionEvents.has(frame.event)
        ? frame.args[0]
        : undefined;
  return typeof id === 'string' ? id : undefined;
}

function workspaceTargets(value: unknown) {
  const frame = jsonObject.parse(value);
  const sessions = new Set<string>();
  const workspaces = new Set<string>();
  const collectSessions = (raw: unknown) => {
    for (const id of ids.parse(raw)) sessions.add(id);
  };
  const collectWorkspace = (row: Record<string, JsonValue>) => {
    workspaces.add(z.string().parse(row.workspaceId));
    collectSessions(row.sessionIds);
  };
  switch (frame.type) {
    case 'baseline':
    case 'replace': {
      const state = jsonObject.parse(frame.value);
      for (const row of jsonRows.parse(state.items)) collectWorkspace(row);
      collectSessions(state.archivedSessionIds);
      collectSessions(state.pinnedSessionIds);
      break;
    }
    case 'upsert':
      collectWorkspace(jsonObject.parse(frame.workspace));
      break;
    case 'remove':
      workspaces.add(z.string().parse(frame.workspaceId));
      break;
    case 'order':
      for (const id of ids.parse(frame.workspaceIds)) workspaces.add(id);
      break;
    case 'archived':
      collectSessions(frame.archivedSessionIds);
      break;
    case 'pinned':
      collectSessions(frame.pinnedSessionIds);
      break;
    default:
      throw denied();
  }
  return { sessions, workspaces };
}

function workspacePublicationSources(
  value: JsonValue,
  roots: readonly AccountRoot[],
) {
  const { sessions, workspaces } = workspaceTargets(value);
  // DSH grants access to Workspaces separately from Sessions. The
  // directory binds each native Workspace to its enrolled employee on
  // this Host. Prove that employee for Workspace metadata and prove
  // every Session explicitly named in the frame.
  const sources: DEntryAccountPublicationSource[] = [];
  const employees = new Set<string>();
  for (const root of roots) {
    if (sessions.has(root.nativeSessionId)) {
      sources.push(rootSource(root));
      employees.add(root.employeeInstanceId);
    }
  }
  for (const root of roots) {
    if (
      workspaces.has(root.nativeWorkspaceId) &&
      !employees.has(root.employeeInstanceId)
    ) {
      sources.push({ employeeInstanceId: root.employeeInstanceId });
      employees.add(root.employeeInstanceId);
    }
  }
  return sources;
}

function catalogSessions(endpoint: string, value: unknown) {
  const frame = jsonObject.parse(value);
  if (endpoint === '$events') {
    const id = catalogEventSession(frame);
    return id === undefined ? [] : [id];
  }
  if (endpoint === 'session/control') {
    return frame.type === 'baseline'
      ? Object.keys(jsonObject.parse(jsonObject.parse(frame.value).projections))
      : typeof frame.sessionId === 'string'
        ? [frame.sessionId]
        : [];
  }
  if (endpoint === 'remoteAccess/follow') {
    const resources =
      frame.type === 'baseline'
        ? jsonRows.parse(frame.grants).map((grant) => grant.resource)
        : [
            frame.type === 'upsert'
              ? jsonObject.parse(frame.grant).resource
              : frame.resource,
          ];
    return resources.flatMap((raw) => {
      const resource = jsonObject.parse(raw);
      return resource.kind === 'session' && typeof resource.id === 'string'
        ? [resource.id]
        : [];
    });
  }
  throw denied();
}

function sameActivityParent(
  prior: AccountRoot | undefined,
  current: AccountRoot | undefined,
) {
  return (
    current &&
    prior?.nativeSessionId === current.nativeSessionId &&
    prior.threadId === current.threadId &&
    prior.employeeInstanceId === current.employeeInstanceId &&
    prior.nativeWorkspaceId === current.nativeWorkspaceId
  );
}

function subagentActivityRow(
  item: NativeSessionRow,
  parentSessionId: NonNullable<NativeSessionRow['parentSessionId']>,
) {
  const hints = item.projections;
  const { tokenUsage, subagentTiming, subagentCatalog } = hints?.values ?? {};
  const values = {
    ...(tokenUsage !== undefined && { tokenUsage: z.json().parse(tokenUsage) }),
    ...(subagentTiming !== undefined && {
      subagentTiming: { ...subagentTiming },
    }),
    // An empty native catalog proves a leaf. Never expose another level of
    // descendants through an ordinary root's direct-child grant.
    ...(subagentCatalog?.length === 0 && { subagentCatalog: [] }),
  } satisfies Record<string, JsonValue>;
  return {
    sessionId: item.sessionId,
    parentSessionId,
    origin: 'subagent' as const,
    running: item.running,
    agentAvailable: item.agentAvailable,
    blank: item.blank,
    updatedAt: item.updatedAt,
    ...(item.formatStatus && { formatStatus: item.formatStatus }),
    ...(hints &&
      Object.keys(values).length && { projections: { ...hints, values } }),
  };
}

export function projectAccountJobRows(
  value: unknown,
  sessionId: string,
): JsonValue {
  const { jobs } = jobListResult.parse(value);
  return z.json().parse({
    type: 'rows',
    jobs: jobs.flatMap((job) =>
      job.owner === sessionId
        ? [
            {
              ...job,
              output: {
                total: job.output.total,
                earliest: job.output.earliest,
              },
            },
          ]
        : [],
    ),
  });
}

function catalogProjectionValues<T extends Record<string, JsonValue>>(
  values: T,
) {
  // A catalog can span multiple roots. The exact session's follow and
  // projection entry points carry the source proof for model-derived values.
  if (!dEntryModelProjectionKeys.some((key) => Object.hasOwn(values, key)))
    return values;
  const catalog = { ...values };
  for (const key of dEntryModelProjectionKeys) delete catalog[key];
  return catalog;
}

/** A native Workspace directory is Host-wide. Project it against active A1
 * origins and the current browser's AllRice workspace on every disclosure. */
export function projectAccountCatalog(
  endpoint: string,
  value: unknown,
  directory: Pick<DEntryAccountDirectory, 'roots'>,
  usesManagedModel?: (sessionId: string) => boolean,
  delegationSessions?: ReadonlySet<string>,
  checkedModelBaseline = false,
): JsonValue | undefined {
  if (
    endpoint === '$events' &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'type' in value &&
    value.type === 'ready'
  ) {
    const clientId = 'clientId' in value ? value.clientId : undefined;
    const host = 'host' in value ? value.host : undefined;
    // Match the rc.2 browser's generation handshake before normalizing JSON.
    if (
      Reflect.ownKeys(value).length !== 3 ||
      !['type', 'clientId', 'host'].every((key) => Object.hasOwn(value, key)) ||
      !isRemoteEventClientId(clientId) ||
      !host ||
      typeof host !== 'object' ||
      Array.isArray(host) ||
      Reflect.ownKeys(host).length !== 1 ||
      !Object.hasOwn(host, 'home') ||
      !('home' in host) ||
      typeof host.home !== 'string'
    )
      throw denied();
    return { type: value.type, clientId, host: { home: host.home } };
  }
  const allowedSessions = new Set(
    directory.roots.map((root) => root.nativeSessionId),
  );
  const allowedWorkspaces = new Set(
    directory.roots.map((root) => root.nativeWorkspaceId),
  );
  const filterSessions = (value: unknown) =>
    ids.parse(value).filter((id) => allowedSessions.has(id));
  const workspace = (row: Record<string, JsonValue>) =>
    typeof row.workspaceId === 'string' &&
    allowedWorkspaces.has(row.workspaceId)
      ? { ...row, sessionIds: filterSessions(row.sessionIds) }
      : undefined;
  const hasSession = (id: unknown) =>
    typeof id === 'string' && allowedSessions.has(id);
  const frame = jsonObject.parse(value);
  function catalogProjections(projection: JsonValue) {
    const block = jsonObject.parse(projection);
    const values = jsonObject.parse(block.values);
    const catalog = catalogProjectionValues(values);
    if (catalog === values) return projection;
    return {
      ...block,
      values: catalog,
    };
  }
  function catalogRow(row: Record<string, JsonValue>) {
    return row.projections
      ? { ...row, projections: catalogProjections(row.projections) }
      : row;
  }
  if (
    endpoint === '$events' &&
    frame.type === 'emit' &&
    frame.event === 'settings/document-updated'
  ) {
    const args = accountPresentationInvalidationArgs.safeParse(frame.args);
    if (args.success)
      return { type: 'emit', event: frame.event, args: args.data };
  }
  if (endpoint === 'session/list') {
    return {
      items: jsonRows
        .parse(frame.items)
        .filter(
          (item) =>
            hasSession(item.sessionId) ||
            (typeof item.sessionId === 'string' &&
              delegationSessions?.has(item.sessionId)),
        )
        .map(catalogRow),
    };
  }
  if (endpoint === 'session/control') {
    const managedNext = (selection: unknown) => ({
      ...jsonObject.parse(selection),
      next: null,
    });
    if (frame.type === 'projection') {
      if (typeof frame.sessionId !== 'string' || !hasSession(frame.sessionId))
        return undefined;
      // For managed roots the Worker supplies the current choice. Keep
      // lastUsed and the native sequence for historical display.
      return frame.key === 'modelSelection' &&
        usesManagedModel?.(frame.sessionId)
        ? { ...frame, value: managedNext(frame.value) }
        : frame;
    }
    if (frame.type !== 'baseline') throw denied();
    const { projections } = jsonObject.parse(frame.value);
    return {
      type: 'baseline',
      value: {
        projections: Object.fromEntries(
          Object.entries(jsonObject.parse(projections))
            .filter(([id]) => hasSession(id))
            .map(([id, raw]) => {
              const projection = checkedModelBaseline
                ? raw
                : catalogProjections(raw);
              if (!usesManagedModel?.(id)) return [id, projection];
              const snapshot = jsonObject.parse(projection);
              const values = jsonObject.parse(snapshot.values);
              return values.modelSelection === undefined
                ? [id, projection]
                : [
                    id,
                    {
                      ...snapshot,
                      values: {
                        ...values,
                        modelSelection: managedNext(values.modelSelection),
                      },
                    },
                  ];
            }),
        ),
      },
    };
  }
  if (endpoint === 'workspace/follow') {
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        const state = jsonObject.parse(frame.value);
        return {
          type: frame.type,
          value: {
            items: jsonRows
              .parse(state.items)
              .flatMap((row) => workspace(row) ?? []),
            archivedSessionIds: filterSessions(state.archivedSessionIds),
            pinnedSessionIds: filterSessions(state.pinnedSessionIds),
          },
        };
      }
      case 'upsert': {
        const row = workspace(jsonObject.parse(frame.workspace));
        return row ? { type: 'upsert', workspace: row } : undefined;
      }
      case 'remove':
        return typeof frame.workspaceId === 'string' &&
          allowedWorkspaces.has(frame.workspaceId)
          ? frame
          : undefined;
      case 'order':
        return {
          type: 'order',
          workspaceIds: ids
            .parse(frame.workspaceIds)
            .filter((id) => allowedWorkspaces.has(id)),
        };
      case 'archived':
        return {
          type: 'archived',
          archivedSessionIds: filterSessions(frame.archivedSessionIds),
        };
      case 'pinned':
        return {
          type: 'pinned',
          pinnedSessionIds: filterSessions(frame.pinnedSessionIds),
        };
      default:
        throw denied();
    }
  }
  if (endpoint === 'remoteAccess/follow') {
    const allowed = (raw: unknown) => {
      const resource = jsonObject.parse(raw);
      return (
        resource.kind === 'global' ||
        (resource.kind === 'session' && hasSession(resource.id))
      );
    };
    const projectGrant = (raw: unknown) => {
      const grant = jsonObject.parse(raw);
      if (!allowed(grant.resource)) return undefined;
      if (!Array.isArray(grant.actions)) return grant;
      // Account A1 does not expose session/fork; strip it from remoteAccess
      // snapshots so native fork buttons stay aligned with the backend allowlist.
      return {
        ...grant,
        actions: grant.actions.filter((action) => action !== 'session/fork'),
      };
    };
    if (frame.type === 'baseline' && frame.owner === false)
      return {
        type: 'baseline',
        owner: false,
        grants: jsonRows.parse(frame.grants).flatMap((grant) => {
          const projected = projectGrant(grant);
          return projected ? [projected] : [];
        }),
      };
    if (frame.type === 'upsert') {
      const grant = projectGrant(frame.grant);
      return grant ? { ...frame, grant } : undefined;
    }
    if (frame.type === 'remove')
      return allowed(frame.resource) ? frame : undefined;
    throw denied();
  }
  if (endpoint === '$events') {
    if (
      frame.type !== 'emit' ||
      typeof frame.event !== 'string' ||
      !Array.isArray(frame.args)
    )
      throw denied();
    if (frame.event === 'settings/document-updated') {
      const [namespace, revision] = frame.args;
      return frame.args.length === 2 &&
        namespace === 'locale' &&
        typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0
        ? { type: 'emit', event: frame.event, args: [namespace, revision] }
        : undefined;
    }
    if (frame.event === 'schedule/changed')
      return frame.args.length === 0 ? scheduleChanged : undefined;
    if (!hasSession(catalogEventSession(frame))) return;
    if (frame.event === 'api-session/added' && frame.args[0])
      return {
        ...frame,
        args: [
          catalogRow(jsonObject.parse(frame.args[0])),
          ...frame.args.slice(1),
        ],
      };
    return frame;
  }
  throw denied();
}

export function createProductionAccountCarrier(
  openNativeDocument: ReturnType<
    typeof createProductionStageAAccountControl
  >['openNativeDocument'],
): OpenAccountNativeCarrier {
  const modelObservers = new Map<string, Set<(id: string) => void>>();
  type TerminalScopes = Map<
    string,
    Promise<{
      scope: DEntryPrincipalControlScope;
      scopeId: string;
      identity: DEntryIdentity;
      authorityRevoked: AbortSignal;
      observation?: Awaited<
        ReturnType<typeof watchDEntryNativeAuthority>
      >['observation'];
      isClosing(): boolean;
      operations: number;
      revision: number;
      owned: Set<string>;
      sweep(signal: AbortSignal): Promise<void>;
      close(): Promise<void>;
    }>
  >;
  // A replacement can authenticate the same Host generation. The original
  // carrier's unresolved scopes cannot authorize work on its replacement.
  const terminalScopesByOwner = new WeakMap<AbortSignal, TerminalScopes>();
  const terminalScopeRetiringByOwner = new WeakMap<
    AbortSignal,
    Map<string, Promise<void>>
  >();
  const activePreviews = new Map<string, number>();
  return async (input) => {
    const native = await openNativeDocument(input);
    const terminalScopes: TerminalScopes =
      terminalScopesByOwner.get(native.revoked) ?? new Map();
    terminalScopesByOwner.set(native.revoked, terminalScopes);
    const terminalScopeRetiring: Map<
      string,
      Promise<void>
    > = terminalScopeRetiringByOwner.get(native.revoked) ?? new Map();
    terminalScopeRetiringByOwner.set(native.revoked, terminalScopeRetiring);
    const closing = new AbortController();
    const revoked = createLinkedAbortSignal([
      native.revoked,
      closing.signal,
    ]).signal;
    const operations = new Set<Promise<unknown>>();
    let selection = input.initial;
    let activeDraftThreadId: string | undefined;
    const firstSelection = new AbortController();
    function requireSelection() {
      if (!selection) throw denied();
      return selection;
    }
    // The account document owns the RPC id across reconnects. An admitted
    // stop cannot be re-bound to another A4 occurrence, even after a lost
    // reply. Keep every marker until retirement instead of evicting old ids.
    const admittedStops = new Set<string>();
    const teamProofKey = randomBytes(32);
    const teamRootProof = (sessionId: string, grantEpoch: string) =>
      createHmac('sha256', teamProofKey)
        .update(JSON.stringify([sessionId, grantEpoch]))
        .digest('base64url');
    let teamCatalog:
      | {
          signal: AbortSignal;
          sessions: Set<string>;
          crossWorkspace: Set<string>;
        }
      | undefined;
    let goalSelection = new AbortController();
    const childCatalogObservers = new Set<(list: unknown) => void>();
    const selectionObservers = new Set<
      (catalogChanged: boolean, catalogOnly?: boolean) => void
    >();
    const scheduleObservers = new Set<() => void>();
    let publishedRoots = new Map<string, AccountRoot>();
    let publishedRevision = -1;
    let publicationVersion = 0;
    let notifiedPublicationVersion = -1;
    let publishedCursor: string | null | undefined;
    let selectionDirectoryRevision = -1;
    const modelOwner = native.host.generation;
    const localModelObservers = new Set<(id: string) => void>();
    // Keep Worker projections ahead of the native cursor across stream opens.
    let modelProjectionSequence = 2 ** 52;

    function publishModelChange(id: string, shared: boolean) {
      const observers = shared
        ? modelObservers.get(modelOwner)
        : localModelObservers;
      observers?.forEach((notify) => notify(id));
    }
    const stop = () => closing.abort(input.signal.reason);
    input.signal.addEventListener('abort', stop, { once: true });
    const verification = createLinkedAbortSignal([input.signal, revoked]);
    const verify = verification.signal;
    let held: Awaited<ReturnType<typeof holdReleasedProfile>>;
    try {
      const seal = await readWorkerEmployeeWebSeal(verify, 'account');
      held = await holdReleasedProfile(
        seal.directory,
        {
          revoked,
          verificationOwner: native.owner,
          readImmutableGraph: (signal) =>
            native.owner.readImmutableGraphFor(input.context, signal),
          readImmutableBundle: (reference, expectedBytes, signal) =>
            native.owner.readImmutableBundleFor(
              input.context,
              reference,
              expectedBytes,
              signal,
            ),
        },
        revoked,
        seal.manifestSha256,
      );
      verify.throwIfAborted();
    } catch (error) {
      closing.abort(error);
      throw error;
    } finally {
      input.signal.removeEventListener('abort', stop);
      verification.dispose();
    }

    function own<T>(operation: Promise<T>) {
      operations.add(operation);
      const done = () => operations.delete(operation);
      void operation.then(done, done);
      return operation;
    }

    function projectDirectory(
      context: RequestContext,
      tx: BusinessTransaction,
      signal: AbortSignal,
      anchor: AccountRoot | undefined,
      nativeSessionIds?: readonly string[],
    ) {
      const employeeInstanceId =
        anchor?.employeeInstanceId ?? input.draftEmployeeInstanceId;
      if (!employeeInstanceId) throw denied();
      return readDEntryAccountDirectory(
        context,
        anchor ?? { workspaceId: input.workspaceId, employeeInstanceId },
        native.host.vmId,
        signal,
        {
          ...(anchor ? { allowArchivedAnchor: true } : { draftStartup: true }),
          activeDraftThreadId:
            anchor?.threadId === activeDraftThreadId
              ? activeDraftThreadId
              : undefined,
          transaction: tx,
          nativeSessionIds,
        },
      );
    }

    async function directory(
      context: RequestContext,
      caller: AbortSignal,
      nativeSessionIds?: readonly string[],
      anchor = selection,
    ) {
      return awaitAccountAuthorityRead(caller, (signal) =>
        withDatabaseShortRead(
          signal,
          async (tx, active) => {
            await native.assertCurrent(context, active, tx);
            const value = await projectDirectory(
              context,
              tx,
              active,
              anchor,
              nativeSessionIds,
            );
            native.revoked.throwIfAborted();
            active.throwIfAborted();
            return value;
          },
          getDatabase(),
          { repeatableRead: true },
        ),
      );
    }

    async function muxDirectory(
      socket: Pick<Parameters<DEntryAccountDocument['mux']>[0], 'current'>,
      signal: AbortSignal,
      options?: { observe: true },
      nativeSessionIds?: readonly string[],
      anchor = selection,
    ) {
      let visible: Awaited<ReturnType<typeof directory>> | undefined;
      // Open and refresh already prove the browser and exact carrier. Keep
      // their directory projection in that SQL snapshot.
      const context = await socket.current(
        signal,
        options,
        async (login, tx, active) => {
          visible = await projectDirectory(
            login,
            tx,
            active,
            anchor,
            nativeSessionIds,
          );
        },
      );
      native.revoked.throwIfAborted();
      signal.throwIfAborted();
      return {
        context,
        visible:
          visible ??
          (await directory(context, signal, nativeSessionIds, anchor)),
      };
    }

    async function pin(
      context: RequestContext,
      target: Pick<
        AccountRoot,
        'workspaceId' | 'employeeInstanceId' | 'threadId' | 'nativeSessionId'
      >,
      signal: AbortSignal,
      checkCarrier?: true,
      options?: { a2WriteOpen?: true; captureSource?: boolean },
    ) {
      const check: [] | [(tx: BusinessTransaction) => Promise<void>] =
        checkCarrier ? [(tx) => native.assertCurrent(context, signal, tx)] : [];
      const facts = await requireDEntryAccountSessionChangeRoot(
        context,
        target,
        native.host,
        ...check,
      );
      signal.throwIfAborted();
      if (!facts || facts.rootNativeSessionId !== target.nativeSessionId)
        throw denied();
      if (options?.captureSource !== false)
        captureDEntryAccountPublicationSource(() => ({
          employeeInstanceId: facts.identity.employeeInstanceId,
          employeeRevision: facts.identity.employeeRevision,
          employeeVersionId: facts.identity.employeeVersionId,
          threadId: target.threadId,
          nativeSessionId: facts.rootNativeSessionId,
          ...(options?.a2WriteOpen && { a2WriteOpen: true as const }),
        }));
      return facts;
    }

    type Team = Awaited<ReturnType<typeof readDEntryDelegationTeam>>;
    const membersOf = (team: Team) => [team.lead, ...team.tasks];

    async function examineTeam(
      context: RequestContext,
      source: AccountRoot,
      focus: AbortSignal,
      signal: AbortSignal,
      targetThreadId: string,
    ) {
      using activeLink = createLinkedAbortSignal([signal, focus]);
      const active = activeLink.signal;
      const team = await readDEntryDelegationTeam(
        context,
        native.host,
        source.threadId,
        active,
        { targetThreadId },
      );
      active.throwIfAborted();
      return team;
    }

    async function sessionOriginWithRoot(
      resourceId: string,
      signal: AbortSignal,
    ) {
      const found = await readDEntryEmployeeSessionOriginWithRoot({
        organizationId: native.host.organizationId,
        personId: native.host.personId,
        vmId: native.host.vmId,
        nativeSessionId: resourceId,
      });
      signal.throwIfAborted();
      if (!found) throw denied();
      return found;
    }

    async function authorize(
      context: RequestContext,
      resourceId: string,
      signal: AbortSignal,
      teamThreadId?: string,
      checkCarrier?: true,
      visible?: Awaited<ReturnType<typeof directory>>,
    ) {
      const origin = await sessionOriginWithRoot(resourceId, signal);
      const found = origin.binding;
      const source = selection;
      const hint = teamCatalog;
      if (found.workspaceId !== input.workspaceId || teamThreadId) {
        if (
          !source ||
          teamThreadId !== source.threadId ||
          found.parentNativeSessionId !== null ||
          !hint ||
          hint.signal.aborted ||
          !hint.sessions.has(resourceId)
        )
          throw denied();
        const team = await examineTeam(
          context,
          source,
          hint.signal,
          signal,
          found.threadId,
        );
        const target = membersOf(team).find(
          (row) =>
            row.nativeSessionId === resourceId &&
            row.threadId === found.threadId &&
            row.employeeInstanceId === found.employeeInstanceId &&
            row.workspaceId === found.workspaceId &&
            row.threadId !== source.threadId,
        );
        if (!target) throw denied();
        const teamPublication = buildDEntryAccountDelegationTeamPublication(
          rootSource(source),
          team,
          { targetThreadId: target.threadId, a2WriteOpen: true },
        );
        const [proof, sourceProof] = await Promise.all([
          pin(
            { ...context, workspaceId: target.workspaceId },
            target,
            signal,
            undefined,
            { captureSource: false },
          ),
          pin(context, source, signal, undefined, { captureSource: false }),
        ]);
        hint.signal.throwIfAborted();
        captureDEntryAccountDelegationPublication(teamPublication);
        return {
          proof,
          target: found,
          root: { ...found, ...target },
          nativeSessionId: resourceId,
          rootNativeSessionId: resourceId,
          parentNativeSessionId: null,
          bindingRef: proof.rootOriginDigest,
          teamSource: hint.signal,
          teamIdentity: sourceProof.identity,
          teamPublication,
        };
      }
      const rootId = origin.rootNativeSessionId;
      if (!rootId) throw denied();
      const permitted = visible?.roots.some(
        (root) => root.nativeSessionId === rootId,
      )
        ? visible
        : await directory(context, signal, [rootId]);
      const root = sessionRootInDirectory(
        permitted,
        found,
        origin.rootNativeSessionId,
      );
      const proof = await pin(context, root, signal, checkCarrier);
      return {
        proof,
        target: found,
        root,
        nativeSessionId: found.nativeSessionId,
        rootNativeSessionId: root.nativeSessionId,
        parentNativeSessionId: found.parentNativeSessionId,
        bindingRef: proof.rootOriginDigest,
        teamSource: undefined,
        teamIdentity: undefined,
        teamPublication: undefined as
          DEntryAccountDelegationTeamPublication | undefined,
      };
    }

    function sessionRootInDirectory(
      permitted: Awaited<ReturnType<typeof directory>>,
      found: Awaited<ReturnType<typeof sessionOriginWithRoot>>['binding'],
      rootNativeSessionId: string | null,
    ) {
      const root = permitted.roots.find(
        (root) =>
          root.employeeInstanceId === found.employeeInstanceId &&
          root.threadId === found.threadId,
      );
      if (
        !root ||
        rootNativeSessionId !== root.nativeSessionId ||
        (found.parentNativeSessionId === null &&
          found.nativeSessionId !== root.nativeSessionId)
      )
        throw denied();
      return root;
    }

    async function sidebarSessionList(
      context: RequestContext,
      value: unknown,
      signal: AbortSignal,
    ) {
      const { items } = nativeSessionList.parse(value);
      const candidatesById = items.flatMap((item) =>
        item.origin === 'subagent'
          ? item.parentSessionId
            ? [item.parentSessionId]
            : []
          : [item.sessionId],
      );
      const current = await directory(context, signal, candidatesById);
      const parents = new Map(
        current.roots.map((root) => [root.nativeSessionId, root]),
      );
      const candidates = items.filter(
        (item) =>
          item.origin === 'subagent' &&
          (item.running ||
            item.agentAvailable ||
            item.projections !== undefined) &&
          Boolean(item.parentSessionId) &&
          parents.has(item.parentSessionId!),
      );
      const attached: ReturnType<typeof subagentActivityRow>[] = [];
      const checkedChildren = candidates.length > 0;
      if (checkedChildren) {
        const origins = await readDEntryEmployeeSessionOriginsWithRoots(
          {
            organizationId: native.host.organizationId,
            personId: native.host.personId,
            vmId: native.host.vmId,
          },
          candidates.map((item) => item.sessionId),
        );
        signal.throwIfAborted();
        for (const item of candidates) {
          const origin = origins.get(item.sessionId);
          if (!origin || origin.binding.workspaceId !== input.workspaceId)
            continue;
          const root = origin.rootNativeSessionId
            ? parents.get(origin.rootNativeSessionId)
            : undefined;
          if (
            root &&
            root.employeeInstanceId === origin.binding.employeeInstanceId &&
            root.threadId === origin.binding.threadId &&
            origin.binding.parentNativeSessionId === root.nativeSessionId &&
            origin.binding.parentNativeSessionId === item.parentSessionId
          )
            // Seed activity on reconnect without publishing child paths or logs.
            attached.push(subagentActivityRow(item, item.parentSessionId!));
        }
      }
      // Resolving child origins may wait on other employees. Project the root
      // rows and the child facts against the directory current after that work.
      const latest = checkedChildren
        ? await directory(context, signal, candidatesById)
        : current;
      const visible = new Map(
        latest.roots.map((root) => [root.nativeSessionId, root]),
      );
      const children = attached.filter((row) =>
        sameActivityParent(
          parents.get(row.parentSessionId),
          visible.get(row.parentSessionId),
        ),
      );
      return {
        parents: visible,
        children,
        value: {
          items: [
            ...items.flatMap((row) => {
              if (!visible.has(row.sessionId)) return [];
              const { projections } = row;
              return projections
                ? [
                    {
                      ...row,
                      projections: {
                        ...projections,
                        values: catalogProjectionValues(projections.values),
                      },
                    },
                  ]
                : [row];
            }),
            ...children,
          ],
        },
      };
    }

    function publishedCatalog(endpoint: string, item: unknown) {
      // A selection can be admitted before its directory. Only a later
      // directory can settle it. Never attach the entire paginated catalog
      // to a single background event or projection.
      const pending =
        selection &&
        focusedCatalogStreams.has(endpoint) &&
        publishedRevision <= selectionDirectoryRevision &&
        !publishedRoots.has(selection.nativeSessionId);
      if (endpoint === 'workspace/follow') {
        const roots = [...publishedRoots.values()];
        if (pending && selection) roots.push(selection);
        return { roots };
      }
      const roots: AccountRoot[] = [];
      for (const id of new Set(catalogSessions(endpoint, item))) {
        const root = publishedRoots.get(id);
        if (root) roots.push(root);
        else if (pending && id === selection?.nativeSessionId)
          roots.push(selection);
      }
      return { roots };
    }

    async function projectNativeStreamItem(
      context: RequestContext,
      endpoint: string,
      item: unknown,
      signal: AbortSignal,
      sealed?: Pick<DEntryAccountDirectory, 'roots'>,
      checkedModelBaseline = false,
    ) {
      let visible = sealed;
      if (!visible) {
        let candidates: string[];
        if (endpoint === 'workspace/follow') {
          const { sessions, workspaces } = workspaceTargets(item);
          for (const root of selection
            ? [selection, ...publishedRoots.values()]
            : publishedRoots.values()) {
            if (workspaces.delete(root.nativeWorkspaceId))
              sessions.add(root.nativeSessionId);
            if (!workspaces.size) break;
          }
          candidates = [...sessions];
        } else candidates = catalogSessions(endpoint, item);
        visible = await directory(context, signal, candidates);
      }
      return projectAccountCatalog(
        endpoint,
        item,
        visible,
        (id) => accountModelSelectionEnabled(native.adapter, id),
        undefined,
        checkedModelBaseline,
      );
    }

    async function publishSubagentActivity(
      socket: Parameters<DEntryAccountDocument['mux']>[0],
      context: RequestContext,
      endpoint: string,
      raw: unknown,
      scope: DEntryPrincipalControlScope,
      scopeId: string,
      streamId: string,
      signal: AbortSignal,
      mode?: 'terminal-summary' | 'restore-catalog',
    ) {
      const catalog = endpoint === 'session/list';
      const frame = jsonObject.parse(raw);
      const event = endpoint === '$events' ? frame.event : undefined;
      const removal = event === 'api-session/removed';
      const control = endpoint === 'session/control';
      const baseline = control && frame.type === 'baseline';
      const key = frame.key;
      const childProjection =
        key === 'tokenUsage' ||
        key === 'subagentTiming' ||
        key === 'subagentCatalog';
      if (
        !catalog &&
        (control
          ? !baseline && (frame.type !== 'projection' || !childProjection)
          : event !== 'api-session/added' &&
            event !== 'api-session/status' &&
            !removal)
      )
        return;
      const status =
        event === 'api-session/status'
          ? nativeStatusArgs.safeParse(frame.args).data
          : undefined;
      if (event === 'api-session/status' && !status) return;
      if (removal && !nativeRemovalArgs.safeParse(frame.args).success) return;
      const terminalSeq = control
        ? nativeSettledTimingFrame.safeParse(frame).data?.seq
        : undefined;
      const ids = catalog
        ? nativeSessionList
            .parse(raw)
            .items.flatMap((row) =>
              row.origin === 'subagent' &&
              row.parentSessionId &&
              publishedRoots.has(row.parentSessionId) &&
              (mode !== 'restore-catalog' ||
                (!row.running &&
                  row.projections?.kind === 'cached' &&
                  jsonObject.safeParse(row.projections.values.subagentTiming)
                    .data?.active))
                ? [row.sessionId]
                : [],
            )
        : catalogSessions(endpoint, raw).filter(
            (id) => !socket.publication || !publishedRoots.has(id),
          );
      if (!ids.length || (baseline && !socket.publication)) return;
      const origins = await readDEntryEmployeeSessionOriginsWithRoots(
        {
          organizationId: native.host.organizationId,
          personId: native.host.personId,
          vmId: native.host.vmId,
        },
        ids,
      );
      const candidates = [...origins.values()].filter(
        ({ binding, rootNativeSessionId }) =>
          rootNativeSessionId !== null &&
          binding.parentNativeSessionId === rootNativeSessionId &&
          binding.workspaceId === input.workspaceId,
      );
      if (!candidates.length) return;
      const roots = socket.publication
        ? publishedRoots
        : new Map(
            (
              await directory(
                context,
                signal,
                candidates.map(
                  ({ rootNativeSessionId }) => rootNativeSessionId!,
                ),
              )
            ).roots.map((root) => [root.nativeSessionId, root]),
          );
      signal.throwIfAborted();
      const children = new Map<string, AccountRoot>();
      for (const { binding } of candidates) {
        const root = roots.get(binding.parentNativeSessionId!);
        if (
          !root ||
          root.threadId !== binding.threadId ||
          root.employeeInstanceId !== binding.employeeInstanceId ||
          root.nativeWorkspaceId !== binding.nativeWorkspaceId
        )
          continue;
        if (event === 'api-session/added') {
          const summary =
            Array.isArray(frame.args) && jsonObject.parse(frame.args[0]);
          if (
            !summary ||
            summary.origin !== 'subagent' ||
            summary.parentSessionId !== root.nativeSessionId
          )
            continue;
        }
        children.set(binding.nativeSessionId, root);
      }
      if (!children.size) return;

      const render = (
        list: unknown,
        removed: readonly string[],
        allowed = children,
      ) => {
        const values: JsonValue[] = [];
        for (const row of nativeSessionList.parse(list).items) {
          const root = allowed.get(row.sessionId);
          if (
            !root ||
            row.origin !== 'subagent' ||
            row.parentSessionId !== root.nativeSessionId
          )
            continue;
          const activity = subagentActivityRow(row, row.parentSessionId);
          const projection = activity.projections;
          if (
            terminalSeq !== undefined &&
            (projection?.kind !== 'sequenced' ||
              projection.asOfSeq < terminalSeq)
          )
            continue;
          if (!control || mode === 'terminal-summary') {
            values.push({
              type: 'emit',
              event: 'api-session/added',
              args: [activity],
            });
            if (event === 'api-session/status' && row.agentAvailable)
              values.push({
                type: 'emit',
                event,
                args: [row.sessionId, row.running],
              });
          } else if (projection?.kind === 'sequenced') {
            const { asOfSeq, values: projected } = projection;
            // On a terminal edge send usage and timing from the same native
            // cut, including when the earlier usage delta missed this mux.
            const entries =
              baseline || terminalSeq !== undefined
                ? Object.entries(projected)
                : childProjection && projected[key] !== undefined
                  ? [[key, projected[key]] as const]
                  : [];
            for (const [key, value] of entries)
              values.push({
                type: 'projection',
                sessionId: row.sessionId,
                seq: asOfSeq,
                key,
                value,
              });
          }
        }
        if (removal && removed.length && allowed.has(removed[0]!))
          values.push({ type: 'emit', event, args: [removed[0]!] });
        return values.map((value) =>
          JSON.stringify({ type: 'item', streamId, value }),
        );
      };
      if (socket.publication) {
        if (!socket.sendPinned) throw denied();
        const entries = [...children];
        // Keep native events inside the mux's existing 64-frame batch.
        // A child opening snapshot contributes at most three deltas after
        // the original control baseline. Status emits a summary and a delta.
        const batchSize = baseline
          ? 21
          : event === 'api-session/status'
            ? 32
            : 64;
        for (let offset = 0; offset < entries.length; offset += batchSize) {
          const batch = new Map(entries.slice(offset, offset + batchSize));
          const sourceChildren = new Map<AccountRoot, string[]>();
          for (const [id, root] of batch) {
            const siblings = sourceChildren.get(root) ?? [];
            siblings.push(id);
            sourceChildren.set(root, siblings);
          }
          const sources = [...sourceChildren].map(
            ([root, directSubagentIds]) => ({
              ...rootSource(root),
              directSubagentIds,
            }),
          );
          await socket.sendPinned(
            sources,
            signal,
            async (active) => {
              const started = performance.now();
              const receipt = await scope.invokePage(
                {
                  kind: 'page',
                  scopeId,
                  endpoint: 'allrice/subagent-publication',
                  args: {
                    targets: [...batch].map(([id, root]) => [
                      id,
                      root.nativeSessionId,
                    ]),
                    ...(removal && { removal: true }),
                    ...(status?.[1] === false && { terminal: true }),
                    ...(terminalSeq !== undefined && { terminalSeq }),
                    ...(mode === 'restore-catalog' && { restoreCatalog: true }),
                  },
                },
                active,
              );
              active.throwIfAborted();
              if (
                receipt.endpoint !== 'allrice/subagent-publication' ||
                receipt.attachments.length
              )
                throw denied();
              if (receipt.value === null) return;
              const issued = z
                .strictObject({
                  observedMs: z
                    .int()
                    .nonnegative()
                    .max(accountPublicationClaimMaxMs),
                  validForMs: z
                    .int()
                    .positive()
                    .max(accountPublicationPinMaxMs),
                  list: z.json(),
                  removed: z.array(z.string().min(1)),
                })
                .parse(receipt.value);
              const frames = render(issued.list, issued.removed, batch);
              if (!frames.length) return;
              return {
                deadline: started + issued.observedMs + issued.validForMs,
                observedMs: issued.observedMs,
                validForMs: issued.validForMs,
                frame: frames,
              };
            },
            streamId,
            'activity',
          );
        }
        return;
      }
      const root = children.values().next().value!;
      const { value } = await scope.invokePage(
        {
          kind: 'page',
          scopeId,
          endpoint: 'session/list',
          args: { _request: {} },
        },
        signal,
      );
      const frames = render(
        value,
        removal &&
          !nativeSessionList
            .parse(value)
            .items.some(({ sessionId }) => sessionId === ids[0])
          ? ids
          : [],
      );
      if (frames.length) {
        let delivered = 0;
        await deliverSidebarChild(
          root,
          context.sessionId,
          signal,
          (checking) => socket.current(checking, { observe: true }),
          async (guard) => {
            for (; delivered < frames.length; delivered++)
              await socket.send(frames[delivered]!, guard, signal);
          },
        );
      }
    }

    async function deliverSidebarChild(
      root: AccountRoot,
      loginId: string | undefined,
      signal: AbortSignal,
      current: (signal: AbortSignal) => Promise<RequestContext>,
      send: (guard: () => void) => Promise<void>,
    ) {
      const withdrawn = denied();
      let authority:
        Awaited<ReturnType<typeof openAccountStreamAuthority>> | undefined;
      try {
        authority = await openAccountStreamAuthority(
          root,
          loginId,
          signal,
          async (active) => {
            const latest = await directory(await current(active), active, [
              root.nativeSessionId,
            ]);
            if (
              !sameActivityParent(
                root,
                latest.roots.find(
                  (item) => item.nativeSessionId === root.nativeSessionId,
                ),
              )
            )
              throw withdrawn;
          },
          undefined,
          { workbenchDelivery: true },
        );
        await authority.deliver((guard) => send(guard), signal);
      } catch (error) {
        if (error !== withdrawn) throw error;
      } finally {
        await authority?.close();
      }
    }

    async function modelCatalog(
      value: JsonValue | undefined,
      target: AccountRoot,
    ) {
      const codec =
        TYPERT_REMOTE.methods['session/modelCatalog'].result.create();
      const catalog = codec.parse(value);
      const adapter = native.adapter;
      const option = adapter?.accountModelSelection;
      if (!option)
        return codec.parse({ ...catalog, groups: [], routableProviders: [] });
      const pin = pinnedAccountModelRoute(adapter, target.nativeSessionId);
      const defaultRoute = pin ?? {
        provider: adapter.provider,
        model: adapter.model,
      };
      const { choices, defaultModel } = pin
        ? { choices: [], defaultModel: undefined }
        : await readAccountModelChoices(target, option);
      const hasApi = choices.some(
        ({ provider }) => provider === ACCOUNT_OPENAI_SOL_HIGH.provider,
      );
      const groups = catalog.groups.flatMap((group) => {
        const models = group.models.flatMap((model) => {
          const key = { provider: group.id, model: model.id };
          const entry = choices.find((choice) => sameModelRoute(choice, key));
          if (!entry) return [];
          const efforts = model.reasoning?.efforts.filter(({ id }) =>
            entry.efforts.some((effort) => effort === id),
          );
          if (!efforts?.length) return [];
          return [
            {
              ...model,
              ...(hasApi &&
                model.id === ACCOUNT_OPENAI_SOL_HIGH.model && {
                  name:
                    group.id === ACCOUNT_OPENAI_SOL_HIGH.provider
                      ? ACCOUNT_OPENAI_SOL_HIGH.label
                      : 'GPT-6.2 Sol · Codex OAuth',
                }),
              reasoning: { efforts, defaultEffort: entry.defaultEffort },
            },
          ];
        });
        return models.length ? [{ ...group, models }] : [];
      });
      const allowedDefault = defaultModel?.defaultEffort
        ? defaultModel
        : undefined;
      captureDEntryAccountPublicationSource(() => ({
        ...rootSource(target),
        modelRoutes: allowedDefault ? [...choices, allowedDefault] : choices,
      }));
      return codec.parse({
        ...catalog,
        default: allowedDefault
          ? {
              provider: allowedDefault.provider,
              model: allowedDefault.model,
              reasoningEffort: allowedDefault.defaultEffort,
            }
          : sameModelRoute(catalog.default, defaultRoute)
            ? catalog.default
            : defaultRoute,
        groups,
        routableProviders: groups.map(({ id }) => id),
      });
    }

    async function draftModelCatalog(
      context: RequestContext,
      args: unknown,
      signal: AbortSignal,
    ) {
      const target = accountDraftModelCatalogInput.parse(args);
      if (
        context.actor.type !== 'user' ||
        target.workspaceId !== input.workspaceId ||
        target.workspaceId !== context.workspaceId
      )
        throw denied();
      const option = native.adapter?.accountModelSelection;
      const source = {
        employeeInstanceId: target.employeeInstanceId,
        employeeVersionId: target.employeeVersionId,
      };
      captureDEntryAccountPublicationOwner(
        { host: native.host, jobId: native.jobId },
        source,
      );
      if (!option) {
        captureDEntryAccountPublicationSource(() => source);
        return { options: [], current: null };
      }
      const employee = {
        ...target,
        organizationId: context.organizationId,
        personId: context.actor.id,
      };
      const { choices, defaultModel, saved } = await awaitAccountAuthorityRead(
        signal,
        (active) =>
          withDatabaseShortRead(
            active,
            async (tx) => {
              const catalog = await readAccountModelChoices(
                employee,
                option,
                tx,
              );
              const saved = await readDEntryAccountModelSelection(employee, tx);
              return { ...catalog, saved };
            },
            getDatabase(),
            { repeatableRead: true },
          ),
      );
      signal.throwIfAborted();
      const hasApi = choices.some(
        ({ provider }) => provider === ACCOUNT_OPENAI_SOL_HIGH.provider,
      );
      const current = saved
        ? choices.find(
            (choice) =>
              choice.connectionId === saved.connectionId &&
              sameModelRoute(choice, saved.selected) &&
              choice.defaultEffort === saved.selected.reasoningEffort,
          )
        : defaultModel && choices.includes(defaultModel)
          ? defaultModel
          : undefined;
      const display = ({
        provider,
        model,
        defaultEffort,
      }: (typeof choices)[number]) => ({
        provider,
        model,
        reasoningEffort: defaultEffort,
        label:
          provider === ACCOUNT_OPENAI_SOL_HIGH.provider
            ? ACCOUNT_OPENAI_SOL_HIGH.label
            : hasApi
              ? 'GPT-6.2 Sol · Codex OAuth'
              : PLATFORM_WORK_MODEL_LABELS[model],
      });
      captureDEntryAccountPublicationSource(() => ({
        ...source,
        modelRoutes: choices,
        modelSelectionRevision: saved?.revision ?? null,
      }));
      return accountDraftModelCatalogResult.parse({
        options: choices.map(display),
        current: current ? display(current) : null,
      });
    }

    async function authorizeActiveRoot(
      context: RequestContext,
      sessionId: string,
      signal: AbortSignal,
      checkCarrier?: true,
      options?: { a2WriteOpen?: true; captureSource?: boolean },
    ) {
      const found = (await sessionOriginWithRoot(sessionId, signal)).binding;
      if (
        found.workspaceId !== input.workspaceId ||
        found.parentNativeSessionId !== null
      )
        throw denied();
      await assertDEntryAccountActiveRootOpen(
        found,
        Boolean(options?.a2WriteOpen),
      );
      signal.throwIfAborted();
      const proof = await pin(context, found, signal, checkCarrier, options);
      return {
        proof,
        target: found,
        nativeSessionId: found.nativeSessionId,
        rootNativeSessionId: found.nativeSessionId,
        parentNativeSessionId: null as null,
        bindingRef: proof.rootOriginDigest,
      };
    }

    async function authorizeTerminal(
      context: RequestContext,
      id: string,
      signal: AbortSignal,
      checkCarrier?: true,
      options?: { captureSource?: boolean; carrierVerified?: true },
    ) {
      const target = await authorizeActiveRoot(
        context,
        id,
        signal,
        checkCarrier,
        {
          a2WriteOpen: true,
          captureSource: options?.captureSource,
        },
      );
      if (!checkCarrier && !options?.carrierVerified)
        await awaitAccountAuthorityRead(signal, (reading) =>
          native.assertCurrent(context, reading),
        );
      return target;
    }

    function terminalKey(
      context: RequestContext,
      target: Awaited<ReturnType<typeof authorizeTerminal>>,
    ) {
      return JSON.stringify([
        native.host.generation,
        context.sessionId,
        target.nativeSessionId,
        target.bindingRef,
        target.proof.identity.employeeVersionId,
        target.proof.identity.employeeRevision,
      ]);
    }

    function terminalScope(
      context: RequestContext,
      target: Awaited<ReturnType<typeof authorizeTerminal>>,
    ) {
      const { proof } = target;
      const key = terminalKey(context, target);
      const existing = terminalScopes.get(key);
      if (existing) return existing;
      const prior = terminalScopeRetiring.get(key);
      const opening = Promise.resolve().then(async () => {
        if (prior) await prior;
        const authority = await watchDEntryNativeAuthority(
          context,
          {
            workspaceId: proof.identity.workspaceId,
            employeeInstanceId: proof.identity.employeeInstanceId,
            ...(proof.identity.threadId && {
              threadId: proof.identity.threadId,
            }),
          },
          proof.identity,
          native.revoked,
          undefined,
          (checking) =>
            awaitAccountAuthorityRead(checking, async (reading) => {
              await native.assertCurrent(context, reading);
              reading.throwIfAborted();
              if (
                await withDatabaseShortRead(
                  reading,
                  (tx) =>
                    hasDEntryAccountSourcesA2Freeze(tx, proof.identity, [
                      proof.identity.employeeInstanceId,
                    ]),
                  getDatabase(),
                )
              )
                throw new DEntryA2WriteFrozenError();
            }),
        );
        const scopeId = randomUUID();
        const issue: DEntryScopeIssue = {
          scopeId,
          access: 'page',
          terminalOwner: true,
          identity: proof.identity,
          root: {
            nativeSessionId: proof.rootNativeSessionId,
            rootOriginDigest: proof.rootOriginDigest,
            rootBindingRef: proof.rootBindingRef,
          },
        };
        let activity:
          ReturnType<typeof native.owner.acquirePrincipal> | undefined;
        let scope: DEntryPrincipalControlScope | undefined;
        let closing: Promise<void> | undefined;
        let timer: ReturnType<typeof setInterval> | undefined;
        function close() {
          if (closing) return closing;
          // Detach synchronously so a concurrent terminal/create waits on the
          // retiring promise instead of dispatching into a dying scope.
          if (terminalScopes.get(key) === opening) terminalScopes.delete(key);
          const retiring = (async () => {
            if (timer) clearInterval(timer);
            authority.revoked.removeEventListener('abort', lost);
            scope?.revoked.removeEventListener('abort', lost);
            const settled = await Promise.allSettled([
              activity?.close(),
              authority.close(),
            ]);
            if (settled.some(({ status }) => status === 'rejected'))
              throw Error('D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN');
          })();
          closing = retiring;
          terminalScopeRetiring.set(key, retiring);
          void retiring.then(
            () => {
              if (terminalScopeRetiring.get(key) === retiring)
                terminalScopeRetiring.delete(key);
            },
            () => {
              // Keep join-unknown failures in terminalScopeRetiring so same
              // Host generation fails closed instead of leaking an unjoined PTY.
            },
          );
          return retiring;
        }
        function lost() {
          void close().catch(() => {
            console.error(
              '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
            );
          });
        }
        try {
          authority.revoked.throwIfAborted();
          activity = native.owner.acquirePrincipal(
            issue,
            authority.revoked,
            context,
          );
          scope = await activity.run(authority.revoked);
          authority.revoked.addEventListener('abort', lost, { once: true });
          scope.revoked.addEventListener('abort', lost, { once: true });
          authority.revoked.throwIfAborted();
          scope.revoked.throwIfAborted();
          const live = scope;
          const record = {
            scope: live,
            scopeId,
            identity: proof.identity,
            authorityRevoked: authority.revoked,
            observation: authority.observation,
            isClosing: () => Boolean(closing),
            operations: 0,
            revision: 0,
            owned: new Set<string>(),
            async sweep(signal: AbortSignal) {
              if (record.operations || closing || signal.aborted) return;
              const revision = record.revision;
              try {
                const listed = await live.invokePage(
                  {
                    kind: 'page',
                    scopeId,
                    endpoint: 'terminal/list',
                    args: { sessionId: target.nativeSessionId },
                  },
                  signal,
                );
                const ids = new Set(
                  z
                    .array(z.object({ id: z.string() }))
                    .parse(listed.value)
                    .map(({ id }) => id),
                );
                if (
                  record.operations ||
                  record.revision !== revision ||
                  closing
                )
                  return;
                for (const id of record.owned)
                  if (!ids.has(id)) record.owned.delete(id);
                if (!record.owned.size) await close();
              } catch {
                if (!signal.aborted)
                  console.warn(
                    '[d-entry-terminal] account terminal inventory unavailable',
                  );
              }
            },
            close,
          };
          let sweep: Promise<void> | undefined;
          timer = setInterval(() => {
            sweep ??= withLinkedAbortSignal(
              [authority.revoked, live.revoked],
              record.sweep,
              { timeoutMs: 5_000 },
            ).finally(() => {
              sweep = undefined;
            });
          }, 30_000).unref();
          return record;
        } catch (error) {
          await close();
          throw error;
        }
      });
      terminalScopes.set(key, opening);
      void opening.catch(() => {
        if (terminalScopes.get(key) === opening) terminalScopes.delete(key);
      });
      return opening;
    }

    type TitleReader = {
      context: RequestContext;
      scope: DEntryPrincipalControlScope;
      scopeId: string;
      signal: AbortSignal;
    };
    type TitleRequests = Map<TitleReader, () => void>;
    const pendingTitles = new Map<string, TitleRequests>();
    let titleDrain: Promise<void> | undefined;

    async function synchronizeTitle(
      { context, scope, scopeId, signal }: TitleReader,
      root: AccountRoot,
      storedTitle: string,
    ) {
      signal.throwIfAborted();
      const readTitle = async (active: AbortSignal) => {
        const native = await scope.invokePage(
          {
            kind: 'page',
            endpoint: 'session/projections',
            scopeId,
            args: { request: { sessionId: root.nativeSessionId } },
          },
          active,
        );
        const value = TYPERT_REMOTE.methods['session/projections'].result
          .create()
          .parse(native.value);
        const title = value?.values.title;
        return typeof title === 'string' && title.trim() ? title : undefined;
      };
      const observed = await readTitle(signal);
      if (!observed || observed === storedTitle) return;
      await writeDEntryAccountSessionMetadata(
        context,
        root,
        native.host,
        { title: observed },
        signal,
        async (actual, active) => {
          if (actual !== root.nativeSessionId) throw denied();
          // Read again in the same Worker queue as explicit rename.
          const title = await readTitle(active);
          if (!title) throw denied();
          return { title };
        },
        native.jobId,
      );
    }

    function warnTitleFailure(error: unknown, signal: AbortSignal) {
      if (
        !signal.aborted &&
        !(
          error instanceof DataAccessError &&
          error.code === 'authorization_denied'
        )
      )
        console.warn('[d-entry] account title projection unavailable');
    }

    function finishTitle(id: string, requests: TitleRequests, retry: boolean) {
      let pending = pendingTitles.get(id);
      for (const [reader, done] of requests) {
        if (retry && !reader.signal.aborted && !pending?.has(reader)) {
          if (!pending) pendingTitles.set(id, (pending = new Map()));
          pending.set(reader, done);
        } else done();
      }
    }

    async function drainTitles() {
      while (pendingTitles.size) {
        const batch = new Map<TitleReader, Map<string, TitleRequests>>();
        for (const [id, requests] of pendingTitles) {
          const reader = [...requests.keys()].find(
            (reader) => !reader.signal.aborted,
          );
          if (!reader) {
            finishTitle(id, requests, false);
            continue;
          }
          let group = batch.get(reader);
          if (!group) batch.set(reader, (group = new Map()));
          group.set(id, requests);
        }
        pendingTitles.clear();
        for (const [reader, group] of batch) {
          const { context, signal } = reader;
          try {
            if (signal.aborted) continue;
            const visible = await directory(context, signal, [...group.keys()]);
            const titles = new Map(
              visible.workspace.sessions.map(({ id, title }) => [id, title]),
            );
            for (const root of visible.roots) {
              const id = root.nativeSessionId;
              const stored = titles.get(root.threadId);
              if (stored === undefined || pendingTitles.has(id)) continue;
              try {
                await synchronizeTitle(reader, root, stored);
              } catch (error) {
                warnTitleFailure(error, signal);
              }
            }
          } catch (error) {
            warnTitleFailure(error, signal);
          } finally {
            for (const [id, requests] of group)
              finishTitle(
                id,
                requests,
                signal.aborted || pendingTitles.has(id),
              );
          }
        }
      }
    }

    function startTitleDrain() {
      if (titleDrain || !pendingTitles.size) return;
      titleDrain = own(
        Promise.resolve()
          .then(drainTitles)
          .finally(() => {
            titleDrain = undefined;
            startTitleDrain();
          }),
      );
    }

    function queueTitles(
      reader: TitleReader,
      ids: readonly string[],
      joined: Set<Promise<void>>,
    ) {
      for (const id of ids) {
        let readers = pendingTitles.get(id);
        if (!readers) pendingTitles.set(id, (readers = new Map()));
        if (readers.has(reader)) continue;
        // A closing follow must not discard the control stream's wakeup for
        // the same native root. Either live reader can fetch the current title.
        let done!: () => void;
        const promise = new Promise<void>((resolve) => {
          done = resolve;
        });
        joined.add(promise);
        readers.set(reader, done);
        void promise.then(() => joined.delete(promise));
      }
      // The drain serializes native title reads and writes in the background.
      // Stream frames never await it. A normal EOF joins just its own jobs.
      startTitleDrain();
    }

    const invocation = (
      context: RequestContext,
      endpoint: string,
      payload: unknown,
      carrier: 'http' | 'mux',
      signal: AbortSignal,
      teamThreadId?: string,
      checkCarrier?: true,
      visible?: Awaited<ReturnType<typeof directory>>,
    ) =>
      authorizeDEntryNativeInvocation(
        (id, effect, active) =>
          authorize(
            context,
            id,
            active,
            effect === 'read' && delegationHistoryReads.has(endpoint)
              ? teamThreadId
              : undefined,
            checkCarrier,
            visible,
          ),
        endpoint,
        payload,
        carrier,
        signal,
      );
    type AccountInvocation = Awaited<ReturnType<typeof invocation>>;

    async function publishTeamHistory(
      context: RequestContext,
      resource: AccountInvocation['resource'],
      sourceThreadId: string,
      signal: AbortSignal,
      write: () => void,
    ) {
      await readDEntryDelegationTeam(
        context,
        native.host,
        sourceThreadId,
        signal,
        {
          targetThreadId: resource.target.threadId,
          write(board, _ordinary, assertLive) {
            if (
              !membersOf(board).some(
                (member) =>
                  member.nativeSessionId === resource.nativeSessionId &&
                  member.threadId === resource.target.threadId &&
                  member.workspaceId === resource.target.workspaceId &&
                  member.employeeInstanceId ===
                    resource.target.employeeInstanceId,
              )
            )
              throw denied();
            assertLive();
            write();
          },
        },
      );
    }

    async function recheckInvocation(
      context: RequestContext,
      checked: AccountInvocation,
      active: AbortSignal,
    ) {
      const { resource } = checked;
      if (resource.teamSource) {
        resource.teamSource.throwIfAborted();
        await native.assertCurrent(context, active);
        return;
      }
      const rechecked = await pin(context, resource.root, active, true, {
        captureSource: false,
      });
      if (
        rechecked.rootOriginDigest !== resource.bindingRef ||
        !sameDEntryIdentity(rechecked.identity, resource.proof.identity)
      )
        throw denied();
    }

    function confirmTeamRead(
      reply: Response,
      context: RequestContext,
      endpoint: string,
      payload: unknown,
      checked: AccountInvocation,
      caller: AbortSignal,
      teamThreadId: string | undefined,
    ) {
      const first = checked.resource;
      const source = first.teamSource;
      if (!source) return reply;
      accountResponseGuard.set(reply, {
        async publish(write, signal) {
          using activeLink = createLinkedAbortSignal([
            caller,
            revoked,
            signal,
            source,
          ]);
          const active = activeLink.signal;
          const { resource } = await invocation(
            context,
            endpoint,
            payload,
            'http',
            active,
            teamThreadId,
          );
          if (
            resource.teamSource !== source ||
            resource.bindingRef !== first.bindingRef ||
            !sameDEntryIdentity(resource.proof.identity, first.proof.identity)
          )
            throw denied();
          if (!teamThreadId) throw denied();
          await publishTeamHistory(
            context,
            resource,
            teamThreadId,
            active,
            write,
          );
        },
        release() {},
      });
      return reply;
    }

    async function use<T>(
      context: RequestContext,
      facts: Awaited<ReturnType<typeof pin>>,
      signal: AbortSignal,
      run: (
        scope: DEntryPrincipalControlScope,
        scopeId: string,
        signal: AbortSignal,
        holdForPublication: () => () => void,
      ) => Promise<T>,
      carrierChecked?: true,
    ) {
      if (carrierChecked) native.revoked.throwIfAborted();
      else
        await awaitAccountAuthorityRead(signal, (reading) =>
          native.assertCurrent(context, reading),
        );
      const issue: DEntryScopeIssue = {
        scopeId: randomUUID(),
        access: 'page',
        identity: facts.identity,
        root: {
          nativeSessionId: facts.rootNativeSessionId,
          rootOriginDigest: facts.rootOriginDigest,
          rootBindingRef: facts.rootBindingRef,
        },
      };
      signal.throwIfAborted();
      const activity = native.owner.acquirePrincipal(issue, signal, context);
      let held = false;
      const holdForPublication = () => {
        held = true;
        return () => {
          void activity.close().catch(() => {
            console.error('[d-entry skills] publication scope close failed');
          });
        };
      };
      try {
        const scope = await activity.run(signal);
        return await withLinkedAbortSignal([scope.revoked, signal], (active) =>
          run(scope, issue.scopeId, active, holdForPublication),
        );
      } finally {
        if (!held) await activity.close();
      }
    }

    async function invokePresentation(
      context: RequestContext,
      { method, payload, rpcId }: ReturnType<typeof clientRequestSchema.parse>,
      signal: AbortSignal,
    ) {
      const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(payload);
      const renaming = method === 'session/rename';
      const presentation = renaming
        ? undefined
        : accountPresentationMutationArgs.safeParse(args);
      if (presentation && !presentation.success) {
        const ns = accountPresentationNamespace.safeParse(args.ns);
        if (!ns.success) return;
        await pin(context, requireSelection(), signal, true);
        return rpcFailure(
          rpcId,
          new RemoteError(
            'gateway/arguments-invalid',
            presentationCorrection[ns.data],
            { endpoint: 'settings/mutate', field: 'ops' },
          ),
        );
      }
      const checked = renaming
        ? await invocation(context, method, payload, 'http', signal)
        : undefined;
      const facts =
        checked?.resource.proof ??
        (await pin(context, requireSelection(), signal));
      return use(context, facts, signal, async (scope, scopeId, active) => {
        try {
          const reply = presentation
            ? await writeAccountPresentation(
                context,
                facts.identity,
                presentation.data,
                scope,
                scopeId,
                active,
              )
            : {
                value: await renameAccountSession(
                  context,
                  native.host,
                  facts,
                  args,
                  scope,
                  scopeId,
                  active,
                  native.jobId,
                  native.history,
                ),
                attachments: [],
              };
          await native.assertCurrent(context, active);
          active.throwIfAborted();
          return encodeResult(rpcId, reply.value, reply.attachments);
        } catch (error) {
          active.throwIfAborted();
          return Response.json({
            type: 'server-response',
            rpcId,
            result: { ok: false, error: pageRemoteFailure(error) },
          });
        }
      });
    }

    async function cancelAccountTurn(
      context: RequestContext,
      payload: unknown,
      rpcId: string,
      signal: AbortSignal,
      teamThreadId?: string,
    ) {
      const selected = requireSelection();
      const loginId = context.sessionId;
      const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(payload);
      const { allriceTurnStart, ...nativeArgs } = args;
      const { request } = stopTurnInput.parse(nativeArgs);
      stopRequestId.parse(rpcId);
      if (
        (teamThreadId
          ? teamThreadId !== selected.threadId ||
            request.sessionId === selected.nativeSessionId ||
            teamCatalog?.signal.aborted ||
            !teamCatalog?.sessions.has(request.sessionId)
          : request.sessionId !== selected.nativeSessionId) ||
        !loginId ||
        loginId !== input.context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== selected.personId ||
        context.organizationId !== selected.organizationId ||
        context.workspaceId !== selected.workspaceId
      )
        throw denied();
      const boundary = z
        .number()
        .int()
        .nonnegative()
        .safeParse(allriceTurnStart);
      if (!boundary.success)
        throw new RemoteError(
          'session/not-found',
          'The current turn could not be confirmed. Refresh the session status.',
          { sessionId: request.sessionId },
        );
      signal.throwIfAborted();
      if (admittedStops.has(rpcId))
        throw new RemoteError(
          'session/not-found',
          'The original stop request was already admitted. Refresh the session status.',
          { sessionId: request.sessionId },
        );
      if (admittedStops.size >= stopRequestLimit)
        throw new RemoteError(
          'gateway/service-unavailable',
          'Reopen the workbench to issue another stop request.',
          { endpoint: 'session/cancel' },
        );
      // Reserve the id before the first await. A concurrent copy must
      // never sample an A4 successor while the original is still in flight.
      admittedStops.add(rpcId);
      using focus = createLinkedAbortSignal([signal, goalSelection.signal]);
      const delegated = teamThreadId
        ? await authorize(
            context,
            request.sessionId,
            focus.signal,
            teamThreadId,
          )
        : undefined;
      const teamLead =
        delegated?.teamPublication?.delegationTeam?.leadNativeSessionId;
      if (delegated && teamLead !== selected.nativeSessionId) throw denied();
      const target = delegated?.root ?? selected;
      const targetContext = { ...context, workspaceId: target.workspaceId };
      const facts =
        delegated?.proof ?? (await pin(context, target, focus.signal, true));
      return await use(
        targetContext,
        facts,
        focus.signal,
        async (scope, scopeId, active) => {
          const authority = await watchDEntryPrincipalAuthority(
            targetContext,
            {
              workspaceId: target.workspaceId,
              employeeInstanceId: target.employeeInstanceId,
              threadId: target.threadId,
            },
            facts.identity,
            'execute',
            active,
          );
          let leadAuthority: typeof authority | undefined;
          let teamChanges:
            | Awaited<ReturnType<typeof subscribeDEntryScopedChanges>>
            | undefined;
          try {
            if (delegated?.teamIdentity)
              leadAuthority = await watchDEntryPrincipalAuthority(
                context,
                {
                  workspaceId: selected.workspaceId,
                  employeeInstanceId: selected.employeeInstanceId,
                  threadId: selected.threadId,
                },
                delegated.teamIdentity,
                'execute',
                active,
              );
            const observation = authority.observation;
            const leadObservation = leadAuthority?.observation;
            if (!observation || (leadAuthority && !leadObservation))
              throw denied();
            const changed = new AbortController();
            if (delegated)
              teamChanges = await subscribeDEntryScopedChanges(
                selected,
                loginId,
                active,
                () => changed.abort(denied()),
                (error) => changed.abort(error),
                selected.threadId,
                false,
                true,
              );
            observation.subscribe(() => changed.abort(denied()));
            leadObservation?.subscribe(() => changed.abort(denied()));
            const current = AbortSignal.any([
              active,
              authority.revoked,
              changed.signal,
              ...(leadAuthority ? [leadAuthority.revoked] : []),
            ]);
            const occurrence = await awaitAccountVmShortRead(
              current,
              (reading) =>
                withDatabaseShortRead(
                  reading,
                  async (tx, checking) => {
                    if (
                      delegated &&
                      !(await readTeamTaskPluginGrant(tx, selected))
                    )
                      throw denied();
                    const [task] = await tx<
                      { messageId: string; memberAttemptId: string | null }[]
                    >`
                  select q.native_message_id as "messageId",
                    case when q.source='delegation' then q.native_attempt_id end as "memberAttemptId"
                  from allrice_d_entry_task_queue q
                  where q.organization_id=${target.organizationId}
                    and q.person_id=${target.personId} and q.workspace_id=${target.workspaceId}
                    and q.vm_id=${native.host.vmId} and q.thread_id=${target.threadId}
                    and q.employee_instance_id=${target.employeeInstanceId}
                    and q.native_session_id=${request.sessionId}
                    and q.claim_generation=${native.host.generation}
                    and q.claim_instance_id=${native.host.instanceId}
                    and q.claim_epoch=${native.host.leaseEpoch}
                    and q.state='running' and q.login_session_id=${loginId}
                    and q.native_generation=${native.host.generation}
                    and q.native_message_id is not null and q.native_receipt_id is not null
                    and (
                      (not ${Boolean(teamThreadId)} and q.source='prompt')
                      or (
                        q.source='delegation'
                        and q.input->>'teamReturnToLead' is distinct from 'true'
                        and q.native_instance_id=q.claim_instance_id
                        and q.native_epoch=q.claim_epoch
                        and q.native_operation='dispatch'
                        and q.native_attempt_id=q.claim_id
                        and q.input->>'nativeDispatchScopeId'=q.native_attempt_id::text
                        and q.native_receipt_id=q.native_message_id
                        and exists (
                          select 1 from allrice_d_entry_task_queue lead
                          where lead.id=case
                            when pg_input_is_valid(q.input->'delegation'->>'runId','uuid')
                            then (q.input->'delegation'->>'runId')::uuid
                          end
                            and lead.source='prompt' and lead.login_session_id=q.login_session_id
                            and lead.person_id=q.person_id and lead.organization_id=q.organization_id
                            and lead.vm_id=q.vm_id
                            and lead.native_session_id=q.input->'delegation'->>'nativeSessionId'
                            and (${teamLead ?? null}::text is null or lead.native_session_id=${teamLead ?? null})
                            and lead.native_session_id<>q.native_session_id
                            and lead.employee_instance_id<>q.employee_instance_id
                        )
                        and exists (
                          select 1 from allrice_d_entry_account_execution_fences f
                          where f.execution_id=q.id and f.generation=q.claim_generation
                            and f.person_id=q.person_id and f.organization_id=q.organization_id
                            and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
                            and f.message_id=q.native_message_id and f.cursor=q.native_cursor
                            and f.stage in ('accepted','streaming') and f.superseded_by is null
                        )
                      )
                    )`;
                    checking.throwIfAborted();
                    return task;
                  },
                  getDatabase(),
                ),
            );
            if (!occurrence)
              throw new RemoteError(
                'session/not-found',
                'The current turn could not be confirmed. Refresh the session status.',
                { sessionId: request.sessionId },
              );
            // Observe commits made during the A4 read. A pending authority
            // recheck cannot let this already-pinned occurrence dispatch.
            await authority.assertCurrent(current);
            await observation.observeThroughCommit(current);
            await leadAuthority?.assertCurrent(current);
            await leadObservation?.observeThroughCommit(current);
            await teamChanges?.throughCommit(current);
            current.throwIfAborted();
            const result = await scope.invokePage(
              {
                kind: 'page',
                scopeId,
                endpoint: 'session/cancel',
                args: {
                  request: { sessionId: request.sessionId },
                  allriceOccurrence: occurrence.messageId,
                  allriceTurnStart: boundary.data,
                  ...(occurrence.memberAttemptId && {
                    allriceMemberAttemptId: occurrence.memberAttemptId,
                  }),
                },
              },
              current,
            );
            current.throwIfAborted();
            const { accepted } = stopTurnResult.parse(result.value);
            return encodeResult(rpcId, { accepted }, []);
          } finally {
            teamChanges?.close();
            try {
              await leadAuthority?.close();
            } finally {
              await authority.close();
            }
          }
        },
        true,
      );
    }

    return {
      host: native.host,
      jobId: native.jobId,
      revoked,
      profile: {
        manifestSha256: held.manifestSha256,
        graph: held.graph,
        injections: held.injections,
      },
      task: {
        async prompt(context, envelope, signal, receipt) {
          const input = clientRequestSchema.parse(JSON.parse(envelope));
          const args = DEntryPageRpcRequestSchema.shape.payload.parse(
            input.payload,
          ).args;
          const { request } = z
            .object({
              request: z.object({ sessionId: z.string().min(1) }),
            })
            .parse(args);
          const target =
            request.sessionId === selection?.nativeSessionId
              ? selection
              : publishedRoots.get(request.sessionId);
          if (target)
            captureDEntryAccountPublicationSource(() => rootSource(target));
          else await authorize(context, request.sessionId, signal);
          return native.task.prompt(context, envelope, signal, receipt);
        },
        steerQueued(context, taskId, threadId, signal) {
          return own(
            withLinkedAbortSignal([signal, revoked], (active) =>
              native.task.steerQueued(context, taskId, threadId, active),
            ),
          );
        },
      },
      async assertCurrent(context, signal) {
        await native.assertCurrent(context, signal);
        signal.throwIfAborted();
        captureDEntryAccountPublicationOwner(
          { host: native.host, jobId: native.jobId },
          selection ? rootSource(selection) : undefined,
        );
      },
      ...(native.delegationStatus && {
        delegationStatus: (context, id, signal) =>
          own(
            withLinkedAbortSignal([signal, revoked], (active) =>
              native.delegationStatus!(context, id, active),
            ),
          ),
      }),
      delegationTeam: (context, threadId, caller, deliver) =>
        own(
          (async () => {
            const source = selection;
            const focus = goalSelection.signal;
            if (!source || source.threadId !== threadId) throw denied();
            using budget = createDEntryAccountReadBudget(caller, [
              revoked,
              focus,
            ]);
            const scoped = budget.signal;
            const publish = (team: Team, assertLive: () => void) => {
              scoped.throwIfAborted();
              const members = membersOf(team).filter(
                (member) => member.nativeSessionId !== source.nativeSessionId,
              );
              deliver?.(team, assertLive);
              teamCatalog = {
                signal: focus,
                sessions: new Set(
                  members.map((member) => member.nativeSessionId),
                ),
                crossWorkspace: new Set(
                  members
                    .filter(
                      (member) => member.workspaceId !== input.workspaceId,
                    )
                    .map((member) => member.nativeSessionId),
                ),
              };
            };
            await waitForDEntryAccountRead(
              native.assertCurrent(context, scoped),
              scoped,
            );
            const board = await readDEntryDelegationTeam(
              context,
              native.host,
              threadId,
              scoped,
              {
                budget,
                source,
                ...(deliver && {
                  write: (team, _roots, assertLive) =>
                    publish(team, assertLive),
                }),
              },
            );
            if (!deliver) publish(board, () => scoped.throwIfAborted());
            return board;
          })(),
        ),
      setSelection(next, directoryRevision = publishedRevision, draftThreadId) {
        activeDraftThreadId = draftThreadId;
        const same =
          selection &&
          sameActivityParent(selection, next) &&
          selection.workspaceId === next.workspaceId &&
          selection.organizationId === next.organizationId &&
          selection.personId === next.personId &&
          selection.vmId === next.vmId;
        const changed =
          !same ||
          selectionDirectoryRevision !== directoryRevision ||
          notifiedPublicationVersion !== publicationVersion;
        const catalogChanged = Boolean(
          native.adapter?.accountModelSelection && !same,
        );
        if (!same) {
          goalSelection.abort(denied());
          goalSelection = new AbortController();
          teamCatalog = undefined;
          selection = next;
          firstSelection.abort();
        }
        selectionDirectoryRevision = directoryRevision;
        notifiedPublicationVersion = publicationVersion;
        for (const notify of selectionObservers) notify(catalogChanged);
        if (changed) publishModelChange(next.nativeSessionId, false);
      },
      publishedDirectoryRootIds() {
        return [...publishedRoots.keys()];
      },
      didPublishDirectory({ roots, revision, nextCursor }, cursor) {
        if (cursor !== undefined) {
          // Only extend the page chain the browser is currently viewing.
          // A delayed page must not resurrect roots after a refresh/select.
          if (revision !== publishedRevision || cursor !== publishedCursor)
            return;
          publicationVersion++;
          for (const root of roots)
            publishedRoots.set(root.nativeSessionId, root);
          publishedCursor = nextCursor;
          return;
        }
        if (revision <= publishedRevision) return;
        publicationVersion++;
        publishedRevision = revision;
        publishedCursor = nextCursor;
        const previous = publishedRoots;
        publishedRoots = new Map(
          roots.map((root) => [root.nativeSessionId, root]),
        );
        const changed =
          previous.size !== publishedRoots.size ||
          roots.some(
            (root) =>
              !sameActivityParent(previous.get(root.nativeSessionId), root),
          );
        if (changed) for (const invalidate of scheduleObservers) invalidate();
      },
      async close() {
        closing.abort();
        await Promise.allSettled([
          ...operations,
          ...terminalScopeRetiring.values(),
        ]);
      },
      bundle: ({ reference, revision }, signal) =>
        own(
          withLinkedAbortSignal(
            [signal, revoked],
            async (active) =>
              (await held.readReference(reference, revision, active)).data,
          ),
        ),
      uploadAttachment: (context, request, body, caller) =>
        own(
          (async () => {
            using signalLink = createLinkedAbortSignal([caller, revoked], {
              timeoutMs: 120_000,
            });
            const signal = signalLink.signal;
            const target = await authorize(context, request.sessionId, signal);
            if (target.nativeSessionId !== target.rootNativeSessionId)
              throw denied();
            await native.assertAttachmentAccess(
              context,
              target.rootNativeSessionId,
              signal,
            );
            const receipt = await native.uploadAttachment(
              context,
              request,
              body,
              signal,
            );
            await native.assertAttachmentAccess(
              context,
              target.rootNativeSessionId,
              signal,
            );
            return receipt;
          })(),
        ),
      rpc: (context, request, caller) =>
        own(
          (async () => {
            using signalLink = createLinkedAbortSignal([caller, revoked]);
            const signal = signalLink.signal;
            const message = clientRequestSchema.parse(
              JSON.parse(request.envelope),
            );
            const { method, payload, rpcId } = message;
            if (
              method !== request.endpoint ||
              (request.teamThreadId &&
                method !== 'session/cancel' &&
                !delegationHistoryReads.has(method))
            )
              throw denied();
            if (method === accountDraftModelCatalogEndpoint) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              return encodeResult(
                rpcId,
                await draftModelCatalog(context, args, signal),
                [],
              );
            }
            if (method === 'session/cancel') {
              try {
                return await cancelAccountTurn(
                  context,
                  payload,
                  rpcId,
                  signal,
                  request.teamThreadId,
                );
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              }
            }
            if (method === 'session/rename' || method === 'settings/mutate') {
              const presentation = await invokePresentation(
                context,
                message,
                signal,
              );
              if (presentation) return presentation;
            }
            if (method === 'commands/execute') {
              try {
                const goals = native.goal;
                if (!goals) throw denied();
                const wire = TYPERT_COMMANDS.methods[method];
                const { args } =
                  DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                const { agentId, line, submittedAttachments } = wire
                  .input({ strict: true })
                  .create()
                  .parse(args);
                const currentRoot = requireSelection();
                const selected = goalSelection.signal;
                const target = await authorize(context, agentId, signal);
                if (
                  submittedAttachments.length > 0 ||
                  line.length > 4_096 ||
                  target.rootNativeSessionId !== agentId ||
                  currentRoot.nativeSessionId !== agentId ||
                  selected.aborted
                )
                  throw denied();
                const plan = goalCommandPlan.parse(
                  await goals.command(context, agentId, line, signal, 'plan'),
                );
                selected.throwIfAborted();
                const approve = (value: JsonValue) => {
                  selected.throwIfAborted();
                  wire.result.create().parse(value);
                };
                const result =
                  plan.kind === 'native-result'
                    ? await goals.command(
                        context,
                        agentId,
                        line,
                        signal,
                        'readonly',
                      )
                    : plan.kind === 'pause'
                      ? await goals.pause(
                          context,
                          agentId,
                          plan.expected,
                          signal,
                          line,
                          selected,
                        )
                      : plan.kind === 'clear'
                        ? await goals.clear(
                            context,
                            agentId,
                            plan.expected,
                            line,
                            signal,
                            selected,
                          )
                        : await goals.mutate(
                            context,
                            agentId,
                            rpcId,
                            plan.mutation,
                            signal,
                            line,
                            approve,
                          );
                await native.assertCurrent(context, signal);
                if (plan.kind === 'native-result') selected.throwIfAborted();
                const value = wire.result.create().parse(result);
                return encodeResult(
                  rpcId,
                  value === undefined ? undefined : z.json().parse(value),
                  [],
                );
              } catch (error) {
                signal.throwIfAborted();
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: { ok: false, error: pageRemoteFailure(error) },
                });
              }
            }
            if (
              method === 'goals/get' ||
              method === 'goals/create' ||
              method === 'goals/resume' ||
              method === 'goals/pause'
            ) {
              try {
                const goals = native.goal;
                if (!goals) throw denied();
                const wire = TYPERT_GOAL.methods[method];
                const { args } =
                  DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                const requested = wire
                  .input({ strict: true })
                  .create()
                  .parse(args);
                const id = requested.agentId;
                const currentRoot = requireSelection();
                const selected = goalSelection.signal;
                const target = await authorize(context, id, signal);
                if (
                  target.rootNativeSessionId !== id ||
                  currentRoot.nativeSessionId !== id ||
                  selected.aborted
                )
                  throw denied();
                const approve = (value: unknown) => {
                  selected.throwIfAborted();
                  wire.result.create().parse(value);
                };
                const created = (value: unknown) => {
                  const { id, revision } = z
                    .object({ id: z.string(), revision: z.int().positive() })
                    .parse(value);
                  return { ref: { id, revision } };
                };
                let result: unknown;
                if (method === 'goals/get') {
                  result = (await goals.get(context, id, signal)) ?? undefined;
                } else if (method === 'goals/create') {
                  const { request } = TYPERT_GOAL.methods[method]
                    .input({ strict: true })
                    .create()
                    .parse(args);
                  const goal = await goals.mutate(
                    context,
                    id,
                    rpcId,
                    DEntryGoalMutationSchema.parse({
                      operation: 'create',
                      ...request,
                    }),
                    signal,
                    undefined,
                    (value) => approve(created(value)),
                  );
                  result = created(goal);
                } else {
                  const { ref } = TYPERT_GOAL.methods[method]
                    .input({ strict: true })
                    .create()
                    .parse(args);
                  result =
                    method === 'goals/pause'
                      ? await goals.pause(
                          context,
                          id,
                          ref,
                          signal,
                          undefined,
                          selected,
                        )
                      : await goals.mutate(
                          context,
                          id,
                          rpcId,
                          DEntryGoalMutationSchema.parse({
                            operation: 'resume',
                            goalId: ref.id,
                            revision: ref.revision,
                          }),
                          signal,
                          undefined,
                          approve,
                        );
                }
                await native.assertCurrent(context, signal);
                if (method === 'goals/get') selected.throwIfAborted();
                const value = wire.result.create().parse(result);
                return encodeResult(
                  rpcId,
                  value === undefined ? undefined : z.json().parse(value),
                  [],
                );
              } catch (error) {
                signal.throwIfAborted();
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: { ok: false, error: pageRemoteFailure(error) },
                });
              }
            }
            const antEndpoint =
              accountAntCollabEndpointSchema.safeParse(method);
            if (antEndpoint.success) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const root = requireSelection();

              const { sessionId, state, readbackGrantEpoch, rootProof } = z
                .strictObject({
                  sessionId: z.string().min(1).max(256),
                  state: accountAntCollabStateSchema.optional(),
                  readbackGrantEpoch: z.uuid().optional(),
                  rootProof: accountAntCollabRootProofSchema.optional(),
                })
                .parse(args);
              const foreground = !state && !readbackGrantEpoch;
              if (
                (foreground && sessionId !== root.nativeSessionId) ||
                (state && readbackGrantEpoch) ||
                (antEndpoint.data === 'allrice-ant-collab/set') !==
                  Boolean(state)
              )
                throw denied();
              const epoch = state?.grantEpoch ?? readbackGrantEpoch;
              if (
                epoch &&
                (!rootProof ||
                  !timingSafeEqual(
                    Buffer.from(rootProof),
                    Buffer.from(teamRootProof(sessionId, epoch)),
                  ))
              )
                throw denied();
              // A preference write or its stored receipt uses the already
              // authorized root and epoch. Only the foreground read can
              // confirm an active view and restore its tools.
              const result = await native.antCollab(
                context,
                sessionId,
                state,
                signal,
                readbackGrantEpoch,
              );
              if (foreground && selection !== root) throw denied();
              return encodeResult(
                rpcId,
                {
                  ...result,
                  rootProof: teamRootProof(sessionId, result.grantEpoch),
                },
                [],
              );
            }
            if (method === 'session/selectModel') {
              try {
                const checked = await invocation(
                  context,
                  method,
                  payload,
                  'http',
                  signal,
                );
                const { target } = await authorize(
                  context,
                  checked.nativeSessionId,
                  signal,
                );
                const option = native.adapter?.accountModelSelection;
                if (
                  !option ||
                  !accountModelSelectionEnabled(
                    native.adapter,
                    target.nativeSessionId,
                  )
                )
                  throw denied();
                const { request: requested } = TYPERT_REMOTE.methods[method]
                  .input({ strict: true })
                  .create()
                  .parse(checked.payload.args);
                const { connectionId, selected, revision } =
                  await saveDEntryAccountModelSelection(
                    context,
                    native.host,
                    target,
                    option.connectionId,
                    requested,
                    signal,
                    option.openAiSolHigh,
                  );
                captureDEntryAccountPublicationSource(() => ({
                  ...rootSource(target),
                  modelSelectionRevision: revision,
                  modelRoutes: [
                    {
                      connectionId,
                      provider: selected.provider,
                      model: selected.model,
                      efforts: [selected.reasoningEffort],
                    },
                  ],
                }));
                publishModelChange(target.nativeSessionId, true);
                signal.throwIfAborted();
                return encodeResult(
                  rpcId,
                  z
                    .json()
                    .parse(
                      TYPERT_REMOTE.methods[method].result
                        .create()
                        .parse({ selected }),
                    ),
                  [],
                );
              } catch (error) {
                if (signal.aborted) throw error;
                return rpcFailure(rpcId, error);
              }
            }
            if (method === 'session/create') {
              // rc.2 restores an existing blank by calling createNamed. The
              // account's explicit New button uses its separate select/create
              // operation. This unary can only acknowledge an existing root.
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const { request: saved } = TYPERT_REMOTE.methods[method]
                .input({ strict: true })
                .create()
                .parse(args);
              if (!saved.sessionId || saved.cwd !== undefined) throw denied();
              const { target: root } = await authorize(
                context,
                saved.sessionId,
                signal,
              );
              if (
                root.parentNativeSessionId !== null ||
                (saved.workspaceId !== undefined &&
                  saved.workspaceId !== root.nativeWorkspaceId) ||
                (saved.agentPreset !== undefined &&
                  saved.agentPreset !== root.preset.agentPreset &&
                  saved.agentPreset !== 'standard')
              )
                throw denied();
              signal.throwIfAborted();
              return encodeResult(
                rpcId,
                z.json().parse(
                  TYPERT_REMOTE.methods[method].result.create().parse({
                    sessionId: root.nativeSessionId,
                    agentPreset: root.preset.agentPreset,
                  }),
                ),
                [],
              );
            }
            if (isAccountTerminalEndpoint(method)) {
              try {
                const { args, sessionId, terminalId } = accountTerminalRequest(
                  method,
                  payload,
                  false,
                );
                const target = await authorizeTerminal(
                  context,
                  sessionId,
                  signal,
                  true,
                  { captureSource: true },
                );
                const invoke = async (
                  scope: DEntryPrincipalControlScope,
                  scopeId: string,
                  active: AbortSignal,
                ) => {
                  const result = await scope.invokePage(
                    { kind: 'page', scopeId, endpoint: method, args },
                    active,
                  );
                  return encodeResult(rpcId, result.value, result.attachments);
                };
                if (method === 'terminal/list') {
                  const owner = terminalScopes.get(
                    terminalKey(context, target),
                  );
                  if (!owner) return encodeResult(rpcId, [], []);
                  const record = await waitForDEntryAccountRead(owner, signal);
                  if (
                    record.isClosing() ||
                    record.scope.revoked.aborted ||
                    record.authorityRevoked.aborted ||
                    !sameDEntryIdentity(record.identity, target.proof.identity)
                  )
                    return encodeResult(rpcId, [], []);
                  const { scope, scopeId } = record;
                  using activeLink = createLinkedAbortSignal([
                    signal,
                    scope.revoked,
                    record.authorityRevoked,
                  ]);
                  const active = activeLink.signal;
                  record.operations++;
                  record.revision++;
                  const revision = record.revision;
                  let liveIds: Set<string> | undefined;
                  try {
                    const result = await scope.invokePage(
                      { kind: 'page', scopeId, endpoint: method, args },
                      active,
                    );
                    const filtered = Array.isArray(result.value)
                      ? result.value.filter(
                          (entry) =>
                            entry &&
                            typeof entry === 'object' &&
                            'id' in entry &&
                            typeof entry.id === 'string' &&
                            record.owned.has(entry.id),
                        )
                      : result.value;
                    if (Array.isArray(result.value)) {
                      liveIds = new Set(
                        result.value.flatMap((entry) =>
                          entry &&
                          typeof entry === 'object' &&
                          'id' in entry &&
                          typeof entry.id === 'string'
                            ? [entry.id]
                            : [],
                        ),
                      );
                    }
                    return encodeResult(rpcId, filtered, result.attachments);
                  } finally {
                    record.operations--;
                    if (
                      liveIds &&
                      !record.operations &&
                      record.revision === revision &&
                      !record.isClosing()
                    ) {
                      for (const id of record.owned)
                        if (!liveIds.has(id)) record.owned.delete(id);
                      if (!record.owned.size)
                        await waitForDEntryAccountRead(
                          record.close(),
                          signal,
                        ).catch(() => {});
                    }
                  }
                }
                const requiresOwned =
                  method === 'terminal/close' || method === 'terminal/rename';
                let owner =
                  method === 'terminal/create'
                    ? terminalScope(context, target)
                    : requiresOwned
                      ? terminalScopes.get(terminalKey(context, target))
                      : undefined;
                if (requiresOwned && !owner)
                  throw new RemoteError(
                    'terminal/unavailable',
                    'Terminal no longer exists in this Session',
                    {},
                  );
                if (owner) {
                  let record = await waitForDEntryAccountRead(owner, signal);
                  if (
                    method === 'terminal/create' &&
                    (record.isClosing() || record.scope.revoked.aborted) &&
                    !record.authorityRevoked.aborted
                  ) {
                    await waitForDEntryAccountRead(record.close(), signal);
                    owner = terminalScope(context, target);
                    record = await waitForDEntryAccountRead(owner, signal);
                  }
                  if (
                    record.isClosing() ||
                    record.scope.revoked.aborted ||
                    record.authorityRevoked.aborted ||
                    !sameDEntryIdentity(
                      record.identity,
                      target.proof.identity,
                    ) ||
                    (requiresOwned &&
                      (!terminalId || !record.owned.has(terminalId)))
                  )
                    throw record.authorityRevoked.aborted
                      ? denied()
                      : new RemoteError(
                          'terminal/unavailable',
                          'Terminal no longer exists in this Session',
                          {},
                        );
                  const { scope, scopeId } = record;
                  using activeLink = createLinkedAbortSignal([
                    signal,
                    scope.revoked,
                    record.authorityRevoked,
                  ]);
                  const active = activeLink.signal;
                  record.operations++;
                  record.revision++;
                  const creating = method === 'terminal/create' && terminalId;
                  const previouslyOwned =
                    creating && record.owned.has(creating);
                  if (creating) record.owned.add(creating);
                  try {
                    const result = await invoke(scope, scopeId, active);
                    if (creating) record.owned.add(creating);
                    if (method === 'terminal/close' && terminalId)
                      record.owned.delete(terminalId);
                    return result;
                  } catch (error) {
                    if (creating) {
                      if (terminalCreateUnallocated(pageRemoteFailure(error))) {
                        if (!previouslyOwned) record.owned.delete(creating);
                      } else record.owned.add(creating);
                    }
                    throw error;
                  } finally {
                    record.operations--;
                    if (!record.operations && !record.owned.size) {
                      await waitForDEntryAccountRead(
                        record.close(),
                        signal,
                      ).catch(() => {});
                    } else {
                      await withLinkedAbortSignal(
                        [
                          signal,
                          native.revoked,
                          scope.revoked,
                          record.authorityRevoked,
                        ],
                        record.sweep,
                        { timeoutMs: 5_000 },
                      );
                    }
                  }
                }
                return await use(context, target.proof, signal, invoke, true);
              } catch (error) {
                if (signal.aborted) throw error;
                return rpcFailure(rpcId, error);
              }
            }
            if (isAccountOfficePreviewEndpoint(method)) {
              try {
                const office = accountOfficePreviewRequest(method, payload);
                if (office.method === 'officeToPdf/generation') {
                  await awaitAccountAuthorityRead(signal, (reading) =>
                    native.assertCurrent(context, reading),
                  );
                } else {
                  const authorized = await native.authorizePreview(
                    context,
                    office.sessionId,
                    accountPreviewRequest('workspaceFiles/stat', {
                      args: {
                        workspaceFileScopeId: office.sessionId,
                        path: office.path,
                      },
                    }),
                    signal,
                  );
                  for (const s of authorized.sources ?? [])
                    captureDEntryAccountPublicationSource(() => s);
                }
                return rpcFailure(
                  rpcId,
                  new RemoteError(
                    'gateway/invocation-unavailable',
                    'Office document preview is unavailable.',
                    { endpoint: method },
                  ),
                );
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              }
            }
            if (isAccountPreviewEndpoint(method)) {
              const key = native.host.generation;
              let release: (() => void) | undefined;
              try {
                const count = activePreviews.get(key) ?? 0;
                if (count >= 2)
                  return Response.json({
                    type: 'server-response',
                    rpcId,
                    result: {
                      ok: false,
                      error: {
                        code: 'gateway/unavailable',
                        message: 'Preview capacity is busy. Retry shortly.',
                        details: {},
                      },
                    },
                  });
                activePreviews.set(key, count + 1);
                release = () => {
                  const remaining = (activePreviews.get(key) ?? 1) - 1;
                  if (remaining) activePreviews.set(key, remaining);
                  else activePreviews.delete(key);
                };
                const preview = accountPreviewRequest(method, payload);
                let capturedByNative = false;
                const snapshot = await native.readWorkspacePreview(
                  context,
                  preview.sessionId,
                  preview,
                  signal,
                  {
                    verifyAfterRead: false,
                    onAuthorized: (sources) => {
                      capturedByNative = true;
                      for (const s of sources)
                        captureDEntryAccountPublicationSource(() => s);
                    },
                  },
                );
                if (!capturedByNative) {
                  const fallback = await authorizeActiveRoot(
                    context,
                    preview.sessionId,
                    signal,
                    true,
                    { a2WriteOpen: true, captureSource: true },
                  );
                  const resolved = accountPreviewPath(
                    fallback.target.cwd,
                    preview.path,
                    preview.baseFile,
                  );
                  if (
                    resolved.relative.split('/')[0] !==
                    fallback.target.employeeInstanceId
                  )
                    throw denied();
                }
                const result = accountPreviewResult(rpcId, preview, snapshot);
                accountResponseGuard.set(result, {
                  verify: async (active) => {
                    using finalLink = createLinkedAbortSignal([
                      active,
                      caller,
                      revoked,
                    ]);
                    const final = finalLink.signal;
                    const next = await native.authorizePreview(
                      context,
                      preview.sessionId,
                      preview,
                      final,
                    );
                    if (snapshot && next.absolute !== snapshot.absolutePath)
                      throw denied();
                    final.throwIfAborted();
                  },
                  release,
                });
                release = undefined;
                return result;
              } catch (error) {
                signal.throwIfAborted();
                return rpcFailure(rpcId, error);
              } finally {
                release?.();
              }
            }
            if (method === 'workspaceFiles/list') {
              const {
                args: { workspaceFileScopeId, path },
              } = accountDirectoryRequest.parse(payload);
              const target = await authorize(
                context,
                workspaceFileScopeId,
                signal,
              );
              if (target.nativeSessionId !== target.rootNativeSessionId)
                throw denied();
              const value = await native.listWorkspaceDirectory(
                context,
                target.rootNativeSessionId,
                path,
                signal,
              );
              if ('error' in value)
                return Response.json({
                  type: 'server-response',
                  rpcId,
                  result: {
                    ok: false,
                    error: {
                      code: 'workspace-file/' + value.error,
                      message: 'The directory cannot be listed.',
                      details: {
                        path,
                        ...('kind' in value && { kind: value.kind }),
                      },
                    },
                  },
                });
              return encodeResult(rpcId, value, []);
            }
            const schedule = scheduleEndpoints.find(
              (endpoint) => endpoint === method,
            );
            if (schedule) {
              const { args } =
                DEntryPageRpcRequestSchema.shape.payload.parse(payload);
              const result = await readProductionAccountSchedule(
                {
                  context,
                  host: native.host,
                  owner: native.owner,
                  directory: async (active, nativeSessionIds) => {
                    const visible = await directory(
                      context,
                      active,
                      nativeSessionIds,
                    );
                    for (const source of accountDirectoryPublicationSources(
                      visible,
                    ))
                      captureDEntryAccountPublicationSource(() => source);
                    return visible;
                  },
                  assertCurrent: (active) =>
                    native.assertCurrent(context, active),
                },
                schedule,
                args,
                signal,
              );
              return Response.json({
                type: 'server-response',
                rpcId,
                ...result,
              });
            }
            if (
              !readSession.has(method) &&
              !metadata.has(method) &&
              method !== 'commands/list' &&
              method !== 'schedule/list' &&
              method !== 'settings/mutate'
            )
              throw denied();
            if (method === 'session/modelCatalog') noArgs.parse(payload);
            const checked = readSession.has(method)
              ? await invocation(
                  context,
                  method,
                  payload,
                  'http',
                  signal,
                  request.teamThreadId,
                  true,
                )
              : undefined;
            const args = jsonObject.parse(
              DEntryPageRpcRequestSchema.shape.payload.parse(payload).args,
            );
            const selectedRoot = selection;
            const selectedFocus = goalSelection.signal;
            if (method === 'settings/mutate') localeMutationArgs.parse(args);
            const catalogTarget =
              method === 'commands/list'
                ? commandCatalogArgs.parse(args).agentId
                : method === 'schedule/list'
                  ? TYPERT_SCHEDULE.methods[method]
                      .input({ strict: true })
                      .create()
                      .parse(args).request.sessionId
                  : undefined;
            if (catalogTarget === '') throw denied();
            const facts = catalogTarget
              ? (
                  await authorize(
                    context,
                    catalogTarget,
                    signal,
                    undefined,
                    true,
                  )
                ).proof
              : checked
                ? checked.resource.proof
                : await pin(
                    context,
                    selectedRoot ?? requireSelection(),
                    signal,
                    true,
                  );
            using team = checked?.resource.teamSource
              ? createLinkedAbortSignal([signal, checked.resource.teamSource])
              : undefined;
            return await use(
              context,
              facts,
              team?.signal ?? signal,
              async (scope, scopeId, active, holdForPublication) => {
                try {
                  if (method === 'session/attachment' && checked) {
                    const result = await scope.invoke(
                      {
                        scopeId,
                        endpoint: method,
                        args: TYPERT_REMOTE.methods[method]
                          .input({ strict: true })
                          .create()
                          .parse(args),
                      },
                      active,
                    );
                    await recheckInvocation(context, checked, active);
                    return confirmTeamRead(
                      encodeScopedResult(rpcId, result),
                      context,
                      method,
                      payload,
                      checked,
                      caller,
                      request.teamThreadId,
                    );
                  }
                  const result = await scope.invokePage(
                    { kind: 'page', scopeId, endpoint: method, args },
                    active,
                  );
                  if (checked)
                    await recheckInvocation(context, checked, active);
                  if (result.modelDisclosure !== undefined) {
                    if (
                      (method !== 'session/page' &&
                        method !== 'session/projections') ||
                      !checked ||
                      result.attachments.length
                    )
                      throw denied();
                    captureDEntryModelDisclosure(
                      DEntryModelDisclosureSchema.parse(result.modelDisclosure),
                    );
                  }
                  if (catalogTarget)
                    await authorize(
                      context,
                      catalogTarget,
                      active,
                      undefined,
                      true,
                    );
                  const sidebar =
                    method === 'session/list'
                      ? await sidebarSessionList(context, result.value, active)
                      : undefined;
                  if (sidebar && hasDEntryAccountPublicationCapture())
                    for (const notify of childCatalogObservers)
                      notify(result.value);
                  const team = teamCatalog;
                  let value = sidebar
                    ? sidebar.value
                    : method === 'session/modelCatalog'
                      ? await modelCatalog(
                          result.value,
                          selectedRoot ?? requireSelection(),
                        )
                      : method === 'commands/list'
                        ? commandCatalogRows
                            .parse(result.value)
                            .filter(
                              ({ name }) =>
                                typeof name === 'string' &&
                                (accountCommands.has(name) ||
                                  (Boolean(native.goal) && name === 'goal')),
                            )
                        : result.value;
                  const crossWorkspaceSidebar = Boolean(
                    sidebar &&
                    team?.signal === selectedFocus &&
                    team.crossWorkspace.size &&
                    !result.attachments.length,
                  );
                  if (
                    crossWorkspaceSidebar &&
                    selectedRoot &&
                    hasDEntryAccountPublicationCapture()
                  ) {
                    using focusedLink = createLinkedAbortSignal([
                      active,
                      selectedFocus,
                    ]);
                    const focused = focusedLink.signal;
                    if (!focused.aborted) {
                      try {
                        const board = await readDEntryDelegationTeam(
                          context,
                          native.host,
                          selectedRoot.threadId,
                          focused,
                          { source: selectedRoot },
                        );
                        focused.throwIfAborted();
                        const peers = new Set(
                          membersOf(board)
                            .filter(
                              (member) =>
                                member.workspaceId !== input.workspaceId &&
                                team!.crossWorkspace.has(
                                  member.nativeSessionId,
                                ),
                            )
                            .map((member) => member.nativeSessionId),
                        );
                        if (peers.size) {
                          const catalog = nativeSessionList.parse(
                            projectAccountCatalog(
                              'session/list',
                              result.value,
                              { roots: [...sidebar!.parents.values()] },
                              undefined,
                              peers,
                            ),
                          );
                          value = {
                            items: [...catalog.items, ...sidebar!.children],
                          };
                          captureDEntryAccountDelegationPublication(
                            buildDEntryAccountDelegationTeamPublication(
                              rootSource(selectedRoot),
                              board,
                              { a2WriteOpen: true },
                            ),
                          );
                        }
                      } catch (error) {
                        if (
                          !(focused.aborted && error === focused.reason) &&
                          !(error instanceof DEntryDelegationHistoryUnavailable)
                        )
                          throw error;
                      }
                    }
                  }
                  // Ordinary root, checked, and sidebar projections already
                  // rechecked the carrier in SQL opened after the native reply.
                  if (!sidebar && !catalogTarget && !checked)
                    await native.assertCurrent(context, active);
                  active.throwIfAborted();
                  const reply = encodeResult(
                    rpcId,
                    value === undefined ? undefined : z.json().parse(value),
                    result.attachments,
                  );
                  if (method === 'skills/list') {
                    const observation = result.skillObservation;
                    if (!observation || !checked || checked.resource.teamSource)
                      throw denied();
                    const guard = scope.pinSkillPublication?.(observation);
                    if (!guard) throw denied();
                    await guard.verify(active);
                    if (hasDEntryAccountPublicationCapture()) {
                      captureDEntryAccountPublicationSource(() => ({
                        ...rootSource(checked.resource.root),
                        skillFence: observation.fence,
                      }));
                      accountResponseGuard.set(reply, {
                        ...guard,
                        skillFence: observation.fence,
                        release: holdForPublication(),
                      });
                    }
                    return reply;
                  }
                  if (checked)
                    return confirmTeamRead(
                      reply,
                      context,
                      method,
                      payload,
                      checked,
                      caller,
                      request.teamThreadId,
                    );
                  if (
                    sidebar &&
                    team?.signal === selectedFocus &&
                    team.crossWorkspace.size &&
                    selectedRoot &&
                    !result.attachments.length &&
                    !hasDEntryAccountPublicationCapture()
                  )
                    accountResponseGuard.set(reply, {
                      async publish(write, final) {
                        using budget = createDEntryAccountReadBudget(caller, [
                          revoked,
                          final,
                        ]);
                        const active = budget.signal;
                        using focusedLink = createLinkedAbortSignal([
                          active,
                          selectedFocus,
                        ]);
                        const focused = focusedLink.signal;
                        let published = false;
                        const publish = (
                          ordinary: DEntryAccountDirectory['roots'],
                          locked: ReadonlySet<string>,
                          assertLive: () => void,
                          peers?: ReadonlySet<string>,
                        ) => {
                          const roots = ordinary.filter(({ threadId }) =>
                            locked.has(threadId),
                          );
                          const retained = new Map(
                            roots.map((root) => [root.nativeSessionId, root]),
                          );
                          const catalog = nativeSessionList.parse(
                            projectAccountCatalog(
                              'session/list',
                              result.value,
                              { roots },
                              undefined,
                              peers,
                            ),
                          );
                          // Team peers and ordinary child activity have separate grants.
                          // Retain child activity only for the same locked parent.
                          const children = sidebar.children.filter(
                            ({ parentSessionId }) =>
                              sameActivityParent(
                                sidebar.parents.get(parentSessionId),
                                retained.get(parentSessionId),
                              ),
                          );
                          const body = JSON.stringify({
                            type: 'server-response',
                            rpcId,
                            result: {
                              ok: true,
                              value: { items: [...catalog.items, ...children] },
                            },
                          });
                          assertLive();
                          published = true;
                          write(body);
                        };
                        const ordinary = await waitForDEntryAccountRead(
                          directory(context, active, [
                            ...sidebar.parents.keys(),
                          ]),
                          active,
                        );
                        if (!focused.aborted) {
                          try {
                            await readDEntryDelegationTeam(
                              context,
                              native.host,
                              selectedRoot.threadId,
                              focused,
                              {
                                budget,
                                source: selectedRoot,
                                directoryRoots: ordinary.roots,
                                write(board, locked, assertLive) {
                                  focused.throwIfAborted();
                                  const peers = new Set(
                                    membersOf(board)
                                      .filter(
                                        (member) =>
                                          member.workspaceId !==
                                            input.workspaceId &&
                                          team.crossWorkspace.has(
                                            member.nativeSessionId,
                                          ),
                                      )
                                      .map((member) => member.nativeSessionId),
                                  );
                                  publish(
                                    ordinary.roots,
                                    locked,
                                    assertLive,
                                    peers,
                                  );
                                },
                              },
                            );
                            return;
                          } catch (error) {
                            if (
                              published ||
                              !budget.canStart() ||
                              (!(focused.aborted && error === focused.reason) &&
                                !(
                                  error instanceof
                                  DEntryDelegationHistoryUnavailable
                                ))
                            )
                              throw error;
                          }
                        }
                        // Losing the independent team proof must not suppress
                        // the regular same-workspace catalog.
                        await publishDEntryAccountHistoryCatalog(
                          context,
                          native.host,
                          ordinary.roots,
                          active,
                          (locked, assertLive) =>
                            publish(ordinary.roots, locked, assertLive),
                          budget,
                        );
                      },
                      release() {},
                    });
                  return reply;
                } catch (error) {
                  active.throwIfAborted();
                  return Response.json({
                    type: 'server-response',
                    rpcId,
                    result: { ok: false, error: pageRemoteFailure(error) },
                  });
                }
              },
              checked?.resource.teamSource ? undefined : true,
            );
          })(),
        ),
      mux: (socket) =>
        own(
          (async () => {
            const stop = new AbortController();
            using signalLink = createLinkedAbortSignal([
              socket.signal,
              revoked,
              stop.signal,
            ]);
            const signal = signalLink.signal;
            let deliverChildTerminal:
              ((frame: unknown) => Promise<void>) | undefined;
            let catalogView:
              | {
                  root: AccountRoot;
                  focus: AbortSignal;
                  revision: number;
                  version: number;
                  read(): ReturnType<typeof muxDirectory>;
                }
              | undefined;
            function selectionCatalog() {
              const root = requireSelection();
              const focus = goalSelection.signal;
              const revision = selectionDirectoryRevision;
              const version = publicationVersion;
              if (
                catalogView?.focus === focus &&
                catalogView.revision === revision &&
                catalogView.version === version
              )
                return catalogView;
              const ids = [
                ...new Set([root.nativeSessionId, ...publishedRoots.keys()]),
              ];
              let reading: ReturnType<typeof muxDirectory> | undefined;
              return (catalogView = {
                root,
                focus,
                revision,
                version,
                // Both native streams share the SQL snapshot for this focus.
                // Each projected frame still goes through its live send gate.
                read: () =>
                  (reading ??= withLinkedAbortSignal(
                    [signal, focus],
                    (active) =>
                      muxDirectory(
                        socket,
                        active,
                        { observe: true },
                        ids,
                        root,
                      ),
                  )),
              });
            }
            type Stream = {
              stop: AbortController;
              cancel: AbortController;
              joined: Promise<void>;
              input?: (frame: DEntryPageInput) => Promise<void>;
              inputReady?: {
                promise: Promise<(frame: DEntryPageInput) => Promise<void>>;
                resolve: (
                  fn: (frame: DEntryPageInput) => Promise<void>,
                ) => void;
                reject: (reason?: unknown) => void;
              };
              uplink?: ReturnType<typeof accountTerminalUplink>;
              reportLoss?: boolean;
            };
            const streams = new Map<string, Stream>();
            const releaseFrames = new Set<Promise<void>>();
            // Older DSH clients ignore a valid item on an unallocated stream.
            const sendSeatReceipt = (
              value:
                | { type: 'mux-seats'; limit: typeof accountMuxStreamLimit }
                | { type: 'stream-released'; streamId: string },
            ) =>
              socket.send(
                JSON.stringify({
                  type: 'item',
                  streamId: accountMuxSeatStream,
                  value,
                }),
                undefined,
                signal,
                undefined,
                socket.publication ? [] : undefined,
              );
            try {
              await sendSeatReceipt({
                type: 'mux-seats',
                limit: accountMuxStreamLimit,
              });
              for await (const frame of socket.incoming) {
                signal.throwIfAborted();
                if (frame.type !== 'open') {
                  const stream = streams.get(frame.streamId);
                  // The native mux drops frames for streams that already ended.
                  if (!stream) continue;
                  if (frame.type === 'cancel') {
                    stream.cancel.abort();
                    stream.stop.abort();
                  } else if (frame.type === 'item' && !stream.uplink)
                    throw denied();
                  else if (stream.uplink && !stream.stop.signal.aborted) {
                    const write =
                      stream.input ??
                      (stream.inputReady
                        ? async (queued: DEntryPageInput) => {
                            const ready = await stream.inputReady!.promise;
                            return ready(queued);
                          }
                        : undefined);
                    if (!write) {
                      stream.stop.abort();
                      continue;
                    }
                    try {
                      stream.uplink.enqueue(
                        frame.type === 'end'
                          ? { type: 'input-end' }
                          : {
                              type: 'input',
                              value: accountTerminalInput(frame.value),
                            },
                        write,
                      );
                    } catch (error) {
                      stream.reportLoss = true;
                      stream.stop.abort(error);
                    }
                  }
                  continue;
                }
                const { streamId, endpoint } = frame;
                if (
                  streamId === accountMuxSeatStream ||
                  streams.has(streamId) ||
                  streams.size >= accountMuxStreamLimit
                )
                  throw denied();
                const streamStop = new AbortController();
                const browserCancel = new AbortController();
                const childLink = createLinkedAbortSignal([
                  signal,
                  streamStop.signal,
                ]);
                const child = childLink.signal;
                let inputReady: Stream['inputReady'];
                if (endpoint === 'terminal/attach') {
                  let resolve!: (
                    fn: (frame: DEntryPageInput) => Promise<void>,
                  ) => void;
                  let reject!: (reason?: unknown) => void;
                  const promise = new Promise<
                    (frame: DEntryPageInput) => Promise<void>
                  >((res, rej) => {
                    resolve = res;
                    reject = rej;
                  });
                  void promise.catch(() => {});
                  inputReady = { promise, resolve, reject };
                }
                const record: Stream = {
                  stop: streamStop,
                  cancel: browserCancel,
                  joined: Promise.resolve(),
                  inputReady,
                  uplink:
                    endpoint === 'terminal/attach'
                      ? accountTerminalUplink(streamStop)
                      : undefined,
                };
                // Native failure still needs its own error frame. Only the
                // browser's cancel may discard a pending scoped delivery.
                let source: DEntryAccountPublicationSource[] = [];
                let terminalStarted = false;
                const send = (
                  value: {
                    type: 'item' | 'error' | 'end';
                    streamId: string;
                    [key: string]: unknown;
                  },
                  assertObserved?: () => void,
                  publish?: (write: () => void) => Promise<void>,
                  sources = source,
                  terminal?: true,
                  modelDisclosure?: DEntryModelDisclosure,
                ) => {
                  if (value.type !== 'item') {
                    if (terminalStarted) return Promise.resolve();
                    terminalStarted = true;
                  }
                  const serialized = JSON.stringify(value);
                  const delivery =
                    (endpoint === 'session/follow' || terminal) &&
                    value.type !== 'item' &&
                    socket.finishFollow
                      ? socket.finishFollow(serialized, browserCancel.signal)
                      : value.type === 'item' &&
                          socket.publication &&
                          socket.sendBatch &&
                          !assertObserved &&
                          !publish &&
                          !modelDisclosure &&
                          sources.length > 0
                        ? socket.sendBatch(
                            [serialized],
                            browserCancel.signal,
                            sources,
                            streamId,
                          )
                        : socket.send(
                            serialized,
                            assertObserved,
                            browserCancel.signal,
                            publish,
                            socket.publication ? sources : undefined,
                            value.type === 'item' ? streamId : undefined,
                            modelDisclosure,
                          );
                  return delivery.catch((error: unknown) => {
                    if (!browserCancel.signal.aborted) throw error;
                  });
                };
                const sendFailure = (error: unknown, reportLoss: boolean) => {
                  const publicationLoss =
                    error instanceof DEntryAccountPublicationUnavailable &&
                    socket.finishFollow !== undefined &&
                    !browserCancel.signal.aborted;
                  if (!publicationLoss && !reportLoss) return;
                  // The transient publication failure is unsent. The exact
                  // account fence can deliver a source-free, scoped terminal.
                  return send(
                    {
                      type: 'error',
                      streamId,
                      error: publicationLoss
                        ? {
                            code: 'gateway/unavailable',
                            message: error.message,
                            details: { stage: 'publication-read-unavailable' },
                          }
                        : pageRemoteFailure(error),
                    },
                    undefined,
                    undefined,
                    [],
                    publicationLoss ? true : undefined,
                  );
                };
                const joined = (async () => {
                  let { payload } = frame;
                  let teamThreadId: string | undefined;
                  if (
                    endpoint === 'session/follow' &&
                    payload &&
                    typeof payload === 'object' &&
                    'teamThreadId' in payload
                  ) {
                    const scoped = z
                      .strictObject({
                        teamThreadId: UuidSchema,
                        args: jsonObject,
                      })
                      .parse(payload);
                    teamThreadId = scoped.teamThreadId;
                    payload = { args: scoped.args };
                  }
                  if (isAccountTerminalEndpoint(endpoint)) {
                    const { args, sessionId, terminalId } =
                      accountTerminalRequest(endpoint, payload, true);
                    if (!terminalId) throw denied();
                    const context = await socket.current(child);
                    const target = await authorizeTerminal(
                      context,
                      sessionId,
                      child,
                      undefined,
                      { captureSource: false, carrierVerified: true },
                    );
                    source = [
                      {
                        ...rootSource(target.target),
                        employeeVersionId:
                          target.proof.identity.employeeVersionId,
                        employeeRevision:
                          target.proof.identity.employeeRevision,
                        a2WriteOpen: true,
                      },
                    ];
                    const owner = terminalScopes.get(
                      terminalKey(context, target),
                    );
                    if (!owner)
                      throw new RemoteError(
                        'terminal/unavailable',
                        'Terminal no longer exists in this Session',
                        {},
                      );
                    const terminalRecord = await waitForDEntryAccountRead(
                      owner,
                      child,
                    );
                    if (
                      terminalRecord.isClosing() ||
                      terminalRecord.scope.revoked.aborted ||
                      terminalRecord.authorityRevoked.aborted ||
                      !sameDEntryIdentity(
                        terminalRecord.identity,
                        target.proof.identity,
                      ) ||
                      !terminalRecord.owned.has(terminalId)
                    )
                      throw new RemoteError(
                        'terminal/unavailable',
                        'Terminal no longer exists in this Session',
                        {},
                      );
                    const { scope, scopeId } = terminalRecord;
                    terminalRecord.operations++;
                    terminalRecord.revision++;
                    let terminalAuthorityLost = false;
                    const isTerminalAuthorityLoss = (error: unknown) =>
                      error instanceof DEntryA2WriteFrozenError ||
                      (error instanceof DataAccessError &&
                        (error.code === 'authorization_denied' ||
                          error.code === 'authentication_required' ||
                          error.code === 'not_found'));
                    const loseTerminalAuthority = (error: unknown) => {
                      record.reportLoss = true;
                      streamStop.abort(error);
                      if (isTerminalAuthorityLoss(error)) {
                        terminalAuthorityLost = true;
                        void terminalRecord.close().catch(() => {
                          console.error(
                            '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
                          );
                        });
                      }
                    };
                    try {
                      using ownedLink = createLinkedAbortSignal([
                        child,
                        scope.revoked,
                        terminalRecord.authorityRevoked,
                      ]);
                      const active = ownedLink.signal;
                      const verifyTerminalStream = async (
                        checking: AbortSignal,
                      ) => {
                        const login = await socket.current(checking, {
                          observe: true,
                        });
                        const next = await authorizeTerminal(
                          login,
                          sessionId,
                          checking,
                          undefined,
                          { captureSource: false, carrierVerified: true },
                        );
                        if (
                          next.bindingRef !== target.bindingRef ||
                          next.proof.rootBindingRef !==
                            target.proof.rootBindingRef ||
                          !sameDEntryIdentity(
                            next.proof.identity,
                            target.proof.identity,
                          ) ||
                          terminalScopes.get(terminalKey(login, next)) !== owner
                        )
                          throw denied();
                        if (!terminalRecord.owned.has(terminalId))
                          throw new RemoteError(
                            'terminal/unavailable',
                            'Terminal was closed in this Session',
                            {},
                          );
                      };
                      const onAuthorityRevoked = () =>
                        loseTerminalAuthority(
                          terminalRecord.authorityRevoked.reason ?? denied(),
                        );
                      terminalRecord.authorityRevoked.addEventListener(
                        'abort',
                        onAuthorityRevoked,
                        { once: true },
                      );
                      let authority:
                        | Awaited<ReturnType<typeof openAccountStreamAuthority>>
                        | undefined;
                      try {
                        if (terminalRecord.authorityRevoked.aborted)
                          onAuthorityRevoked();
                        authority = socket.publication
                          ? undefined
                          : await openAccountStreamAuthority(
                              target.proof.identity,
                              context.sessionId,
                              active,
                              verifyTerminalStream,
                              loseTerminalAuthority,
                              { workbenchDelivery: true },
                            );
                        const batchStop = new AbortController();
                        using streamLink = createLinkedAbortSignal(
                          authority
                            ? [active, authority.signal, batchStop.signal]
                            : [active, batchStop.signal],
                        );
                        const streamSignal = streamLink.signal;
                        const stream = scope.streamPage(
                          { kind: 'page', scopeId, endpoint, args },
                          streamSignal,
                        );
                        using deliveryLink = stream.failed
                          ? createLinkedAbortSignal([
                              streamSignal,
                              stream.failed,
                            ])
                          : undefined;
                        const delivery = deliveryLink?.signal ?? streamSignal;
                        const assertOwned = () => {
                          if (
                            terminalRecord.scope.revoked.aborted ||
                            terminalRecord.authorityRevoked.aborted
                          )
                            throw denied();
                          if (!terminalRecord.owned.has(terminalId))
                            throw new RemoteError(
                              'terminal/unavailable',
                              'Terminal was closed in this Session',
                              {},
                            );
                        };
                        if (record.uplink) {
                          record.input = async (frame) => {
                            try {
                              if (authority) {
                                await authority.deliver(
                                  async (assertObserved) => {
                                    assertObserved();
                                    assertOwned();
                                    stream.send(frame);
                                  },
                                  delivery,
                                );
                              } else {
                                delivery.throwIfAborted();
                                assertOwned();
                                let observedChange = false;
                                const unsubscribe =
                                  terminalRecord.observation?.subscribe(() => {
                                    observedChange = true;
                                  });
                                try {
                                  for (
                                    let attempt = 0;
                                    attempt < 2;
                                    attempt++
                                  ) {
                                    observedChange = false;
                                    await verifyTerminalStream(delivery);
                                    await terminalRecord.observation?.observeThroughCommit(
                                      delivery,
                                    );
                                    delivery.throwIfAborted();
                                    assertOwned();
                                    if (!observedChange) break;
                                    if (attempt === 1) throw denied();
                                  }
                                  stream.send(frame);
                                } finally {
                                  unsubscribe?.();
                                }
                              }
                            } catch (error) {
                              if (isTerminalAuthorityLoss(error))
                                loseTerminalAuthority(error);
                              else if (
                                !browserCancel.signal.aborted &&
                                !signal.aborted
                              )
                                record.reportLoss = true;
                              if (
                                stream.failed?.aborted &&
                                delivery.reason === stream.failed.reason
                              ) {
                                record.reportLoss = true;
                                throw stream.failed.reason;
                              }
                              throw error;
                            }
                          };
                          record.inputReady?.resolve(record.input);
                        }
                        if (socket.publication && socket.sendBatch) {
                          const sendBatch = socket.sendBatch;
                          const queued: string[] = [];
                          let queuedBytes = 0;
                          let sourceDone = false;
                          let wakeConsumer: (() => void) | undefined;
                          let wakeProducer: (() => void) | undefined;
                          const notifyConsumer = () => {
                            const fn = wakeConsumer;
                            wakeConsumer = undefined;
                            fn?.();
                          };
                          const notifyProducer = () => {
                            const fn = wakeProducer;
                            wakeProducer = undefined;
                            fn?.();
                          };
                          const onAbort = () => {
                            notifyConsumer();
                            notifyProducer();
                          };
                          delivery.addEventListener('abort', onAbort, {
                            once: true,
                          });
                          try {
                            const produce = (async () => {
                              try {
                                for await (const item of stream) {
                                  if (
                                    item.scopeId !== scopeId ||
                                    !isRemoteJsonValue(item.value)
                                  )
                                    throw denied();
                                  assertOwned();
                                  delivery.throwIfAborted();
                                  const encoded = JSON.stringify({
                                    type: 'item',
                                    streamId,
                                    value: item.value,
                                  });
                                  while (
                                    !delivery.aborted &&
                                    (queued.length >= 32 ||
                                      queuedBytes >= 64 * 1024)
                                  ) {
                                    await new Promise<void>((resolve) => {
                                      wakeProducer = resolve;
                                    });
                                  }
                                  delivery.throwIfAborted();
                                  queued.push(encoded);
                                  queuedBytes += Buffer.byteLength(encoded);
                                  notifyConsumer();
                                }
                              } catch (error) {
                                if (isTerminalAuthorityLoss(error))
                                  batchStop.abort(error);
                                throw error;
                              } finally {
                                sourceDone = true;
                                notifyConsumer();
                              }
                            })();
                            const consume = (async () => {
                              while (!delivery.aborted) {
                                if (!queued.length) {
                                  if (sourceDone) return;
                                  await new Promise<void>((resolve) => {
                                    wakeConsumer = resolve;
                                  });
                                  continue;
                                }
                                try {
                                  delivery.throwIfAborted();
                                  assertOwned();
                                  const batch = queued.splice(0, 32);
                                  queuedBytes = queued.reduce(
                                    (sum, entry) =>
                                      sum + Buffer.byteLength(entry),
                                    0,
                                  );
                                  notifyProducer();
                                  await sendBatch(
                                    batch,
                                    delivery,
                                    source,
                                    streamId,
                                  ).catch((error: unknown) => {
                                    if (!browserCancel.signal.aborted)
                                      throw error;
                                  });
                                } catch (error) {
                                  if (isTerminalAuthorityLoss(error))
                                    loseTerminalAuthority(error);
                                  batchStop.abort(error);
                                  throw error;
                                }
                              }
                            })();
                            const settled = await Promise.allSettled([
                              produce,
                              consume,
                            ]);
                            const rejected = settled.flatMap((result) =>
                              result.status === 'rejected'
                                ? [result.reason]
                                : [],
                            );
                            const authorityError = rejected.find(
                              isTerminalAuthorityLoss,
                            );
                            if (authorityError !== undefined)
                              throw authorityError;
                            if (rejected.length) throw rejected[0];
                          } finally {
                            delivery.removeEventListener('abort', onAbort);
                          }
                        } else {
                          for await (const item of stream) {
                            if (
                              item.scopeId !== scopeId ||
                              !isRemoteJsonValue(item.value)
                            )
                              throw denied();
                            assertOwned();
                            try {
                              if (socket.publication) {
                                delivery.throwIfAborted();
                                await send({
                                  type: 'item',
                                  streamId,
                                  value: item.value,
                                });
                              } else {
                                await authority!.deliver(
                                  (assertObserved) =>
                                    send(
                                      {
                                        type: 'item',
                                        streamId,
                                        value: item.value,
                                      },
                                      assertObserved,
                                    ),
                                  delivery,
                                );
                              }
                            } catch (error) {
                              if (isTerminalAuthorityLoss(error))
                                loseTerminalAuthority(error);
                              throw error;
                            }
                          }
                        }
                        delivery.throwIfAborted();
                      } finally {
                        terminalRecord.authorityRevoked.removeEventListener(
                          'abort',
                          onAuthorityRevoked,
                        );
                        await authority?.close();
                      }
                    } finally {
                      terminalRecord.operations--;
                      if (terminalAuthorityLost) {
                        await terminalRecord.close().catch(() => {
                          console.error(
                            '[d-entry-terminal] D_ENTRY_ACCOUNT_TERMINAL_JOIN_UNKNOWN',
                          );
                        });
                      } else if (
                        !terminalRecord.operations &&
                        !terminalRecord.owned.size
                      ) {
                        await terminalRecord.close().catch(() => {});
                      } else if (
                        !scope.revoked.aborted &&
                        !terminalRecord.authorityRevoked.aborted
                      ) {
                        await withLinkedAbortSignal(
                          [
                            native.revoked,
                            scope.revoked,
                            terminalRecord.authorityRevoked,
                          ],
                          terminalRecord.sweep,
                          { timeoutMs: 5_000 },
                        );
                      }
                    }
                    await send(
                      { type: 'end', streamId },
                      undefined,
                      undefined,
                      [],
                    );
                    return;
                  }
                  if (endpoint === 'workspaceFiles/changes') {
                    // rc.2 falls back to its initial listing and manual
                    // refresh when the execution provider has no watch seam.
                    const context = await socket.current(child);
                    const {
                      args: { workspaceFileScopeId, path },
                    } = accountDirectoryRequest.parse(payload);
                    const target = await authorize(
                      context,
                      workspaceFileScopeId,
                      child,
                    );
                    if (target.nativeSessionId !== target.rootNativeSessionId)
                      throw denied();
                    source = [
                      rootSource({
                        ...target.target,
                        threadId: target.target.threadId,
                      }),
                    ];
                    await send({
                      type: 'error',
                      streamId,
                      error: {
                        code: 'workspace-file/watch-unsupported',
                        message: 'Directory watching is unavailable.',
                        details: { path },
                      },
                    });
                    return;
                  }
                  if (endpoint === 'job/list') {
                    const { args } =
                      DEntryPageRpcRequestSchema.shape.payload.parse(payload);
                    const {
                      request: { sessionId },
                    } = jobListArgs.parse(args);
                    const { context, visible } = await muxDirectory(
                      socket,
                      child,
                    );
                    const target = await authorize(
                      context,
                      sessionId,
                      child,
                      undefined,
                      socket.publication,
                      visible,
                    );
                    // Job rows lack the native ancestry fence provided by
                    // session/follow. Admit only an exact A1 root.
                    if (
                      target.nativeSessionId !== target.rootNativeSessionId ||
                      target.parentNativeSessionId !== null
                    )
                      throw denied();
                    source = [
                      {
                        ...rootSource(target.target),
                        employeeVersionId:
                          target.proof.identity.employeeVersionId,
                        employeeRevision:
                          target.proof.identity.employeeRevision,
                      },
                    ];
                    const authority =
                      !socket.publication &&
                      (await openAccountStreamAuthority(
                        target.proof.identity,
                        context.sessionId,
                        child,
                        async (checking) => {
                          const current = await socket.current(checking, {
                            observe: true,
                          });
                          const fresh = await authorize(
                            current,
                            sessionId,
                            checking,
                          );
                          if (
                            fresh.parentNativeSessionId !==
                              target.parentNativeSessionId ||
                            fresh.rootNativeSessionId !==
                              target.rootNativeSessionId ||
                            fresh.bindingRef !== target.bindingRef ||
                            fresh.proof.rootBindingRef !==
                              target.proof.rootBindingRef ||
                            !sameDEntryIdentity(
                              fresh.proof.identity,
                              target.proof.identity,
                            )
                          )
                            throw denied();
                        },
                        undefined,
                        { workbenchDelivery: true },
                      ));
                    try {
                      await use(
                        context,
                        target.proof,
                        authority ? authority.signal : child,
                        async (scope, scopeId, active) => {
                          let previous: string | undefined;
                          const rows = scope.streamPage(
                            {
                              kind: 'page',
                              scopeId,
                              endpoint,
                              args: { request: { sessionId } },
                            },
                            active,
                          );
                          using deliveryLink = rows.failed
                            ? createLinkedAbortSignal([active, rows.failed])
                            : undefined;
                          const delivery = deliveryLink?.signal ?? active;
                          for await (const item of rows) {
                            if (item.scopeId !== scopeId) throw denied();
                            const value = projectAccountJobRows(
                              item.value,
                              sessionId,
                            );
                            const projected = JSON.stringify(value);
                            const modelDisclosure =
                              'modelDisclosure' in item &&
                              item.modelDisclosure !== undefined
                                ? DEntryModelDisclosureSchema.parse(
                                    item.modelDisclosure,
                                  )
                                : undefined;
                            // Re-enter the final gate on protected rows even
                            // when native Job state is byte-for-byte identical.
                            if (projected === previous && !modelDisclosure)
                              continue;
                            if (authority)
                              await authority.deliver(
                                (assertObserved) =>
                                  send(
                                    {
                                      type: 'item',
                                      streamId,
                                      value: modelDisclosure
                                        ? projectDEntryModelHistory(
                                            value,
                                            modelDisclosure,
                                            modelDisclosure.proofs.map(
                                              () => false,
                                            ),
                                          )
                                        : value,
                                    },
                                    assertObserved,
                                  ),
                                delivery,
                              );
                            else
                              await send(
                                { type: 'item', streamId, value },
                                undefined,
                                undefined,
                                source,
                                undefined,
                                modelDisclosure,
                              );
                            previous = projected;
                          }
                          delivery.throwIfAborted();
                        },
                        socket.publication,
                      );
                      await send({ type: 'end', streamId });
                    } finally {
                      if (authority) await authority.close();
                    }
                    return;
                  }
                  if (!streamEndpoints.has(endpoint)) throw denied();
                  const follow = endpoint === 'session/follow';
                  // DSH opens these shared streams during shell startup.
                  // Hold them at the account boundary until an exact Session
                  // is selected. No native stream or PG connection is held.
                  if (!selection && !follow)
                    await once(firstSelection.signal, 'abort', {
                      signal: child,
                    });
                  const address =
                    follow && !teamThreadId
                      ? parseDEntryNativeInvocation(
                          endpoint,
                          payload,
                          'mux',
                          child,
                        )
                      : undefined;
                  // Root opens and direct children need one directory row. A
                  // deeper child falls back to its independently proven root
                  // inside authorize(), never to the whole account directory.
                  const view = address
                    ? await muxDirectory(socket, child, undefined, [
                        address.parentNativeSessionId ??
                          address.nativeSessionId,
                      ])
                    : undefined;
                  const context =
                    view?.context ?? (await socket.current(child));
                  const checked = follow
                    ? await invocation(
                        context,
                        endpoint,
                        payload,
                        'mux',
                        child,
                        teamThreadId,
                        socket.publication && !teamThreadId ? true : undefined,
                        view?.visible,
                      )
                    : undefined;
                  const pinnedFollow = follow && socket.publication;
                  if (pinnedFollow && !checked) throw denied();
                  if (!follow) noArgs.parse(payload);
                  const args = jsonObject.parse(
                    DEntryPageRpcRequestSchema.shape.payload.parse(payload)
                      .args,
                  );
                  const focused = selection;
                  // The account directory can retire the selected employee
                  // before the browser switches. Shared streams may open
                  // through a surviving root on this same account Host.
                  const survivingRoot =
                    !checked &&
                    socket.publication &&
                    publishedRevision > selectionDirectoryRevision &&
                    focused &&
                    !publishedRoots.has(focused.nativeSessionId)
                      ? publishedRoots.values().next().value
                      : undefined;
                  const streamRoot =
                    checked?.resource.root ??
                    survivingRoot ??
                    focused ??
                    requireSelection();
                  const facts =
                    checked?.resource.proof ??
                    (await pin(context, streamRoot, child, socket.publication));
                  const teamPublication = checked?.resource.teamPublication;
                  if (socket.publication)
                    source = teamPublication
                      ? teamPublication.sources
                      : [
                          {
                            ...rootSource(streamRoot),
                            employeeVersionId: facts.identity.employeeVersionId,
                            employeeRevision: facts.identity.employeeRevision,
                          },
                        ];
                  using team = checked?.resource.teamSource
                    ? createLinkedAbortSignal([
                        child,
                        checked.resource.teamSource,
                      ])
                    : undefined;
                  const authority =
                    !socket.publication &&
                    checked &&
                    (await openAccountStreamAuthority(
                      facts.identity,
                      context.sessionId,
                      team?.signal ?? child,
                      async (signal) => {
                        const current = await socket.current(signal, {
                          observe: true,
                        });
                        const currentResource = (
                          await invocation(
                            current,
                            endpoint,
                            payload,
                            'mux',
                            signal,
                            teamThreadId,
                          )
                        ).resource;
                        if (
                          currentResource.nativeSessionId !==
                            checked.resource.nativeSessionId ||
                          currentResource.parentNativeSessionId !==
                            checked.resource.parentNativeSessionId ||
                          currentResource.rootNativeSessionId !==
                            checked.resource.rootNativeSessionId ||
                          currentResource.bindingRef !==
                            checked.resource.bindingRef ||
                          currentResource.teamSource !==
                            checked.resource.teamSource ||
                          (checked.resource.teamIdentity &&
                            (!currentResource.teamIdentity ||
                              !sameDEntryIdentity(
                                currentResource.teamIdentity,
                                checked.resource.teamIdentity,
                              ))) ||
                          currentResource.proof.rootBindingRef !==
                            facts.rootBindingRef ||
                          !sameDEntryIdentity(
                            currentResource.proof.identity,
                            facts.identity,
                          )
                        )
                          throw denied();
                      },
                      undefined,
                      {
                        workbenchDelivery: true,
                        accountTeam: checked.resource.teamSource
                          ? true
                          : undefined,
                      },
                    ));
                  await use(
                    context,
                    facts,
                    (authority && authority.signal) || team?.signal || child,
                    async (scope, scopeId, active) => {
                      if (follow && !scope.opened.followWithdrawals)
                        throw denied();
                      const followId = follow ? randomUUID() : undefined;
                      const stream =
                        endpoint === '$events'
                          ? scope.stream(
                              {
                                kind: 'events',
                                scopeId,
                                payload: REMOTE_EVENT_STREAM_PAYLOAD,
                              },
                              active,
                            )
                          : scope.streamPage(
                              {
                                kind: 'page',
                                scopeId,
                                endpoint,
                                args: pinnedFollow
                                  ? { ...args, allriceFollowPublication: true }
                                  : args,
                                ...(followId && { followId }),
                              },
                              active,
                            );
                      using deliveryLink = createLinkedAbortSignal([
                        active,
                        ...('revoked' in stream && stream.revoked
                          ? [stream.revoked]
                          : []),
                        ...('failed' in stream && stream.failed
                          ? [stream.failed]
                          : []),
                      ]);
                      const delivery = deliveryLink.signal;
                      const titleStop = new AbortController();
                      using titleScope = {
                        signal: AbortSignal.any([delivery, titleStop.signal]),
                        [Symbol.dispose]: () => titleStop.abort(),
                      };
                      const titleReader = {
                        context,
                        scope,
                        scopeId,
                        signal: titleScope.signal,
                      };
                      const titleJoins = new Set<Promise<void>>();
                      let eventsSent = Promise.resolve();
                      let liveStatus:
                        | {
                            root: AccountRoot;
                            running: boolean;
                            started: boolean;
                          }
                        | undefined;
                      let liveCatalogChange: { root: AccountRoot } | undefined;
                      // Order the two producers at send time. Neither one holds
                      // this queue while fetching a directory or reading the Guest.
                      const sendEvent = (
                        render: () => JsonValue | undefined,
                        sources: DEntryAccountPublicationSource[],
                      ) =>
                        (eventsSent = eventsSent.then(async () => {
                          if (active.aborted) return;
                          const value = render();
                          if (value !== undefined)
                            await send(
                              { type: 'item', streamId, value },
                              undefined,
                              undefined,
                              sources,
                            );
                        }));
                      const projectedModels = new Set<string>();
                      const modelHistory = new Map<string, JsonValue>();
                      const modelProjection = (
                        sessionId: string,
                        next: JsonValue,
                      ) => ({
                        type: 'projection',
                        sessionId,
                        key: 'modelSelection',
                        seq: ++modelProjectionSequence,
                        value: {
                          next,
                          lastUsed: modelHistory.get(sessionId) ?? null,
                        },
                      });
                      let refresh = Promise.resolve();
                      let childActivity = Promise.resolve();
                      const refreshFailed = async (error: unknown) => {
                        if (active.aborted) return;
                        try {
                          await sendFailure(error, true);
                        } finally {
                          streamStop.abort(error);
                        }
                      };
                      const queueRefresh = (run: () => Promise<void>) => {
                        refresh = refresh.then(run).catch(refreshFailed);
                        return refresh;
                      };
                      // Root selection reads can wait while the native event
                      // stream delivers a newer status. Order only child
                      // publications together and leave those reads outside.
                      const queueChildActivity = (
                        publish: () => Promise<void>,
                      ) => {
                        childActivity = childActivity
                          .then(publish)
                          .catch(refreshFailed);
                        return childActivity;
                      };
                      const notifyChildCatalog = (list: unknown) => {
                        void queueRefresh(() =>
                          publishSubagentActivity(
                            socket,
                            context,
                            'session/list',
                            list,
                            scope,
                            scopeId,
                            streamId,
                            delivery,
                          ),
                        );
                      };
                      const notifyChildTerminal = (frame: unknown) =>
                        queueChildActivity(() =>
                          publishSubagentActivity(
                            socket,
                            context,
                            'session/control',
                            frame,
                            scope,
                            scopeId,
                            streamId,
                            delivery,
                            'terminal-summary',
                          ),
                        );
                      const notifySchedule = () =>
                        queueRefresh(async () => {
                          // The client rechecks its schedule on this signal.
                          if (!active.aborted)
                            await send(
                              {
                                type: 'item',
                                streamId,
                                value: scheduleChanged,
                              },
                              undefined,
                              undefined,
                              [],
                            );
                        });
                      const publishModels = async (
                        sessionId = requireSelection().nativeSessionId,
                      ) => {
                        const option = native.adapter?.accountModelSelection;
                        if (
                          !option ||
                          !accountModelSelectionEnabled(
                            native.adapter,
                            sessionId,
                          )
                        )
                          return;
                        for (let attempt = 0; attempt < 2; attempt++) {
                          const { context, visible } = await muxDirectory(
                            socket,
                            active,
                            { observe: true },
                            [sessionId],
                          );
                          const root = visible.roots.find(
                            (candidate) =>
                              candidate.nativeSessionId === sessionId,
                          );
                          if (!root) return;
                          try {
                            const stored = socket.publication
                              ? await readDEntryAccountModelSelection(root)
                              : undefined;
                            const chosen = await readAccountModelSelection(
                              root,
                              option,
                            );
                            if (
                              socket.publication &&
                              chosen &&
                              chosen.revision !== stored?.revision
                            )
                              continue;
                            await pin(context, root, active);
                            active.throwIfAborted();
                            // Missing or withdrawn choices use the current
                            // authorized catalog default in the native picker.
                            await send(
                              {
                                type: 'item',
                                streamId,
                                value: modelProjection(
                                  sessionId,
                                  chosen?.selected ?? null,
                                ),
                              },
                              undefined,
                              undefined,
                              [
                                {
                                  ...rootSource(root),
                                  ...(socket.publication && {
                                    modelSelectionRevision:
                                      stored?.revision ?? null,
                                    ...(chosen && {
                                      modelRoutes: [
                                        {
                                          connectionId: chosen.connectionId,
                                          provider: chosen.selected.provider,
                                          model: chosen.selected.model,
                                          efforts: [
                                            chosen.selected.reasoningEffort,
                                          ],
                                        },
                                      ],
                                    }),
                                  }),
                                },
                              ],
                            );
                            projectedModels.add(sessionId);
                            return;
                          } catch (error) {
                            if (
                              !socket.publication ||
                              (!(
                                error instanceof DEntryAccountPublicationStale
                              ) &&
                                !(
                                  error instanceof DEntryAccountModelPolicyBusy
                                ) &&
                                !(
                                  error instanceof
                                  DEntryAccountPublicationSourceDenied
                                ))
                            )
                              throw error;
                            // The Worker rejected the old projection before
                            // writing it. Re-read both the row and its policy.
                          }
                        }
                      };
                      const notifyModel = (
                        id = requireSelection().nativeSessionId,
                      ) => queueRefresh(() => publishModels(id));
                      let queuedCatalog:
                        ReturnType<typeof selectionCatalog> | undefined;
                      let deliveredCatalog:
                        ReturnType<typeof selectionCatalog> | undefined;
                      const notify = (
                        catalogChanged: boolean,
                        catalogOnly = false,
                      ) => {
                        if (catalogOnly && endpoint !== '$events') return;
                        const catalog = selectionCatalog();
                        const expected = catalog.root;
                        const refreshCatalog =
                          !catalogOnly &&
                          deliveredCatalog !== catalog &&
                          queuedCatalog !== catalog;
                        if (refreshCatalog) queuedCatalog = catalog;
                        if (!refreshCatalog && !catalogChanged) return;
                        const currentFocus = () =>
                          !catalog.focus.aborted && !active.aborted;
                        const run = async () => {
                          if (refreshCatalog && queuedCatalog === catalog)
                            queuedCatalog = undefined;
                          const refresh =
                            refreshCatalog && deliveredCatalog !== catalog;
                          if (!refresh && !catalogChanged) return;
                          if (!currentFocus()) return;
                          const view = await catalog
                            .read()
                            .catch((error: unknown) => {
                              if (currentFocus()) throw error;
                            });
                          if (!view || !currentFocus()) return;
                          const { context, visible: current } = view;
                          const publish = async (
                            render: () => JsonValue | undefined,
                            sources = [rootSource(expected)],
                          ) => {
                            if (!currentFocus()) return;
                            // Recheck the selected root after the native read.
                            await pin(context, expected, active);
                            if (!currentFocus()) return;
                            if (endpoint === '$events') {
                              await sendEvent(
                                () => (currentFocus() ? render() : undefined),
                                sources,
                              );
                            } else {
                              const value = render();
                              if (value === undefined) return;
                              await send(
                                { type: 'item', streamId, value },
                                undefined,
                                undefined,
                                sources,
                              );
                            }
                          };
                          if (endpoint === '$events') {
                            if (
                              !current.roots.some(
                                (root) =>
                                  root.nativeSessionId ===
                                  expected.nativeSessionId,
                              )
                            )
                              return;
                            if (refresh) {
                              const catalogAtRead = liveCatalogChange;
                              const { value } = await scope.invokePage(
                                {
                                  kind: 'page',
                                  scopeId,
                                  endpoint: 'session/list',
                                  args: { _request: {} },
                                },
                                active,
                              );
                              if (socket.publication)
                                await publishSubagentActivity(
                                  socket,
                                  context,
                                  'session/list',
                                  value,
                                  scope,
                                  scopeId,
                                  streamId,
                                  delivery,
                                );
                              const list = jsonObject.parse(
                                projectAccountCatalog(
                                  'session/list',
                                  value,
                                  current,
                                ),
                              );
                              const row = jsonRows
                                .parse(list.items)
                                .find(
                                  (row) =>
                                    row.sessionId === expected.nativeSessionId,
                                );
                              if (row)
                                await publish(() => {
                                  if (
                                    liveCatalogChange !== catalogAtRead &&
                                    liveCatalogChange?.root === expected
                                  )
                                    return;
                                  const status =
                                    liveStatus?.root === expected
                                      ? liveStatus
                                      : undefined;
                                  deliveredCatalog = catalog;
                                  return {
                                    type: 'emit',
                                    event: 'api-session/added',
                                    args: [
                                      status
                                        ? {
                                            ...row,
                                            running: status.running,
                                            agentAvailable: true,
                                            blank:
                                              !status.started &&
                                              row.blank === true,
                                          }
                                        : row,
                                    ],
                                  };
                                });
                            }
                            // rc.2 caches the catalog per Host generation. Its
                            // standard adapter event refreshes a changed view.
                            if (catalogChanged)
                              await publish(() => ({
                                type: 'emit',
                                event: 'llm/adapters-updated',
                                args: [],
                              }));
                          } else if (refresh) {
                            const view = scope.streamPage(
                              {
                                kind: 'page',
                                scopeId,
                                endpoint: 'workspace/follow',
                                args: {},
                              },
                              active,
                            );
                            for await (const item of view) {
                              const value = jsonObject.parse(
                                projectAccountCatalog(
                                  'workspace/follow',
                                  item.value,
                                  current,
                                ),
                              );
                              if (
                                item.scopeId !== scopeId ||
                                value.type !== 'baseline'
                              )
                                throw denied();
                              // Merge only admitted Workspaces; a read that was
                              // queued behind a newer stream update cannot reset it.
                              const baseline = jsonObject.parse(value.value);
                              const workspace = jsonRows
                                .parse(baseline.items)
                                .find(
                                  (row) =>
                                    row.workspaceId ===
                                    expected.nativeWorkspaceId,
                                );
                              if (!workspace) break;
                              const frame = {
                                type: 'upsert',
                                workspace,
                              } as const;
                              await publish(
                                () => frame,
                                workspacePublicationSources(
                                  frame,
                                  current.roots,
                                ),
                              );
                              // The authorized Workspace can arrive before
                              // it contains the new root. A later focus receipt
                              // can retry that native pull using the same SQL view.
                              if (
                                ids
                                  .parse(workspace.sessionIds)
                                  .includes(expected.nativeSessionId)
                              )
                                deliveredCatalog = catalog;
                              break;
                            }
                          }
                        };
                        queueRefresh(run);
                      };
                      try {
                        for await (const item of stream) {
                          if (
                            item.scopeId !== scopeId ||
                            !isRemoteJsonValue(item.value)
                          )
                            throw denied();
                          const current =
                            authority || socket.publication
                              ? context
                              : await socket.current(active, { observe: true });
                          const sealed =
                            socket.publication && !follow
                              ? publishedCatalog(endpoint, item.value)
                              : undefined;
                          let value: JsonValue | undefined;
                          const confirm =
                            'confirmDelivery' in stream
                              ? stream.confirmDelivery
                              : undefined;
                          if (authority) {
                            if (!confirm) throw denied();
                            value = z.json().parse(item.value);
                            await authority.deliver(async (guard) => {
                              // A frame can wait on the Guest transport even
                              // when the Worker did not see a buffered item.
                              const validUntil = await confirm(true);
                              if (validUntil === undefined)
                                throw Error(
                                  'D_ENTRY_GUEST_FOLLOW_PROOF_MISSING',
                                );
                              await send(
                                { type: 'item', streamId, value },
                                () => {
                                  if (performance.now() >= validUntil)
                                    throw new FollowAuthorityPending();
                                  guard(true);
                                },
                                checked?.resource.teamSource && teamThreadId
                                  ? (write) =>
                                      withLinkedAbortSignal(
                                        [
                                          delivery,
                                          browserCancel.signal,
                                          checked.resource.teamSource!,
                                        ],
                                        (active) =>
                                          publishTeamHistory(
                                            context,
                                            checked.resource,
                                            teamThreadId,
                                            active,
                                            write,
                                          ),
                                      )
                                  : undefined,
                              );
                            }, delivery);
                          } else if (pinnedFollow) {
                            if (!socket.sendPinned) throw denied();
                            const pinned = z
                              .strictObject({
                                allriceFollowFrame: UuidSchema,
                              })
                              .parse(item.value);
                            const claimPinned = async (signal: AbortSignal) => {
                              using holding = createLinkedAbortSignal([
                                signal,
                                delivery,
                              ]);
                              const assertHolding = () => {
                                if (!holding.signal.aborted) return;
                                const failed =
                                  'failed' in stream
                                    ? stream.failed
                                    : undefined;
                                if (
                                  failed?.aborted &&
                                  holding.signal.reason === failed.reason
                                ) {
                                  const failure = pageRemoteFailure(
                                    failed.reason,
                                  );
                                  // This signal is owned by the scoped Guest parser,
                                  // which exposes a plain validated error frame.
                                  throw Object.assign(
                                    Error(failure.message),
                                    failure,
                                    {
                                      isDSHRemoteError: true as const,
                                    },
                                  );
                                }
                                holding.signal.throwIfAborted();
                              };
                              assertHolding();
                              const started = performance.now();
                              const receipt = await scope
                                .invokePage(
                                  {
                                    kind: 'page',
                                    scopeId,
                                    endpoint: 'allrice/follow-publication',
                                    args: {
                                      followId: followId!,
                                      frameId: pinned.allriceFollowFrame,
                                    },
                                  },
                                  holding.signal,
                                )
                                .catch((error: unknown) => {
                                  assertHolding();
                                  throw error;
                                });
                              assertHolding();
                              if (
                                receipt.endpoint !==
                                  'allrice/follow-publication' ||
                                receipt.attachments.length
                              )
                                throw denied();
                              const issued = z
                                .strictObject({
                                  observedMs: z
                                    .int()
                                    .nonnegative()
                                    .max(accountPublicationClaimMaxMs)
                                    .default(0),
                                  validForMs: z
                                    .int()
                                    .positive()
                                    .max(accountPublicationPinMaxMs),
                                  value: z.json(),
                                  history:
                                    DEntryModelDisclosureSchema.optional(),
                                })
                                .parse(receipt.value);
                              value = issued.value;
                              return {
                                // Guest work is downstream of this send. Add
                                // only the duration the Guest actually observed.
                                deadline:
                                  started +
                                  issued.observedMs +
                                  issued.validForMs,
                                observedMs: issued.observedMs,
                                validForMs: issued.validForMs,
                                ...(issued.history && {
                                  modelDisclosure: issued.history,
                                }),
                                frame: JSON.stringify({
                                  type: 'item',
                                  streamId,
                                  value,
                                }),
                              };
                            };
                            if (teamPublication) {
                              if (!socket.sendPinnedDelegation) throw denied();
                              await socket
                                .sendPinnedDelegation(
                                  source,
                                  browserCancel.signal,
                                  claimPinned,
                                  {
                                    delegation: teamPublication.delegation,
                                    ...(teamPublication.delegationTeam && {
                                      delegationTeam:
                                        teamPublication.delegationTeam,
                                    }),
                                  },
                                  streamId,
                                )
                                .catch((error: unknown) => {
                                  if (!browserCancel.signal.aborted)
                                    throw error;
                                });
                            } else {
                              await socket
                                .sendPinned(
                                  source,
                                  browserCancel.signal,
                                  claimPinned,
                                  streamId,
                                )
                                .catch((error: unknown) => {
                                  if (!browserCancel.signal.aborted)
                                    throw error;
                                });
                            }
                          } else {
                            value = await projectNativeStreamItem(
                              current,
                              endpoint,
                              item.value,
                              active,
                              sealed,
                              'checkedModelBaseline' in item &&
                                item.checkedModelBaseline === true,
                            );
                            if (
                              value === undefined &&
                              (endpoint === '$events' ||
                                endpoint === 'session/control')
                            ) {
                              if (
                                endpoint === 'session/control' &&
                                deliverChildTerminal &&
                                nativeSettledTimingFrame.safeParse(item.value)
                                  .success
                              ) {
                                await deliverChildTerminal(item.value);
                              } else {
                                const publishChild = () =>
                                  publishSubagentActivity(
                                    socket,
                                    current,
                                    endpoint,
                                    item.value,
                                    scope,
                                    scopeId,
                                    streamId,
                                    delivery,
                                  );
                                if (
                                  socket.publication &&
                                  endpoint === '$events'
                                )
                                  await queueChildActivity(publishChild);
                                else await publishChild();
                              }
                            }
                          }
                          active.throwIfAborted();
                          const modelDisclosure =
                            value !== undefined &&
                            'modelDisclosure' in item &&
                            item.modelDisclosure !== undefined
                              ? DEntryModelDisclosureSchema.parse(
                                  item.modelDisclosure,
                                )
                              : undefined;
                          if (
                            value !== undefined &&
                            (!modelDisclosure ||
                              !sealed ||
                              sealed.roots.some(
                                ({ nativeSessionId }) =>
                                  nativeSessionId ===
                                  modelDisclosure.sourceNativeSessionId,
                              ))
                          ) {
                            let modelBaseline = false;
                            if (
                              endpoint === 'session/control' &&
                              native.adapter?.accountModelSelection
                            ) {
                              const frame = jsonObject.parse(value);
                              modelBaseline = frame.type === 'baseline';
                              if (modelBaseline) {
                                const { projections } = jsonObject.parse(
                                  frame.value,
                                );
                                for (const [id, snapshot] of Object.entries(
                                  jsonObject.parse(projections),
                                )) {
                                  const { modelSelection } = jsonObject.parse(
                                    jsonObject.parse(snapshot).values,
                                  );
                                  if (modelSelection !== undefined)
                                    modelHistory.set(
                                      id,
                                      jsonObject.parse(modelSelection)
                                        .lastUsed ?? null,
                                    );
                                }
                              } else if (
                                frame.key === 'modelSelection' &&
                                typeof frame.sessionId === 'string'
                              ) {
                                modelHistory.set(
                                  frame.sessionId,
                                  jsonObject.parse(frame.value).lastUsed ??
                                    null,
                                );
                                if (projectedModels.has(frame.sessionId)) {
                                  await notifyModel(frame.sessionId);
                                  if (
                                    frame.sessionId ===
                                    selection?.nativeSessionId
                                  )
                                    for (const notify of selectionObservers)
                                      notify(true, true);
                                  continue;
                                }
                              }
                            }
                            if (!authority && !pinnedFollow) {
                              const sources = !sealed
                                ? source
                                : endpoint === 'workspace/follow'
                                  ? workspacePublicationSources(
                                      value,
                                      sealed.roots,
                                    )
                                  : endpoint === 'session/control' &&
                                      modelDisclosure
                                    ? sealed.roots
                                        .filter(
                                          ({ nativeSessionId }) =>
                                            nativeSessionId ===
                                            modelDisclosure.sourceNativeSessionId,
                                        )
                                        .map(rootSource)
                                    : sealed.roots.map(rootSource);
                              if (endpoint === '$events') {
                                const event = jsonObject.parse(value);
                                const root = requireSelection();
                                const selectedEvent =
                                  catalogEventSession(event) ===
                                  root.nativeSessionId;
                                await sendEvent(() => {
                                  if (
                                    selectedEvent &&
                                    event.event === 'api-session/status'
                                  ) {
                                    const status = nativeStatusArgs.safeParse(
                                      event.args,
                                    ).data;
                                    if (status)
                                      liveStatus = {
                                        root,
                                        running: status[1],
                                        started:
                                          status[1] ||
                                          (liveStatus?.root === root &&
                                            liveStatus.started),
                                      };
                                  } else if (
                                    selectedEvent &&
                                    (event.event === 'api-session/added' ||
                                      event.event === 'api-session/removed')
                                  ) {
                                    liveStatus = undefined;
                                    liveCatalogChange = { root };
                                  }
                                  return value;
                                }, sources);
                                if (
                                  socket.publication &&
                                  event.type === 'ready'
                                ) {
                                  childCatalogObservers.add(notifyChildCatalog);
                                  deliverChildTerminal = notifyChildTerminal;
                                  // List can finish before this stream opens
                                  // on reconnect. Recover the opening cut here.
                                  void queueRefresh(async () => {
                                    const catalog = await scope
                                      .invokePage(
                                        {
                                          kind: 'page',
                                          scopeId,
                                          endpoint: 'session/list',
                                          args: { _request: {} },
                                        },
                                        delivery,
                                      )
                                      .catch((error: unknown) => {
                                        delivery.throwIfAborted();
                                        const code = remoteErrorOf(error)?.code;
                                        if (code && code !== 'gateway/internal')
                                          throw error;
                                        console.warn(
                                          'Subagent publication opening catalog unavailable',
                                        );
                                      });
                                    if (!catalog) return;
                                    await queueChildActivity(() =>
                                      publishSubagentActivity(
                                        socket,
                                        context,
                                        'session/list',
                                        catalog.value,
                                        scope,
                                        scopeId,
                                        streamId,
                                        delivery,
                                        'restore-catalog',
                                      ),
                                    );
                                  });
                                }
                              } else {
                                await send(
                                  {
                                    type: 'item',
                                    streamId,
                                    value:
                                      modelDisclosure && !socket.publication
                                        ? projectDEntryModelHistory(
                                            value,
                                            modelDisclosure,
                                            modelDisclosure.proofs.map(
                                              () => false,
                                            ),
                                          )
                                        : value,
                                  },
                                  undefined,
                                  undefined,
                                  sources,
                                  undefined,
                                  socket.publication
                                    ? modelDisclosure
                                    : undefined,
                                );
                              }
                            }
                            if (
                              endpoint === '$events' &&
                              native.adapter?.accountModelSelection
                            ) {
                              const frame = jsonObject.parse(value);
                              const id = requireSelection().nativeSessionId;
                              // rc.2 can reuse the last model projection when
                              // consecutive turns use the same fallback route.
                              if (
                                frame.event === 'api-session/status' &&
                                Array.isArray(frame.args) &&
                                frame.args[0] === id &&
                                frame.args[1] === true
                              ) {
                                publishModelChange(id, false);
                                notify(true, true);
                              }
                            }
                            if (
                              sealed &&
                              endpoint === 'session/control' &&
                              jsonObject.parse(value).type === 'baseline'
                            )
                              await publishSubagentActivity(
                                socket,
                                current,
                                endpoint,
                                item.value,
                                scope,
                                scopeId,
                                streamId,
                                delivery,
                              );
                            if (modelBaseline) {
                              localModelObservers.add(notifyModel);
                              const observers =
                                modelObservers.get(modelOwner) ?? new Set();
                              observers.add(notifyModel);
                              modelObservers.set(modelOwner, observers);
                              await notifyModel();
                            }
                            if (endpoint === '$events') {
                              scheduleObservers.add(notifySchedule);
                            }
                            if (
                              endpoint === '$events' ||
                              endpoint === 'workspace/follow'
                            )
                              selectionObservers.add(notify);
                            if (
                              (endpoint === 'session/control' || follow) &&
                              !teamPublication &&
                              !checked?.resource.parentNativeSessionId
                            ) {
                              const titles = follow
                                ? [snapshotTitleTarget(value)].filter(
                                    (id) => id !== undefined,
                                  )
                                : controlTitleTargets(value);
                              if (titles.length)
                                queueTitles(titleReader, titles, titleJoins);
                            }
                          }
                        }
                      } finally {
                        scheduleObservers.delete(notifySchedule);
                        childCatalogObservers.delete(notifyChildCatalog);
                        if (deliverChildTerminal === notifyChildTerminal)
                          deliverChildTerminal = undefined;
                        selectionObservers.delete(notify);
                        localModelObservers.delete(notifyModel);
                        const observers = modelObservers.get(modelOwner);
                        observers?.delete(notifyModel);
                        if (observers?.size === 0)
                          modelObservers.delete(modelOwner);
                        await refresh;
                        await childActivity;
                      }
                      if (!socket.publication)
                        await socket.current(active, { observe: true });
                      active.throwIfAborted();
                      const end = { type: 'end' as const, streamId };
                      await send(
                        end,
                        undefined,
                        undefined,
                        // The shared native catalog terminal carries no root
                        // bytes. A withdrawn original selection cannot block
                        // the account's other still-authorized streams.
                        teamPublication || (socket.publication && !follow)
                          ? []
                          : source,
                      );
                      if (titleJoins.size && !delivery.aborted)
                        await waitForDEntryAccountRead(
                          Promise.all(titleJoins),
                          delivery,
                        ).catch((error: unknown) => {
                          if (!delivery.aborted) throw error;
                        });
                    },
                    socket.publication,
                  ).finally(() => (authority ? authority.close() : undefined));
                })()
                  .catch(async (error: unknown) => {
                    if (
                      !child.aborted ||
                      (record.reportLoss && !signal.aborted)
                    )
                      await sendFailure(error, true);
                    else await sendFailure(error, false);
                  })
                  .finally(async () => {
                    record.inputReady?.reject(
                      streamStop.signal.reason ?? denied(),
                    );
                    streamStop.abort();
                    childLink.dispose();
                    await record.uplink?.join();
                  });
                record.joined = joined;
                streams.set(streamId, record);
                const release = () => {
                  if (!streams.delete(streamId) || signal.aborted) return;
                  const acknowledgment = sendSeatReceipt({
                    type: 'stream-released',
                    streamId,
                  })
                    .catch((error: unknown) => {
                      if (!signal.aborted) stop.abort(error);
                    })
                    .finally(() => releaseFrames.delete(acknowledgment));
                  releaseFrames.add(acknowledgment);
                };
                void joined.then(release, (error: unknown) => {
                  stop.abort(error);
                  release();
                });
              }
            } finally {
              stop.abort();
              await Promise.allSettled(
                [...streams.values()]
                  .map(({ joined }) => joined)
                  .concat([...releaseFrames]),
              );
            }
            signal.throwIfAborted();
          })(),
        ),
    };
  };
}
