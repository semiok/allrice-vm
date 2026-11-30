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
  error: string | null;
  cancelling: string | null;
};

const empty: Result = { view: null, error: null, cancelling: null };
const endpoint = '/api/v1/me/native-task-queue';
const unavailable = '暂时无法读取任务队列。';
const changed = '登录或权限已变化，请刷新工作台。';

export function useNativeTaskQueue(
  scope: NativeTaskQueueScope | null,
  threadId?: string,
) {
  const organization = scope?.organizationId;
  const workspace = scope?.workspaceId;
  const viewer = scope?.viewerId;
  const session = scope?.loginSessionId;
  const resource = threadId
    ? endpoint + '?' + new URLSearchParams({ threadId })
    : endpoint;
  const headers = useMemo(() => {
    if (!organization || !viewer || !session) return null;
    return {
      'x-allrice-organization-id': organization,
      ...(workspace ? { 'x-allrice-workspace-id': workspace } : {}),
      'x-allrice-expected-viewer-id': viewer,
      'x-allrice-expected-session-id': session,
    };
  }, [organization, workspace, viewer, session]);
  const owner = useRef<{
    headers: typeof headers;
    resource: string;
    cancel(id: string): Promise<void>;
  } | null>(null);
  const [snapshot, setSnapshot] = useState<{
    headers: typeof headers;
    resource: string;
    result: Result;
  }>();
  const result =
    snapshot?.headers === headers && snapshot.resource === resource
      ? (snapshot?.result ?? empty)
      : empty;

  useEffect(() => {
    if (!headers) return;
    const requestHeaders: HeadersInit = headers;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Promise<void> | undefined;
    let cancellation: string | null = null;
    let version = 0;
    let current = empty;
    let permitted = true;

    function show(next: Partial<Result>) {
      if (signal.aborted) return;
      current = { ...current, ...next };
      setSnapshot({ headers, resource, result: current });
    }
    function withdrawn(response: Response) {
      if (![401, 403, 409].includes(response.status)) return false;
      permitted = false;
      show({ view: null, error: changed });
      return true;
    }
    function refresh() {
      if (!permitted || pending || signal.aborted) return pending;
      const requestVersion = version;
      pending = (async () => {
        try {
          const response = await fetch(resource, {
            headers: requestHeaders,
            signal,
            cache: 'no-store',
          });
          if (withdrawn(response)) return;
          if (!response.ok) throw Error(unavailable);
          const view = DEntryTaskQueueViewSchema.parse(await response.json());
          if (requestVersion === version)
            show({
              view,
              error: current.error === unavailable ? null : current.error,
            });
        } catch {
          if (requestVersion === version) show({ error: unavailable });
        } finally {
          pending = undefined;
        }
      })();
      return pending;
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
        if (!response.ok) throw Error('queue_cancel_failed');
        const { outcome } = DEntryTaskCancellationSchema.parse(
          await response.json(),
        );
        if (outcome === 'already_started')
          show({ error: '任务已开始，无法从队列取消。' });
        if (outcome === 'cancelled' && current.view)
          show({
            view: {
              ...current.view,
              tasks: current.view.tasks.filter((task) => task.id !== id),
            },
          });
        await pending;
        await refresh();
      } catch {
        show({ error: '暂时无法确认取消结果，请重试。' });
      } finally {
        cancellation = null;
        show({ cancelling: null });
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
    owner.current = { headers, resource, cancel };
    document.addEventListener('visibilitychange', visible);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
      owner.current = null;
    };
  }, [headers, resource]);

  const cancel = useCallback(
    async (id: string) => {
      const active = owner.current;
      if (active && active.headers === headers && active.resource === resource)
        await active.cancel(id);
    },
    [headers, resource],
  );

  return { ...result, cancel };
}
