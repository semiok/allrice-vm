'use client';

import {
  DEntryTaskCancellationSchema,
  DEntryTaskEditSchema,
  DEntryTaskQueueViewSchema,
  DEntryTaskSteerSchema,
  type DEntryTaskQueueView,
} from '@allrice/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type NativeTaskQueueScope = Readonly<{
  organizationId: string;
  workspaceId: string | null;
  viewerId: string;
  loginSessionId: string;
}>;

export type NativeTaskQueueEditResult =
  | 'edited'
  | 'already_started'
  | 'not_editable'
  | 'not_found'
  | 'invalid'
  | 'permission'
  | 'failed'
  | 'ignored';

export type NativeTaskQueueSteerResult =
  | 'steered'
  | 'already_started'
  | 'steer_unavailable'
  | 'attachment_invalid'
  | 'not_found'
  | 'permission'
  | 'unconfirmed'
  | 'failed'
  | 'ignored';

export type UseNativeTaskQueueOptions = Readonly<{
  accountId?: string;
  accessSignal?: AbortSignal;
  onAccessLost?(status?: number): void;
  onNotify?: (level: 'info' | 'error', text: string) => void;
}>;

type Result = {
  view: DEntryTaskQueueView | null;
  idleReadStartedAt: number | null;
  error: {
    kind: 'cancel' | 'edit' | 'skip' | 'steer' | 'permission';
    message: string;
    taskId?: string;
    dismissible?: boolean;
  } | null;
  notice: string | null;
  readFailed: boolean;
  retrying: boolean;
  cancelling: string | null;
  editing: string | null;
  skipping: string | null;
  steering: string | null;
  loadingMore: boolean;
};

const empty: Result = {
  view: null,
  idleReadStartedAt: null,
  error: null,
  notice: null,
  readFailed: false,
  retrying: false,
  cancelling: null,
  editing: null,
  skipping: null,
  steering: null,
  loadingMore: false,
};
const endpoint = '/api/v1/me/native-task-queue';
const steerEndpoint = '/api/v1/d-entry/account/steer-queued';
const enqueueBurstDelaysMs = [120, 350, 900] as const;

function queueHeaders({
  organizationId,
  workspaceId,
  viewerId,
  loginSessionId,
}: NativeTaskQueueScope) {
  return {
    'x-allrice-organization-id': organizationId,
    ...(workspaceId ? { 'x-allrice-workspace-id': workspaceId } : {}),
    'x-allrice-expected-viewer-id': viewerId,
    'x-allrice-expected-session-id': loginSessionId,
    'x-allrice-expected-organization-id': organizationId,
    'x-allrice-expected-workspace-id': workspaceId ?? '',
  };
}

export async function cancelQueuedTeamTask(
  scope: NativeTaskQueueScope,
  id: string,
  teamThreadId: string,
  signal: AbortSignal,
) {
  const reply = await fetch(
    endpoint + '?' + new URLSearchParams({ id, teamThreadId }),
    {
      method: 'DELETE',
      headers: queueHeaders(scope),
      cache: 'no-store',
      signal,
    },
  );
  signal.throwIfAborted();
  if (!reply.ok) throw Error('Task cancellation unavailable');
  const { outcome } = DEntryTaskCancellationSchema.parse(await reply.json());
  signal.throwIfAborted();
  return outcome;
}

export function useNativeTaskQueue(
  scope: NativeTaskQueueScope | null,
  threadId?: string,
  lifetime?: AbortSignal,
  options?: UseNativeTaskQueueOptions,
) {
  const organization = scope?.organizationId;
  const workspace = scope?.workspaceId;
  const viewer = scope?.viewerId;
  const session = scope?.loginSessionId;
  const accountId = options?.accountId;
  const accessSignal = options?.accessSignal;
  const onAccessLost = options?.onAccessLost;
  const onNotifyRef = useRef(options?.onNotify);
  onNotifyRef.current = options?.onNotify;

  const selection = useMemo(() => {
    if (!organization || !viewer || !session || lifetime?.aborted) return null;
    return {
      threadId,
      accountId: accountId ?? null,
      headers: queueHeaders({
        organizationId: organization,
        workspaceId: workspace ?? null,
        viewerId: viewer,
        loginSessionId: session,
      }),
    };
  }, [organization, workspace, viewer, session, threadId, accountId, lifetime]);

  const owner = useRef<{
    selection: typeof selection;
    mutate(id: string, action: 'cancel' | 'skip'): Promise<void>;
    edit(id: string, text: string): Promise<NativeTaskQueueEditResult>;
    steer(id: string): Promise<NativeTaskQueueSteerResult>;
    clearEditValidationError(): void;
    loadMore(): Promise<void>;
    retryRead(): Promise<void>;
    refreshNow(): Promise<void>;
    scheduleEnqueueBurst(requestId: string): void;
    cancelEnqueueBurst(requestId: string): void;
  } | null>(null);
  const [snapshot, setSnapshot] = useState<{
    selection: typeof selection;
    result: Result;
  }>();
  const result = snapshot?.selection === selection ? snapshot.result : empty;

  useEffect(() => {
    if (!selection || lifetime?.aborted) return;
    const {
      headers: requestHeaders,
      threadId: activeThreadId,
      accountId: activeAccountId,
    } = selection;
    const controller = new AbortController();
    const signal = lifetime
      ? AbortSignal.any([controller.signal, lifetime])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Promise<void> | undefined;
    let dirty = false;
    let mutating = false;
    let awaitingSkip: string | null = null;
    let version = 0;
    let pageCount = 1;
    let current = empty;
    let permitted = true;
    const burstTimers = new Map<string, ReturnType<typeof setTimeout>[]>();

    function clearBurst(requestId?: string) {
      if (requestId !== undefined) {
        const timers = burstTimers.get(requestId);
        if (!timers) return;
        for (const handle of timers) clearTimeout(handle);
        burstTimers.delete(requestId);
        return;
      }
      for (const timers of burstTimers.values()) {
        for (const handle of timers) clearTimeout(handle);
      }
      burstTimers.clear();
    }

    function show(next: Partial<Result>) {
      if (signal.aborted) return;
      current = { ...current, ...next };
      setSnapshot({ selection, result: current });
    }

    function emitError(
      kind: 'cancel' | 'edit' | 'skip' | 'steer',
      message: string,
      extra?: { taskId?: string; dismissible?: boolean },
    ) {
      show({
        error: {
          kind,
          message,
          ...extra,
        },
      });
      if (!extra?.dismissible) onNotifyRef.current?.('error', message);
    }

    function loseAccess(status?: number) {
      if (!permitted || signal.aborted) return;
      permitted = false;
      version++;
      awaitingSkip = null;
      dirty = false;
      clearTimeout(timer);
      clearBurst();
      show({
        ...empty,
        error: {
          kind: 'permission',
          message: '登录或权限已变化，请刷新工作台。',
        },
      });
      onAccessLost?.(status);
      controller.abort();
    }

    function withdrawn(response: Response, missingIsWithdrawal: boolean) {
      const lost =
        [401, 403, 409, 410].includes(response.status) ||
        (missingIsWithdrawal && response.status === 404);
      if (lost) loseAccess(response.status);
      return lost;
    }

    async function readPage(after: string | null = null) {
      const query = new URLSearchParams();
      if (activeThreadId) query.set('threadId', activeThreadId);
      if (after) query.set('after', after);
      const skipTaskId = after === null ? awaitingSkip : null;
      if (skipTaskId) query.set('skipTaskId', skipTaskId);
      const response = await fetch(endpoint + '?' + query, {
        headers: requestHeaders,
        signal,
        cache: 'no-store',
      });
      if (withdrawn(response, true)) return null;
      if (!response.ok) throw Error('queue_read_failed');
      const { skipOutcome, ...payload } = await response.json();
      if (skipTaskId && skipOutcome === 'withdrawn') {
        loseAccess();
        return null;
      }
      return {
        view: DEntryTaskQueueViewSchema.parse(payload),
        skipSettled: skipTaskId !== null && skipOutcome === 'settled',
      };
    }

    function refresh(afterMutation = false): Promise<void> | undefined {
      if (!permitted || signal.aborted) return pending;
      if (pending) {
        if (!afterMutation && !mutating) dirty = true;
        return pending;
      }
      if (!afterMutation && mutating) return undefined;
      dirty = false;
      const requestVersion = version;
      const readStartedAt = performance.now();
      pending = (async () => {
        try {
          const first = await readPage();
          if (!first) return;
          const tasks = [...first.view.tasks];
          let nextCursor = first.view.nextCursor;
          for (let i = 1; i < pageCount && nextCursor; i++) {
            if (!permitted || requestVersion !== version) return;
            const next = await readPage(nextCursor);
            if (!next) return;
            tasks.push(...next.view.tasks);
            nextCursor = next.view.nextCursor;
          }
          if (permitted && requestVersion === version) {
            if (burstTimers.size > 0) {
              for (const reqId of [...burstTimers.keys()]) {
                if (tasks.some((task) => task.requestId === reqId))
                  clearBurst(reqId);
              }
            }
            if (first.skipSettled) awaitingSkip = null;
            const clearStaleValidation =
              current.error?.kind === 'edit' &&
              current.error.dismissible &&
              !tasks.some(
                (task) =>
                  task.id === current.error?.taskId &&
                  task.state === 'queued' &&
                  task.source === 'prompt' &&
                  task.editableText !== undefined,
              );
            show({
              view: { ...first.view, tasks, nextCursor },
              idleReadStartedAt: first.view.continuationIdle
                ? readStartedAt
                : null,
              readFailed: false,
              ...(clearStaleValidation && { error: null }),
              ...(first.skipSettled && {
                notice: '队列已恢复，后续消息会继续处理。',
              }),
            });
          }
        } catch {
          if (permitted && requestVersion === version)
            show({ readFailed: true, idleReadStartedAt: null });
        } finally {
          pending = undefined;
        }
        if (dirty && permitted && !mutating && !signal.aborted) {
          dirty = false;
          await refresh();
        }
      })();
      return pending;
    }

    async function refreshNow() {
      if (!permitted || signal.aborted) return;
      if (pending) {
        if (!mutating) dirty = true;
        await pending;
        return;
      }
      if (mutating) return;
      clearTimeout(timer);
      await refresh();
      clearTimeout(timer);
      if (
        !signal.aborted &&
        permitted &&
        document.visibilityState === 'visible'
      ) {
        timer = setTimeout(() => void poll(), 4000);
      }
    }

    function scheduleEnqueueBurst(requestId: string) {
      if (!permitted || signal.aborted || !requestId) return;
      clearBurst(requestId);
      const handles: ReturnType<typeof setTimeout>[] = [];
      enqueueBurstDelaysMs.forEach((delayMs, index) => {
        const handle = setTimeout(() => {
          if (index === enqueueBurstDelaysMs.length - 1)
            burstTimers.delete(requestId);
          void refreshNow();
        }, delayMs);
        handles.push(handle);
      });
      burstTimers.set(requestId, handles);
    }

    function cancelEnqueueBurst(requestId: string) {
      clearBurst(requestId);
    }

    async function retryRead() {
      if (
        !permitted ||
        signal.aborted ||
        mutating ||
        current.retrying ||
        !current.readFailed
      )
        return;
      show({ retrying: true });
      try {
        await refresh();
      } finally {
        show({ retrying: false });
      }
    }

    async function loadMore() {
      if (
        !permitted ||
        mutating ||
        current.loadingMore ||
        !current.view?.nextCursor
      )
        return;
      show({ loadingMore: true });
      try {
        await pending;
        if (
          !permitted ||
          mutating ||
          signal.aborted ||
          !current.view?.nextCursor
        )
          return;
        pageCount++;
        await refresh();
      } finally {
        show({ loadingMore: false });
      }
    }

    function removeTask(id: string) {
      if (current.view)
        show({
          view: {
            ...current.view,
            tasks: current.view.tasks.filter((task) => task.id !== id),
          },
        });
    }

    function updateTaskText(id: string, text: string) {
      if (current.view)
        show({
          view: {
            ...current.view,
            tasks: current.view.tasks.map((task) =>
              task.id === id
                ? { ...task, editableText: text, previewText: text }
                : task,
            ),
          },
        });
    }

    function clearTaskEditable(id: string) {
      if (current.view)
        show({
          view: {
            ...current.view,
            tasks: current.view.tasks.map((task) => {
              if (task.id !== id || task.editableText === undefined)
                return task;
              const copy = { ...task };
              delete copy.editableText;
              return copy;
            }),
          },
        });
    }

    async function edit(
      id: string,
      text: string,
    ): Promise<NativeTaskQueueEditResult> {
      if (!permitted || signal.aborted || mutating) return 'ignored';
      mutating = true;
      version++;
      show({
        editing: id,
        idleReadStartedAt: null,
        error: null,
        notice: null,
      });
      try {
        const params = new URLSearchParams({ id });
        const response = await fetch(endpoint + '?' + params, {
          method: 'PATCH',
          headers: {
            ...requestHeaders,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text }),
          signal,
          cache: 'no-store',
        });
        if (withdrawn(response, Boolean(activeThreadId))) return 'permission';
        if (response.status === 404) {
          removeTask(id);
          emitError('edit', '这条排队消息已不存在或当前无法编辑。');
          return 'not_found';
        }
        if (response.status === 400) {
          emitError('edit', '请输入非空且符合长度限制的排队消息内容。', {
            taskId: id,
            dismissible: true,
          });
          return 'invalid';
        }
        if (!response.ok) throw Error('queue_edit_failed');
        const payload: unknown = await response.json();
        if (!permitted || signal.aborted) return 'ignored';
        const { outcome } = DEntryTaskEditSchema.parse(payload);
        if (outcome === 'edited') {
          updateTaskText(id, text);
          return 'edited';
        }
        if (outcome === 'already_started') {
          removeTask(id);
          emitError('edit', '任务已开始，无法编辑。');
          return 'already_started';
        }
        clearTaskEditable(id);
        emitError('edit', '这条排队消息不支持编辑。');
        return 'not_editable';
      } catch {
        if (permitted && !signal.aborted)
          emitError('edit', '暂时无法确认修改是否保存，请重试。');
        return 'failed';
      } finally {
        try {
          version++;
          await pending;
          await refresh(true);
        } finally {
          mutating = false;
          show({ editing: null });
        }
      }
    }

    async function steer(id: string): Promise<NativeTaskQueueSteerResult> {
      if (
        !permitted ||
        signal.aborted ||
        mutating ||
        !activeAccountId ||
        !activeThreadId
      )
        return 'ignored';
      mutating = true;
      version++;
      show({
        steering: id,
        idleReadStartedAt: null,
        error: null,
        notice: null,
      });
      try {
        const response = await fetch(steerEndpoint, {
          method: 'POST',
          headers: {
            ...requestHeaders,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId: activeAccountId,
            taskId: id,
            threadId: activeThreadId,
          }),
          signal,
          cache: 'no-store',
        });
        if (withdrawn(response, false)) return 'permission';
        if (response.status === 404) {
          removeTask(id);
          emitError('steer', '这条排队消息已不存在。');
          return 'not_found';
        }
        if (response.status === 503) {
          const problem: unknown = await response.json().catch(() => null);
          const code =
            problem &&
            typeof problem === 'object' &&
            'error' in problem &&
            problem.error &&
            typeof problem.error === 'object' &&
            'code' in problem.error
              ? (problem.error as { code?: unknown }).code
              : null;
          if (code === 'steer_unconfirmed') {
            emitError(
              'steer',
              '暂时无法确认插话是否已送达，请稍候查看队列状态。',
            );
            return 'unconfirmed';
          }
          emitError('steer', '插话发送失败，请重试。');
          return 'failed';
        }
        if (!response.ok) throw Error('queue_steer_failed');
        const payload: unknown = await response.json();
        if (!permitted || signal.aborted) return 'ignored';
        const { outcome } = DEntryTaskSteerSchema.parse(payload);
        if (outcome === 'steered') {
          removeTask(id);
          return 'steered';
        }
        if (outcome === 'already_started') {
          removeTask(id);
          emitError('steer', '这条消息已开始执行，无法插话发送。');
          return 'already_started';
        }
        if (outcome === 'attachment_invalid') {
          emitError('steer', '附件状态已变化，暂时无法插话发送。');
          return 'attachment_invalid';
        }
        emitError(
          'steer',
          '当前回合已结束或暂不支持插话，消息仍保留在排队中。',
        );
        return 'steer_unavailable';
      } catch {
        if (permitted && !signal.aborted)
          emitError('steer', '插话发送失败，请重试。');
        return 'failed';
      } finally {
        try {
          version++;
          await pending;
          await refresh(true);
        } finally {
          mutating = false;
          show({ steering: null });
        }
      }
    }

    async function mutate(id: string, action: 'cancel' | 'skip') {
      if (!permitted || signal.aborted || mutating) return;
      const skipping = action === 'skip';
      if (skipping && !activeThreadId) return;
      mutating = true;
      version++;
      show({
        cancelling: skipping ? null : id,
        skipping: skipping ? id : null,
        idleReadStartedAt: null,
        error: null,
        notice: null,
      });
      try {
        const params = new URLSearchParams({ id });
        if (skipping && activeThreadId) params.set('threadId', activeThreadId);
        const response = await fetch(endpoint + '?' + params, {
          method: skipping ? 'POST' : 'DELETE',
          headers: requestHeaders,
          signal,
          cache: 'no-store',
        });
        if (withdrawn(response, skipping)) return;
        if (response.status === 404) {
          removeTask(id);
          return;
        }
        if (!response.ok) throw Error('queue_mutation_failed');
        const payload: unknown = await response.json();
        if (!permitted || signal.aborted) return;
        if (skipping) {
          const outcome =
            payload && typeof payload === 'object' && 'outcome' in payload
              ? payload.outcome
              : null;
          if (outcome === 'not_ready') {
            emitError('skip', '这条任务可能还在执行，暂时无法跳过。');
            return;
          }
          if (outcome === 'requested') {
            awaitingSkip = id;
            show({ notice: '已提交跳过请求，正在恢复队列。' });
            return;
          }
          if (outcome !== 'already_settled')
            throw Error('invalid_queue_skip_outcome');
          removeTask(id);
          awaitingSkip = null;
          show({ notice: '这条任务已结束，后续消息会继续处理。' });
          return;
        }
        const { outcome } = DEntryTaskCancellationSchema.parse(payload);
        if (outcome === 'already_started') {
          removeTask(id);
          emitError('cancel', '任务已开始，无法从队列取消。');
        }
        if (outcome === 'cancelled') removeTask(id);
      } catch {
        if (permitted && !signal.aborted)
          emitError(
            action,
            skipping
              ? '暂时无法确认是否已跳过，请重试。'
              : '暂时无法确认任务是否取消。',
          );
      } finally {
        try {
          version++;
          await pending;
          await refresh(true);
        } finally {
          mutating = false;
          show({ cancelling: null, skipping: null });
        }
      }
    }

    async function poll(initial = false) {
      clearTimeout(timer);
      if (!initial && document.visibilityState !== 'visible') return;
      await refresh();
      clearTimeout(timer);
      if (
        !signal.aborted &&
        permitted &&
        document.visibilityState === 'visible'
      )
        timer = setTimeout(() => void poll(), 4000);
    }

    const visible = () => {
      if (document.visibilityState === 'visible') void poll();
    };

    function clearEditValidationError() {
      if (current.error?.kind === 'edit' && current.error.dismissible)
        show({ error: null });
    }

    owner.current = {
      selection,
      mutate,
      edit,
      steer,
      clearEditValidationError,
      loadMore,
      retryRead,
      refreshNow,
      scheduleEnqueueBurst,
      cancelEnqueueBurst,
    };
    if (accessSignal?.aborted) loseAccess();
    else
      accessSignal?.addEventListener('abort', () => loseAccess(), {
        once: true,
        signal,
      });
    if (!signal.aborted)
      document.addEventListener('visibilitychange', visible, { signal });
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        clearBurst();
      },
      { once: true },
    );
    // A first send can be waiting for this root's queue even in a background tab.
    void poll(true);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearBurst();
      document.removeEventListener('visibilitychange', visible);
      owner.current = null;
    };
  }, [selection, lifetime, accessSignal, onAccessLost]);

  const cancel = useCallback(
    async (id: string) => {
      const active = owner.current;
      if (active && active.selection === selection)
        await active.mutate(id, 'cancel');
    },
    [selection],
  );

  const skip = useCallback(
    async (id: string) => {
      const active = owner.current;
      if (active && active.selection === selection)
        await active.mutate(id, 'skip');
    },
    [selection],
  );

  const edit = useCallback(
    async (id: string, text: string): Promise<NativeTaskQueueEditResult> => {
      const active = owner.current;
      if (active && active.selection === selection)
        return active.edit(id, text);
      return 'ignored';
    },
    [selection],
  );

  const steer = useCallback(
    async (id: string): Promise<NativeTaskQueueSteerResult> => {
      const active = owner.current;
      if (active && active.selection === selection) return active.steer(id);
      return 'ignored';
    },
    [selection],
  );

  const clearEditValidationError = useCallback(() => {
    const active = owner.current;
    if (active && active.selection === selection)
      active.clearEditValidationError();
  }, [selection]);

  const loadMore = useCallback(async () => {
    const active = owner.current;
    if (active && active.selection === selection) await active.loadMore();
  }, [selection]);

  const retryRead = useCallback(async () => {
    const active = owner.current;
    if (active && active.selection === selection) await active.retryRead();
  }, [selection]);

  const refreshNow = useCallback(async () => {
    const active = owner.current;
    if (active && active.selection === selection) await active.refreshNow();
  }, [selection]);

  const scheduleEnqueueBurst = useCallback(
    (requestId: string) => {
      const active = owner.current;
      if (active && active.selection === selection)
        active.scheduleEnqueueBurst(requestId);
    },
    [selection],
  );

  const cancelEnqueueBurst = useCallback(
    (requestId: string) => {
      const active = owner.current;
      if (active && active.selection === selection)
        active.cancelEnqueueBurst(requestId);
    },
    [selection],
  );

  return {
    ...result,
    cancel,
    edit,
    steer,
    clearEditValidationError,
    skip,
    loadMore,
    retryRead,
    refreshNow,
    scheduleEnqueueBurst,
    cancelEnqueueBurst,
  };
}
