import type { Context } from '@deepseek-ai/cordis';
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client';
import type {
  PropsRenderFactories,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { NativeTaskQueueStatus } from '../../../apps/web/app/chatflow/4.0/native-task-queue-status';
import { useNativeTaskQueue } from '../../../apps/web/lib/d-entry/use-native-task-queue';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';
import type { AccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import {
  accountFirstPromptCheckingNoticeDelayMs,
  accountFirstPromptDisplayPhase,
  accountPromptRetirementNotice,
  type AccountFirstPromptTracker,
} from '../../../apps/web/lib/d-entry/account-first-prompt';
import { Button, StatusNotice } from '@allrice/ui/workbench';
import css from './employee-session-display.module.css';
import { FirstPromptDisplay } from './employee-session-display';
import { bindEmployeeTurnContinuation } from './employee-turn-continuation';

const dock = 'conversation.input.dock';
const noSubscribe = () => () => {};
const CANCELLED_TASK_PROMPT_CODE = 'gateway/cancelled';
const CANCELLED_TASK_PROMPT_MESSAGE = 'ENTRY_TASK_CANCELLED';
const QUEUE_TEXT_FACTS = {
  collapseWhitespace: true,
  trimWhitespace: true,
} as const;

class CancelledQueuedPromptError extends Error {
  constructor() {
    super(CANCELLED_TASK_PROMPT_MESSAGE);
    this.name = 'CancelledQueuedPromptError';
  }
}

function isCancelledQueuedPromptFailure(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const candidate = result as {
    ok?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  return (
    candidate.ok === false &&
    candidate.error?.code === CANCELLED_TASK_PROMPT_CODE &&
    candidate.error?.message === CANCELLED_TASK_PROMPT_MESSAGE
  );
}

type SubmissionHandleLike = {
  readonly requestId: string;
  abandon(): void;
};

type PromptSessionLike = {
  readonly sessionId?: string;
  beginSubmission(input: unknown): SubmissionHandleLike;
  prompt(...args: unknown[]): Promise<unknown>;
  getSnapshot?: () => {
    readonly blank?: boolean;
    readonly running?: boolean;
    readonly pendingSubmissions?: readonly {
      readonly requestId: string;
      readonly placement: 'queued' | 'transcript' | 'steering';
    }[];
  };
};

type ConversationSendServiceLike = {
  sendSession?(
    session: PromptSessionLike,
    text: string,
    attachmentIds: readonly string[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    accept?: () => void,
  ): Promise<{ kind: 'success' | 'error'; text?: string }>;
  resolveDraftAttachments?(ids: readonly string[]): readonly unknown[];
  releaseDraftAttachments?(attachments: readonly unknown[]): void;
};

type SubmissionObserver = {
  begin(id: string): void;
  prompt?(settled: Promise<unknown>): void;
};

export type SessionTaskQueueRefreshHandle = Readonly<{
  refreshNow(): void;
  scheduleEnqueueBurst(requestId: string): void;
  cancelEnqueueBurst(requestId: string): void;
}>;

function readNativeFirstPrompt(
  eventSource: SessionBinding['eventSource'] | undefined,
  requestId: string | undefined,
) {
  if (!requestId || !eventSource) return;
  let received = false;
  let turn: number | undefined;
  for (const { event } of eventSource.getSnapshot().entries) {
    if (received) {
      if (event.type === 'turn/start') return 'received';
      if (event.type === 'turn/end') {
        if (turn !== undefined && event.data.turn !== turn) return 'received';
        const { reason } = event.data;
        if (reason.kind === 'error') return 'failed';
        if (
          turn === 1 &&
          reason.kind === 'aborted' &&
          reason.reason?.kind === 'user'
        )
          return 'stopped';
        return 'received';
      }
    } else if (event.type === 'turn/start' || event.type === 'step/start') {
      turn = event.data.turn;
    } else if (event.type === 'turn/end') {
      turn = undefined;
    } else if (
      event.type === 'user/message' &&
      event.data.source.kind === 'user' &&
      'rpcId' in event.data.source &&
      event.data.source.rpcId === requestId
    ) {
      received = true;
    }
  }
  if (received) return turn === 1 ? 'first-turn-open' : 'received';
}

/**
 * Silently converge user-cancelled queued prompts (`gateway/cancelled` /
 * `ENTRY_TASK_CANCELLED`) so DSH retires the optimistic submission echo and
 * releases draft attachments without setting `session.promptError` (which
 * pops an error Toast) or restoring the cancelled message into the composer.
 * Real failures (`uncertain` / `failed` -> `gateway/unavailable`, caller
 * aborts, and other RPC errors) pass through untouched.
 *
 * When a session refresher registry is supplied, dispatching a prompt also
 * triggers a short bounded burst refresh so the 0ms optimistic echo promotes
 * to the durable PG queue row immediately, and settling always triggers a
 * coalesced refresh.
 */
export function bindCancelledQueuedPromptConvergence(
  ctx: Context,
  refreshers?: Map<string, SessionTaskQueueRefreshHandle>,
  first?: {
    tracker: AccountFirstPromptTracker;
    selection: EmployeeAccountSelection;
    queueReady?: WeakSet<AccountWorkbenchRoot>;
    hasStoppedFirstTurn?(sessionId: string, requestId: string): boolean;
  },
  submissionObservers?: WeakMap<AbortSignal, SubmissionObserver>,
) {
  ctx.inject(['conversation', 'remote.session'], (scope) => {
    const conversation = scope.get('conversation') as
      (ConversationSendServiceLike & Record<string, unknown>) | undefined;
    const remoteSession = scope.get('remote.session') as object | undefined;
    if (
      !conversation ||
      !remoteSession ||
      typeof conversation.sendSession !== 'function'
    )
      return;

    const originalPromptDescriptor = Object.getOwnPropertyDescriptor(
      remoteSession,
      'prompt',
    );
    if (
      !originalPromptDescriptor?.get ||
      !originalPromptDescriptor.configurable
    )
      return;

    const originalSendDescriptor = Object.getOwnPropertyDescriptor(
      conversation,
      'sendSession',
    );
    if (originalSendDescriptor && !originalSendDescriptor.configurable) return;
    const prototype = Object.getPrototypeOf(conversation) as object | null;
    const prototypeSendDescriptor = prototype
      ? Object.getOwnPropertyDescriptor(prototype, 'sendSession')
      : undefined;
    const originalSendSession = (originalSendDescriptor?.value ??
      prototypeSendDescriptor?.value ??
      conversation.sendSession) as NonNullable<
      ConversationSendServiceLike['sendSession']
    >;
    const activeSendRequests = new Set<string>();

    const wrappedPromptGetter = function (this: unknown) {
      const invoke = originalPromptDescriptor.get!.call(this) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      return async (...args: unknown[]) => {
        const result = await invoke(...args);
        const first = args[0];
        const requestId =
          first && typeof first === 'object'
            ? (first as { requestId?: unknown }).requestId
            : undefined;
        if (
          typeof requestId === 'string' &&
          activeSendRequests.has(requestId) &&
          isCancelledQueuedPromptFailure(result)
        ) {
          throw new CancelledQueuedPromptError();
        }
        return result;
      };
    };

    const wrappedSendSession: NonNullable<
      ConversationSendServiceLike['sendSession']
    > = async function (
      this: ConversationSendServiceLike,
      session,
      text,
      attachmentIds,
      mode,
      signal,
      accept,
    ) {
      const sessionId =
        typeof session.sessionId === 'string' ? session.sessionId : undefined;
      const view = first?.selection.getSnapshot();
      const root =
        view && view.root.target.nativeSessionId === sessionId
          ? view.root
          : undefined;
      let previous = root && first?.tracker.read(root);
      if (
        first &&
        view &&
        root &&
        sessionId &&
        previous?.phase === 'checking' &&
        first.hasStoppedFirstTurn?.(sessionId, previous.requestId)
      ) {
        // Stop hides the notice. An explicit new send can ask for the
        // original receipt before the usual admission check runs.
        const checking = signal
          ? AbortSignal.any([signal, view.signal])
          : view.signal;
        await first.tracker.reconcile(root, checking);
        if (checking.aborted || first.selection.getSnapshot() !== view)
          return { kind: 'error', text: '当前会话的发送权限已变化。' };
        previous = first.tracker.read(root);
      }
      if (previous?.phase === 'sending' || previous?.phase === 'checking')
        return { kind: 'error', text: '正在核对首条消息，请稍候。' };
      const track =
        root &&
        session.getSnapshot?.().blank &&
        (!previous || previous.phase === 'rejected')
          ? first?.tracker
          : undefined;
      if (root && first?.tracker.readAuthority(root).aborted)
        return { kind: 'error', text: '当前会话的发送权限已变化。' };
      if (track && root && first?.queueReady && !first.queueReady.has(root))
        return { kind: 'error', text: '正在核对首条消息，请稍候。' };
      let submissionHandle: SubmissionHandleLike | undefined;
      let promptStarted = false;
      const observer = signal && submissionObservers?.get(signal);
      let burstRequestId: string | undefined;
      let shouldBurst = true;
      const trackedSession = new Proxy(session, {
        get(target, prop) {
          if (prop === 'beginSubmission') {
            return (input: unknown) => {
              const handle = target.beginSubmission(input);
              submissionHandle = handle;
              if (track && root && !track.begin(root, handle.requestId, text)) {
                handle.abandon();
                throw Error('正在核对首条消息，请稍候。');
              }
              observer?.begin(handle.requestId);
              activeSendRequests.add(handle.requestId);
              const snapshot =
                typeof target.getSnapshot === 'function'
                  ? target.getSnapshot()
                  : undefined;
              const pendingEntry = snapshot?.pendingSubmissions?.find(
                (entry) => entry.requestId === handle.requestId,
              );
              shouldBurst = snapshot
                ? pendingEntry
                  ? pendingEntry.placement === 'queued'
                  : snapshot.running === true
                : true;
              return {
                requestId: handle.requestId,
                abandon() {
                  if (!promptStarted)
                    activeSendRequests.delete(handle.requestId);
                  if (sessionId) {
                    refreshers
                      ?.get(sessionId)
                      ?.cancelEnqueueBurst(handle.requestId);
                  }
                  handle.abandon();
                },
              };
            };
          }
          if (prop === 'prompt') {
            return async (...promptArgs: unknown[]) => {
              const requestId =
                typeof promptArgs[3] === 'string'
                  ? promptArgs[3]
                  : submissionHandle?.requestId;
              if (sessionId && requestId && shouldBurst) {
                burstRequestId = requestId;
                refreshers?.get(sessionId)?.scheduleEnqueueBurst(requestId);
              }
              promptStarted = true;
              try {
                const dispatched = target.prompt(...promptArgs);
                observer?.prompt?.(dispatched);
                return await dispatched;
              } catch (error) {
                if (error instanceof CancelledQueuedPromptError) {
                  submissionHandle?.abandon();
                }
                throw error;
              } finally {
                if (requestId !== undefined)
                  activeSendRequests.delete(requestId);
              }
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      try {
        const result = await originalSendSession.call(
          this,
          trackedSession,
          text,
          attachmentIds,
          mode,
          signal,
          accept,
        );
        if (
          track &&
          root &&
          submissionHandle &&
          track.finish(root, submissionHandle.requestId)
        )
          return { kind: 'success' };
        return result;
      } catch (error) {
        if (error instanceof CancelledQueuedPromptError) {
          if (
            attachmentIds.length > 0 &&
            typeof this.resolveDraftAttachments === 'function' &&
            typeof this.releaseDraftAttachments === 'function'
          ) {
            this.releaseDraftAttachments(
              this.resolveDraftAttachments(attachmentIds),
            );
          }
          return { kind: 'success' };
        }
        if (
          track &&
          root &&
          submissionHandle &&
          track.finish(root, submissionHandle.requestId)
        )
          return { kind: 'success' };
        throw error;
      } finally {
        if (submissionHandle && !promptStarted)
          activeSendRequests.delete(submissionHandle.requestId);
        if (sessionId) {
          const handle = refreshers?.get(sessionId);
          if (handle) {
            if (burstRequestId) handle.cancelEnqueueBurst(burstRequestId);
            handle.refreshNow();
          }
        }
      }
    };

    Object.defineProperty(remoteSession, 'prompt', {
      ...originalPromptDescriptor,
      get: wrappedPromptGetter,
    });
    Object.defineProperty(conversation, 'sendSession', {
      value: wrappedSendSession,
      configurable: true,
      writable: true,
    });

    scope.effect(() => () => {
      activeSendRequests.clear();
      const currentPrompt = Object.getOwnPropertyDescriptor(
        remoteSession,
        'prompt',
      );
      if (currentPrompt?.get === wrappedPromptGetter) {
        Object.defineProperty(
          remoteSession,
          'prompt',
          originalPromptDescriptor,
        );
      }
      const currentSend = Object.getOwnPropertyDescriptor(
        conversation,
        'sendSession',
      );
      if (currentSend?.value === wrappedSendSession) {
        if (originalSendDescriptor) {
          Object.defineProperty(
            conversation,
            'sendSession',
            originalSendDescriptor,
          );
        } else {
          Reflect.deleteProperty(conversation, 'sendSession');
        }
      }
    });
  });
}

type QueueDockInjected = Readonly<{
  notify?: (level: 'info' | 'error', text: string) => void;
}>;

export function bindEmployeeAccountTaskQueue(
  ctx: Context,
  loginSessionId: string,
  selection: EmployeeAccountSelection,
  readAccountId?: () => string | undefined,
  firstPrompt?: AccountFirstPromptTracker,
  ownsDraft?: (root: AccountWorkbenchRoot) => boolean,
) {
  const refreshers = new Map<string, SessionTaskQueueRefreshHandle>();
  const queueReady = new WeakSet<AccountWorkbenchRoot>();
  const queueReadyListeners = new Set<() => void>();
  const submissionObservers = new WeakMap<AbortSignal, SubmissionObserver>();
  const stopListeners = new Set<() => void>();
  let stoppingFirstTurn: EmployeeAccountActiveRoot | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  function publishStop(view?: EmployeeAccountActiveRoot) {
    stoppingFirstTurn = view;
    stopListeners.forEach((listener) => listener());
  }
  function subscribeStop(listener: () => void) {
    stopListeners.add(listener);
    return () => stopListeners.delete(listener);
  }
  ctx.effect(() => () => clearTimeout(stopTimer), 'first prompt Stop display');
  bindCancelledQueuedPromptConvergence(
    ctx,
    refreshers,
    firstPrompt && {
      tracker: firstPrompt,
      selection,
      queueReady,
      hasStoppedFirstTurn(sessionId, requestId) {
        const binding = ctx.sessions.binding(
          sessionId as Parameters<typeof ctx.sessions.binding>[0],
        );
        return (
          binding?.sessionId === sessionId &&
          readNativeFirstPrompt(binding.eventSource, requestId) === 'stopped'
        );
      },
    },
    submissionObservers,
  );
  const publishIdleQueue = bindEmployeeTurnContinuation(ctx, selection, (id) =>
    refreshers.get(id)?.refreshNow(),
  );

  function Queue({
    sessionId,
    useSession,
    renderFactorySlot,
    notify,
  }: PropsRuntime<typeof dock> & PropsRenderFactories & QueueDockInjected) {
    const view = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const active =
      view &&
      !view.signal.aborted &&
      view.root.target.nativeSessionId === sessionId
        ? view
        : null;
    const root = active?.root;
    const target = root?.target;
    const onAccessLost = useCallback(() => {
      if (root && firstPrompt) firstPrompt.withdraw(root);
    }, [root, firstPrompt]);
    const accountId = readAccountId?.();
    const pendingSubmissions = useSession((s) => s.pendingSubmissions);
    const running = useSession((s) => s.running);
    const queueMutable = useSession(
      (s) => s.subagent === null || s.subagent.address.mode === 'continuable',
    );
    const queue = useNativeTaskQueue(
      target
        ? {
            loginSessionId,
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            viewerId: target.personId,
          }
        : null,
      target?.threadId,
      active?.signal,
      {
        accountId,
        accessSignal:
          active && firstPrompt
            ? firstPrompt.readAuthority(active.root)
            : undefined,
        onAccessLost,
        onNotify: notify,
      },
    );

    const { refreshNow, scheduleEnqueueBurst, cancelEnqueueBurst } = queue;
    const localPrompt = useSyncExternalStore(
      firstPrompt?.subscribe ?? noSubscribe,
      () => active && firstPrompt?.read(active.root),
    );
    const durablePrompt =
      queue.error?.kind === 'permission' ||
      (active && firstPrompt?.readAuthority(active.root).aborted)
        ? undefined
        : queue.view?.firstPrompt;
    useLayoutEffect(() => {
      if (
        !active ||
        !queue.view ||
        firstPrompt?.readAuthority(active.root).aborted
      )
        return;
      if (durablePrompt) firstPrompt?.restore(active.root, durablePrompt);
      if (!queueReady.has(active.root)) {
        queueReady.add(active.root);
        queueReadyListeners.forEach((listener) => listener());
      }
    }, [active, firstPrompt, durablePrompt, queue.view]);
    const requestId = localPrompt?.requestId ?? durablePrompt?.requestId;
    const receipt =
      durablePrompt?.requestId === requestId ? durablePrompt : undefined;
    const binding = active && ctx.sessions.binding(sessionId);
    const eventSource =
      binding && binding.sessionId === sessionId
        ? binding.eventSource
        : undefined;
    const nativePrompt = useSyncExternalStore(
      eventSource ? (listener) => eventSource.subscribe(listener) : noSubscribe,
      () => readNativeFirstPrompt(eventSource, requestId),
    );
    const received = nativePrompt !== undefined;
    const stopped = nativePrompt === 'stopped';
    const stopRequested = useSyncExternalStore(
      subscribeStop,
      () => active !== null && stoppingFirstTurn === active,
    );
    // A Stop's queue receipt can overtake its journal event. Only an observed
    // first-turn cancel request gets a brief wait for that terminal event.
    const awaitingNativeEnd =
      stopRequested && nativePrompt === 'first-turn-open';
    const phase = accountFirstPromptDisplayPhase(
      localPrompt ?? undefined,
      receipt,
    );
    const promptScope = active?.signal;
    const checkingNoticeAt = localPrompt?.checkingNoticeAt;
    const [visibleCheck, setVisibleCheck] = useState<{
      requestId: string;
      scope: AbortSignal;
      noticeAt: number | undefined;
    }>();
    useEffect(() => {
      if (stopped || phase !== 'checking' || !requestId || !promptScope) return;
      const remaining =
        checkingNoticeAt === undefined
          ? accountFirstPromptCheckingNoticeDelayMs
          : Math.max(0, Math.ceil(checkingNoticeAt - performance.now()));
      const timer = setTimeout(() => {
        if (!promptScope.aborted)
          setVisibleCheck({
            requestId,
            scope: promptScope,
            noticeAt: checkingNoticeAt,
          });
      }, remaining);
      return () => clearTimeout(timer);
    }, [stopped, phase, requestId, promptScope, checkingNoticeAt]);
    useEffect(() => {
      if (!active || !firstPrompt || !localPrompt || !received) return;
      if (localPrompt.phase !== 'failed')
        firstPrompt.observed(active.root, localPrompt.requestId);
    }, [firstPrompt, active, localPrompt, received]);
    useEffect(() => {
      if (!active || !firstPrompt || localPrompt?.phase !== 'checking') return;
      const stop = new AbortController();
      const signal = AbortSignal.any([active.signal, stop.signal]);
      let attempts = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      async function checkReceipt() {
        await firstPrompt!.reconcile(active!.root, signal);
        if (!signal.aborted && ++attempts < 4)
          timer = setTimeout(() => void checkReceipt(), attempts * 1000);
      }
      void checkReceipt();
      return () => {
        stop.abort();
        clearTimeout(timer);
      };
    }, [active, firstPrompt, localPrompt]);
    const restored = useRef<string | undefined>(undefined);
    const promptText = localPrompt?.text ?? receipt?.text;
    useEffect(() => {
      if (
        !active ||
        ownsDraft?.(active.root) ||
        firstPrompt?.wasAccepted(active.root) ||
        phase !== 'rejected' ||
        !promptText ||
        restored.current === requestId
      )
        return;
      const binding = ctx.sessions.binding(sessionId);
      if (!binding) return;
      const input = ctx.conversation.input;
      let closed = false;
      const apply = () => {
        if (
          closed ||
          restored.current === requestId ||
          active.signal.aborted ||
          ownsDraft?.(active.root) ||
          firstPrompt?.wasAccepted(active.root) ||
          firstPrompt?.readAuthority(active.root).aborted ||
          ctx.sessions.binding(sessionId) !== binding
        )
          return;
        if (
          input.requestDraftInitialization(binding, {
            prompt: promptText,
          }) !== 'blocked'
        )
          restored.current = requestId;
      };
      const off = input.for(binding.ctx).state.subscribe(() => {
        if (restored.current !== requestId) queueMicrotask(apply);
      });
      apply();
      return () => {
        closed = true;
        off();
      };
    }, [
      active,
      ctx,
      firstPrompt,
      ownsDraft,
      phase,
      promptText,
      requestId,
      sessionId,
    ]);
    useLayoutEffect(() => {
      if (
        active &&
        !active.signal.aborted &&
        !running &&
        pendingSubmissions.length === 0 &&
        queue.idleReadStartedAt !== null &&
        !queue.cancelling &&
        !queue.editing &&
        !queue.skipping &&
        !queue.steering
      )
        return publishIdleQueue(active, queue.idleReadStartedAt);
    }, [
      active,
      running,
      pendingSubmissions.length,
      queue.idleReadStartedAt,
      queue.cancelling,
      queue.editing,
      queue.skipping,
      queue.steering,
    ]);

    useEffect(() => {
      if (!target) return;
      const handle: SessionTaskQueueRefreshHandle = {
        refreshNow: () => {
          void refreshNow();
        },
        scheduleEnqueueBurst,
        cancelEnqueueBurst,
      };
      refreshers.set(sessionId, handle);
      return () => {
        if (refreshers.get(sessionId) === handle) refreshers.delete(sessionId);
      };
    }, [
      target,
      sessionId,
      refreshNow,
      scheduleEnqueueBurst,
      cancelEnqueueBurst,
    ]);

    const prevRunning = useRef<boolean | null>(null);
    useEffect(() => {
      if (!target) {
        prevRunning.current = null;
        return;
      }
      if (prevRunning.current !== null && prevRunning.current !== running) {
        void refreshNow();
      }
      prevRunning.current = running;
    }, [target, running, refreshNow]);

    const renderUserText = useCallback(
      (text: string) =>
        renderFactorySlot('conversation.user.text', {
          text,
          facts: QUEUE_TEXT_FACTS,
          interactive: false,
          ellipsis: true,
        }),
      [renderFactorySlot],
    );

    const showChecking =
      !stopped &&
      phase === 'checking' &&
      visibleCheck &&
      requestId === visibleCheck.requestId &&
      promptScope === visibleCheck.scope &&
      checkingNoticeAt === visibleCheck.noticeAt &&
      !visibleCheck.scope.aborted;
    const showFailure =
      (phase === 'rejected' && !received) ||
      (!stopped &&
        !awaitingNativeEnd &&
        nativePrompt !== 'failed' &&
        (phase === 'failed' ||
          (phase === 'checking' && receipt?.state === 'failed')));
    const showOptimisticPrompt =
      (phase === 'checking' || phase === 'accepted' || phase === 'failed') &&
      !received &&
      !pendingSubmissions.some((row) => row.requestId === requestId);

    return target ? (
      <>
        {phase && (showOptimisticPrompt || showFailure || showChecking) && (
          <FirstPromptDisplay
            phase={phase === 'checking' && showFailure ? 'failed' : phase}
          >
            {showOptimisticPrompt && (
              <p data-role="user">{promptText || '含附件的消息'}</p>
            )}
            {showFailure && (
              <StatusNotice className={css.promptNotice} tone="danger">
                {phase === 'rejected'
                  ? '首条消息未接收。若原消息带有附件，请重新添加后发送。'
                  : '首条消息处理失败。'}
              </StatusNotice>
            )}
            {showChecking && (
              <StatusNotice className={css.promptNotice} tone="neutral">
                正在核对首条消息…
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (active && firstPrompt)
                      void firstPrompt.reconcile(active.root, active.signal);
                    void refreshNow();
                  }}
                >
                  核对状态
                </Button>
                {active && firstPrompt && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void firstPrompt
                        .reconcile(active.root, active.signal, true)
                        .catch(() => {
                          if (!active.signal.aborted)
                            notify?.('error', accountPromptRetirementNotice);
                        })
                    }
                  >
                    撤销尚未受理的提交
                  </Button>
                )}
              </StatusNotice>
            )}
          </FirstPromptDisplay>
        )}
        <NativeTaskQueueStatus
          queue={queue}
          threadId={target.threadId}
          pendingSubmissions={pendingSubmissions}
          running={running}
          queueMutable={queueMutable}
          canSteer={Boolean(accountId)}
          hasExternalNotify={Boolean(notify)}
          renderUserText={renderUserText}
        />
      </>
    ) : null;
  }

  // Match upstream DSH QueueDock slot order (20) so the frosted drawer nests
  // directly onto the top edge of InputBar below any higher-order dock panels.
  ctx.slots.inject(dock, () =>
    ctx.slots.register(
      {
        name: dock,
        id: 'allrice-account-task-queue',
        order: 20,
        inject: (sessionId) => {
          const sessions = (
            ctx as unknown as {
              sessions?: {
                scope(id: string):
                  | {
                      get(key: 'conversation'):
                        | {
                            input?: {
                              for(scope: unknown): {
                                notify(
                                  level: 'info' | 'error',
                                  text: string,
                                ): void;
                              };
                            };
                          }
                        | undefined;
                    }
                  | undefined;
              };
            }
          ).sessions;
          const actx = sessions?.scope(sessionId);
          const conversation = actx?.get('conversation');
          return {
            notify:
              actx && conversation?.input
                ? (level: 'info' | 'error', text: string) => {
                    try {
                      conversation.input?.for(actx).notify(level, text);
                    } catch {
                      // Session scope disposed between render and click.
                    }
                  }
                : undefined,
          };
        },
      },
      Queue,
    ),
  );
  return {
    observeFirstTurnStop(view: EmployeeAccountActiveRoot) {
      if (
        view.signal.aborted ||
        firstPrompt?.read(view.root)?.phase === 'failed'
      )
        return;
      clearTimeout(stopTimer);
      publishStop(view);
      stopTimer = setTimeout(
        () => publishStop(),
        accountFirstPromptCheckingNoticeDelayMs,
      );
    },
    observeSubmission(
      signal: AbortSignal,
      begin: SubmissionObserver['begin'],
      prompt: SubmissionObserver['prompt'],
    ) {
      submissionObservers.set(signal, { begin, prompt });
    },
    ready(root: AccountWorkbenchRoot) {
      return !firstPrompt || queueReady.has(root);
    },
    subscribe(listener: () => void) {
      queueReadyListeners.add(listener);
      return () => queueReadyListeners.delete(listener);
    },
  };
}
