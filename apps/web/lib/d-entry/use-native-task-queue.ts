'use client';

import {
  DEntryTaskCancellationSchema,
  DEntryTaskQueueViewSchema,
  type DEntryTaskQueueView,
} from '@allrice/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type NativeTaskQueueScope = Readonly<{
  organizationId: string;
  workspaceId: string | null;
  viewerId: string;
  loginSessionId: string;
}>;

type Result = {
  view: DEntryTaskQueueView | null;
  error: { kind: 'read' | 'cancel' | 'permission'; message: string } | null;
  retrying: boolean;
  cancelling: string | null;
  loadingMore: boolean;
};

const empty: Result = {
  view: null,
  error: null,
  retrying: false,
  cancelling: null,
  loadingMore: false,
};
const endpoint = '/api/v1/me/native-task-queue';

export function useNativeTaskQueue(
  scope: NativeTaskQueueScope | null,
  threadId?: string,
  lifetime?: AbortSignal,
) {
  const organization = scope?.organizationId;
  const workspace = scope?.workspaceId;
  const viewer = scope?.viewerId;
  const session = scope?.loginSessionId;
  const selection = useMemo(() => {
    if (!organization || !viewer || !session || lifetime?.aborted) return null;
    return {
      threadId,
      headers: {
        'x-allrice-organization-id': organization,
        ...(workspace ? { 'x-allrice-workspace-id': workspace } : {}),
        'x-allrice-expected-viewer-id': viewer,
        'x-allrice-expected-session-id': session,
        'x-allrice-expected-organization-id': organization,
        'x-allrice-expected-workspace-id': workspace ?? '',
      },
    };
  }, [organization, workspace, viewer, session, threadId, lifetime]);
  const owner = useRef<{
    selection: typeof selection;
    cancel(id: string): Promise<void>;
    loadMore(): Promise<void>;
    retryRead(): Promise<void>;
  } | null>(null);
  const [snapshot, setSnapshot] = useState<{
    selection: typeof selection;
    result: Result;
  }>();
  const result = snapshot?.selection === selection ? snapshot.result : empty;

  useEffect(() => {
    if (!selection || lifetime?.aborted) return;
    const { headers: requestHeaders, threadId } = selection;
    const controller = new AbortController();
    const signal = lifetime
      ? AbortSignal.any([controller.signal, lifetime])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Promise<void> | undefined;
    let cancellation: string | null = null;
    let version = 0;
    let pageCount = 1;
    let current = empty;
    let permitted = true;

    function show(next: Partial<Result>) {
      if (signal.aborted) return;
      current = { ...current, ...next };
      setSnapshot({ selection, result: current });
    }
    function withdrawn(response: Response) {
      if (![401, 403, 409].includes(response.status)) return false;
      permitted = false;
      version++;
      show({
        view: null,
        error: {
          kind: 'permission',
          message: '登录或权限已变化，请刷新工作台。',
        },
      });
      return true;
    }
    async function readPage(after: string | null = null) {
      const query = new URLSearchParams();
      if (threadId) query.set('threadId', threadId);
      if (after) query.set('after', after);
      const response = await fetch(endpoint + '?' + query, {
        headers: requestHeaders,
        signal,
        cache: 'no-store',
      });
      if (withdrawn(response)) return null;
      if (!response.ok) throw Error('queue_read_failed');
      return DEntryTaskQueueViewSchema.parse(await response.json());
    }
    function refresh() {
      if (!permitted || pending || cancellation || signal.aborted)
        return pending;
      const requestVersion = version;
      pending = (async () => {
        try {
          const first = await readPage();
          if (!first) return;
          const tasks = [...first.tasks];
          let nextCursor = first.nextCursor;
          for (let i = 1; i < pageCount && nextCursor; i++) {
            if (!permitted || requestVersion !== version) return;
            const next = await readPage(nextCursor);
            if (!next) return;
            tasks.push(...next.tasks);
            nextCursor = next.nextCursor;
          }
          if (permitted && requestVersion === version)
            show({
              view: { ...first, tasks, nextCursor },
              error: current.error?.kind === 'read' ? null : current.error,
            });
        } catch {
          if (
            permitted &&
            requestVersion === version &&
            current.error?.kind !== 'cancel'
          )
            show({ error: { kind: 'read', message: '任务队列读取失败' } });
        } finally {
          pending = undefined;
        }
      })();
      return pending;
    }
    async function retryRead() {
      if (
        !permitted ||
        signal.aborted ||
        cancellation ||
        current.retrying ||
        current.error?.kind !== 'read'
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
        cancellation ||
        current.loadingMore ||
        !current.view?.nextCursor
      )
        return;
      show({ loadingMore: true });
      try {
        await pending;
        if (
          !permitted ||
          cancellation ||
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

    async function cancel(id: string) {
      if (!permitted || signal.aborted || cancellation) return;
      cancellation = id;
      version++;
      show({ cancelling: id, error: null });
      try {
        const response = await fetch(
          endpoint + '?' + new URLSearchParams({ id }),
          {
            method: 'DELETE',
            headers: requestHeaders,
            signal,
            cache: 'no-store',
          },
        );
        if (withdrawn(response)) return;
        if (response.status === 404) {
          removeTask(id);
          return;
        }
        if (!response.ok) throw Error('queue_cancel_failed');
        const { outcome } = DEntryTaskCancellationSchema.parse(
          await response.json(),
        );
        if (!permitted || signal.aborted) return;
        if (outcome === 'already_started')
          show({
            error: { kind: 'cancel', message: '任务已开始，无法从队列取消。' },
          });
        if (outcome === 'cancelled') removeTask(id);
      } catch {
        if (permitted)
          show({
            error: {
              kind: 'cancel',
              message: '暂时无法确认取消结果，请重试。',
            },
          });
      } finally {
        version++;
        cancellation = null;
        show({ cancelling: null });
        await pending;
        await refresh();
      }
    }
    async function poll() {
      clearTimeout(timer);
      if (document.visibilityState !== 'visible') return;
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
    owner.current = { selection, cancel, loadMore, retryRead };
    document.addEventListener('visibilitychange', visible, { signal });
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
      owner.current = null;
    };
  }, [selection, lifetime]);

  const cancel = useCallback(
    async (id: string) => {
      const active = owner.current;
      if (active && active.selection === selection) await active.cancel(id);
    },
    [selection],
  );

  const loadMore = useCallback(async () => {
    const active = owner.current;
    if (active && active.selection === selection) await active.loadMore();
  }, [selection]);

  const retryRead = useCallback(async () => {
    const active = owner.current;
    if (active && active.selection === selection) await active.retryRead();
  }, [selection]);

  return { ...result, cancel, loadMore, retryRead };
}
