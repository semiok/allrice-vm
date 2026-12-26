import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  PrincipalSkillClient,
  installPrincipalSkillProvider,
} from './skill-provider.js';
import { pageDownlink, pageUplink, pumpPageInput } from './page-uplink.js';
import { getPropertyDescriptor, type Context } from '@deepseek-ai/cordis';
import {
  Remote,
  TypertRemoteService,
  isTypertRemoteMethod,
  isRemoteJsonValue,
  RemoteError,
  remoteErrorOf,
  type PeerScope,
  type RemoteStream,
  type TypertDisposer,
  type TypertRemoteMethod,
} from '@deepseek-ai/dsh-typert-protocol';
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-api-gateway';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-agent';
import { chunkHasVisibleText } from '@deepseek-ai/dsh-llm';
import { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import { API_REMOTE_FORWARDED_EVENTS } from '@deepseek-ai/dsh-api-remotes';
import type {
  SessionProjectionsValue,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/types';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import { TYPERT_REMOTE as Access } from '@deepseek-ai/dsh-api-remote-access/remote';
import {
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_EVENT_STREAM_PAYLOAD,
  isRemoteEventClientId,
  type RemoteEventClientId,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { z } from 'zod';
import { TYPERT, TYPERT_REMOTE } from '#principal-artifacts';
import {
  dEntryScopedUnaryEndpoints,
  DEntryModelDisclosureSchema,
  DEntryProfileGraphSchema,
  dEntryProfileArtifactGraph,
  dEntryProjectionChanges,
  UuidSchema,
  dEntryMemberCancelRecord,
  isDEntryModelProjectionKey,
  projectDEntryModelHistory,
  type DEntryIdentity,
  type DEntryMemberCancelRecord,
  type DEntryModelDisclosure,
  type DEntryModelFollowCursor,
} from '@allrice/contracts';
import {
  issueSchema,
  pageEventRoles,
  principalPolicy,
  projectSessions,
  projectPageSessions,
  writeEndpoints,
  type Projection,
} from './policy.js';
import type {
  CloseCommand,
  PrincipalScopeCommand,
  DEntryPageInput,
  DEntryPrincipal,
  DEntryScopeIssue,
  DEntryPageNativeCall,
  DEntryPageNativeEnd,
  DEntryPageNativeError,
  DEntryPageNativeItem,
  DEntryPageNativeResult,
  DEntryScopedUnaryCall,
  DEntryScopedUnaryResult,
  DEntryScopedStreamCall,
  DEntryScopedStreamFrame,
  ScopeFrame,
} from './types.js';
import {
  encodePageNativeResult,
  requirePageNativeMethod,
} from './page-native-method.js';
import {
  pageSettingsNamespaces,
  projectEmployeePageCatalog,
} from './page-capability-policy.js';

const object = z.record(z.string(), z.unknown());
const activeSubagentTiming = z.object({
  active: z.object({ since: z.number(), through: z.number() }),
});
const terminalId = z.string().min(1).max(128);
const terminalCreate = z.object({
  agentId: z.string().min(1),
  request: z.object({ id: terminalId }),
});
const terminalRef = z.object({ agentId: z.string().min(1), id: terminalId });
const terminalList = z.array(z.object({ id: z.string() }));
const cancel = Native.methods['session/cancel'];
const cancelArgs = cancel.input({ strict: true }).create();
const cancelReply = cancel.result.create();
const accountCancelArgs = z.strictObject({
  request: object,
  allriceOccurrence: z.string().min(1).max(256),
  allriceTurnStart: z.number().int().nonnegative().nullable(),
  allriceMemberAttemptId: UuidSchema.optional(),
});

/** Prove the one durable human input removed for a step that has yet to open. */
function hasUnopenedAccountClaim(
  events: readonly SessionEvent[],
  turnStart: number,
  messageId: string,
  memberAttemptId?: string,
): boolean {
  type InboxItem = Extract<
    SessionEvent,
    { type: 'agent/inbox/spliced' }
  >['data']['inserted'][number];
  const queues = {
    'next-turn': [] as InboxItem[],
    'next-step': [] as InboxItem[],
  };
  let claimed = false;
  for (const event of events) {
    if (
      event.seq > turnStart &&
      (event.type === 'user/message' ||
        (memberAttemptId === undefined && event.type === 'step/start'))
    )
      return false;
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, removedCount = 0, inserted, outcome } = event.data;
    const queue = queues[target];
    if (start < 0 || start + removedCount > queue.length) return false;
    const removed = queue.splice(start, removedCount, ...inserted);
    if (event.seq <= turnStart || outcome !== undefined || !removed.length)
      continue;
    const [item] = removed;
    if (
      claimed ||
      target !== 'next-turn' ||
      start !== 0 ||
      inserted.length ||
      removed.length !== 1 ||
      item?.id !== messageId ||
      item.source?.kind !== 'user' ||
      !('rpcId' in item.source) ||
      typeof item.source.rpcId !== 'string' ||
      item.source.principal?.kind !== 'allrice-d-entry' ||
      !('scopeId' in item.source.principal) ||
      (memberAttemptId !== undefined &&
        item.source.principal.scopeId !== memberAttemptId)
    )
      return false;
    claimed = true;
  }
  return (
    claimed &&
    Object.values(queues).every((queue) =>
      queue.every(({ id }) => id !== messageId),
    )
  );
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [dEntryMemberCancelRecord]: DEntryMemberCancelRecord;
  }
}
type TerminalRef = z.infer<typeof terminalRef>;
type TerminalReservation = {
  ref: TerminalRef;
  pending: number;
  possiblyAllocated: boolean;
  revision: number;
  retiring: boolean;
};
const terminalKey = ({ agentId, id }: TerminalRef) =>
  JSON.stringify([agentId, id]);
const eventRoles = pageEventRoles(API_REMOTE_FORWARDED_EVENTS);
const principalProfile = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  employeeRevision: z.number().int().positive(),
  employeeVersionId: UuidSchema,
});
const configSchema = z
  .object({
    profile: z.union([principalProfile, z.array(principalProfile)]),
    binding: z
      .object({
        organizationId: UuidSchema,
        personId: UuidSchema,
        vmId: z.string().min(1),
        instanceId: z.string().min(1),
        leaseEpoch: z.number().int().positive(),
      })
      .strict(),
    moduleBase: z.string().min(1),
    goalCommandAvailable: z.literal(true).optional(),
  })
  .strict();
type HostConfig = z.infer<typeof configSchema>;
const endpoints = [
  'allricePrincipal/openScope',
  'allricePrincipal/invokeScoped',
  'allricePrincipal/streamScoped',
] as const;
type Reader =
  | TypertRemoteMethod<object, unknown>
  | TypertRemoteMethod<object, unknown, 'stream', unknown>;
const closed = () => Error('PRINCIPAL_SCOPE_CLOSED');
const empty = { async *[Symbol.asyncIterator]() {} };
function signalGate(signal: AbortSignal) {
  let release!: () => void;
  const done = new Promise<void>((yes) => {
    release = yes;
  });
  const abort = new AbortController();
  const stop = () => {
    abort.abort(closed());
    release();
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return {
    abort,
    done,
    stop,
    detach: () => signal.removeEventListener('abort', stop),
  };
}
async function commands(
  input: AsyncIterator<PrincipalScopeCommand>,
  stop: () => void,
  scope: Scope,
) {
  for (;;) {
    const next = await input.next();
    if (next.done || next.value === 'close') break;
    if (next.value.type === 'confirm-follow-delivery')
      scope.confirmFollowDelivery(next.value.followId);
    else scope.skills.receive(next.value);
  }
  stop();
}
type ReadCompletion<T> = { ok: true; value: T } | { ok: false; error: unknown };
type ReadWait<T> = {
  outcome?: ReadCompletion<T>;
  waiters: Set<(outcome: ReadCompletion<T>) => void>;
};
const sharedReads = new WeakMap<Promise<unknown>, ReadWait<unknown>>();
async function waitForRead<T>(task: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let state = sharedReads.get(task) as ReadWait<T> | undefined;
  if (!state) {
    const next: ReadWait<T> = { waiters: new Set() };
    sharedReads.set(task, next as ReadWait<unknown>);
    const finish = (outcome: ReadCompletion<T>) => {
      next.outcome = outcome;
      for (const listener of next.waiters) listener(outcome);
      next.waiters.clear();
    };
    void task.then(
      (value) => finish({ ok: true, value }),
      (error) => finish({ ok: false, error }),
    );
    state = next;
  }
  const holding = state;
  const outcome =
    holding.outcome ??
    (await new Promise<ReadCompletion<T>>((resolve, reject) => {
      const receive = (result: ReadCompletion<T>) => {
        signal.removeEventListener('abort', cancel);
        resolve(result);
      };
      const cancel = () => {
        holding.waiters.delete(receive);
        signal.removeEventListener('abort', cancel);
        reject(signal.reason);
      };
      holding.waiters.add(receive);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    }));
  if (!outcome.ok) throw outcome.error;
  signal.throwIfAborted();
  return outcome.value;
}
function assertContribution(
  value: unknown,
): asserts value is TypertContribution {
  // Registry.register performs its own complete atomic validation next. Never
  // invent a descriptor or use source discovery if this artifact is absent.
  const header = z
    .object({
      package: z.literal('@allrice/d-entry-principal'),
      face: z.literal('host'),
      schemas: z.array(z.unknown()),
      model: object,
      invocations: z.array(object),
    })
    .parse(value);
  if (
    header.invocations.length !== 3 ||
    header.invocations.some(
      (row) =>
        !new Set<string>(endpoints).has(
          `${String(row.namespace)}/${String(row.method)}`,
        ),
    )
  )
    throw Error('PRINCIPAL_METADATA_INVALID');
}
const followCatalogIntervalMs = 5000;
// The Guest archive fence is fixed. Carriers anchor this duration to times
// before the claim reached the Guest and enforce it at their enqueue edges.
const followPublicationMs = 750;

type FollowWorkspaceRegistry = {
  readonly archivedSessionIds: readonly SessionId[];
  archiveSession?(
    sessionId: SessionId,
    options?: { stopActivity?: boolean },
  ): Promise<void>;
};
type WorkspaceArchiveState = { archivedSessionIds: readonly SessionId[] };
type WorkspaceDomainGlobal = {
  get(): WorkspaceArchiveState;
  set(state: WorkspaceArchiveState): Promise<void>;
};

function followDenied() {
  return new RemoteError(
    'remote-access/denied',
    'Native session follow unavailable',
    {
      action: 'session/follow',
      reason: 'session-changed',
    },
  );
}

function archiveAuthorityUnavailable() {
  return new RemoteError(
    'gateway/service-unavailable',
    'Archive authority unavailable',
    {
      endpoint: 'workspace/archiveSession',
    },
  );
}

function followPinExpired() {
  return new RemoteError('gateway/service-unavailable', 'follow-pin-expired', {
    endpoint: 'allrice/follow-publication',
  });
}

/** A native root's archive writer and publication use the same in-memory
 * fence. The lease survives stream close until expiry because a frame can
 * still be crossing to Web. New holds fail as soon as a writer queues. */
function installFollowPublicationPins(ctx: Context) {
  const registry = ctx.get('workspaceRegistry') as
    FollowWorkspaceRegistry | undefined;
  if (!registry) return;
  const archive = getPropertyDescriptor(registry, 'archiveSession')
    ?.value as FollowWorkspaceRegistry['archiveSession'];
  if (!archive) return;
  const original = Object.getOwnPropertyDescriptor(registry, 'archiveSession');
  const metadata = new AsyncLocalStorage<{
    id: SessionId;
    signal: AbortSignal;
    loginExpiresAt?: number;
  }>();
  const assertActive = (signal?: AbortSignal, loginExpiresAt?: number) => {
    signal?.throwIfAborted();
    if (loginExpiresAt !== undefined && Date.now() >= loginExpiresAt)
      throw new DOMException('Account login expired', 'TimeoutError');
  };
  const storage = ctx.get('storageDomain') as
    | {
        get?(name: string): { global: WorkspaceDomainGlobal } | undefined;
      }
    | undefined;
  const global = storage?.get?.('workspace')?.global;
  const setGlobal = global?.set;
  const setArchiveState = (state: WorkspaceArchiveState) => {
    const active = metadata.getStore();
    if (
      active &&
      global!.get().archivedSessionIds.includes(active.id) !==
        state.archivedSessionIds.includes(active.id)
    )
      assertActive(active.signal, active.loginExpiresAt);
    return setGlobal!.call(global, state);
  };
  if (global && setGlobal) {
    // Use the public domain handle retained by WorkspaceRegistry. This guard
    // runs after its native queue and activity check, at storage admission.
    global.set = setArchiveState;
  }
  const roots = new Map<
    SessionId,
    { deadline: number; writers: number; timer?: ReturnType<typeof setTimeout> }
  >();
  const archiveStop = new AbortController();
  const metadataWrites = new Set<Promise<unknown>>();
  let closed = false;
  function root(id: SessionId) {
    const entry = roots.get(id) ?? { deadline: 0, writers: 0 };
    roots.set(id, entry);
    return entry;
  }
  const guarded: NonNullable<FollowWorkspaceRegistry['archiveSession']> =
    async function (this: FollowWorkspaceRegistry, id, options) {
      const entry = root(id);
      entry.writers++;
      try {
        const active = metadata.getStore();
        const signal = active?.id === id ? active.signal : undefined;
        while (performance.now() < entry.deadline)
          await delay(
            Math.ceil(entry.deadline - performance.now()),
            undefined,
            { signal },
          );
        assertActive(
          signal,
          active?.id === id ? active.loginExpiresAt : undefined,
        );
        return await archive.call(this, id, options);
      } finally {
        entry.writers--;
        if (!entry.writers && performance.now() >= entry.deadline)
          roots.delete(id);
      }
    };
  // All callers of the public registry method, including stopActivity,
  // serialize before DSH starts its original durable archive operation.
  Object.defineProperty(registry, 'archiveSession', {
    configurable: true,
    writable: true,
    value: guarded,
  });
  // Cordis creates a fresh callable proxy on every method read. The own
  // descriptor identifies the installed writer without invoking that proxy.
  const installed = (service: FollowWorkspaceRegistry | undefined) =>
    service &&
    Object.getOwnPropertyDescriptor(service, 'archiveSession')?.value ===
      guarded;
  ctx.effect(() => async () => {
    closed = true;
    archiveStop.abort();
    await Promise.allSettled(metadataWrites);
    const last = Math.max(
      0,
      ...[...roots.values()].map((entry) => entry.deadline),
    );
    while (performance.now() < last)
      await delay(Math.ceil(last - performance.now()));
    if (installed(registry)) {
      if (original) Object.defineProperty(registry, 'archiveSession', original);
      else Reflect.deleteProperty(registry, 'archiveSession');
    }
    if (global && setGlobal && global.set === setArchiveState)
      global.set = setGlobal;
    for (const entry of roots.values()) clearTimeout(entry.timer);
    roots.clear();
  });
  const hold = (ids: SessionId | Iterable<SessionId>) => {
    const targets = typeof ids === 'string' ? [ids] : [...new Set(ids)];
    if (
      closed ||
      !targets.length ||
      !installed(
        ctx.get('workspaceRegistry') as FollowWorkspaceRegistry | undefined,
      )
    )
      throw followDenied();
    for (const id of targets) {
      if (registry.archivedSessionIds.includes(id)) throw followDenied();
      if (roots.get(id)?.writers) throw followDenied();
    }
    const deadline = performance.now() + followPublicationMs;
    for (const id of targets) {
      const entry = root(id);
      entry.deadline = Math.max(entry.deadline, deadline);
      clearTimeout(entry.timer);
      const retire = () => {
        if (entry.writers || roots.get(id) !== entry) return;
        const left = entry.deadline - performance.now();
        if (left <= 0) roots.delete(id);
        else entry.timer = setTimeout(retire, Math.ceil(left)).unref();
      };
      entry.timer = setTimeout(retire, followPublicationMs).unref();
    }
    return deadline;
  };
  return {
    hold,
    archivePending: (id: SessionId) => Boolean(roots.get(id)?.writers),
    async withArchiveAuthority<T>(
      id: SessionId,
      signal: AbortSignal,
      loginExpiresAt: number | undefined,
      write: () => Promise<T>,
    ) {
      if (
        closed ||
        !global ||
        global.set !== setArchiveState ||
        !installed(
          ctx.get('workspaceRegistry') as FollowWorkspaceRegistry | undefined,
        )
      )
        throw archiveAuthorityUnavailable();
      const active = AbortSignal.any([signal, archiveStop.signal]);
      assertActive(active, loginExpiresAt);
      const operation = metadata.run(
        { id, signal: active, loginExpiresAt },
        write,
      );
      metadataWrites.add(operation);
      try {
        return await operation;
      } finally {
        metadataWrites.delete(operation);
      }
    },
  };
}

type FollowOffer = {
  id: string;
  value: JsonValue;
  claimed: Promise<void>;
  resolve(): void;
};
type PublishedFollow = {
  root: SessionId;
  offer?: FollowOffer;
  disclosureCursor: DEntryModelFollowCursor;
};
const accountFollowCatalogMaxAgeMs = 950;
type FollowCatalogSample = {
  items: readonly SessionSummary[];
  observedAt: number;
  generation: number;
};
type FollowCatalogRead = {
  task: Promise<FollowCatalogSample>;
  stop: AbortController;
  generation: number;
  readers: number;
  observedAt: number;
  settled: boolean;
};

function transientFollowCatalogError(error: unknown) {
  const reason =
    error instanceof Error && error.name === 'AbortError' ? error.cause : error;
  if (reason instanceof DOMException && reason.name === 'TimeoutError')
    return true;
  return remoteErrorOf(error)?.code === 'gateway/service-unavailable';
}

function followAddress(args: unknown) {
  try {
    return Native.methods['session/follow']
      .input({ strict: true })
      .create()
      .parse(args).request.address;
  } catch {
    // The native Gateway owns malformed-input errors.
    return;
  }
}

function sameFollowSession(
  current: SessionSummary | undefined,
  original: SessionSummary,
) {
  return (
    current !== undefined &&
    current.origin === original.origin &&
    current.parentSessionId === original.parentSessionId
  );
}

class Scope implements Projection {
  active = false;
  bindings: Projection['bindings'] = [];
  eventBindings: Projection['bindings'] = [];
  private readonly eventSessions = new Set<SessionId>();
  peer?: PeerScope;
  readonly abort = new AbortController();
  readonly jobs = new Set<Promise<unknown>>();
  readonly children = new Set<{ close(): Promise<void> }>();
  readonly terminals = new Map<string, TerminalReservation>();
  readonly ready: Promise<void>;
  private closing?: Promise<void>;
  private detach = () => {};
  private unregister?: TypertDisposer;
  private readonly catalogQueue = new Set<() => void>();
  private catalogReading?: Promise<void>;
  private refreshQueue = Promise.resolve();
  private pendingPageRefresh?: Promise<void>;
  private refreshGeneration = 0;
  private sessions = new Map<SessionId, SessionSummary>();
  private readonly follows = new Set<{
    chain: ReadonlyMap<SessionId, SessionSummary>;
    followId?: string;
    stop: AbortController;
    signal: AbortSignal;
    checkingDelivery: boolean;
    publication?: PublishedFollow;
  }>();
  private followTimer?: ReturnType<typeof setTimeout>;
  private followRead?: Promise<void>;
  private followObservedAt = -Infinity;
  private followCatalogGeneration = -1;
  private readonly notices: (
    | Exclude<
        ScopeFrame,
        { type: 'closed' | 'opened' | 'revoked' | 'follow-delivery-confirmed' }
      >
    | (Extract<ScopeFrame, { type: 'follow-delivery-confirmed' }> & {
        requestedAt: number;
      })
  )[] = [];
  readonly skills: PrincipalSkillClient;
  private wakeFollowWithdrawal?: () => void;
  constructor(
    readonly host: PrincipalService,
    private readonly ctx: Context,
    readonly parent: PeerScope,
    readonly issue: DEntryScopeIssue,
  ) {
    this.skills = new PrincipalSkillClient(
      issue.scopeId,
      this.abort.signal,
      (notice) => this.notice(notice),
      () => host.skills.invalidate(),
    );
    // Public Host services use the constructor's owning Context. The Peer
    // Context below continues to own every scope registration and its join.
    // Registration precedes any async setup. Child Peer belongs to the exact
    // parent Context, never its own disposer or the global plugin Context.
    this.unregister = parent.ctx.effect(
      () => () => this.close(),
      'allrice principal scope',
    );
    const lost = () => {
      void this.close().catch(() => {});
    };
    parent.signal.addEventListener('abort', lost, { once: true });
    const hint = (sessionId: SessionId) => {
      if (this.abort.signal.aborted) return;
      if (this.eventBindings.length) this.rememberPageEvents([sessionId]);
      void this.refresh().catch(lost);
    };
    const added = parent.ctx.on('api-session/added', (session) => {
      this.fenceFollowSession(session.sessionId, session);
      hint(session.sessionId);
    });
    // Native disposal only removes the live Session. Its persisted summary
    // still authorizes follow when the refreshed ancestry is unchanged.
    const removed = parent.ctx.on('api-session/removed', hint);
    this.detach = () => {
      parent.signal.removeEventListener('abort', lost);
      added();
      removed();
    };
    this.ready = Promise.resolve().then(async () => {
      this.abort.signal.throwIfAborted();
      const principal: DEntryPrincipal = Object.freeze({
        kind: 'allrice-d-entry',
        scopeId: issue.scopeId,
        identity: Object.freeze({ ...issue.identity }),
        ...('managedTurn' in issue &&
          issue.managedTurn === 2 && { managedTurn: 2 }),
        ...(issue.access === 'execute' &&
          issue.requeuedPrompt && {
            requeuedPrompt: Object.freeze({ ...issue.requeuedPrompt }),
          }),
      });
      await parent.ctx.inject(['connection'], (scope) => {
        this.abort.signal.throwIfAborted();
        this.peer = scope.connection.createPeer({
          principal,
          interactions: 'answer',
        });
      });
      this.abort.signal.throwIfAborted();
      await this.refresh();
    });
    void this.ready.catch(() => {});
    if (parent.signal.aborted) lost();
  }
  own<T>(work: () => Promise<T>): Promise<T> {
    if (this.abort.signal.aborted)
      return Promise.reject(this.abort.signal.reason);
    return this.track(
      Promise.resolve().then(() => {
        this.abort.signal.throwIfAborted();
        return work();
      }),
    );
  }
  private track<T>(task: Promise<T>): Promise<T> {
    this.jobs.add(task);
    void task.then(
      () => this.jobs.delete(task),
      () => this.jobs.delete(task),
    );
    return task;
  }
  currentPeer() {
    const peer = this.peer;
    if (!peer || this.abort.signal.aborted) throw closed();
    return peer;
  }
  private readInOrder(signal: AbortSignal, read: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const cancel = () => {
        signal.removeEventListener('abort', cancel);
        this.catalogQueue.delete(start);
        reject(signal.reason);
      };
      const start = () => {
        this.catalogQueue.delete(start);
        signal.removeEventListener('abort', cancel);
        const work = Promise.resolve().then(read);
        // The ordered read owns its error. An unrelated caller cancellation
        // releases this fence without cancelling already-authorized follows.
        this.catalogReading = work.then(
          () => {},
          () => {},
        );
        void work.then(resolve, reject).finally(() => {
          this.catalogReading = undefined;
          this.catalogQueue.values().next().value?.();
        });
      };
      if (this.catalogReading) {
        this.catalogQueue.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      } else start();
    });
  }
  joinActiveRead() {
    return this.catalogReading;
  }
  private async readFollowCatalog(
    signal: AbortSignal,
    generation: number,
    continuous: boolean,
  ) {
    const account =
      this.issue.access === 'page' &&
      !!this.ctx.get('allriceAccountWorkspaceScope');
    const waitForFresh = account && continuous;
    for (;;) {
      signal.throwIfAborted();
      if (waitForFresh)
        for (const follow of this.follows)
          if (this.archivedFollow(follow.chain))
            this.withdrawFollow(follow.stop, follow.followId);
      try {
        const catalog = account
          ? await this.host.readFollowCatalog(
              this.parent,
              this.issue.identity,
              signal,
            )
          : {
              observedAt: performance.now(),
              generation: this.host.followCatalogGeneration,
              items: (await this.ctx.sessionController.list({}, signal)).items,
            };
        signal.throwIfAborted();
        if (
          account &&
          catalog.generation !== this.host.followCatalogGeneration
        ) {
          if (generation !== this.refreshGeneration) return;
          continue;
        }
        if (
          !waitForFresh ||
          performance.now() - catalog.observedAt < accountFollowCatalogMaxAgeMs
        ) {
          if (account && generation === this.refreshGeneration) {
            this.followObservedAt = catalog.observedAt;
            this.followCatalogGeneration = catalog.generation;
          }
          return catalog;
        }
      } catch (error) {
        if (
          !waitForFresh ||
          signal.aborted ||
          !transientFollowCatalogError(error)
        )
          throw error;
        signal.throwIfAborted();
      }
      if (generation !== this.refreshGeneration) return;
      // An unavailable or aged catalog is no evidence of withdrawal. Keep
      // follow fenced until a fresh read proves the exact native ancestry.
      await delay(100, undefined, { signal });
    }
  }
  refresh(signal = this.abort.signal) {
    const pageRefresh = signal === this.abort.signal;
    if (pageRefresh) {
      this.refreshGeneration++;
      this.publish([]);
    }
    const generation = this.refreshGeneration;
    const task = this.readInOrder(signal, async () => {
      signal.throwIfAborted();
      try {
        const catalog = await this.readFollowCatalog(
          signal,
          generation,
          this.follows.size > 0,
        );
        signal.throwIfAborted();
        this.abort.signal.throwIfAborted();
        if (!catalog) return;
        const bindings =
          this.issue.access === 'page'
            ? projectPageSessions(catalog.items, this.ctx.typert.local.list())
            : projectSessions(this.issue, catalog.items);
        // A newer page-level read or hint owns the projection once it fences
        // this generation. A cancelled follower owns only its catalog read.
        if (generation === this.refreshGeneration) {
          this.refreshQueue = task;
          if (this.issue.access === 'page') {
            this.sessions = new Map(
              catalog.items.map((item) => [item.sessionId, item]),
            );
            this.verifyFollows(this.sessions);
            this.rememberPageEvents(
              catalog.items.map(({ sessionId }) => sessionId),
            );
          }
          this.publish(
            bindings,
            this.issue.access === 'page' || bindings.length > 0,
          );
        }
      } catch (error) {
        if (!signal.aborted && generation === this.refreshGeneration) {
          this.refreshQueue = task;
          this.eventBindings = [];
          this.sessions.clear();
          this.failFollowCatalog(error);
          this.publish([]);
        }
        throw error;
      }
    });
    if (pageRefresh) {
      this.refreshQueue = task;
      this.pendingPageRefresh = task;
      const settled = () => {
        if (this.pendingPageRefresh === task)
          this.pendingPageRefresh = undefined;
      };
      void task.then(settled, settled);
    }
    return this.track(task);
  }
  withdrawFollow(stop: AbortController, followId?: string) {
    if (stop.signal.aborted) return;
    stop.abort(
      new RemoteError(
        'remote-access/denied',
        'Native session follow unavailable',
        {
          action: 'session/follow',
          reason: 'session-changed',
        },
      ),
    );
    if (followId && !this.abort.signal.aborted) {
      this.notice({
        type: 'follow-revoked',
        scopeId: this.issue.scopeId,
        followId,
      });
    }
  }
  private notice(notice: (typeof this.notices)[number]) {
    this.notices.push(notice);
    this.wakeFollowWithdrawal?.();
  }
  async nextNotice(signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted();
      const notice = this.notices.shift();
      if (notice) return notice;
      try {
        await waitForRead(
          new Promise<void>((resolve) => {
            this.wakeFollowWithdrawal = resolve;
          }),
          signal,
        );
      } finally {
        this.wakeFollowWithdrawal = undefined;
      }
    }
  }
  private deliveryFollow(followId: string) {
    for (const follow of this.follows) {
      if (follow.followId === followId) return follow;
    }
  }
  canDeliverFollowConfirmation(followId: string, requestedAt: number) {
    const follow = this.deliveryFollow(followId);
    if (!follow || follow.signal.aborted) return false;
    if (this.pendingFollowRead()) {
      // A hint or another catalog read can start after the reply is queued.
      // Recheck off the control pump before handing the reply to the wire.
      this.confirmFollowDelivery(followId, requestedAt);
      return false;
    }
    if (this.archivedFollow(follow.chain)) {
      this.withdrawFollow(follow.stop, followId);
      return false;
    }
    return true;
  }
  followDeliveryTiming(requestedAt: number) {
    if (!this.ctx.get('allriceAccountWorkspaceScope')) return undefined;
    const now = performance.now();
    return {
      validForMs: Math.max(
        0,
        Math.floor(this.followObservedAt + accountFollowCatalogMaxAgeMs - now),
      ),
      processedForMs: Math.floor(now - requestedAt),
    };
  }
  confirmFollowDelivery(followId: string, requestedAt = performance.now()) {
    const follow = this.deliveryFollow(followId);
    if (!follow) {
      this.notice({
        type: 'follow-revoked',
        scopeId: this.issue.scopeId,
        followId,
      });
      return;
    }
    const { signal } = follow;
    if (follow.checkingDelivery || signal.aborted) return;
    follow.checkingDelivery = true;
    // Keep the control uplink responsive to close while the catalog is read.
    void this.own(async () => {
      try {
        let pending;
        while ((pending = this.pendingFollowRead()))
          await waitForRead(pending, signal);
        signal.throwIfAborted();
        if (this.archivedFollow(follow.chain)) {
          this.withdrawFollow(follow.stop, followId);
          return;
        }
        if (this.follows.has(follow))
          this.notice({
            type: 'follow-delivery-confirmed',
            scopeId: this.issue.scopeId,
            followId,
            requestedAt,
          });
      } finally {
        follow.checkingDelivery = false;
      }
    }).catch(() => {
      if (!signal.aborted) this.withdrawFollow(follow.stop, followId);
    });
  }
  private fenceFollowSession(id: SessionId, current: SessionSummary) {
    for (const { chain, stop, followId } of this.follows) {
      const original = chain.get(id);
      if (original && !sameFollowSession(current, original))
        this.withdrawFollow(stop, followId);
    }
  }
  private archivedFollow(chain: ReadonlyMap<SessionId, SessionSummary>) {
    // Native list includes archived rows. The workspace registry owns that
    // decision, including archives of any ancestor in the follow chain.
    const workspace = this.ctx.get('workspaceRegistry') as
      { readonly archivedSessionIds: readonly SessionId[] } | undefined;
    return workspace?.archivedSessionIds.some((id) => chain.has(id));
  }
  private verifyFollows(sessions: ReadonlyMap<SessionId, SessionSummary>) {
    for (const { chain, stop, followId } of this.follows) {
      if (this.archivedFollow(chain)) {
        this.withdrawFollow(stop, followId);
        continue;
      }
      for (const [id, original] of chain) {
        if (sameFollowSession(sessions.get(id), original)) continue;
        this.withdrawFollow(stop, followId);
        break;
      }
    }
  }
  private failFollowCatalog(error: unknown) {
    if (
      this.follows.size &&
      this.ctx.get('allriceAccountWorkspaceScope') &&
      remoteErrorOf(error)?.code !== 'remote-access/denied'
    ) {
      // A permanent native fault invalidates the scope, but supplies no
      // evidence that the session was deleted or access was revoked.
      void this.close().catch(() => {});
    } else this.verifyFollows(new Map());
  }
  private scheduleFollowRead(since = performance.now()) {
    if (
      this.followTimer ||
      this.followRead ||
      !this.follows.size ||
      this.abort.signal.aborted
    )
      return;
    const account = !!this.ctx.get('allriceAccountWorkspaceScope');
    const delay = account
      ? Math.max(0, since + accountFollowCatalogMaxAgeMs - performance.now())
      : followCatalogIntervalMs;
    this.followTimer = setTimeout(() => this.startFollowRead(), delay);
    this.followTimer.unref();
  }
  private startFollowRead() {
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = undefined;
    const signal = this.abort.signal;
    const generation = this.refreshGeneration;
    this.followRead = this.track(
      this.readInOrder(signal, async () => {
        const catalog = await this.readFollowCatalog(signal, generation, true);
        if (catalog && generation === this.refreshGeneration)
          this.verifyFollows(
            new Map(catalog.items.map((row) => [row.sessionId, row])),
          );
      })
        .catch((error: unknown) => {
          if (signal.aborted || generation !== this.refreshGeneration) return;
          this.failFollowCatalog(error);
        })
        .finally(() => {
          this.followRead = undefined;
          this.scheduleFollowRead(this.followObservedAt);
        }),
    );
  }
  pendingFollowRead() {
    if (
      this.follows.size &&
      !this.abort.signal.aborted &&
      !this.pendingPageRefresh &&
      !this.followRead &&
      !this.catalogReading &&
      this.ctx.get('allriceAccountWorkspaceScope') &&
      (this.followCatalogGeneration !== this.host.followCatalogGeneration ||
        performance.now() - this.followObservedAt >=
          accountFollowCatalogMaxAgeMs)
    )
      this.startFollowRead();
    return this.pendingPageRefresh ?? this.followRead ?? this.catalogReading;
  }
  private pendingPublicationRead(
    chain: ReadonlyMap<SessionId, SessionSummary>,
  ) {
    // Keep pending page authorization ahead of the exact live-header check.
    if (this.pendingPageRefresh) return this.pendingPageRefresh;
    const live = this.host.liveFollowChain(chain);
    if (live === false) throw followDenied();
    return live ? undefined : this.pendingFollowRead();
  }
  async claimFollowPublication(
    followId: string,
    frameId: string,
    signal: AbortSignal,
  ) {
    const follow = this.deliveryFollow(followId);
    const publication = follow?.publication;
    if (!follow || !publication) throw followDenied();
    const offer = publication.offer;
    if (!offer || offer.id !== frameId) throw followDenied();
    const active = AbortSignal.any([signal, follow.signal, this.abort.signal]);
    const started = performance.now();
    let pageRefreshMs = 0;
    let catalogWaitMs = 0;
    let failed = false;
    try {
      const disclosureCursor = { ...publication.disclosureCursor };
      let prepared: { history: JsonValue | undefined } | undefined;
      for (;;) {
        active.throwIfAborted();
        const refreshing = this.pendingPageRefresh;
        const pending = this.pendingPublicationRead(follow.chain);
        if (pending) {
          const queued = performance.now();
          try {
            await waitForRead(pending, active);
          } finally {
            if (pending === refreshing)
              pageRefreshMs += performance.now() - queued;
            else catalogWaitMs += performance.now() - queued;
          }
          continue;
        }
        if (
          !this.active ||
          publication.offer !== offer ||
          this.archivedFollow(follow.chain)
        )
          throw followDenied();
        if (!prepared) {
          prepared = {
            history: await this.host.readModelDisclosure(
              [...follow.chain.keys()][0]!,
              offer.value,
              active,
              disclosureCursor,
            ),
          };
          // A directory refresh may have started while disclosure was read.
          continue;
        }

        const deadline = this.host.holdFollowPublication(follow.chain.keys());
        publication.disclosureCursor = disclosureCursor;
        publication.offer = undefined;
        offer.resolve();
        return { deadline, value: offer.value, history: prepared.history };
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const elapsed = performance.now() - started;
      if (failed || elapsed >= followPublicationMs)
        console.info('[d-entry] Guest follow claim', {
          elapsedMs: Math.round(elapsed),
          pageRefreshMs: Math.round(pageRefreshMs),
          catalogWaitMs: Math.round(catalogWaitMs),
          outcome: failed ? (active.aborted ? 'aborted' : 'failed') : 'held',
        });
    }
  }
  watchFollow(
    args: unknown,
    stop: AbortController,
    signal: AbortSignal,
    followId?: string,
    publish = false,
  ) {
    const address = followAddress(args);
    if (!address) return;
    if (
      publish &&
      (!followId ||
        this.deliveryFollow(followId) ||
        (address.kind === 'session' &&
          address.sessionId !== this.issue.root?.nativeSessionId))
    )
      throw followDenied();
    const chain = new Map<SessionId, SessionSummary>();
    let item = this.sessions.get(
      address.kind === 'session' ? address.sessionId : address.childSessionId,
    );
    // Let the native Gateway surface its exact validation error for an
    // unbound address. Forwarding still requires positive ancestry proof.
    if (
      !item ||
      (address.kind === 'subagent' &&
        (item.origin !== 'subagent' ||
          item.parentSessionId !== address.parentSessionId))
    ) {
      if (publish) throw followDenied();
      return;
    }
    while (item && !chain.has(item.sessionId)) {
      chain.set(item.sessionId, { ...item });
      if (item.origin !== 'subagent') {
        if (
          publish &&
          (item.parentSessionId ||
            item.sessionId !== this.issue.root?.nativeSessionId ||
            (address.kind === 'session' ? chain.size !== 1 : chain.size < 2))
        )
          throw followDenied();
        const publication: PublishedFollow | undefined = publish
          ? { root: item.sessionId, disclosureCursor: {} }
          : undefined;
        const follow = {
          chain,
          stop,
          signal,
          followId,
          checkingDelivery: false,
          ...(publication && { publication }),
        };
        this.follows.add(follow);
        this.scheduleFollowRead(this.followObservedAt);
        return {
          pendingRead: () =>
            publication
              ? this.pendingPublicationRead(chain)
              : this.pendingFollowRead(),
          offer(value: JsonValue) {
            if (!publication) return { value };
            if (publication.offer) throw followDenied();
            let resolve!: () => void;
            const id = randomUUID();
            const claimed = new Promise<void>((done) => {
              resolve = done;
            });
            publication.offer = { id, value, claimed, resolve };
            return { value: { allriceFollowFrame: id }, claimed };
          },
          assertNotArchived: () => {
            if (this.archivedFollow(chain)) this.withdrawFollow(stop, followId);
            stop.signal.throwIfAborted();
          },
          close: () => {
            publication?.offer?.resolve();
            this.follows.delete(follow);
            if (!this.follows.size && this.followTimer) {
              clearTimeout(this.followTimer);
              this.followTimer = undefined;
            }
          },
        };
      }
      item = item.parentSessionId
        ? this.sessions.get(item.parentSessionId)
        : undefined;
    }
    if (publish) throw followDenied();
  }
  private rememberPageEvents(ids: readonly SessionId[]) {
    const count = this.eventSessions.size;
    for (const id of ids) this.eventSessions.add(id);
    if (this.eventBindings.length && count === this.eventSessions.size) return;
    // The native add/remove edge can reach the Gateway during a catalog
    // refresh. Keep its exact IDs for this page's notification role only.
    this.eventBindings = [
      { role: eventRoles.global, resource: { kind: 'global' } },
      ...Array.from(this.eventSessions, (id) => ({
        role: eventRoles.session,
        resource: { kind: 'session', id } as const,
      })),
    ];
  }
  private publish(bindings: Projection['bindings'], active = false) {
    this.bindings = bindings;
    this.active = active;
    this.ctx.remoteAccess.invalidate();
  }
  async current<T>(
    dispatch: () => Promise<T>,
    signal = this.abort.signal,
  ): Promise<T> {
    await waitForRead(this.ready, signal);
    while (true) {
      const pending = this.refreshQueue;
      await waitForRead(pending, signal);
      if (pending !== this.refreshQueue) continue;
      if (!this.active) throw closed();
      // No await between the stable projection and the native guard/dispatch.
      // Catalog hints extend the owned read chain for method permissions.
      return dispatch();
    }
  }
  async readCatalog<T>(read: () => Promise<T>, signal: AbortSignal) {
    await this.refresh(signal);
    while (true) {
      const { cut, value } = await this.current(async () => {
        const cut = this.refreshQueue;
        return { cut, value: await read() };
      }, signal);
      signal.throwIfAborted();
      // The native list filters after I/O. A concurrent hint can temporarily
      // remove permissions mid-read and return an incomplete, successful list.
      if (cut === this.refreshQueue) return value;
    }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const attempt = (this.closing = Promise.resolve().then(async () => {
      await Promise.allSettled([this.ready]);
      const children = await Promise.allSettled(
        [...this.children].map((child) => child.close()),
      );
      while (this.jobs.size) await Promise.allSettled([...this.jobs]);
      const owner = await Promise.allSettled([
        this.host.closeTerminals(this),
        this.peer?.dispose(),
      ]);
      if (
        [...children, ...owner].some((result) => result.status === 'rejected')
      )
        throw Error('PRINCIPAL_JOIN_UNKNOWN');
      this.detach();
      this.host.scopes.delete(this.issue.scopeId);
      // The registration waits this very close; withdrawing it must not await
      // itself. It owns no additional I/O beyond the resources joined above.
      void this.unregister?.().catch(() => {});
    }));
    this.active = false;
    this.bindings = [];
    this.eventBindings = [];
    this.eventSessions.clear();
    this.notices.length = 0;
    if (this.followTimer) clearTimeout(this.followTimer);
    this.abort.abort(closed());
    this.ctx.remoteAccess.invalidate();
    return attempt;
  }
}

type DefaultWorkspace = { path: string; ensure(): Promise<string> };

/** Actual guest service; only the trusted Node API Peer can issue a scope.
 * The public Host face is the Cordis plugin, not a constructor for consumers. */
class PrincipalService extends TypertRemoteService {
  static inject = [
    'connection',
    'remoteAccess',
    'typertGateway',
    'typert',
    'sessionController',
  ];
  readonly scopes = new Map<string, Scope>();
  readonly skills: ReturnType<typeof installPrincipalSkillProvider>;
  private readonly terminalOwners = new Map<string, Scope>();
  private readonly terminalStop = new AbortController();
  private readonly scopeControls = new Set<Promise<void>>();
  private stopped = false;
  private catalogGeneration = 0;
  private readonly followCatalogs = new WeakMap<
    PeerScope,
    Map<string, FollowCatalogRead>
  >();
  private graphObserver?: {
    ready: boolean;
    current(): boolean;
    defaultWorkspace(): DefaultWorkspace | undefined;
    close(): Promise<void>;
  };
  private graphRetirement = Promise.resolve();
  private readonly publicationPins: ReturnType<
    typeof installFollowPublicationPins
  >;
  get followCatalogGeneration() {
    return this.catalogGeneration;
  }
  async readFollowCatalog(
    parent: PeerScope,
    identity: DEntryIdentity,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    parent.signal.throwIfAborted();
    let catalogs = this.followCatalogs.get(parent);
    if (!catalogs) {
      catalogs = new Map();
      this.followCatalogs.set(parent, catalogs);
    }
    const key = JSON.stringify([
      identity.organizationId,
      identity.personId,
      identity.workspaceId,
      identity.employeeInstanceId,
      identity.employeeVersionId,
      identity.employeeRevision,
    ]);
    const now = performance.now();
    let read = catalogs.get(key);
    if (
      !read ||
      read.generation !== this.catalogGeneration ||
      (read.settled &&
        (now < read.observedAt ||
          now - read.observedAt >= accountFollowCatalogMaxAgeMs))
    ) {
      const stop = new AbortController();
      const active = AbortSignal.any([stop.signal, parent.signal]);
      const generation = this.catalogGeneration;
      const task = Promise.resolve().then(async () => {
        active.throwIfAborted();
        const { items } = await this.hostContext.sessionController.list(
          {},
          active,
        );
        active.throwIfAborted();
        return { items, observedAt: now, generation };
      });
      const entry: FollowCatalogRead = {
        task,
        stop,
        generation,
        readers: 0,
        observedAt: now,
        settled: false,
      };
      catalogs.set(key, entry);
      const forget = () => {
        if (catalogs.get(key) === entry) catalogs.delete(key);
      };
      void task.then(
        () => {
          entry.settled = true;
          const remaining =
            now + accountFollowCatalogMaxAgeMs - performance.now();
          if (remaining > 0) setTimeout(forget, Math.ceil(remaining)).unref();
          else forget();
        },
        () => {
          entry.settled = true;
          forget();
        },
      );
      read = entry;
    }
    // The Host read shares catalog rows. Each scope still owns its
    // projection, ancestry check, archive fence and publication claim.
    read.readers++;
    try {
      const catalog = await waitForRead(read.task, signal);
      parent.signal.throwIfAborted();
      return catalog;
    } finally {
      if (--read.readers === 0 && !read.settled) {
        if (catalogs.get(key) === read) catalogs.delete(key);
        read.stop.abort(signal.reason);
        await read.task.catch(() => {});
      }
    }
  }
  /** Undefined leaves cold or unavailable facts to the native catalog.
   * Each header belongs to the already-authorized, exact follow chain. */
  liveFollowChain(chain: ReadonlyMap<SessionId, SessionSummary>) {
    const sessions = this.hostContext.get('sessions');
    if (!sessions) return;
    for (const [id, original] of chain) {
      const current = sessions.get(id)?.header;
      if (!current) return;
      if (
        current.id !== id ||
        (current.origin ?? 'session') !== (original.origin ?? 'session') ||
        current.parentSession !== (original.parentSessionId ?? undefined) ||
        current.cwd !== original.cwd
      )
        return false;
    }
    return true;
  }
  holdFollowPublication(ids: SessionId | Iterable<SessionId>) {
    if (!this.publicationPins) throw followDenied();
    return this.publicationPins.hold(ids);
  }
  private modelDisclosureGuest() {
    return this.hostContext.get('allriceAccountGuestReady') as
      | {
          readModelDisclosure?(
            id: SessionId,
            value: unknown,
            signal: AbortSignal,
            cursor?: DEntryModelFollowCursor,
          ): Promise<DEntryModelDisclosure | undefined>;
        }
      | undefined;
  }
  hasModelDisclosureReader() {
    return this.modelDisclosureGuest()?.readModelDisclosure !== undefined;
  }
  async readModelDisclosure(
    id: SessionId,
    value: unknown,
    signal: AbortSignal,
    cursor?: DEntryModelFollowCursor,
  ): Promise<JsonValue | undefined> {
    const history = await this.modelDisclosureGuest()?.readModelDisclosure?.(
      id,
      value,
      signal,
      cursor,
    );
    return history && z.json().parse(JSON.parse(JSON.stringify(history)));
  }
  withArchiveAuthority<T>(
    id: SessionId,
    signal: AbortSignal,
    loginExpiresAt: number | undefined,
    write: () => Promise<T>,
  ) {
    if (!this.publicationPins) throw archiveAuthorityUnavailable();
    return this.publicationPins.withArchiveAuthority(
      id,
      signal,
      loginExpiresAt,
      write,
    );
  }
  private readonly turnText = new WeakMap<
    Session,
    { start: number; seen: boolean }
  >();

  constructor(
    private readonly hostContext: Context,
    private readonly config: HostConfig & {
      readers: ReadonlyMap<string, Reader>;
    },
  ) {
    super(hostContext, 'allricePrincipal');
    this.publicationPins = Array.isArray(config.profile)
      ? installFollowPublicationPins(hostContext)
      : undefined;
    this.skills = installPrincipalSkillProvider(hostContext, this.scopes);
    hostContext.remoteAccess.registerPolicy(
      'allrice-d-entry',
      principalPolicy(this.scopes),
    );
    const catalogChanged = () => {
      this.catalogGeneration++;
    };
    hostContext.on('api-session/added', catalogChanged);
    hostContext.on('api-session/removed', catalogChanged);
    if (Array.isArray(config.profile)) {
      hostContext.on(
        'session/event',
        (session, event) => {
          const live = hostContext.get('sessions')?.get(session.id);
          if (!live) return;
          if (event.type === 'turn/start')
            this.turnText.set(live, { start: event.seq, seen: false });
          else if (event.type === 'turn/end') this.turnText.delete(live);
        },
        { global: true },
      );
      hostContext.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          if (frame.type !== 'chunk' || !chunkHasVisibleText(frame.chunk))
            return;
          const turn = this.turnText.get(agent.session);
          if (turn) turn.seen = true;
        },
        { global: true },
      );
    }
    hostContext.effect(() => async () => {
      this.stopped = true;
      this.terminalStop.abort(closed());
      if (this.graphObserver) await this.graphObserver.close();
      else await this.graphRetirement;
    });
  }
  private closeScopes() {
    this.catalogGeneration++;
    return Promise.allSettled([
      ...this.scopeControls,
      ...[...this.scopes.values()].map((scope) => scope.close()),
    ]).then((results) => {
      const failures = new Set(
        results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        ),
      );
      if (failures.size === 1) throw failures.values().next().value;
      if (failures.size)
        throw new AggregateError(failures, 'PRINCIPAL_JOIN_UNKNOWN');
    });
  }
  async closeTerminals(scope: Scope) {
    if (!scope.terminals.size) return;
    // This is the actual guest Host, not the disconnected browser or its
    // Worker peer. The local peer is used only for owned terminal cleanup.
    const peer = this.hostContext.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'answer',
    });
    const active = AbortSignal.any([peer.signal, this.terminalStop.signal]);
    try {
      const results = await Promise.allSettled(
        [...scope.terminals.values()].map(async (reservation) => {
          const key = terminalKey(reservation.ref);
          reservation.retiring = true;
          let backoff = 100;
          // Preserve the same cleanup and downlink across provider failures.
          // Only an exact confirmation completes the remote scope's close.
          while (!active.aborted) {
            if (
              this.terminalOwners.get(key) !== scope ||
              scope.terminals.get(key) !== reservation
            )
              return;
            if (
              (!reservation.pending && !reservation.possiblyAllocated) ||
              (await this.confirmTerminalClosed(reservation.ref, peer))
            ) {
              this.forgetTerminal(reservation);
              return;
            }
            await delay(backoff, undefined, { signal: active, ref: false });
            backoff = Math.min(backoff * 2, 1000);
          }
          throw Error('PRINCIPAL_TERMINAL_JOIN_UNKNOWN');
        }),
      );
      if (results.some((result) => result.status === 'rejected'))
        throw Error('PRINCIPAL_TERMINAL_JOIN_UNKNOWN');
    } finally {
      await peer.dispose();
    }
  }
  private async confirmTerminalClosed(ref: TerminalRef, peer: PeerScope) {
    try {
      await this.ctx.typertGateway.invoke({
        namespace: 'terminal',
        method: 'close',
        args: ref,
        peer,
      });
      return true;
    } catch {
      // The native Agent may already have exited. Confirm against the
      // controller's inventory after all dispatched creation jobs have joined.
      try {
        const remaining = terminalList.parse(
          await this.ctx.typertGateway.invoke({
            namespace: 'terminal',
            method: 'list',
            args: { sessionId: ref.agentId },
            peer,
          }),
        );
        return remaining.every(({ id }) => id !== ref.id);
      } catch {
        return false;
      }
    }
  }
  private forgetTerminal(reservation: TerminalReservation) {
    const key = terminalKey(reservation.ref);
    const scope = this.terminalOwners.get(key);
    if (scope?.terminals.get(key) !== reservation) return;
    scope.terminals.delete(key);
    this.terminalOwners.delete(key);
  }
  /** Internal Cordis consumer of the installed native graph revision. The
   * existing private stream reports withdrawal before any scope join. */
  observeProfileGraph(
    source: {
      graph(): { rev: string };
      onGraphChanged(listener: () => void): () => void;
    },
    owner?: {
      current(): boolean;
      defaultWorkspace?(): DefaultWorkspace | undefined;
      publish(): Promise<void>;
      retire(): Promise<void>;
    },
  ) {
    if (this.stopped || this.graphObserver) throw closed();
    let retiring: Promise<void> | undefined;
    let visibleGraph: ReturnType<typeof source.graph> | undefined;
    const graphClosures = new Set<Promise<void>>();
    const observer = {
      ready: false,
      current: () => owner?.current() ?? true,
      defaultWorkspace: () => owner?.defaultWorkspace?.(),
      close: () => {
        if (retiring) return retiring;
        observer.ready = false;
        this.graphObserver = undefined;
        const previous = this.graphRetirement;
        const closingGraph = [...graphClosures];
        retiring = this.graphRetirement = Promise.resolve().then(async () => {
          const results = await Promise.allSettled([
            previous,
            ...closingGraph,
            closedScopes,
            Promise.resolve().then(() => unsubscribe()),
            Promise.resolve().then(() => owner?.retire()),
          ]);
          const failures = new Set(
            results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            ),
          );
          if (failures.size === 1) throw failures.values().next().value;
          if (failures.size)
            throw new AggregateError(failures, 'PRINCIPAL_JOIN_UNKNOWN');
        });
        // Fence each scope now, including scopes still performing their
        // initial lookup. The retired owner's effect joins the actual reads.
        const closedScopes = this.closeScopes();
        return retiring;
      },
    };
    const unsubscribe = source.onGraphChanged(() => {
      if (this.graphObserver !== observer || !observer.ready) return;
      if (!observer.current()) {
        void observer.close().catch(() => {});
        return;
      }
      const previous = visibleGraph;
      visibleGraph = source.graph();
      if (previous && previous.rev !== visibleGraph.rev) {
        const before = DEntryProfileGraphSchema.safeParse(previous);
        const after = DEntryProfileGraphSchema.safeParse(visibleGraph);
        if (
          before.success &&
          after.success &&
          isDeepStrictEqual(
            dEntryProfileArtifactGraph(before.data),
            dEntryProfileArtifactGraph(after.data),
          )
        ) {
          return;
        }
      }
      const fenced = this.closeScopes();
      graphClosures.add(fenced);
      void fenced.then(
        () => graphClosures.delete(fenced),
        () => {
          void observer.close().catch(() => {});
          graphClosures.delete(fenced);
        },
      );
    });
    this.graphObserver = observer;
    const assertObserver = () => {
      if (
        this.stopped ||
        this.graphObserver !== observer ||
        !observer.current() ||
        !source.graph().rev
      )
        throw closed();
    };
    const ready = this.graphRetirement.then(async () => {
      // The subscription is already listening; the snapshot taken here sees
      // changes between the previous unsubscribe and this registration.
      assertObserver();
      await owner?.publish();
      assertObserver();
      visibleGraph = source.graph();
      observer.ready = true;
    });
    return { ready, close: observer.close };
  }
  private raw(endpoint: (typeof endpoints)[number]) {
    if (this.stopped) throw closed();
    const invocation = this.ctx.invocation;
    if (
      !invocation ||
      invocation.peer.principal.kind !== 'owner' ||
      invocation.peer.interactions !== 'none' ||
      invocation.peer.signal.aborted
    )
      throw Error('PRINCIPAL_PARENT_INVALID');
    const reader = this.config.readers.get(endpoint);
    if (!reader) throw Error('PRINCIPAL_METADATA_INVALID');
    return {
      args: object.parse(
        reader.input({ strict: true }).create().parse(invocation.request.args),
      ),
      invocation,
    };
  }
  private scope(id: string, parent: PeerScope) {
    const scope = this.scopes.get(UuidSchema.parse(id));
    if (!scope || scope.parent !== parent || scope.abort.signal.aborted)
      throw closed();
    return scope;
  }
  @Remote({ mode: 'stream' })
  async *openScope(
    issue: DEntryScopeIssue,
    signal: AbortSignal,
  ): RemoteStream<ScopeFrame, PrincipalScopeCommand> {
    const { args, invocation } = this.raw('allricePrincipal/openScope');
    issue = issueSchema.parse(args.issue);
    const { profile, binding } = this.config;
    if (
      (issue.access !== 'page' && !issue.identity.threadId) ||
      issue.identity.organizationId !== binding.organizationId ||
      issue.identity.personId !== binding.personId ||
      this.scopes.has(issue.scopeId)
    )
      throw Error('PRINCIPAL_ISSUE_INVALID');
    const allowed = Array.isArray(profile)
      ? await this.hostContext
          .get('allriceAccountWorkspaceScope')
          ?.permits(issue.identity, signal)
      : Object.keys(profile).every(
          (key) =>
            Reflect.get(issue.identity, key) === Reflect.get(profile, key),
        );
    signal.throwIfAborted();
    if (!allowed || this.scopes.has(issue.scopeId))
      throw Error('PRINCIPAL_ISSUE_INVALID');
    const observer = this.graphObserver;
    const observerCurrent = observer?.current();
    if (!observer?.ready || !observerCurrent) {
      if (observer && !observerCurrent) void observer.close().catch(() => {});
      // The authenticated issue has not created a scope or opened a native
      // reader. Close its private stream with the ordinary pre-open terminal.
      yield { type: 'closed', scopeId: issue.scopeId };
      return;
    }
    const scope = new Scope(
      this,
      this.hostContext,
      invocation.peer,
      Object.freeze({
        ...issue,
        identity: Object.freeze({ ...issue.identity }),
        ...(issue.root && { root: Object.freeze({ ...issue.root }) }),
      }),
    );
    this.scopes.set(issue.scopeId, scope);
    let confirmTerminal!: () => void;
    let failTerminal!: (error: unknown) => void;
    const terminal = new Promise<void>((resolve, reject) => {
      confirmTerminal = resolve;
      failTerminal = reject;
    });
    this.scopeControls.add(terminal);
    void terminal.catch(() => {});
    const gate = signalGate(signal);
    let withdrawn = false;
    let opened = false;
    const withdraw = () => {
      withdrawn = !gate.abort.signal.aborted;
      gate.stop();
    };
    scope.abort.signal.addEventListener('abort', withdraw, { once: true });
    if (scope.abort.signal.aborted) withdraw();
    const uplink = invocation.uplink<PrincipalScopeCommand>();
    const input = uplink[Symbol.asyncIterator]();
    const pump = commands(input, gate.stop, scope).catch((error) => {
      gate.stop();
      throw error;
    });
    void pump.catch(() => {});
    void gate.done.then(() => scope.close()).catch(() => {});
    let cleanup: Promise<void> | undefined;
    const join = () =>
      (cleanup ??= Promise.resolve().then(async () => {
        gate.stop();
        try {
          const results = await Promise.allSettled([
            scope.close(),
            Promise.resolve().then(() => input.return?.()),
          ]);
          const commands = await Promise.allSettled([pump]);
          const failures = [...results, ...commands].flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
          );
          if (failures.length === 1) throw failures[0];
          if (failures.length)
            throw new AggregateError(failures, 'PRINCIPAL_JOIN_UNKNOWN');
        } finally {
          gate.detach();
          scope.abort.signal.removeEventListener('abort', withdraw);
        }
      }));
    let failed = false;
    let failureReason: unknown;
    let closedDelivered = false;
    try {
      try {
        await scope.ready;
      } catch (error) {
        const failure = remoteErrorOf(error);
        if (
          !scope.abort.signal.aborted ||
          (error !== scope.abort.signal.reason &&
            (failure?.code !== 'gateway/cancelled' ||
              failure.cause !== scope.abort.signal.reason))
        )
          throw error;
      }
      if (!gate.abort.signal.aborted) {
        const peer = scope.peer;
        if (!peer || peer.principal.kind !== 'allrice-d-entry') throw closed();
        const baseline = this.ctx.remoteAccess.snapshotFor(peer.principal);
        if (baseline.owner) throw Error('PRINCIPAL_OWNER_BASELINE');
        opened = true;
        yield {
          type: 'opened',
          scopeId: issue.scopeId,
          principal: peer.principal,
          baseline,
          ...(issue.access === 'page' && { followWithdrawals: true }),
        };
      }
      while (!gate.abort.signal.aborted) {
        let notice: Awaited<ReturnType<Scope['nextNotice']>>;
        try {
          notice = await scope.nextNotice(gate.abort.signal);
        } catch (error) {
          if (!gate.abort.signal.aborted) throw error;
          break;
        }
        if (gate.abort.signal.aborted) break;
        if (notice.type === 'follow-delivery-confirmed') {
          const { requestedAt, ...confirmation } = notice;
          if (!scope.canDeliverFollowConfirmation(notice.followId, requestedAt))
            continue;
          yield { ...confirmation, ...scope.followDeliveryTiming(requestedAt) };
        } else yield notice;
      }
      if (opened && withdrawn && !signal.aborted)
        yield { type: 'revoked', scopeId: issue.scopeId };
      await join();
      yield { type: 'closed', scopeId: issue.scopeId };
      // The native mux pulls again only after writing this closed item.
      // Awaiting the control here would make the generator join itself.
      closedDelivered = true;
    } catch (error) {
      failed = true;
      failureReason = error;
      throw error;
    } finally {
      await (failed ? join().catch(() => {}) : join())
        .then(
          () => {
            if (failed) failTerminal(failureReason);
            else if (closedDelivered && !signal.aborted) confirmTerminal();
            else failTerminal(signal.reason ?? Error('PRINCIPAL_JOIN_UNKNOWN'));
          },
          (error) => {
            failTerminal(error);
            throw error;
          },
        )
        .finally(() => this.scopeControls.delete(terminal));
    }
  }
  private async native<T>(
    scope: Scope,
    endpoint: string,
    args: Record<string, unknown>,
    dispatch: () => Promise<T>,
    signal = scope.abort.signal,
  ) {
    await scope.refresh(signal);
    const request = object.parse(args.request);
    const address =
      request.address === undefined ? undefined : object.parse(request.address);
    const sessionId = z
      .string()
      .min(1)
      .parse(
        address
          ? address.kind === 'session'
            ? address.sessionId
            : address.childSessionId
          : request.sessionId,
      );
    const catalog = await this.ctx.sessionController.list({}, signal);
    return scope.current(() => {
      const item = catalog.items.find(
        (row) => String(row.sessionId) === sessionId,
      );
      const bindings =
        scope.issue.access === 'page' && scope.issue.root
          ? projectSessions(
              { ...scope.issue, access: 'execute', root: scope.issue.root },
              catalog.items,
            )
          : scope.bindings;
      if (
        !item ||
        !bindings.some(
          (row) =>
            row.resource.kind === 'session' &&
            String(row.resource.id) === sessionId,
        )
      )
        throw Error('PRINCIPAL_RESOURCE_DENIED');
      if (
        address?.kind === 'subagent' &&
        String(item.parentSessionId) !== address.parentSessionId
      )
        throw Error('PRINCIPAL_PARENT_DENIED');
      if (
        writeEndpoints.some((key) => key === endpoint) &&
        (scope.issue.access !== 'execute' ||
          sessionId !== scope.issue.root.nativeSessionId ||
          item.parentSessionId)
      )
        throw Error('PRINCIPAL_WRITE_DENIED');
      return dispatch();
    }, signal);
  }
  @Remote
  async invokeScoped(
    call: DEntryPageNativeCall | DEntryScopedUnaryCall,
    signal: AbortSignal,
  ): Promise<DEntryPageNativeResult | DEntryScopedUnaryResult> {
    const { args: input, invocation } = this.raw(
      'allricePrincipal/invokeScoped',
    );
    const raw = object.parse(input.call);
    const scope = this.scope(z.string().parse(raw.scopeId), invocation.peer);
    if (
      raw.kind === 'page' &&
      raw.endpoint === 'allrice/subagent-publication'
    ) {
      if (scope.issue.access !== 'page' || !scope.issue.root)
        throw followDenied();
      const { targets, removal, terminal, terminalSeq, restoreCatalog } = z
        .strictObject({
          targets: z
            .array(z.tuple([z.string().min(1), z.string().min(1)]))
            .min(1),
          removal: z.literal(true).optional(),
          terminal: z.literal(true).optional(),
          terminalSeq: z.int().nonnegative().optional(),
          restoreCatalog: z.literal(true).optional(),
        })
        .parse(raw.args);
      if (
        (removal || terminal || terminalSeq !== undefined) &&
        targets.length !== 1
      )
        throw followDenied();
      const receivedAt = performance.now();
      return scope.own(async () => {
        const active = AbortSignal.any([signal, scope.abort.signal]);
        const endpoint = 'allrice/subagent-publication';
        return scope.current(async () => {
          const rejectRead = (error: unknown) => {
            active.throwIfAborted();
            const code = remoteErrorOf(error)?.code;
            if (
              code &&
              code !== 'gateway/internal' &&
              code !== 'session/projections-unavailable'
            )
              throw error;
            this.ctx.logger.warn(
              'Subagent publication recovery read unavailable',
            );
          };
          const readTargets = async (recovering: boolean) => {
            const read = this.ctx.sessionController.list({}, active);
            const catalog = await (recovering ? read.catch(rejectRead) : read);
            active.throwIfAborted();
            if (!catalog) return;
            const entries = new Map(
              catalog.items.map((row) => [String(row.sessionId), row]),
            );
            const workspace = this.ctx.get('workspaceRegistry') as
              FollowWorkspaceRegistry | undefined;
            const archived = new Set(workspace?.archivedSessionIds);
            const rows: SessionSummary[] = [];
            const removed: string[] = [];
            for (const [id, parentId] of targets) {
              const parent = entries.get(parentId);
              if (
                !parent ||
                parent.origin === 'subagent' ||
                parent.parentSessionId ||
                archived.has(parent.sessionId)
              )
                continue;
              const child = entries.get(id);
              if (
                child &&
                (child.origin !== 'subagent' ||
                  child.parentSessionId !== parent.sessionId)
              )
                continue;
              if (child && !archived.has(child.sessionId)) {
                rows.push(child);
              } else if (removal) removed.push(id);
            }
            return { rows, removed, entries };
          };
          const empty = {
            kind: 'page' as const,
            endpoint,
            value: null,
            attachments: [],
          };
          const before = await readTargets(
            Boolean(
              terminal ||
              removal ||
              terminalSeq !== undefined ||
              restoreCatalog,
            ),
          );
          if (!before) return empty;
          let { rows, removed } = before;
          const recover = rows.filter(
            ({ formatStatus, running, projections }) => {
              if (formatStatus === 'migration-required') return false;
              if (terminalSeq !== undefined)
                return (
                  projections?.kind !== 'sequenced' ||
                  projections.asOfSeq < terminalSeq
                );
              return (
                !running &&
                projections?.kind !== 'sequenced' &&
                (terminal ||
                  removal ||
                  (restoreCatalog &&
                    activeSubagentTiming.safeParse(
                      projections?.values.subagentTiming,
                    ).success))
              );
            },
          );
          if (recover.length) {
            // A child may resume under the same ID and detach again before
            // the catalog recheck. A cold checkpoint has no comparable seq.
            const sources = new Set(
              recover.flatMap(({ sessionId, parentSessionId }) => [
                sessionId,
                parentSessionId!,
              ]),
            );
            const changed = new Set<SessionId>();
            const markChanged = (id: SessionId) => {
              if (sources.has(id)) changed.add(id);
            };
            const added = this.hostContext.on(
              'api-session/added',
              ({ sessionId }) => markChanged(sessionId),
            );
            const detached = this.hostContext.on(
              'api-session/removed',
              markChanged,
            );
            const cuts = new Map<
              SessionId,
              Extract<SessionProjectionsValue, { kind: 'sequenced' }>
            >();
            try {
              // The ordinary list never opens a child's journal. On restore,
              // exact reads are limited to the rows with a cold active checkpoint.
              for (const { sessionId } of recover) {
                active.throwIfAborted();
                const exact = await this.ctx.sessionController
                  .projections({ sessionId }, active)
                  .catch(rejectRead);
                if (exact?.kind === 'sequenced') cuts.set(sessionId, exact);
              }
              const latest = await readTargets(true);
              if (!latest) return empty;
              removed = latest.removed;
              rows = latest.rows.flatMap((current) => {
                const { sessionId, parentSessionId, cwd, projections } =
                  current;
                if (!sources.has(sessionId)) return [current];
                const parentId = parentSessionId!;
                if (
                  cwd !== before.entries.get(sessionId)?.cwd ||
                  latest.entries.get(parentId)?.cwd !==
                    before.entries.get(parentId)?.cwd
                )
                  return [];
                if (changed.has(sessionId) || changed.has(parentId))
                  return projections?.kind === 'sequenced' ? [current] : [];
                const exact = cuts.get(sessionId);
                if (
                  exact &&
                  current.formatStatus !== 'migration-required' &&
                  (terminalSeq === undefined || exact.asOfSeq >= terminalSeq) &&
                  (projections?.kind === 'sequenced'
                    ? exact.asOfSeq > projections.asOfSeq
                    : !current.running)
                )
                  return [{ ...current, projections: exact }];
                return [current];
              });
            } finally {
              added();
              detached();
            }
          }
          const pins = new Set(
            rows.flatMap(({ sessionId, parentSessionId }) => [
              sessionId,
              parentSessionId!,
            ]),
          );
          if (removed.length) pins.add(targets[0]![1] as SessionId);
          if (!pins.size) return empty;
          const descriptor = this.ctx.typert.local.get('session/list');
          if (!descriptor) throw Error('PRINCIPAL_ENDPOINT_DENIED');
          const { value, attachments } = encodePageNativeResult(descriptor, {
            items: rows,
          });
          if (value === undefined || attachments.length)
            throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
          const deadline = this.holdFollowPublication(pins);
          const issuedAt = performance.now();
          const validForMs = Math.floor(deadline - issuedAt);
          if (validForMs <= 0) throw followPinExpired();
          return {
            kind: 'page',
            endpoint,
            value: {
              observedMs: Math.floor(issuedAt - receivedAt),
              validForMs,
              list: value,
              removed,
            },
            attachments: [],
          };
        }, active);
      });
    }
    if (raw.kind === 'page' && raw.endpoint === 'allrice/follow-publication') {
      const { followId, frameId } = z
        .strictObject({ followId: UuidSchema, frameId: UuidSchema })
        .parse(raw.args);
      const receivedAt = performance.now();
      const { deadline, value, history } = await scope.claimFollowPublication(
        followId,
        frameId,
        signal,
      );
      signal.throwIfAborted();
      const issuedAt = performance.now();
      const validForMs = Math.floor(deadline - issuedAt);
      if (validForMs <= 0) throw followPinExpired();
      return {
        kind: 'page',
        endpoint: raw.endpoint,
        value: {
          observedMs: Math.floor(issuedAt - receivedAt),
          validForMs,
          value,
          ...(history && { history }),
        },
        attachments: [],
      };
    }
    if (raw.kind === 'page') return this.invokePage(scope, raw, signal);
    const key = z.enum(dEntryScopedUnaryEndpoints).parse(raw.endpoint);
    const args = object.parse(
      Native.methods[key].input({ strict: true }).create().parse(raw.args),
    );
    if (
      scope.issue.access === 'page' &&
      (key !== 'session/attachment' || !scope.issue.root)
    )
      throw Error('PRINCIPAL_RESOURCE_DENIED');
    return scope.own(async () => {
      const active = AbortSignal.any([signal, scope.abort.signal]);
      active.throwIfAborted();
      const dispatch = () => {
        active.throwIfAborted();
        const slash = key.indexOf('/');
        return this.ctx.typertGateway.invoke({
          namespace: key.slice(0, slash),
          method: key.slice(slash + 1),
          args,
          peer: scope.currentPeer(),
          signal: active,
        });
      };
      // rc.2 filters the catalog through RemoteAccess for this non-owner peer.
      const value = await (key === 'session/list'
        ? scope.readCatalog(dispatch, active)
        : this.native(
            scope,
            key,
            args,
            key === 'skills/list'
              ? () => this.skills.run(scope, active, dispatch)
              : dispatch,
          ));
      active.throwIfAborted();
      // Literal branches retain the source descriptor/result relationship.
      switch (key) {
        case 'session/list':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/attachment':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/events':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/projections':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'skills/list':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/prompt':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/updateQueue':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/cancel':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/rename':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
        case 'session/selectModel':
          return {
            endpoint: key,
            value: Native.methods[key].result.create().parse(value),
          };
      }
    });
  }
  private pageMethod(
    scope: Scope,
    raw: Record<string, unknown>,
    mode: 'stream' | 'unary',
  ) {
    if (scope.issue.access !== 'page') throw Error('PRINCIPAL_SCOPE_MISMATCH');
    const endpoint = z.string().parse(raw.endpoint);
    const args = object.parse(raw.args);
    let providerSettings: Set<string> | undefined;
    let pluginSettings: Set<string> | undefined;
    if (endpoint.startsWith('settings/')) {
      const llm:
        | { listConfigurableProviders(): readonly { settingsNs: string }[] }
        | undefined = this.ctx.get('llm');
      const providers = llm?.listConfigurableProviders();
      // Native settings addresses volatile Config fields by profile entry ID.
      const editor:
        | {
            configuration(): Parameters<typeof pageSettingsNamespaces>[0];
          }
        | undefined = this.ctx.get('configEditor');
      ({ providerSettings, pluginSettings } = pageSettingsNamespaces(
        editor?.configuration() ?? [],
        providers,
      ));
    }
    const descriptor = requirePageNativeMethod(
      this.ctx.typert.local,
      endpoint,
      mode,
      args,
      providerSettings,
      pluginSettings,
    );
    return { endpoint, args, descriptor };
  }
  private invokePage(
    scope: Scope,
    raw: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    return scope.own(async (): Promise<DEntryPageNativeResult> => {
      const active = AbortSignal.any([signal, scope.abort.signal]);
      return scope.current(async () => {
        if (
          Array.isArray(this.config.profile) &&
          raw.endpoint === 'session/cancel'
        )
          return this.cancelAccountTurn(scope, raw.args, active);
        const { endpoint, args, descriptor } = this.pageMethod(
          scope,
          raw,
          'unary',
        );
        let nativeArgs = args;
        if (endpoint === 'session/create') {
          const { request } = Native.methods[endpoint]
            .input({ strict: true })
            .create()
            .parse(args);
          const create = { ...request, agentPreset: 'standard' };
          nativeArgs = { request: create };
          const workspace = this.graphObserver?.defaultWorkspace();
          if (
            workspace &&
            create.workspaceId === undefined &&
            (create.cwd === undefined || create.cwd === workspace.path)
          ) {
            const workspaceId = await workspace.ensure();
            active.throwIfAborted();
            const owned = { ...create, workspaceId };
            delete owned.cwd;
            nativeArgs = { request: owned };
          }
        }
        // Prompt attribution depends on the exact non-owner Peer in the DSH journal.
        const modelInput =
          endpoint === 'session/prompt' ||
          endpoint === 'session/updateQueue' ||
          endpoint === 'subagents/prompt';
        if (endpoint === 'session/attachment')
          throw Error('PRINCIPAL_RESOURCE_DENIED');
        const closingKey =
          endpoint === 'terminal/close'
            ? terminalKey(terminalRef.parse(args))
            : undefined;
        const closingTerminal = closingKey
          ? this.terminalOwners.get(closingKey)?.terminals.get(closingKey)
          : undefined;
        const closingRevision = closingTerminal?.revision;
        let terminal: TerminalReservation | undefined;
        if (endpoint === 'terminal/create') {
          if (scope.issue.access !== 'page' || !scope.issue.terminalOwner)
            throw Error('PRINCIPAL_RESOURCE_DENIED');
          const { agentId, request } = terminalCreate.parse(args);
          const ref = { agentId, id: request.id };
          const key = terminalKey(ref);
          const existing = this.terminalOwners.get(key);
          if (
            existing &&
            (existing !== scope || existing.terminals.get(key)?.retiring)
          )
            throw new RemoteError(
              'gateway/arguments-invalid',
              'Terminal identity is unavailable for this scope',
              { endpoint, field: 'request.id' },
            );
          // Reserve before native dispatch, even if its reply is later lost.
          terminal = scope.terminals.get(key) ?? {
            ref,
            pending: 0,
            possiblyAllocated: false,
            revision: 0,
            retiring: false,
          };
          terminal.pending++;
          scope.terminals.set(key, terminal);
          this.terminalOwners.set(key, scope);
        }
        let value: unknown;
        let skillObservation: DEntryPageNativeResult['skillObservation'];
        try {
          const dispatch = () =>
            this.ctx.typertGateway.invoke({
              namespace: descriptor.namespace,
              method: descriptor.method,
              args: nativeArgs,
              peer: modelInput ? scope.currentPeer() : scope.parent,
              signal: active,
            });
          if (endpoint === 'skills/list')
            ({ value, skillObservation } = await this.skills.runPage(
              scope,
              active,
              dispatch,
            ));
          else
            value = await (nativeArgs === args
              ? dispatch()
              : scope.current(dispatch, active));
          if (terminal) {
            terminal.possiblyAllocated = true;
            terminal.revision++;
          }
        } catch (error) {
          // These rc.2 failures occur before any allocation. A success or
          // ambiguous failure from a concurrent create still keeps ownership.
          const failure = remoteErrorOf(error);
          const code = String(failure?.code);
          const missingAgent =
            failure?.code === 'gateway/lookup-not-found' &&
            failure.details?.endpoint === 'terminal/create' &&
            failure.details?.field === 'agentId';
          if (
            terminal &&
            code !== 'terminal/limit-reached' &&
            code !== 'gateway/arguments-invalid' &&
            !missingAgent
          ) {
            terminal.possiblyAllocated = true;
            terminal.revision++;
          }
          throw error;
        } finally {
          if (terminal) {
            terminal.pending--;
            if (
              !terminal.pending &&
              !terminal.possiblyAllocated &&
              !terminal.retiring
            )
              this.forgetTerminal(terminal);
          }
        }
        if (closingTerminal && closingTerminal.revision === closingRevision) {
          // Confirm the previous allocation, but retain any unresolved
          // create until it settles or the owning scope joins it.
          closingTerminal.possiblyAllocated = false;
          if (!closingTerminal.pending && !closingTerminal.retiring)
            this.forgetTerminal(closingTerminal);
        }
        active.throwIfAborted();
        const visible =
          endpoint === 'settings/describe'
            ? { ...object.parse(value), hasDocument: false }
            : projectEmployeePageCatalog(
                endpoint,
                value,
                Array.isArray(this.config.profile) &&
                  this.config.goalCommandAvailable === true &&
                  typeof args.agentId === 'string' &&
                  args.agentId === scope.issue.root?.nativeSessionId,
              );
        const encoded = encodePageNativeResult(descriptor, visible);
        let modelDisclosure: JsonValue | undefined;
        if (endpoint === 'session/events' && encoded.value !== undefined) {
          const {
            request: { address, throughSeq, beforeSeq },
          } = Native.methods[endpoint]
            .input({ strict: true })
            .create()
            .parse(args);
          const page = Native.methods[endpoint].result
            .create()
            .parse(encoded.value);
          const cut = page.cursor;
          const end = Math.min(cut + 1, beforeSeq ?? cut + 1);
          const start = end - page.records.length;
          if (
            !Number.isSafeInteger(cut) ||
            cut < -1 ||
            (throughSeq !== undefined && throughSeq !== cut) ||
            start < 0 ||
            (end > 0 && !page.records.length) ||
            page.hasMore !== start > 0 ||
            page.records.some(({ event }, index) => event.seq !== start + index)
          )
            throw new RemoteError(
              'gateway/bad-request',
              'Invalid Session history cut',
              {},
            );
          // Encoding copies the records. Keep the original immutable event
          // references so disclosure can verify the journal that produced them.
          modelDisclosure = await this.readModelDisclosure(
            address.kind === 'session'
              ? address.sessionId
              : address.childSessionId,
            value,
            active,
          );
          active.throwIfAborted();
        }
        if (endpoint === 'session/projections' && encoded.value != null) {
          const {
            request: { sessionId },
          } = Native.methods[endpoint]
            .input({ strict: true })
            .create()
            .parse(args);
          modelDisclosure = await this.readModelDisclosure(
            sessionId,
            encoded.value,
            active,
          );
          active.throwIfAborted();
          if (modelDisclosure) {
            const disclosure =
              DEntryModelDisclosureSchema.parse(modelDisclosure);
            const protectedTitles = disclosure.projections?.filter(
              ([path, index]) =>
                path[0] === 'title' && disclosure.proofs[index]?.unconfirmed,
            );
            // Title synchronization also reads this internal Page response.
            // A protected fallback title must never reach the business catalog.
            if (protectedTitles?.length)
              encoded.value = z.json().parse(
                projectDEntryModelHistory(
                  encoded.value,
                  { ...disclosure, projections: protectedTitles },
                  disclosure.proofs.map((proof) => !proof.unconfirmed),
                ),
              );
          }
        }
        return {
          kind: 'page',
          endpoint,
          ...encoded,
          ...(modelDisclosure && { modelDisclosure }),
          ...(skillObservation && { skillObservation }),
        };
      }, active);
    });
  }
  private async cancelAccountTurn(
    scope: Scope,
    raw: unknown,
    signal: AbortSignal,
  ): Promise<DEntryPageNativeResult> {
    const {
      request: rawRequest,
      allriceOccurrence,
      allriceTurnStart,
      allriceMemberAttemptId,
    } = accountCancelArgs.parse(raw);
    const { request } = cancelArgs.parse({ request: rawRequest });
    const { sessionId } = request;
    if (
      scope.issue.access !== 'page' ||
      scope.issue.root?.nativeSessionId !== sessionId
    )
      throw Error('PRINCIPAL_RESOURCE_DENIED');
    const notCurrent = () =>
      new RemoteError(
        'session/not-found',
        'The original turn is no longer active. Refresh the session status.',
        { sessionId },
      );
    const agents = this.ctx.get('agents');
    const sessions = this.ctx.get('sessions');
    const agent = agents?.get(sessionId);
    const query = this.ctx.get('sessionQuery') as
      | {
          observeSession(
            id: SessionId,
            options: { signal: AbortSignal; projectionMode: 'none' },
          ): Promise<
            Disposable & {
              readonly source: 'live' | 'prepared';
              readonly events: readonly SessionEvent[];
              readonly inheritedEventCount: number;
            }
          >;
        }
      | undefined;
    const workspace = this.ctx.get('workspaceRegistry') as
      FollowWorkspaceRegistry | undefined;
    if (!agent || !query || !workspace) throw notCurrent();
    using observed = await query.observeSession(sessionId, {
      signal,
      projectionMode: 'none',
    });
    if (observed.source !== 'live') throw notCurrent();
    const events = observed.events;
    const session = agent.session;
    async function confirmMemberStop() {
      if (
        !sessions ||
        !(await sessions.flush(session)) ||
        sessions.get(sessionId) !== session
      )
        throw new RemoteError(
          'gateway/service-unavailable',
          'The member stop was not durably confirmed.',
          { endpoint: 'session/cancel' },
        );
      signal.throwIfAborted();
    }
    const matchesMember = (message: {
      id: string;
      source: Extract<SessionEvent, { type: 'user/message' }>['data']['source'];
    }) =>
      message.id === allriceOccurrence &&
      message.source?.kind === 'user' &&
      'rpcId' in message.source &&
      message.source.principal?.kind === 'allrice-d-entry' &&
      'scopeId' in message.source.principal &&
      message.source.principal.scopeId === allriceMemberAttemptId;
    if (allriceTurnStart === null) {
      const pending = agent.inbox.nextTurn.find(matchesMember);
      if (
        allriceMemberAttemptId === undefined ||
        agents?.get(sessionId) !== agent ||
        !sessions ||
        agent.session.seq !== events.length ||
        workspace.archivedSessionIds.includes(sessionId) ||
        this.publicationPins?.archivePending(sessionId) ||
        !pending
      )
        throw notCurrent();
      signal.throwIfAborted();
      appendPluginRecord(agent.session, dEntryMemberCancelRecord, {
        attemptId: allriceMemberAttemptId,
        messageId: allriceOccurrence,
        turnStart: null,
      });
      if (!agent.inbox.remove(pending.id)) throw notCurrent();
      await confirmMemberStop();
      return {
        kind: 'page',
        endpoint: 'session/cancel',
        value: { accepted: true },
        attachments: [],
      };
    }
    const boundary = events.findLast(
      (event) => event.type === 'turn/start' || event.type === 'turn/end',
    );
    const adopted = events
      .slice(allriceTurnStart + 1)
      .some(
        (event) =>
          event.type === 'user/message' &&
          event.data.id === allriceOccurrence &&
          (allriceMemberAttemptId === undefined ||
            (event.data.source?.kind === 'user' &&
              'rpcId' in event.data.source &&
              event.data.source.principal?.kind === 'allrice-d-entry' &&
              'scopeId' in event.data.source.principal &&
              event.data.source.principal.scopeId === allriceMemberAttemptId)),
      );
    const unopened =
      !adopted &&
      Number.isSafeInteger(observed.inheritedEventCount) &&
      observed.inheritedEventCount >= 0 &&
      observed.inheritedEventCount <= allriceTurnStart &&
      hasUnopenedAccountClaim(
        events.slice(observed.inheritedEventCount),
        allriceTurnStart,
        allriceOccurrence,
        allriceMemberAttemptId,
      );
    // The journal links A4's accepted message to the open native turn.
    // The final sequence/Agent check and native cancel share a synchronous
    // step so this proof cannot stop a successor turn.
    if (
      boundary?.type !== 'turn/start' ||
      boundary.seq !== allriceTurnStart ||
      (!adopted && !unopened) ||
      agents?.get(sessionId) !== agent ||
      agent.status !== 'running' ||
      agent.session.seq !== events.length ||
      workspace.archivedSessionIds.includes(sessionId) ||
      (allriceMemberAttemptId !== undefined &&
        (!sessions || this.publicationPins?.archivePending(sessionId)))
    )
      throw notCurrent();
    signal.throwIfAborted();
    // RC.4 returns an unopened claim before ending an aborted turn. Remove
    // just the occurrence this Stop admitted while retaining any other work.
    const discardReturned = unopened
      ? this.ctx.on(
          'agent/inbox/inserted',
          (event) => {
            if (event.agent === agent && event.message.id === allriceOccurrence)
              agent.inbox.remove(event.message.id);
          },
          { global: true },
        )
      : undefined;
    const observedText = this.turnText.get(session);
    const beforeFirstText =
      observedText?.start === allriceTurnStart && !observedText.seen;
    let accepted: boolean;
    try {
      ({ accepted } = cancelReply.parse(
        this.ctx.sessionController.cancel(request),
      ));
    } catch (error) {
      discardReturned?.();
      throw error;
    }
    if (discardReturned)
      void agent.whenIdle().then(discardReturned, discardReturned);
    // DSH also uses the user abort cause when archiving. Attribute this
    // exact native stop separately, in the same synchronous step as cancel.
    if (accepted && allriceMemberAttemptId !== undefined) {
      appendPluginRecord(agent.session, dEntryMemberCancelRecord, {
        attemptId: allriceMemberAttemptId,
        messageId: allriceOccurrence,
        turnStart: allriceTurnStart,
      });
      await confirmMemberStop();
    }
    return {
      kind: 'page',
      endpoint: 'session/cancel',
      value: { accepted },
      ...(accepted &&
        beforeFirstText && { accountStopBeforeFirstText: true as const }),
      attachments: [],
    };
  }
  @Remote({ mode: 'stream' })
  async *streamScoped(
    call: DEntryScopedStreamCall | DEntryPageNativeCall,
    signal: AbortSignal,
  ): RemoteStream<
    | DEntryScopedStreamFrame
    | DEntryPageNativeItem
    | DEntryPageNativeError
    | DEntryPageNativeEnd,
    CloseCommand | DEntryPageInput
  > {
    const { args, invocation } = this.raw('allricePrincipal/streamScoped');
    const raw = object.parse(args.call);
    const scope = this.scope(z.string().parse(raw.scopeId), invocation.peer);
    const gate = signalGate(signal);
    const commands = invocation.uplink<CloseCommand | DEntryPageInput>();
    const input = commands[Symbol.asyncIterator]();
    let iterator: AsyncIterator<unknown> | undefined,
      pending: Promise<IteratorResult<unknown>> | undefined;
    let closing: Promise<void> | undefined;
    let eventReady = false;
    const events = raw.kind === 'events';
    const page = raw.kind === 'page';
    const endpoint = page ? z.string().parse(raw.endpoint) : undefined;
    const inbox = endpoint === undefined ? undefined : pageUplink(endpoint);
    let pageMethod: ReturnType<PrincipalService['pageMethod']> | undefined;
    let inputFailure: unknown;
    const follow = new AbortController();
    let followWatch: ReturnType<Scope['watchFollow']>;
    let followDeliveryId: string | undefined;
    const delivery =
      endpoint === 'session/follow'
        ? signalGate(scope.abort.signal)
        : undefined;
    const fenceUnconfirmedFollow = () => {
      if (followDeliveryId && delivery && !delivery.abort.signal.aborted) {
        // A broken uplink cannot prove consumption. Fence this follow through
        // its independent control stream before releasing its watch.
        scope.withdrawFollow(follow, followDeliveryId);
        delivery.stop();
      }
    };
    const receiveInput = (command: DEntryPageInput) => {
      if (
        !inbox ||
        (command.type === 'input' &&
          pageMethod &&
          !pageMethod.descriptor.uplink)
      )
        throw new RemoteError(
          'gateway/protocol',
          'Native stream does not accept input',
          { endpoint: endpoint ?? '' },
        );
      inbox.add(command);
    };
    const pump = pumpPageInput(input, (command) => {
      if (inputFailure !== undefined) return;
      try {
        receiveInput(command);
      } catch (error) {
        if (!followDeliveryId) throw error;
        // Abort native input, but keep reading for the consumer's close.
        inputFailure = error;
        gate.stop();
      }
    })
      .then((confirmed) => {
        if (confirmed) delivery?.stop();
        else fenceUnconfirmedFollow();
      })
      .catch((error: unknown) => {
        inputFailure = error;
        fenceUnconfirmedFollow();
      })
      .finally(gate.stop);
    const active = AbortSignal.any([
      scope.abort.signal,
      gate.abort.signal,
      follow.signal,
    ]);
    if (inbox) {
      if (active.aborted) inbox.close();
      else active.addEventListener('abort', inbox.close, { once: true });
    }
    let discloseFollow: SessionId | undefined;
    const disclosureCursor: DEntryModelFollowCursor = {};
    const setup = scope.own(async () => {
      active.throwIfAborted();
      if (page) {
        if (raw.endpoint === 'session/follow') await scope.refresh(active);
        iterator = await scope.current(async () => {
          let followPublication = false;
          if (raw.endpoint === 'session/follow') {
            const { allriceFollowPublication, ...args } = object.parse(
              raw.args,
            );
            followPublication =
              z.literal(true).optional().parse(allriceFollowPublication) ===
              true;
            if (followPublication) raw.args = args;
          }
          pageMethod = this.pageMethod(scope, raw, 'stream');
          const { endpoint, args, descriptor } = pageMethod;
          if (!descriptor.uplink && inbox && inbox.hasItems())
            throw new RemoteError(
              'gateway/protocol',
              'Native stream does not accept input',
              { endpoint },
            );
          if (endpoint === 'session/follow') {
            const followId = UuidSchema.optional().parse(raw.followId);
            // Invalid native input stops the reader early. A buffered item
            // can still receive its proof until the delivery close is joined.
            const lifetime = delivery
              ? AbortSignal.any([delivery.abort.signal, follow.signal, signal])
              : active;
            const address = followAddress(args);
            if (followPublication && address && this.hasModelDisclosureReader())
              discloseFollow =
                address.kind === 'session'
                  ? address.sessionId
                  : address.childSessionId;
            followWatch = scope.watchFollow(
              args,
              follow,
              lifetime,
              followId,
              followPublication && this.publicationPins !== undefined,
            );
            if (followWatch) {
              followDeliveryId = followId;
              followWatch.assertNotArchived();
            }
          }
          const values = await this.ctx.typertGateway.wireStream.open(
            endpoint,
            { args },
            (descriptor.uplink && inbox) || empty,
            endpoint === 'remoteAccess/follow'
              ? scope.currentPeer()
              : scope.parent,
            active,
          );
          return values[Symbol.asyncIterator]();
        }, active);
        return;
      }
      let nativeArgs: Record<string, unknown> | undefined;
      if (events)
        z.object({ args: z.object({}).strict() })
          .strict()
          .parse(raw.payload);
      else if (raw.endpoint === 'remoteAccess/follow')
        Access.methods['remoteAccess/follow']
          .input({ strict: true })
          .create()
          .parse(raw.args);
      else if (raw.endpoint === 'session/control')
        Native.methods['session/control']
          .input({ strict: true })
          .create()
          .parse(raw.args);
      else {
        if (raw.endpoint !== 'session/follow')
          throw Error('PRINCIPAL_ENDPOINT_DENIED');
        nativeArgs = object.parse(
          Native.methods['session/follow']
            .input({ strict: true })
            .create()
            .parse(raw.args),
        );
      }
      const endpoint = events
        ? REMOTE_EVENT_STREAM_ENDPOINT
        : z.string().parse(raw.endpoint);
      if (
        endpoint === 'remoteAccess/follow' ||
        endpoint === 'session/control'
      ) {
        // The new stream's baseline is a current catalog read even when the
        // native change hint for a withdrawn child has not arrived yet.
        await scope.refresh(active);
      }
      const payload = events ? REMOTE_EVENT_STREAM_PAYLOAD : { args: raw.args };
      const open = () => {
        active.throwIfAborted();
        return this.ctx.typertGateway.wireStream.open(
          endpoint,
          payload,
          empty,
          scope.currentPeer(),
          active,
        );
      };
      const values = nativeArgs
        ? await this.native(scope, 'session/follow', nativeArgs, open, active)
        : await scope.current(open, active);
      iterator = values[Symbol.asyncIterator]();
    });
    const child = {
      close: () => {
        if (closing) return closing;
        closing = Promise.resolve().then(async () => {
          await Promise.allSettled([
            setup,
            pending,
            scope.abort.signal.aborted ? scope.joinActiveRead() : undefined,
          ]);
          const returns = await Promise.allSettled([
            Promise.resolve().then(async () => {
              await iterator?.return?.();
            }),
            Promise.resolve().then(async () => {
              await input.return?.();
            }),
          ]);
          const pumped = await Promise.allSettled([pump]);
          const failures = [...returns, ...pumped].flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
          );
          if (failures.length)
            throw new AggregateError(failures, 'PRINCIPAL_JOIN_UNKNOWN');
          scope.children.delete(child);
        });
        if (inbox) inbox.close();
        gate.stop();
        return closing;
      },
    };
    scope.children.add(child);
    let failed = false;
    try {
      try {
        await setup;
      } catch (error) {
        const failure = remoteErrorOf(error);
        const ownAbort =
          (gate.abort.signal.aborted && error === gate.abort.signal.reason) ||
          (scope.abort.signal.aborted && error === scope.abort.signal.reason);
        const nativeCancel =
          failure?.code === 'gateway/cancelled' &&
          failure.cause === active.reason;
        // Setup still joins the actual read. Only this child/page's exact
        // mechanical cancellation may continue to the same close memo/ACK.
        if (signal.aborted || !active.aborted || (!ownAbort && !nativeCancel))
          throw error;
      }
      while (!active.aborted) {
        if (!iterator) throw closed();
        pending = Promise.resolve(iterator.next());
        let next: IteratorResult<unknown>;
        try {
          next = await pending;
        } catch (error) {
          const failure = remoteErrorOf(error);
          // Only the native Gateway cancellation caused by our own close is
          // mechanical. Its in-process cause is the exact signal reason.
          if (
            (gate.abort.signal.aborted || scope.abort.signal.aborted) &&
            !signal.aborted &&
            failure?.code === 'gateway/cancelled' &&
            failure.cause === active.reason
          )
            break;
          throw error;
        }
        if (next.done) break;
        if (followWatch) {
          let checking;
          while (!active.aborted && (checking = followWatch.pendingRead())) {
            try {
              await waitForRead(checking, active);
            } catch (error) {
              if (!active.aborted) throw error;
            }
          }
        }
        if (active.aborted) break;
        if (pageMethod) {
          if (pageMethod.endpoint === 'session/follow' && !followWatch)
            throw new RemoteError(
              'remote-access/denied',
              'Native session follow unavailable',
              {
                action: 'session/follow',
                reason: 'session-changed',
              },
            );
          followWatch?.assertNotArchived();
          const { value, attachments } = encodePageNativeResult(
            pageMethod.descriptor,
            next.value,
          );
          if (value === undefined || attachments.length)
            throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
          const item = pageDownlink(pageMethod.endpoint, value);
          const publication = followWatch?.offer(item);
          const control =
            pageMethod.endpoint === 'session/control'
              ? object.parse(item)
              : undefined;
          if (control?.type === 'baseline' && this.hasModelDisclosureReader()) {
            const blocks = z
              .record(
                z.string(),
                z.object({
                  asOfSeq: z.int().min(-1),
                  values: z.record(z.string(), z.json()),
                }),
              )
              .parse(object.parse(control.value).projections);
            const projections: Record<string, JsonValue> = Object.create(null);
            const protectedUpdates: DEntryPageNativeItem[] = [];
            for (const [id, block] of Object.entries(blocks)) {
              const modelDisclosure = await this.readModelDisclosure(
                id as SessionId,
                { ...block, type: 'snapshot', cursor: block.asOfSeq },
                active,
              );
              active.throwIfAborted();
              if (!modelDisclosure) {
                projections[id] = block;
                continue;
              }
              const disclosure =
                DEntryModelDisclosureSchema.parse(modelDisclosure);
              if (
                disclosure.sourceNativeSessionId !== id ||
                !disclosure.projections?.length ||
                disclosure.records ||
                disclosure.frame !== undefined ||
                disclosure.assistantStream !== undefined
              )
                throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
              const values = { ...block.values };
              const byKey = new Map<
                string,
                NonNullable<DEntryModelDisclosure['projections']>
              >();
              for (const entry of disclosure.projections) {
                const key = entry[0][0];
                if (
                  !isDEntryModelProjectionKey(key) ||
                  !Object.hasOwn(values, key)
                )
                  throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
                const positions = byKey.get(key);
                if (positions) positions.push(entry);
                else byKey.set(key, [entry]);
              }
              for (const [key, positions] of byKey) {
                const value = values[key]!;
                delete values[key];
                if (block.asOfSeq < 0) continue;
                const indexes = new Map<number, number>();
                const proofs: DEntryModelDisclosure['proofs'] = [];
                const paths = positions.map(([path, origin]) => {
                  let index = indexes.get(origin);
                  if (index === undefined) {
                    index = proofs.push(disclosure.proofs[origin]!) - 1;
                    indexes.set(origin, index);
                  }
                  return [path, index];
                });
                // Native control accepts one opening snapshot. Replay each
                // withheld key through the ordinary single-root write gate
                // at the unchanged snapshot watermark before live updates.
                protectedUpdates.push({
                  type: 'page-item',
                  scopeId: scope.issue.scopeId,
                  value: {
                    type: 'projection',
                    sessionId: id,
                    seq: block.asOfSeq,
                    changes: [{ key, val: value }],
                  },
                  modelDisclosure: z.json().parse({
                    sourceNativeSessionId: id,
                    proofs,
                    projections: paths,
                  }),
                });
              }
              projections[id] = { ...block, values };
            }
            yield {
              type: 'page-item',
              scopeId: scope.issue.scopeId,
              value: { type: 'baseline', value: { projections } },
              checkedModelBaseline: true,
            };
            yield* protectedUpdates;
            continue;
          }
          const modelDisclosure =
            control?.type === 'projection' &&
            dEntryProjectionChanges
              .parse(control.changes)
              .some(({ key }) => isDEntryModelProjectionKey(key)) &&
            typeof control.sessionId === 'string'
              ? await this.readModelDisclosure(
                  control.sessionId as SessionId,
                  item,
                  active,
                )
              : discloseFollow && !publication?.claimed
                ? await this.readModelDisclosure(
                    discloseFollow,
                    item,
                    active,
                    disclosureCursor,
                  )
                : pageMethod.endpoint === 'job/list' &&
                    this.hasModelDisclosureReader()
                  ? await this.readModelDisclosure(
                      z
                        .object({ sessionId: z.string() })
                        .parse(pageMethod.args.request).sessionId as SessionId,
                      item,
                      active,
                    )
                  : undefined;
          active.throwIfAborted();
          yield {
            type: 'page-item',
            scopeId: scope.issue.scopeId,
            value: publication?.value ?? item,
            ...(modelDisclosure && { modelDisclosure }),
          };
          if (publication?.claimed) {
            try {
              await waitForRead(publication.claimed, active);
            } catch (error) {
              if (
                gate.abort.signal.aborted &&
                !signal.aborted &&
                !follow.signal.aborted
              )
                break;
              throw error;
            }
          }
          continue;
        }
        let value: Extract<DEntryScopedStreamFrame, { type: 'item' }>['value'];
        if (events) {
          const ready = z
            .object({
              type: z.literal('ready'),
              clientId: z.custom<RemoteEventClientId>(isRemoteEventClientId),
              host: z.object({ home: z.string() }).strict(),
            })
            .strict();
          const frame = z
            .union([
              ready,
              z
                .object({
                  type: z.literal('emit'),
                  event: z.string().min(1),
                  args: z.custom<readonly JsonValue[]>(
                    (value) => Array.isArray(value) && isRemoteJsonValue(value),
                  ),
                })
                .strict(),
            ])
            .parse(next.value);
          if (eventReady ? frame.type === 'ready' : frame.type !== 'ready')
            throw Error('PRINCIPAL_EVENT_GENERATION_INVALID');
          eventReady = true;
          value = frame;
        } else if (raw.endpoint === 'remoteAccess/follow')
          value = Access.methods['remoteAccess/follow'].result
            .create()
            .parse(next.value);
        else if (raw.endpoint === 'session/control')
          value = Native.methods['session/control'].result
            .create()
            .parse(next.value);
        else
          value = Native.methods['session/follow'].result
            .create()
            .parse(next.value);
        yield { type: 'item', scopeId: scope.issue.scopeId, value };
      }
      if (inputFailure !== undefined) throw inputFailure;
      follow.signal.throwIfAborted();
      if (followDeliveryId && !active.aborted) {
        // The Worker acknowledges once its last buffered item is delivered
        // or discarded. Keep the independent withdrawal path alive until then.
        yield { type: 'page-end', scopeId: scope.issue.scopeId };
        await delivery!.done;
      }
      await child.close();
      yield { type: 'closed', scopeId: scope.issue.scopeId };
    } catch (error) {
      if (
        page &&
        !scope.abort.signal.aborted &&
        !signal.aborted &&
        (!active.aborted || error === inputFailure || follow.signal.aborted)
      ) {
        if (!followDeliveryId) await child.close();
        const failure = this.ctx.typertGateway.wireStream.failure(
          follow.signal.aborted ? follow.signal.reason : error,
        );
        yield {
          type: 'page-error',
          scopeId: scope.issue.scopeId,
          error: {
            ...failure,
            details: isRemoteJsonValue(failure.details)
              ? (failure.details as JsonValue)
              : {},
          },
        };
        if (followDeliveryId) {
          await delivery!.done;
          await child.close();
        }
        yield { type: 'closed', scopeId: scope.issue.scopeId };
        return;
      }
      failed = true;
      throw error;
    } finally {
      try {
        await (failed ? child.close().catch(() => {}) : child.close());
      } finally {
        followWatch?.close();
        delivery?.detach();
        gate.detach();
      }
    }
  }
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    allricePrincipal: PrincipalService;
    allriceAccountWorkspaceScope: {
      permits(
        identity: Pick<DEntryIdentity, 'workspaceId' | 'employeeInstanceId'>,
        signal: AbortSignal,
      ): Promise<boolean>;
    };
  }
}
export const name = 'allrice-current-principal';
export const inject = PrincipalService.inject;
export async function apply(ctx: Context, raw: unknown): Promise<void> {
  const config = configSchema.parse(raw);
  const contribution = TYPERT;
  assertContribution(contribution);
  const readers = new Map<string, Reader>();
  for (const endpoint of endpoints) {
    const method = TYPERT_REMOTE.methods[endpoint];
    if (!method || !isTypertRemoteMethod(method))
      throw Error('PRINCIPAL_METADATA_INVALID');
    readers.set(endpoint, method);
  }
  let metadata: TypertDisposer | undefined;
  let fiber: ReturnType<Context['plugin']> | undefined;
  try {
    metadata = ctx.typert.register(contribution);
    fiber = ctx.plugin(PrincipalService, { ...config, readers });
    await fiber;
    for (const endpoint of endpoints) {
      const local = ctx.typert.local.get(endpoint);
      if (
        !local ||
        local.parameters.some((p) => p.codec.mode !== 'strict') ||
        (endpoint !== 'allricePrincipal/invokeScoped' && !local.uplink)
      )
        throw Error('PRINCIPAL_METADATA_INVALID');
    }
  } catch (error) {
    const stopped = await Promise.allSettled([
      Promise.resolve().then(() => fiber?.dispose()),
    ]);
    const withdrawn = await Promise.allSettled([
      Promise.resolve().then(() => metadata?.()),
    ]);
    const failures = [...stopped, ...withdrawn].flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        'PRINCIPAL_INSTALL_JOIN_UNKNOWN',
      );
    throw error;
  }
}
