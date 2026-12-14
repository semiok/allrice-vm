import { addAbortListener } from 'node:events';
import { dEntryStartupTiming } from './startup-timing.js';
import { sameDEntryIdentity } from '@allrice/contracts';
import { createLinkedAbortSignal, PersonVmError } from '@allrice/person-vm';
import { DataAccessError } from '@allrice/database';
import type { Context } from '@deepseek-ai/cordis';
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types';
import { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import { TYPERT_REMOTE as Subagents } from '@deepseek-ai/dsh-subagent/remote';
import {
  RemoteError,
  type RemoteStreamHandle,
  type TypertSchema,
} from '@deepseek-ai/dsh-typert-protocol';
import { TYPERT_REMOTE } from '@allrice/d-entry-principal/remote';
import {
  DEntryScopeIssueSchema,
  PRINCIPAL_SKILL_BODY_MAX_LENGTH,
  PRINCIPAL_SKILL_FRAME_MAX_BYTES,
  type DEntryPageInput,
  type DEntryPageNativeCall,
  type DEntryPageNativeEnd,
  type DEntryPageNativeError,
  type DEntryPageNativeItem,
  type DEntryPrincipalActivity,
  type DEntryPrincipalControlScope,
  type DEntryScopeIssue,
  type DEntryScopedStreamCall,
  type DEntryScopedStreamFrame,
  type DEntryScopedUnaryCall,
  type InputOf,
  type ScopeFrame,
  type PrincipalSkillRead,
  type PrincipalSkillResult,
} from '@allrice/d-entry-principal/types';
import { SkillAuthorityError } from '../native-web/skill-dispatch-fence.js';
import { accountAuthorityTemporarilyUnavailable } from '../person-vm/model-authorization/authority-read.js';

type StreamFrame =
  | DEntryScopedStreamFrame
  | DEntryPageNativeItem
  | DEntryPageNativeError
  | DEntryPageNativeEnd;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
type FollowDelivery = {
  stop: AbortController;
  check?: ReturnType<typeof deferred<FollowTiming>>;
};
type FollowTiming = Pick<
  Extract<ScopeFrame, { type: 'follow-delivery-confirmed' }>,
  'validForMs' | 'processedForMs'
>;
const unknown = (cause?: unknown) => Error('PRINCIPAL_JOIN_UNKNOWN', { cause });

function completeModelSelection(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('lastUsed' in value) ||
    !('next' in value)
  )
    return false;
  return [value.lastUsed, value.next].every(
    (choice) =>
      choice !== null &&
      typeof choice === 'object' &&
      'provider' in choice &&
      typeof choice.provider === 'string' &&
      'model' in choice &&
      typeof choice.model === 'string' &&
      'reasoningEffort' in choice &&
      typeof choice.reasoningEffort === 'string',
  );
}
type TerminalIdentity = { key: string; agentId: string; id: string };
type TerminalHold = {
  identity: TerminalIdentity;
  pending: number;
  possiblyAllocated: boolean;
  revision: number;
};
type TerminalCreateSettlement =
  'possibly-allocated' | 'unallocated' | 'unconfirmed';

export function terminalCreateUnallocated(
  error: { code?: unknown; details?: unknown } | null | undefined,
) {
  const code = error?.code;
  const details = error?.details;
  if (code === 'terminal/limit-reached' || code === 'gateway/arguments-invalid')
    return true;
  if (!details || typeof details !== 'object') return false;
  return (
    (code === 'gateway/lookup-not-found' &&
      'endpoint' in details &&
      details.endpoint === 'terminal/create' &&
      'field' in details &&
      details.field === 'agentId') ||
    (code === 'remote-access/denied' &&
      'action' in details &&
      details.action === 'terminal/create' &&
      'reason' in details &&
      details.reason === 'method-unavailable')
  );
}

function nativeTerminalIdentity(
  call: DEntryPageNativeCall,
): TerminalIdentity | undefined {
  if (call.endpoint !== 'terminal/create' && call.endpoint !== 'terminal/close')
    return;
  const { agentId, request } = call.args;
  const id =
    call.endpoint === 'terminal/create'
      ? request && typeof request === 'object' && 'id' in request
        ? request.id
        : undefined
      : call.args.id;
  if (
    typeof agentId === 'string' &&
    agentId.length <= 128 &&
    typeof id === 'string' &&
    id.length <= 128
  )
    return { key: JSON.stringify([agentId, id]), agentId, id };
}

async function waitForTerminalOperation(
  previous: Promise<void>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
    ]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function boundedSkillResult(
  read: PrincipalSkillRead,
  result: PrincipalSkillResult,
): PrincipalSkillResult {
  // Leave room for the rc.2 logical stream envelope and other owner commands.
  const frameBytes = PRINCIPAL_SKILL_FRAME_MAX_BYTES;
  const unavailable = { kind: 'unavailable' } as const;
  if (result.kind !== 'body' || read.kind !== 'body')
    return Buffer.byteLength(JSON.stringify(result)) <= frameBytes
      ? result
      : unavailable;
  const { content } = result;
  const offset = read.offset ?? 0;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= content.length ||
    content.length > PRINCIPAL_SKILL_BODY_MAX_LENGTH
  )
    return unavailable;
  let end = Math.min(content.length, offset + frameBytes);
  let part = content.slice(offset, end);
  while (Buffer.byteLength(JSON.stringify(part)) > frameBytes - 1_024) {
    end = offset + Math.floor((end - offset) / 2);
    part = content.slice(offset, end);
  }
  return {
    kind: 'body',
    content: part,
    ...(end < content.length && { next: end }),
  };
}

function skillReadFailure(error: unknown) {
  if (error instanceof SkillAuthorityError) return error.reason;
  if (accountAuthorityTemporarilyUnavailable(error)) return 'lock_busy';
  if (
    error instanceof DataAccessError ||
    (error instanceof PersonVmError && error.code === 'AUTHORIZATION_DENIED')
  )
    return 'scope_lost';
  return 'read_failed';
}

export type PrincipalInvocationObservation = Readonly<{
  undispatched(): Promise<void>;
  accepted(): void;
  unknown(): void;
  assertInserted?(messageId: string, signal: AbortSignal): Promise<void>;
}>;
type PrincipalInvocationCall =
  | DEntryScopedUnaryCall
  | Readonly<{
      scopeId: string;
      endpoint: 'subagents/prompt';
      args: InputOf<(typeof Subagents.methods)['subagents/prompt']>;
    }>;

export function isCertainNativePromptRejection(
  call: PrincipalInvocationCall,
  code: string,
) {
  if (call.endpoint === 'subagents/prompt')
    return [
      'subagent/invalid-time-zone',
      'subagent/parent-unavailable',
      'subagent/attachment-invalid',
      'subagent/unauthorized',
      'subagent/not-resumable',
      'subagent/delivery-unavailable',
    ].includes(code);
  if (call.endpoint !== 'session/prompt') return false;
  if (code === 'gateway/bad-request') {
    // rc.2's prompt rejects this exact shape before resolving an Agent or
    // checking duplicates. This gateway code alone proves nothing.
    return call.args.request.content.every(
      (part: PromptContentPart) =>
        part.type === 'text' && part.text.trim().length === 0,
    );
  }
  return [
    'session/invalid-time-zone',
    'session/attachment-invalid',
    'session/model-unavailable',
    'session/not-found',
    'session/writer-held',
  ].includes(code);
}

function pageModelInput(
  call: DEntryPageNativeCall,
): PrincipalInvocationCall | undefined {
  const { scopeId, endpoint } = call;
  if (endpoint === 'session/prompt')
    return {
      scopeId,
      endpoint,
      args: Native.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(call.args),
    };
  if (endpoint === 'session/updateQueue')
    return {
      scopeId,
      endpoint,
      args: Native.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(call.args),
    };
  if (endpoint === 'subagents/prompt')
    return {
      scopeId,
      endpoint,
      args: Subagents.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(call.args),
    };
}
/** One reader for a native duplex handle. One-item handoff applies backpressure;
 * close discards business delivery but keeps consuming exact closed/end. */
class Relay<T extends ScopeFrame | StreamFrame> {
  private item?: T;
  private changed = deferred<void>();
  private consumed = deferred<void>();
  private ended = false;
  private closing = false;
  private joined?: Promise<void>;
  private closed = false;
  private withdrawn = false;
  private failure: unknown;
  readonly done: Promise<void>;
  constructor(
    private readonly handle: AsyncIterable<T> &
      Pick<RemoteStreamHandle<T, 'close'>, 'send' | 'end' | 'dispose'>,
    private readonly scopeId: string,
    private readonly timeoutMs: number,
    parser: TypertSchema<T>,
    receive: (frame: T) => boolean,
    fence?: (reason: unknown) => void,
    private readonly shutdown?: AbortSignal,
  ) {
    this.done = (async () => {
      try {
        for await (const raw of handle) {
          const frame = parser.parse(raw);
          if (frame.scopeId !== scopeId || this.closed) throw unknown();
          if (frame.type === 'closed') {
            this.closed = true;
            fence?.(Error('PRINCIPAL_SCOPE_CLOSED'));
            continue;
          }
          if (this.withdrawn) throw unknown();
          if (frame.type === 'revoked') this.withdrawn = true;
          if (!receive(frame) || this.closing) continue;
          this.item = frame;
          this.changed.resolve();
          await this.consumed.promise;
          this.consumed = deferred<void>();
        }
        if (!this.closed) throw unknown();
      } catch (error) {
        this.failure = error;
        fence?.(error);
        throw error;
      } finally {
        this.ended = true;
        this.changed.resolve();
      }
    })();
    void this.done.catch(() => {});
  }
  get acknowledgedClose() {
    return this.closed;
  }
  get hasBufferedItem() {
    return this.item !== undefined;
  }
  async next(): Promise<IteratorResult<T>> {
    while (true) {
      if (this.item) {
        const value = this.item;
        this.item = undefined;
        this.consumed.resolve();
        return { done: false, value };
      }
      if (this.ended) {
        if (this.failure) throw this.failure;
        return { done: true, value: undefined };
      }
      await this.changed.promise;
      this.changed = deferred<void>();
    }
  }
  close(): Promise<void> {
    if (this.joined) return this.joined;
    this.joined = Promise.resolve().then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let startDeadline: (() => void) | undefined;
      const deliveryErrors: unknown[] = [];
      try {
        if (!this.ended && !this.closed && !this.withdrawn) {
          try {
            this.handle.send('close');
            this.handle.end();
          } catch (error) {
            // The native carrier may already have delivered closed/end while
            // our relay still owns a buffered item. Only the downlink can
            // establish the remote terminal outcome.
            deliveryErrors.push(error);
          }
        }
        await Promise.race([
          this.done,
          new Promise<never>((_, reject) => {
            startDeadline = () => {
              timer = setTimeout(() => reject(unknown()), this.timeoutMs);
            };
            if (this.shutdown && !this.shutdown.aborted)
              this.shutdown.addEventListener('abort', startDeadline, {
                once: true,
              });
            else startDeadline();
          }),
        ]);
        if (!this.closed) throw unknown();
      } catch (error) {
        const local = await Promise.allSettled([
          Promise.resolve().then(() => this.local()),
        ]);
        const failures = [
          ...deliveryErrors,
          ...local.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
          ),
        ];
        throw unknown(
          failures.length
            ? new AggregateError(
                [error, ...failures],
                'PRINCIPAL_LOCAL_JOIN_FAILED',
              )
            : error,
        );
      } finally {
        if (timer) clearTimeout(timer);
        if (startDeadline)
          this.shutdown?.removeEventListener('abort', startDeadline);
      }
    });
    this.closing = true;
    this.item = undefined;
    this.consumed.resolve();
    this.changed.resolve();
    return this.joined;
  }
  async local() {
    this.closing = true;
    this.item = undefined;
    this.consumed.resolve();
    this.changed.resolve();
    this.handle.dispose();
    await Promise.allSettled([this.done]);
  }
}

/** Owned Node client of the generated guest issuer; no snapshot/permission
 * callback is accepted. The shared owner supplies a separate cleanup carrier. */
export function createDEntryPrincipalControl(
  root: Context,
  input: {
    carrier: AbortSignal;
    cleanupTimeoutMs: number;
    terminalDispatched?(): void;
  },
) {
  if (
    !Number.isSafeInteger(input.cleanupTimeoutMs) ||
    input.cleanupTimeoutMs <= 0
  )
    throw Error('PRINCIPAL_TIMEOUT_INVALID');
  const activities = new Set<
    DEntryPrincipalActivity & {
      local(): Promise<void>;
      fence(reason?: unknown): void;
      holdsTerminal(sessions?: ReadonlySet<string>): boolean;
      terminalChecks(): {
        identity: TerminalIdentity;
        confirmAbsent(): void;
      }[];
      prepareTerminalClose(key: string): (() => void) | undefined;
    }
  >();
  const terminalOperations = new Map<string, Promise<void>>();
  const shutdown = new AbortController();
  let stopped = false,
    closing: Promise<void> | undefined;
  let modelObservation: Promise<void> | undefined;
  let modelRevisions: Map<string, number> | undefined;
  const scopedCall = TYPERT_REMOTE.methods['allricePrincipal/invokeScoped'];
  const scopedResult = scopedCall.result.create();

  // The owner installs its authenticated Remote before it mounts session
  // methods. Let that mounting finish, then consume the native ordered
  // control feed on the existing mux without issuing a principal scope.
  root.inject(['remote'], (ctx) => {
    const observing = new AbortController();
    const signal = AbortSignal.any([
      input.carrier,
      shutdown.signal,
      observing.signal,
    ]);
    const start = setImmediate(() => {
      if (signal.aborted) return;
      const revisions = new Map<string, number>();
      const observation = (async () => {
        const stream = Native.methods['session/control'].invoke(
          ctx.remote,
          {},
          signal,
        );
        try {
          for await (const frame of stream) {
            signal.throwIfAborted();
            if (frame.type === 'baseline') {
              revisions.clear();
              for (const [id, baseline] of Object.entries(
                frame.value.projections,
              )) {
                if (completeModelSelection(baseline.values.modelSelection))
                  revisions.set(id, baseline.asOfSeq);
              }
              modelRevisions = revisions;
            } else if (
              modelRevisions === revisions &&
              frame.key === 'modelSelection' &&
              frame.seq >= (revisions.get(frame.sessionId) ?? 0)
            ) {
              if (completeModelSelection(frame.value))
                revisions.set(frame.sessionId, frame.seq);
              else revisions.delete(frame.sessionId);
            }
          }
        } finally {
          stream.dispose();
          if (modelRevisions === revisions) modelRevisions = undefined;
        }
      })();
      // Older or unavailable control peers keep the existing scoped read.
      modelObservation = observation.catch(() => {});
    });
    ctx.effect(() => () => {
      clearImmediate(start);
      observing.abort();
    });
  });
  function openCleanupWire<T>(open: (signal: AbortSignal) => T) {
    // rc.2 combines the caller signal for each invocation. The cleanup
    // carrier must remain live for its own close acknowledgement.
    const wire = createLinkedAbortSignal([input.carrier], { ownSignal: true });
    try {
      return { handle: open(wire.signal), dispose: wire.dispose };
    } catch (error) {
      wire.dispose();
      throw error;
    }
  }
  const control = {
    acquire(
      value: DEntryScopeIssue,
      caller: AbortSignal,
      beforeInvoke?: (
        call: PrincipalInvocationCall,
        signal: AbortSignal,
      ) => Promise<PrincipalInvocationObservation | undefined>,
      skillSource?: {
        read(
          read: PrincipalSkillRead,
          signal: AbortSignal,
        ): Promise<PrincipalSkillResult>;
        watch(
          signal: AbortSignal,
          changed: () => void,
          lost: (error: unknown) => void,
        ): Promise<{
          close(): void;
          throughCommit(signal: AbortSignal): Promise<void>;
        }>;
      },
    ): DEntryPrincipalActivity {
      if (stopped) throw Error('PRINCIPAL_CONTROL_CLOSED');
      caller.throwIfAborted();
      input.carrier.throwIfAborted();
      const issue = DEntryScopeIssueSchema.parse(value);
      const revoked = new AbortController();
      let started = false;
      let relay: Relay<ScopeFrame> | undefined;
      let running: Promise<DEntryPrincipalControlScope> | undefined,
        joined: Promise<void> | undefined;
      const children = new Set<Relay<StreamFrame>>();
      const operations = new Set<Promise<unknown>>();
      const follows = new Map<string, FollowDelivery>();
      const skillReads = new Map<string, AbortController>();
      const skillListeners = new Set<() => void>();
      let detachSkills: (() => void) | undefined;
      let detachRun = () => {};
      let published = false;
      const terminalHolds = new Map<string, TerminalHold>();
      let untrackedPending = 0;
      let unknownTerminal = false;
      const opened = deferred<Extract<ScopeFrame, { type: 'opened' }>>();
      function reserveTerminal(identity: TerminalIdentity | undefined) {
        input.terminalDispatched?.();
        if (!identity) {
          untrackedPending++;
          return (settlement: TerminalCreateSettlement) => {
            untrackedPending--;
            if (settlement !== 'unallocated') unknownTerminal = true;
          };
        }
        const { key } = identity;
        const hold = terminalHolds.get(key) ?? {
          identity,
          pending: 0,
          possiblyAllocated: false,
          revision: 0,
        };
        hold.pending++;
        hold.revision++;
        terminalHolds.set(key, hold);
        return (settlement: TerminalCreateSettlement) => {
          hold.pending--;
          if (settlement === 'unconfirmed') {
            // A cancelled HTTP reply cannot prove the Guest finished the
            // create. A per-key close may have raced it. Keep the login scope
            // protected until the Guest acknowledges joining all its work.
            unknownTerminal = true;
          }
          if (settlement === 'possibly-allocated')
            hold.possiblyAllocated = true;
          if (!hold.pending && !hold.possiblyAllocated)
            terminalHolds.delete(key);
        };
      }
      const activity = {
        holdsTerminal(sessions?: ReadonlySet<string>) {
          if (
            sessions &&
            issue.root &&
            !sessions.has(issue.root.nativeSessionId)
          )
            return false;
          return (
            ([...terminalHolds.values()].some(
              ({ identity }) => !sessions || sessions.has(identity.agentId),
            ) ||
              untrackedPending > 0 ||
              unknownTerminal) &&
            !relay?.acknowledgedClose
          );
        },
        terminalChecks() {
          if (relay?.acknowledgedClose) return [];
          return [...terminalHolds.values()]
            .filter(
              ({ identity, pending }) =>
                !pending && !terminalOperations.has(identity.key),
            )
            .map((hold) => {
              const { identity, revision } = hold;
              return {
                identity,
                confirmAbsent() {
                  if (
                    terminalHolds.get(identity.key) === hold &&
                    hold.revision === revision &&
                    !terminalOperations.has(identity.key)
                  )
                    terminalHolds.delete(identity.key);
                },
              };
            });
        },
        prepareTerminalClose(key: string) {
          const hold = terminalHolds.get(key);
          if (!hold) return;
          return () => {
            if (terminalHolds.get(key) === hold) terminalHolds.delete(key);
          };
        },
        fence(reason?: unknown) {
          revoked.abort(reason);
        },
        run(signal: AbortSignal) {
          if (joined || revoked.signal.aborted)
            return Promise.reject(Error('PRINCIPAL_SCOPE_CLOSED'));
          if (running) return running;
          const scope = createLinkedAbortSignal([
            caller,
            signal,
            revoked.signal,
          ]);
          const business = scope.signal;
          const cancelled = () => {
            void activity.close().catch(() => {});
          };
          business.addEventListener('abort', cancelled, { once: true });
          detachRun = () => {
            business.removeEventListener('abort', cancelled);
            scope.dispose();
          };
          running = Promise.resolve().then(async () => {
            business.throwIfAborted();
            if (stopped) throw Error('PRINCIPAL_CONTROL_CLOSED');
            started = true;
            const timing = dEntryStartupTiming('principal-wire');
            const opening = TYPERT_REMOTE.methods['allricePrincipal/openScope'];
            const openingResult = opening.result.create();
            const wire = openCleanupWire((signal) =>
              opening.invoke(root.remote, { issue }, signal),
            );
            const { handle } = wire;
            let skillWatch:
              ReturnType<NonNullable<typeof skillSource>['watch']> | undefined;
            let catalog: string | undefined;
            let skillGeneration = 0;
            let feedLost = false;
            const pageCatalog = (result?: PrincipalSkillResult) =>
              JSON.stringify(
                result?.kind === 'catalog'
                  ? result.entries.filter(({ userInvocable }) => userInvocable)
                  : [],
              );
            const trackSkill = (task: Promise<void>) => {
              operations.add(task);
              void task.then(
                () => operations.delete(task),
                (error) => {
                  operations.delete(task);
                  if (!business.aborted) revoked.abort(error);
                },
              );
            };
            const skillChanged = () => {
              if (business.aborted) return;
              const generation = ++skillGeneration;
              try {
                handle.send({ type: 'skills-changed' });
              } catch (error) {
                revoked.abort(error);
                return;
              }
              if (!skillSource || catalog === undefined || !skillListeners.size)
                return;
              trackSkill(
                (async () => {
                  let next;
                  try {
                    next = feedLost
                      ? undefined
                      : await skillSource.read({ kind: 'list' }, business);
                  } catch {
                    // A failed recheck cannot leave a previously granted catalog visible.
                  }
                  if (business.aborted || generation !== skillGeneration)
                    return;
                  const digest = pageCatalog(next);
                  if (catalog === digest) return;
                  catalog = digest;
                  for (const listener of skillListeners) listener();
                })(),
              );
            };
            const watchSkills = (source: NonNullable<typeof skillSource>) =>
              (skillWatch ??= source
                .watch(business, skillChanged, () => {
                  feedLost = true;
                  skillChanged();
                })
                .then((observation) => {
                  if (business.aborted) observation.close();
                  else detachSkills = observation.close;
                  return observation;
                }));
            relay = new Relay(
              handle,
              issue.scopeId,
              input.cleanupTimeoutMs,
              openingResult,
              (frame) => {
                if (frame.type === 'skill-cancel') {
                  skillReads.get(frame.id)?.abort();
                  return false;
                }
                if (frame.type === 'skill-read') {
                  if (!published || skillReads.has(frame.id)) throw unknown();
                  if (business.aborted) return false;
                  const stop = new AbortController();
                  const readLink = createLinkedAbortSignal([
                    business,
                    stop.signal,
                  ]);
                  const active = readLink.signal;
                  const { id, read } = frame;
                  skillReads.set(id, stop);
                  const task = Promise.resolve()
                    .then(async () => {
                      let result: PrincipalSkillResult = {
                        kind: 'unavailable',
                      };
                      try {
                        if (skillSource) {
                          const watch = await watchSkills(skillSource);
                          if (read.kind === 'list' && read.page)
                            catalog ??= '[]';
                          const attempts =
                            read.kind === 'list' && read.page ? 2 : 1;
                          for (let attempt = 0; attempt < attempts; attempt++) {
                            if (feedLost)
                              throw new SkillAuthorityError('feed_lost');
                            const generation = skillGeneration;
                            const readResult = await skillSource.read(
                              read,
                              active,
                            );
                            // This listener cut joins commits during the SQL
                            // reads, before a catalog or body can escape.
                            try {
                              await watch.throughCommit(active);
                            } catch {
                              active.throwIfAborted();
                              throw new SkillAuthorityError('feed_lost');
                            }
                            if (feedLost)
                              throw new SkillAuthorityError('feed_lost');
                            if (generation !== skillGeneration) {
                              if (attempt + 1 < attempts) continue;
                              throw new SkillAuthorityError('catalog_changed');
                            }
                            result = readResult;
                            break;
                          }
                        }
                      } catch (error) {
                        if (!active.aborted)
                          console.warn('[d-entry skill read] unavailable', {
                            reason: feedLost
                              ? 'feed_lost'
                              : skillReadFailure(error),
                            kind: read.kind,
                          });
                      }
                      if (!active.aborted) {
                        if (
                          read.kind === 'list' &&
                          read.page &&
                          result.kind === 'catalog'
                        )
                          catalog = pageCatalog(result);
                        let part = boundedSkillResult(read, result);
                        handle.send({ type: 'skill-result', id, result: part });
                        // A body without an offset is a single authorized
                        // read. Queue all bounded frames at the same commit
                        // cut, before returning control to the event loop.
                        if (read.kind === 'body' && read.offset === undefined) {
                          while (
                            part.kind === 'body' &&
                            part.next !== undefined
                          ) {
                            part = boundedSkillResult(
                              { ...read, offset: part.next },
                              result,
                            );
                            handle.send({
                              type: 'skill-result',
                              id,
                              result: part,
                            });
                          }
                        }
                      }
                    })
                    .finally(() => {
                      readLink.dispose();
                      skillReads.delete(id);
                    });
                  trackSkill(task);
                  return false;
                }
                if (frame.type === 'follow-delivery-confirmed' && published) {
                  follows.get(frame.followId)?.check?.resolve(frame);
                  return false;
                }
                if (frame.type === 'follow-revoked' && published) {
                  follows.get(frame.followId)?.stop.abort(
                    new RemoteError(
                      'remote-access/denied',
                      'Native session follow unavailable',
                      {
                        action: 'session/follow',
                        reason: 'session-changed',
                      },
                    ),
                  );
                  return false;
                }
                if (frame.type === 'revoked' && published) {
                  revoked.abort(Error('PRINCIPAL_SCOPE_REVOKED'));
                  return false;
                }
                if (
                  frame.type !== 'opened' ||
                  frame.baseline.owner ||
                  frame.principal.scopeId !== issue.scopeId ||
                  frame.principal.managedTurn !==
                    ('managedTurn' in issue ? issue.managedTurn : undefined) ||
                  !sameDEntryIdentity(
                    frame.principal.identity,
                    issue.identity,
                  ) ||
                  published
                )
                  throw Error('PRINCIPAL_OPEN_INVALID');
                published = true;
                opened.resolve(frame);
                return false;
              },
              (reason) => {
                if (published) revoked.abort(reason);
                else opened.reject(reason);
              },
              // The terminal login owner is already fenced on revocation.
              // A healthy guest may take longer than a page close to prove
              // process exit. Bound the join once the shared Host retires.
              issue.access === 'page' && issue.terminalOwner
                ? shutdown.signal
                : undefined,
            );
            void relay.done.then(wire.dispose, wire.dispose);
            if (business.aborted || joined) void relay.close().catch(() => {});
            const first = await timing.run(
              'openScope-first-frame',
              async () => {
                const first = await opened.promise;
                business.throwIfAborted();
                return first;
              },
            );
            timing.ready();
            function ownInvocation<T>(task: Promise<T>) {
              operations.add(task);
              void task.then(
                () => operations.delete(task),
                () => operations.delete(task),
              );
              return task;
            }
            function invoke(
              call: DEntryScopedUnaryCall | DEntryPageNativeCall,
              active: AbortSignal,
            ) {
              business.throwIfAborted();
              active.throwIfAborted();
              if (call.scopeId !== issue.scopeId)
                throw Error('PRINCIPAL_SCOPE_MISMATCH');
              if (
                !('kind' in call) &&
                call.endpoint === 'session/projections' &&
                issue.access === 'execute' &&
                issue.root.nativeSessionId === call.args.request.sessionId &&
                modelRevisions?.has(issue.root.nativeSessionId)
              ) {
                const revisions = modelRevisions;
                const id = issue.root.nativeSessionId;
                // The feed is a hint. The scoped native read supplies the
                // actual current, complete revision for this exact root.
                return ownInvocation(
                  (async () => {
                    using reading = createLinkedAbortSignal([active, business]);
                    const result = await scopedCall.invoke(
                      root.remote,
                      { call },
                      reading.signal,
                    );
                    reading.signal.throwIfAborted();
                    if (!result.ok) throw result.error;
                    const projection = scopedResult.parse(result.value);
                    if (
                      'kind' in projection ||
                      projection.endpoint !== call.endpoint
                    )
                      throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
                    const revision = revisions.get(id);
                    return modelRevisions === revisions &&
                      revision !== undefined &&
                      projection.value?.kind === 'sequenced' &&
                      projection.value.asOfSeq >= revision &&
                      completeModelSelection(
                        projection.value.values.modelSelection,
                      )
                      ? projection
                      : {
                          endpoint: 'session/projections' as const,
                          value: null,
                        };
                  })(),
                );
              }
              const terminalIdentity =
                'kind' in call ? nativeTerminalIdentity(call) : undefined;
              const terminalKey = terminalIdentity?.key;
              const previous = terminalKey
                ? terminalOperations.get(terminalKey)
                : undefined;
              const invocation = createLinkedAbortSignal([active, business], {
                ownSignal: true,
              });
              const invocationSignal = invocation.signal;
              const task = Promise.resolve()
                .then(async () => {
                  if (previous)
                    await waitForTerminalOperation(previous, invocationSignal);
                  invocationSignal.throwIfAborted();
                  const protectedCall =
                    'kind' in call ? pageModelInput(call) : call;
                  const observation =
                    protectedCall &&
                    (await beforeInvoke?.(protectedCall, invocationSignal));
                  try {
                    business.throwIfAborted();
                    active.throwIfAborted();
                  } catch (error) {
                    await observation?.undispatched();
                    throw error;
                  }
                  const terminalCreate =
                    'kind' in call &&
                    issue.access === 'page' &&
                    issue.terminalOwner &&
                    call.endpoint === 'terminal/create'
                      ? reserveTerminal(terminalIdentity)
                      : undefined;
                  const closeKey =
                    'kind' in call && call.endpoint === 'terminal/close'
                      ? terminalKey
                      : undefined;
                  const terminalClosures = closeKey
                    ? [...activities].map((entry) =>
                        entry.prepareTerminalClose(closeKey),
                      )
                    : [];
                  let known = false;
                  let terminalSettlement: TerminalCreateSettlement =
                    'unconfirmed';
                  try {
                    const result = await scopedCall.invoke(
                      root.remote,
                      { call },
                      invocationSignal,
                    );
                    if (!result.ok) {
                      const code = String(result.error?.code);
                      if (terminalCreateUnallocated(result.error))
                        terminalSettlement = 'unallocated';
                      // rc.2 can reject a tombstoned identity after native
                      // allocation. Its settled reply permits an inventory
                      // check, while a lost reply still requires scope join.
                      if (code === 'terminal/unavailable')
                        terminalSettlement = 'possibly-allocated';
                      // These rc.2 prompt-specific failures precede inbox
                      // admission. Generic gateway failures prove no outcome.
                      if (
                        protectedCall &&
                        isCertainNativePromptRejection(protectedCall, code)
                      ) {
                        known = true;
                        await observation?.undispatched();
                      }
                      throw result.error;
                    }
                    const value = scopedResult.parse(result.value);
                    if (value.endpoint !== call.endpoint)
                      throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
                    terminalSettlement = 'possibly-allocated';
                    for (const confirm of terminalClosures) confirm?.();
                    if (protectedCall?.endpoint === 'subagents/prompt') {
                      if (!('kind' in value) || !observation?.assertInserted)
                        throw Error('PRINCIPAL_REMOTE_RESULT_INVALID');
                      const receipt = Subagents.methods[
                        'subagents/prompt'
                      ].result
                        .create()
                        .parse(value.value);
                      await observation.assertInserted(
                        receipt.messageId,
                        invocationSignal,
                      );
                    }
                    known = true;
                    observation?.accepted();
                    business.throwIfAborted();
                    active.throwIfAborted();
                    return value;
                  } finally {
                    terminalCreate?.(terminalSettlement);
                    if (!known) observation?.unknown();
                  }
                })
                .finally(invocation.dispose);
              if (terminalKey) {
                // A close receipt can only clear its own allocation. Order
                // creates and closes for that key across all login scopes.
                const complete = task.then(
                  () => {},
                  () => {},
                );
                const tail = previous
                  ? previous.then(() => complete)
                  : complete;
                terminalOperations.set(terminalKey, tail);
                void tail.then(() => {
                  if (terminalOperations.get(terminalKey) === tail)
                    terminalOperations.delete(terminalKey);
                });
              }
              return ownInvocation(task);
            }
            function stream(
              call: DEntryScopedStreamCall | DEntryPageNativeCall,
              active: AbortSignal,
              observed?: Parameters<DEntryPrincipalControlScope['stream']>[2],
            ) {
              business.throwIfAborted();
              active.throwIfAborted();
              if (call.scopeId !== issue.scopeId)
                throw Error('PRINCIPAL_SCOPE_MISMATCH');
              const method =
                TYPERT_REMOTE.methods['allricePrincipal/streamScoped'];
              const result = method.result.create();
              const link = createLinkedAbortSignal([business, active]);
              const current = link.signal;
              let wire: ReturnType<
                typeof openCleanupWire<ReturnType<typeof method.invoke>>
              >;
              try {
                wire = openCleanupWire((signal) =>
                  method.invoke(root.remote, { call }, signal),
                );
              } catch (error) {
                link.dispose();
                throw error;
              }
              const { handle } = wire;
              const failed = new AbortController();
              const child = new Relay(
                handle,
                issue.scopeId,
                input.cleanupTimeoutMs,
                result,
                (frame) => {
                  if (frame.type === 'page-error') failed.abort(frame.error);
                  if (!current.aborted && frame.type === 'item')
                    observed?.item(frame);
                  return true;
                },
                () => observed?.terminal(),
              );
              children.add(child);
              const cancelled = () => {
                void child.close().catch(() => {});
              };
              current.addEventListener('abort', cancelled, { once: true });
              const release = () => {
                current.removeEventListener('abort', cancelled);
                link.dispose();
                wire.dispose();
              };
              void child.done.then(
                () => {
                  children.delete(child);
                  release();
                },
                (error: unknown) => {
                  failed.abort(error);
                  release();
                },
              );
              if (current.aborted) cancelled();
              let taken = false;
              let buffered = false;
              return {
                done: child.done,
                failed: failed.signal,
                isBuffered: () => buffered,
                close: () => child.close(),
                send(command: DEntryPageInput) {
                  current.throwIfAborted();
                  handle.send(command);
                },
                async *[Symbol.asyncIterator]() {
                  if (taken) throw Error('PRINCIPAL_STREAM_ALREADY_CONSUMED');
                  taken = true;
                  let failed = false;
                  try {
                    while (true) {
                      current.throwIfAborted();
                      buffered = child.hasBufferedItem;
                      const next = await child.next();
                      current.throwIfAborted();
                      if (next.done) return;
                      if (next.value.type !== 'closed') yield next.value;
                    }
                  } catch (error) {
                    failed = true;
                    throw error;
                  } finally {
                    try {
                      await (failed
                        ? child.close().catch(() => {})
                        : child.close());
                    } finally {
                      current.removeEventListener('abort', cancelled);
                    }
                  }
                },
              };
            }
            return {
              opened: first,
              revoked: business,
              async invoke(call, active) {
                const value = await invoke(call, active);
                if ('kind' in value) throw unknown();
                return value;
              },
              async invokePage(call, active) {
                const value = await invoke(call, active);
                if (!('kind' in value) || value.kind !== 'page')
                  throw unknown();
                return value;
              },
              stream(call, active, observed) {
                const child = stream(call, active, observed);
                return {
                  close: child.close,
                  async *[Symbol.asyncIterator]() {
                    for await (const frame of child) {
                      if (frame.type !== 'item') throw unknown();
                      yield frame;
                    }
                  },
                };
              },
              streamPage(call, active) {
                const followId = call.followId;
                const stop = followId ? new AbortController() : undefined;
                const watching =
                  stop &&
                  createLinkedAbortSignal([active, stop.signal, business]);
                const current = watching?.signal ?? active;
                const follow: FollowDelivery | undefined = stop && {
                  stop,
                };
                let child: ReturnType<typeof stream>;
                try {
                  child = stream(call, current);
                } catch (error) {
                  watching?.dispose();
                  throw error;
                }
                const deliveryLink =
                  follow && createLinkedAbortSignal([current, child.failed]);
                const delivery = deliveryLink?.signal ?? current;
                const finishCheck = () => {
                  follow?.check?.reject(delivery.reason ?? unknown());
                };
                const confirm = async () => {
                  delivery.throwIfAborted();
                  if (!follow || !followId || follow.check) throw unknown();
                  const check = deferred<FollowTiming>();
                  const sentAt = performance.now();
                  follow.check = check;
                  try {
                    handle.send({ type: 'confirm-follow-delivery', followId });
                    const { validForMs, processedForMs = 0 } =
                      await check.promise;
                    // Deduct both transit legs. The Guest's measured work
                    // predates the reported remaining window.
                    const elapsed = performance.now() - sentAt;
                    const processed = Math.max(
                      0,
                      Math.min(processedForMs, elapsed),
                    );
                    return validForMs === undefined
                      ? undefined
                      : sentAt + processed + validForMs;
                  } finally {
                    follow.check = undefined;
                  }
                };
                if (followId && follow) {
                  follows.set(followId, follow);
                  delivery.addEventListener('abort', finishCheck, {
                    once: true,
                  });
                }
                let iterating = false;
                function release() {
                  if (followId && follows.get(followId) === follow)
                    follows.delete(followId);
                  delivery.removeEventListener('abort', finishCheck);
                  finishCheck();
                  deliveryLink?.dispose();
                  watching?.dispose();
                }
                const releaseUnused = () => {
                  if (!iterating) release();
                };
                void child.done.then(releaseUnused, releaseUnused);
                return {
                  revoked: follow?.stop.signal,
                  failed: child.failed,
                  confirmDelivery:
                    follow && followId
                      ? (waitedForAuthority) =>
                          waitedForAuthority || child.isBuffered()
                            ? confirm()
                            : undefined
                      : undefined,
                  send: child.send,
                  async *[Symbol.asyncIterator]() {
                    iterating = true;
                    try {
                      let failure: DEntryPageNativeError['error'] | undefined;
                      for await (const frame of child) {
                        if (failure || frame.type === 'item') throw unknown();
                        if (frame.type === 'page-end') {
                          if (!follow) throw unknown();
                          break;
                        }
                        if (frame.type === 'page-error') {
                          // Iterator close still joins the real child. Keep the
                          // native failure primary if that join also fails.
                          if (follow) throw frame.error;
                          failure = frame.error;
                        } else yield frame;
                      }
                      if (failure) throw failure;
                    } finally {
                      release();
                    }
                  },
                };
              },
              subscribeSkillChanges(listener: () => void) {
                skillListeners.add(listener);
                return () => skillListeners.delete(listener);
              },
              close: activity.close,
            } satisfies DEntryPrincipalControlScope;
          });
          void running.catch(() => {});
          void running.then(
            () => {},
            () => {
              detachRun();
            },
          );
          return running;
        },
        close(): Promise<void> {
          if (joined) return joined;
          joined = Promise.resolve().then(async () => {
            // A run queued but not dispatched sees revoked before opening.
            if (!started) {
              await Promise.allSettled([running]);
              activities.delete(activity);
              return;
            }
            if (!relay) throw unknown();
            detachSkills?.();
            skillListeners.clear();
            const results = await Promise.allSettled(
              [...children]
                .map((child) => child.close())
                .concat([relay.close()]),
            );
            while (operations.size) await Promise.allSettled([...operations]);
            await Promise.allSettled([running]);
            detachRun();
            const failures = results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            );
            if (failures.length)
              throw unknown(
                new AggregateError(failures, 'PRINCIPAL_CHILD_JOIN_FAILED'),
              );
            activities.delete(activity);
          });
          revoked.abort();
          return joined;
        },
        async local() {
          revoked.abort();
          const results = await Promise.allSettled([
            ...[...children].map((child) => child.local()),
            relay?.local(),
          ]);
          while (operations.size) await Promise.allSettled([...operations]);
          await Promise.allSettled([running, joined]);
          detachRun();
          if (results.some((result) => result.status === 'rejected'))
            throw unknown();
        },
      };
      activities.add(activity);
      return activity;
    },
    fence(reason?: unknown) {
      stopped = true;
      shutdown.abort(reason);
      modelRevisions = undefined;
      for (const activity of activities) activity.fence(reason);
    },
    close() {
      if (closing) return closing;
      closing = Promise.resolve().then(async () => {
        const results = await Promise.allSettled(
          [...activities].map((activity) => activity.close()),
        );
        await modelObservation;
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length)
          throw unknown(
            new AggregateError(failures, 'PRINCIPAL_ACTIVITY_JOIN_FAILED'),
          );
      });
      control.fence();
      return closing;
    },
    async drainLocal() {
      control.fence();
      const results = await Promise.allSettled(
        [...activities].map((activity) => activity.local()),
      );
      if (results.some((result) => result.status === 'rejected'))
        throw unknown();
    },
    holdsTerminal(sessions?: ReadonlySet<string>) {
      return [...activities].some((activity) =>
        activity.holdsTerminal(sessions),
      );
    },
    async reconcileTerminals(
      read: (
        agentId: string,
        signal: AbortSignal,
      ) => Promise<ReadonlySet<string>>,
      signal: AbortSignal,
      sessions?: ReadonlySet<string>,
    ) {
      const checks = [...activities].flatMap((activity) =>
        activity.terminalChecks(),
      );
      const byAgent = new Map<string, typeof checks>();
      for (const check of checks) {
        const { agentId } = check.identity;
        if (sessions && !sessions.has(agentId)) continue;
        const entries = byAgent.get(agentId) ?? [];
        entries.push(check);
        byAgent.set(agentId, entries);
      }
      for (const [agentId, entries] of byAgent) {
        const live = await read(agentId, signal);
        signal.throwIfAborted();
        for (const { identity, confirmAbsent } of entries) {
          if (!live.has(identity.id)) confirmAbsent();
        }
      }
    },
    async retireAfterJobExit() {
      await control.drainLocal();
      if (control.holdsTerminal()) throw unknown();
      activities.clear();
    },
    async retireAfterNativeStop() {
      await control.drainLocal();
      activities.clear();
    },
  };
  return control;
}
