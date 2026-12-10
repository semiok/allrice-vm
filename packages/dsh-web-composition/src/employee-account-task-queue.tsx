import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { useSyncExternalStore } from 'react';
import { NativeTaskQueueStatus } from '../../../apps/web/app/chatflow/4.0/native-task-queue-status';
import { useNativeTaskQueue } from '../../../apps/web/lib/d-entry/use-native-task-queue';
import type { EmployeeAccountSelection } from './employee-account-workbench';

const dock = 'conversation.input.dock';
const CANCELLED_TASK_PROMPT_CODE = 'gateway/cancelled';
const CANCELLED_TASK_PROMPT_MESSAGE = 'ENTRY_TASK_CANCELLED';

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
  beginSubmission(input: unknown): SubmissionHandleLike;
  prompt(...args: unknown[]): Promise<unknown>;
};

type ConversationSendServiceLike = {
  sendSession?(
    session: PromptSessionLike,
    text: string,
    attachmentIds: readonly string[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
  ): Promise<{ kind: 'success' | 'error'; text?: string }>;
  resolveDraftAttachments?(ids: readonly string[]): readonly unknown[];
  releaseDraftAttachments?(attachments: readonly unknown[]): void;
};

/**
 * Silently converge user-cancelled queued prompts (`gateway/cancelled` /
 * `ENTRY_TASK_CANCELLED`) so DSH retires the optimistic submission echo and
 * releases draft attachments without setting `session.promptError` (which
 * pops an error Toast) or restoring the cancelled message into the composer.
 * Real failures (`uncertain` / `failed` -> `gateway/unavailable`, caller
 * aborts, and other RPC errors) pass through untouched.
 */
export function bindCancelledQueuedPromptConvergence(ctx: Context) {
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
    ) {
      let submissionHandle: SubmissionHandleLike | undefined;
      const trackedSession = new Proxy(session, {
        get(target, prop) {
          if (prop === 'beginSubmission') {
            return (input: unknown) => {
              const handle = target.beginSubmission(input);
              submissionHandle = handle;
              activeSendRequests.add(handle.requestId);
              return {
                requestId: handle.requestId,
                abandon() {
                  activeSendRequests.delete(handle.requestId);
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
              try {
                return await target.prompt(...promptArgs);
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
        return await originalSendSession.call(
          this,
          trackedSession,
          text,
          attachmentIds,
          mode,
          signal,
        );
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
        throw error;
      } finally {
        if (submissionHandle)
          activeSendRequests.delete(submissionHandle.requestId);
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

export function bindEmployeeAccountTaskQueue(
  ctx: Context,
  loginSessionId: string,
  selection: EmployeeAccountSelection,
) {
  bindCancelledQueuedPromptConvergence(ctx);
  function Queue({ sessionId }: Pick<PropsRuntime<typeof dock>, 'sessionId'>) {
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
    const target = active?.root.target;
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
    );
    return target ? (
      <NativeTaskQueueStatus queue={queue} threadId={target.threadId} />
    ) : null;
  }
  // Keep the queue adjacent to the editor, after the new-session guide.
  ctx.slots.inject(dock, () =>
    ctx.slots.register(
      { name: dock, id: 'allrice-account-task-queue', order: 1 },
      Queue,
    ),
  );
}
