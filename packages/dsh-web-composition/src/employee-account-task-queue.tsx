import type { Context } from '@deepseek-ai/cordis';
import {
  DEntryPromptRequestIdSchema,
  type DEntryPromptReceipt,
  type DEntryDraftSkill,
} from '@allrice/contracts';
import type { AccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  SessionEventSource,
  SessionEventWindow,
  SessionFace,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type {
  PropsRenderFactories,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import type { ConversationController } from '@deepseek-ai/dsh-client-ui-conversation/client';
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
import {
  accountFirstPromptCheckingNoticeDelayMs,
  accountFirstPromptDisplayPhase,
  accountPromptRetirementNotice,
  readAccountPromptReceipt,
  type AccountFirstPromptTracker,
} from '../../../apps/web/lib/d-entry/account-first-prompt';
import { markAccountRootTiming } from '../../../apps/web/lib/d-entry/account-workbench-timing';
import { Button, StatusNotice } from '@allrice/ui/workbench';
import css from './employee-session-display.module.css';
import { FirstPromptDisplay } from './employee-session-display';
import { bindEmployeeTurnContinuation } from './employee-turn-continuation';
import { accountRequestTabStorage } from './employee-draft-storage';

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
type DraftVerification = string | readonly DEntryDraftSkill[] | undefined;
type CaptureDraftSelection = (
  root: AccountWorkbenchRoot,
) =>
  | ((requestId: string, skills?: readonly DEntryDraftSkill[]) => void)
  | undefined;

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

type ObserveComposerQueueSend = (
  session: PromptSessionLike,
  requestId: string,
) => () => void;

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

type IndependentSend = {
  fingerprint: string;
  requestId?: string;
  unconfirmed?: boolean;
  storageUnavailable?: boolean;
  remember?(requestId: string): boolean;
};
type BrowserReceiptScope = Parameters<typeof readAccountPromptReceipt>[0] & {
  employeeInstanceId: string;
  dismissUnknownRequestId?: string;
  onReceipt?(receipt: DEntryPromptReceipt): void;
};
const independentSends = new WeakMap<AbortSignal, IndependentSend>();
const browserSubmissions = new WeakMap<SessionFace, IndependentSend>();

function isRejectedBrowserSend(result: unknown) {
  if (!result || typeof result !== 'object' || !('error' in result))
    return false;
  const error = result.error;
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'gateway/unavailable' &&
    'message' in error &&
    (error.message === 'ENTRY_PROMPT_NOT_ACCEPTED' ||
      error.message === 'ENTRY_INITIAL_PROMPT_UNRESOLVED'),
  );
}

function pendingBrowserReceipt(key: string): IndependentSend | undefined {
  try {
    const value: unknown = JSON.parse(
      accountRequestTabStorage()?.getItem(key) ?? 'null',
    );
    if (
      !value ||
      typeof value !== 'object' ||
      !('requestId' in value) ||
      !('fingerprint' in value)
    )
      return;
    const request = DEntryPromptRequestIdSchema.safeParse(value.requestId);
    if (request.success && typeof value.fingerprint === 'string')
      return {
        requestId: request.data,
        fingerprint: value.fingerprint,
        unconfirmed: true,
      };
  } catch {
    // A restricted browser can deny storage on this document.
  }
}

function rememberBrowserReceipt(
  key: string,
  fingerprint: string,
  requestId: string,
) {
  try {
    const storage = accountRequestTabStorage();
    if (!storage) return false;
    const value = JSON.stringify({ fingerprint, requestId });
    storage.setItem(key, value);
    return storage.getItem(key) === value;
  } catch {
    return false;
  }
}

function clearBrowserReceipt(key: string, requestId: string | undefined) {
  if (!requestId) return;
  try {
    if (pendingBrowserReceipt(key)?.requestId === requestId)
      accountRequestTabStorage()?.removeItem(key);
  } catch {
    // Do not change submit outcomes because storage is unavailable.
  }
}

async function checkBrowserRequest(
  scope: BrowserReceiptScope,
  requestId: string,
  originalFingerprint: string,
  submittedFingerprint: string,
  authority: AbortSignal,
  retrying = false,
) {
  const signal = AbortSignal.any([authority, AbortSignal.timeout(5000)]);
  const current = await (async () => {
    const result = await readAccountPromptReceipt(scope, requestId, signal, {
      textProofEmployeeId: scope.employeeInstanceId,
    });
    if (
      scope.dismissUnknownRequestId === requestId &&
      result.receipt?.canDismissUnconfirmed
    )
      return readAccountPromptReceipt(scope, requestId, signal, {
        dismissUnconfirmed: true,
        textProofEmployeeId: scope.employeeInstanceId,
      });
    // A new explicit submit may retire an absent ID. The existing queue
    // transaction prevents a delayed POST from admitting that ID afterwards.
    return retrying && !scope.dismissUnknownRequestId && result.empty
      ? readAccountPromptReceipt(scope, requestId, signal, {
          retireUnrecorded: true,
          textProofEmployeeId: scope.employeeInstanceId,
        })
      : result;
  })().catch(() => undefined);
  authority.throwIfAborted();
  const receipt = current?.receipt;
  if (receipt) scope.onReceipt?.(receipt);
  if (receipt?.dismissedUnconfirmed)
    return {
      kind: 'error' as const,
      text: '已结束核对。请确认要打开的网址后重新提交。',
    };
  if (receipt?.state === 'cancelled' || receipt?.nativeNotAccepted)
    return {
      kind: 'error' as const,
      text: '原打开请求已结束，可以重新提交网址。',
    };
  if (receipt?.canDismissUnconfirmed)
    return { kind: 'unconfirmed-failure' as const, requestId };
  if (!receipt?.nativeAccepted || !receipt.textDigest)
    return { kind: 'pending' as const, requestId };
  if (receipt.textDigest !== originalFingerprint)
    return {
      kind: 'error' as const,
      text: '队列受理的消息已更改，请确认当前网址后重新提交。',
    };
  if (originalFingerprint !== submittedFingerprint)
    return {
      kind: 'error' as const,
      text: '原网址的打开请求已受理，请确认当前网址后重新提交。',
    };
  return { kind: 'success' as const };
}

/** A request confirmed outside the Composer still uses the native Host
 * submission and its receipt. Its signal identifies a separate draft. */
export async function submitEmployeeSessionRequest(
  conversation: Context['conversation'],
  session: SessionFace,
  text: string,
  authority: AbortSignal,
  scope: BrowserReceiptScope,
) {
  const fingerprint = Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
    ),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  authority.throwIfAborted();
  const key = JSON.stringify([
    'allrice-browser-request',
    scope.organizationId,
    scope.workspaceId,
    scope.personId,
    scope.loginSessionId,
    scope.threadId,
  ]);
  const existing =
    browserSubmissions.get(session) ?? pendingBrowserReceipt(key);
  if (
    scope.dismissUnknownRequestId &&
    scope.dismissUnknownRequestId !== existing?.requestId
  )
    return { kind: 'error' as const, text: '原打开请求已更新，请重新核对。' };
  if (existing) {
    if (!existing.unconfirmed || !existing.requestId)
      return { kind: 'error' as const, text: '正在提交打开请求，请稍候。' };
    const { requestId } = existing;
    const outcome = await checkBrowserRequest(
      scope,
      requestId,
      existing.fingerprint,
      fingerprint,
      authority,
      true,
    );
    if (outcome.kind === 'success' || outcome.kind === 'error') {
      if (browserSubmissions.get(session)?.requestId === requestId)
        browserSubmissions.delete(session);
      clearBrowserReceipt(key, requestId);
    }
    return outcome;
  }
  const sender = conversation as typeof conversation &
    Pick<ConversationController, 'sendSession'>;
  const signal = AbortSignal.any([authority]);
  const submission: IndependentSend = {
    fingerprint,
    remember: (requestId) =>
      rememberBrowserReceipt(key, fingerprint, requestId),
  };
  independentSends.set(signal, submission);
  browserSubmissions.set(session, submission);
  const storageError = {
    kind: 'error' as const,
    text: '无法保存打开请求。请允许本站的会话存储后重试。',
  };
  try {
    const result = await sender.sendSession(session, text, [], 'queue', signal);
    if (submission.storageUnavailable) return storageError;
    const { requestId } = submission;
    if (result.kind === 'error')
      return submission.unconfirmed && requestId
        ? { kind: 'pending' as const, requestId }
        : result;
    if (!requestId)
      return { kind: 'error' as const, text: '暂时无法核对打开请求。' };
    const outcome = await checkBrowserRequest(
      scope,
      requestId,
      fingerprint,
      fingerprint,
      authority,
    );
    submission.unconfirmed =
      outcome.kind === 'pending' || outcome.kind === 'unconfirmed-failure';
    return outcome;
  } catch (error) {
    if (submission.storageUnavailable) return storageError;
    if (submission.unconfirmed && submission.requestId)
      return { kind: 'pending' as const, requestId: submission.requestId };
    throw error;
  } finally {
    independentSends.delete(signal);
    if (!submission.unconfirmed) {
      clearBrowserReceipt(key, submission.requestId);
      browserSubmissions.delete(session);
    }
  }
}

export type SessionTaskQueueRefreshHandle = Readonly<{
  refreshNow(): void;
  scheduleEnqueueBurst(requestId: string): void;
  cancelEnqueueBurst(requestId: string): void;
}>;

function scanNativeFirstPrompt(
  snapshot: SessionEventWindow,
  requestId: string,
) {
  let received = false;
  let turn: number | undefined;
  let hasTerminalOrLaterTurn = false;
  for (const { event } of snapshot.entries) {
    if (event.type === 'turn/start' || event.type === 'step/start') {
      if (
        received &&
        event.type === 'turn/start' &&
        (turn === undefined || event.data.turn > turn)
      )
        return 'settled';
      if (!received || turn === undefined) turn = event.data.turn;
      hasTerminalOrLaterTurn ||= event.data.turn > 1;
    } else if (event.type === 'turn/end') {
      if (received) {
        if (turn !== undefined && event.data.turn !== turn) continue;
        const { reason } = event.data;
        if (
          event.data.turn === 1 &&
          reason.kind === 'aborted' &&
          reason.reason?.kind === 'user'
        )
          return 'stopped';
        return 'settled';
      }
      turn = undefined;
      hasTerminalOrLaterTurn = true;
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
  if (snapshot.hasMore && hasTerminalOrLaterTurn) return 'paged-out';
}

const firstPromptReads = new WeakMap<
  SessionEventSource,
  {
    requestId: string;
    revision: number;
    result: ReturnType<typeof scanNativeFirstPrompt>;
  }
>();

export function readNativeFirstPrompt(
  eventSource: SessionEventSource | undefined,
  requestId: string | undefined,
) {
  if (!requestId || !eventSource) return;
  const snapshot = eventSource.getSnapshot();
  const cached = firstPromptReads.get(eventSource);
  if (cached?.requestId === requestId) {
    if (cached.revision === snapshot.revision) return cached.result;
    // Only a contiguous transient append leaves the request evidence intact.
    // A skipped revision can contain a durable turn boundary.
    if (
      cached.revision + 1 === snapshot.revision &&
      snapshot.change.kind === 'append' &&
      snapshot.change.entries.every((entry) => entry.type === 'transient')
    ) {
      cached.revision = snapshot.revision;
      return cached.result;
    }
  }
  const result = scanNativeFirstPrompt(snapshot, requestId);
  firstPromptReads.set(eventSource, {
    requestId,
    revision: snapshot.revision,
    result,
  });
  return result;
}

function waitForFreshDraftHistory(
  history: NonNullable<
    ReturnType<
      NonNullable<EmployeeAccountActiveRoot['captureFreshDraftHistory']>
    >
  >,
  selection: EmployeeAccountSelection,
  signal: AbortSignal,
) {
  const { session } = history.binding;
  return new Promise<boolean>((resolve) => {
    let published: boolean | undefined;
    let settled = false;
    const check = () => {
      if (settled) return;
      const state = session.getSnapshot();
      const current = !signal.aborted && history.current() && !state.removed;
      const ready = published === true && state.openState === 'open';
      if (
        current &&
        !ready &&
        published !== false &&
        state.openState !== 'error'
      )
        return;
      settled = true;
      offHistory();
      offSelection();
      signal.removeEventListener('abort', check);
      resolve(current && ready);
    };
    const offHistory = session.subscribe(check);
    const offSelection = selection.subscribe(check);
    signal.addEventListener('abort', check, { once: true });
    void history.confirmPublication().then((ready) => {
      published = ready;
      check();
    });
    check();
  });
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
    waitForQueue?(
      view: EmployeeAccountActiveRoot,
      signal?: AbortSignal,
    ): Promise<boolean> | boolean;
    hasStoppedFirstTurn?(sessionId: string, requestId: string): boolean;
    verifyDraft?(
      view: EmployeeAccountActiveRoot,
      signal?: AbortSignal,
    ): DraftVerification | Promise<DraftVerification>;
    captureDraftSelection?: CaptureDraftSelection;
  },
  observeComposerQueueSend?: ObserveComposerQueueSend,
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
      const captureHistory =
        root && view && !first?.tracker.wasAccepted(root)
          ? view.captureFreshDraftHistory
          : undefined;
      const history = captureHistory?.();
      const canSend = () =>
        !signal?.aborted &&
        (!captureHistory ||
          (!!history?.current() &&
            history.binding.session === session &&
            history.binding.session.getSnapshot().openState === 'open'));
      let admissionSignal = signal;
      if (captureHistory && first && view && root) {
        admissionSignal = AbortSignal.any([
          view.signal,
          first.tracker.readAuthority(root),
          AbortSignal.timeout(6_000),
          ...(signal ? [signal] : []),
        ]);
        if (
          !history ||
          !history.current() ||
          history.binding.session !== session ||
          !(await waitForFreshDraftHistory(
            history,
            first.selection,
            admissionSignal,
          ))
        )
          return { kind: 'error', text: '暂时无法确认会话历史，请重试。' };
      }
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
      const track =
        root &&
        session.getSnapshot?.().blank &&
        !first?.tracker.wasAccepted(root)
          ? first?.tracker
          : undefined;
      const independent = signal && independentSends.get(signal);
      const capture =
        track && root && !independent
          ? first?.captureDraftSelection?.(root)
          : undefined;
      let verifiedSkills: readonly DEntryDraftSkill[] | undefined;
      if (root && view && first) {
        const authority = first.tracker.readAuthority(root);
        const ready =
          (!track && !captureHistory) ||
          !first.waitForQueue ||
          (await first.waitForQueue(view, admissionSignal));
        if (
          authority.aborted ||
          view.signal.aborted ||
          first.selection.getSnapshot() !== view ||
          !canSend()
        )
          return { kind: 'error', text: '当前会话的发送权限已变化。' };
        if (!ready)
          return { kind: 'error', text: '暂时无法读取任务队列，请重试。' };
        const verification = independent
          ? undefined
          : first.verifyDraft?.(view, signal);
        const verified =
          typeof verification === 'object' ? await verification : verification;
        if (
          authority.aborted ||
          view.signal.aborted ||
          first.selection.getSnapshot() !== view ||
          !canSend()
        )
          return { kind: 'error', text: '当前会话的发送权限已变化。' };
        if (typeof verified === 'string')
          return { kind: 'error', text: verified };
        verifiedSkills = verified;
      }
      previous = root && first?.tracker.read(root);
      const accepted = root && first?.tracker.wasAccepted(root);
      if (
        !accepted &&
        (previous?.phase === 'sending' || previous?.phase === 'checking')
      )
        return { kind: 'error', text: '正在核对首条消息，请稍候。' };
      const trackFirst =
        !accepted && (!previous || previous.phase === 'rejected')
          ? track
          : undefined;
      let submissionHandle: SubmissionHandleLike | undefined;
      let promptStarted = false;
      let burstRequestId: string | undefined;
      let shouldBurst = true;
      let releaseComposerEcho: (() => void) | undefined;
      const stopObservingComposer = () => {
        signal?.removeEventListener('abort', stopObservingComposer);
        const release = releaseComposerEcho;
        releaseComposerEcho = undefined;
        release?.();
      };
      const trackedSession = new Proxy(session, {
        get(target, prop) {
          if (prop === 'beginSubmission') {
            return (input: unknown) => {
              if (captureHistory && !canSend())
                throw new DOMException('Session unavailable', 'AbortError');
              const handle = target.beginSubmission(input);
              submissionHandle = handle;
              if (independent) {
                if (!independent.remember?.(handle.requestId)) {
                  independent.storageUnavailable = true;
                  handle.abandon();
                  throw Error('BROWSER_REQUEST_ID_UNAVAILABLE');
                }
                independent.requestId = handle.requestId;
              }
              if (
                trackFirst &&
                root &&
                !trackFirst.begin(root, handle.requestId, text)
              ) {
                handle.abandon();
                throw Error('正在核对首条消息，请稍候。');
              }
              if (trackFirst) capture?.(handle.requestId, verifiedSkills);
              activeSendRequests.add(handle.requestId);
              const snapshot =
                typeof target.getSnapshot === 'function'
                  ? target.getSnapshot()
                  : undefined;
              // rc.4 publishes pendingSubmissions only after native acceptance.
              // Use the minted ID during admission while the composer owns the echo.
              if (
                observeComposerQueueSend &&
                sessionId &&
                accept &&
                mode === 'queue' &&
                snapshot?.blank === false &&
                !signal?.aborted
              ) {
                releaseComposerEcho = observeComposerQueueSend(
                  session,
                  handle.requestId,
                );
                signal?.addEventListener('abort', stopObservingComposer, {
                  once: true,
                });
                if (signal?.aborted) stopObservingComposer();
              }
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
                  stopObservingComposer();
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
              if (captureHistory && !canSend()) {
                submissionHandle?.abandon();
                throw new DOMException('Session unavailable', 'AbortError');
              }
              const requestId =
                typeof promptArgs[3] === 'string'
                  ? promptArgs[3]
                  : submissionHandle?.requestId;
              if (
                independent &&
                (!requestId || requestId !== independent.requestId)
              ) {
                independent.storageUnavailable = true;
                submissionHandle?.abandon();
                throw Error('BROWSER_REQUEST_ID_UNAVAILABLE');
              }
              if (sessionId && requestId && shouldBurst) {
                burstRequestId = requestId;
                refreshers?.get(sessionId)?.scheduleEnqueueBurst(requestId);
              }
              promptStarted = true;
              if (independent && requestId) {
                // A cancelled HTTP wait can leave a committed queue ticket.
                independent.unconfirmed = true;
              }
              try {
                const result: unknown = await target.prompt(...promptArgs);
                if (independent && isRejectedBrowserSend(result))
                  independent.unconfirmed = false;
                return result;
              } catch (error) {
                if (error instanceof CancelledQueuedPromptError) {
                  if (independent) independent.unconfirmed = false;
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
          accept &&
            (() => {
              try {
                accept();
              } finally {
                stopObservingComposer();
              }
            }),
        );
        if (
          trackFirst &&
          root &&
          submissionHandle &&
          trackFirst.finish(root, submissionHandle.requestId)
        )
          return { kind: 'success' };
        return result;
      } catch (error) {
        if (error instanceof CancelledQueuedPromptError) {
          if (independent)
            return { kind: 'error', text: '打开浏览器的请求已取消。' };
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
          trackFirst &&
          root &&
          submissionHandle &&
          trackFirst.finish(root, submissionHandle.requestId)
        )
          return { kind: 'success' };
        throw error;
      } finally {
        stopObservingComposer();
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
  verifyDraft?: (
    view: EmployeeAccountActiveRoot,
    signal?: AbortSignal,
  ) => DraftVerification | Promise<DraftVerification>,
  captureDraftSelection?: CaptureDraftSelection,
) {
  const refreshers = new Map<string, SessionTaskQueueRefreshHandle>();
  const composerRequests = new WeakMap<PromptSessionLike, string>();
  const composerListeners = new Set<() => void>();
  function subscribeComposer(listener: () => void) {
    composerListeners.add(listener);
    return () => composerListeners.delete(listener);
  }
  const observeComposerQueueSend: ObserveComposerQueueSend = (
    session,
    requestId,
  ) => {
    composerRequests.set(session, requestId);
    composerListeners.forEach((listener) => listener());
    return () => {
      // An old settlement can arrive after the same session starts a new send.
      if (composerRequests.get(session) !== requestId) return;
      composerRequests.delete(session);
      composerListeners.forEach((listener) => listener());
    };
  };
  const queueStates = new WeakMap<
    EmployeeAccountActiveRoot,
    'ready' | 'failed'
  >();
  const queueReadyListeners = new Set<() => void>();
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
      verifyDraft,
      captureDraftSelection,
      waitForQueue(view, caller) {
        const authority = firstPrompt.readAuthority(view.root);
        const active = AbortSignal.any([
          view.signal,
          authority,
          ...(caller ? [caller] : []),
        ]);
        if (active.aborted) return false;
        const state = queueStates.get(view);
        if (state) return state === 'ready';
        return new Promise<boolean>((resolve) => {
          const check = () => {
            const state = queueStates.get(view);
            if (!active.aborted && !state) return;
            queueReadyListeners.delete(check);
            active.removeEventListener('abort', check);
            resolve(!active.aborted && state === 'ready');
          };
          queueReadyListeners.add(check);
          active.addEventListener('abort', check, { once: true });
        });
      },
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
    observeComposerQueueSend,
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
    const onAccessLost = useCallback(
      (status?: number) => {
        if (status === 401) firstPrompt?.retireLogin?.();
        else if (root && firstPrompt) firstPrompt.withdraw(root);
      },
      [root, firstPrompt],
    );
    const accountId = readAccountId?.();
    const pendingSubmissions = useSession((s) => s.pendingSubmissions);
    const composerRequestId = useSyncExternalStore(subscribeComposer, () => {
      const session = ctx.sessions.binding(sessionId)?.session;
      return session && composerRequests.get(session);
    });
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
      if (!active || firstPrompt?.readAuthority(active.root).aborted) return;
      if (durablePrompt) firstPrompt?.restore(active.root, durablePrompt);
      const state = queue.view
        ? 'ready'
        : queue.readFailed
          ? 'failed'
          : undefined;
      if (state === queueStates.get(active)) return;
      if (state) queueStates.set(active, state);
      else queueStates.delete(active);
      if (state === 'ready')
        markAccountRootTiming(active.root.signal, 'queueReady');
      queueReadyListeners.forEach((listener) => listener());
    }, [active, firstPrompt, durablePrompt, queue.view, queue.readFailed]);
    const requestId = localPrompt?.requestId ?? durablePrompt?.requestId;
    const receipt =
      durablePrompt?.requestId === requestId ? durablePrompt : undefined;
    const binding = active && ctx.sessions.binding(sessionId);
    const eventSource =
      binding && binding.sessionId === sessionId
        ? binding.eventSource
        : undefined;
    const subscribeNativeHistory = useCallback(
      (listener: () => void) =>
        eventSource?.subscribe(listener) ?? noSubscribe(),
      [eventSource],
    );
    const nativePrompt = useSyncExternalStore(subscribeNativeHistory, () =>
      readNativeFirstPrompt(eventSource, requestId),
    );
    const received = nativePrompt !== undefined && nativePrompt !== 'paged-out';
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
    const processingFailed =
      phase === 'failed' ||
      (phase === 'checking' && receipt?.state === 'failed');
    const nativeHistoryOwnsOutcome =
      stopped ||
      nativePrompt === 'settled' ||
      (phase === 'failed' && nativePrompt === 'paged-out');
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
    const promptText = localPrompt?.text || receipt?.text;
    useEffect(() => {
      if (
        !active ||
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
    }, [active, ctx, firstPrompt, phase, promptText, requestId, sessionId]);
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
      (processingFailed && !nativeHistoryOwnsOutcome && !awaitingNativeEnd);
    const showOptimisticPrompt =
      (phase === 'checking' || phase === 'accepted' || phase === 'failed') &&
      !received &&
      !nativeHistoryOwnsOutcome &&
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
                  ? '首条消息未接收，可以重试。'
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
                        .reconcile(
                          active.root,
                          active.signal,
                          localPrompt?.canDismissUnconfirmed
                            ? 'dismiss-unconfirmed'
                            : 'retire-unrecorded',
                        )
                        .then(() => refreshNow())
                        .catch(() => {
                          if (!active.signal.aborted)
                            notify?.('error', accountPromptRetirementNotice);
                        })
                    }
                  >
                    {localPrompt?.canDismissUnconfirmed
                      ? '结束核对原请求'
                      : '撤销尚未受理的提交'}
                  </Button>
                )}
              </StatusNotice>
            )}
          </FirstPromptDisplay>
        )}
        <NativeTaskQueueStatus
          queue={queue}
          threadId={target.threadId}
          sessionId={sessionId}
          composerSubmission={
            composerRequestId
              ? { sessionId, requestId: composerRequestId }
              : undefined
          }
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
    isReady(view: EmployeeAccountActiveRoot) {
      return queueStates.get(view) === 'ready';
    },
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
  };
}
