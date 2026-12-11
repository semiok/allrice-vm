'use client';

import { useEffect, useMemo, useState } from 'react';
import { EmployeeMemoryListSchema } from '@allrice/contracts';
import { Button, useOptionalWorkbenchQueryScope } from '@allrice/ui/workbench';
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { workbenchJson } from '../../lib/chatflow/workbench-model';
import type { MemoryList } from '../../lib/memory/employee-memory-client';
import { WorkbenchIcon } from './workbench-modules';
import css from './employee-memory-entry.module.css';

type Props = {
  scopeId: string;
  workspaceId: string;
  instanceId: string;
  headers: Record<string, string>;
  onOpen: (instanceId: string) => void;
  onAuthenticationRequired?: () => void;
};

/** Counts are owner-authorized totals, never a page length or a profile default. */
export function EmployeeMemoryEntry(props: Props) {
  return (
    <MemoryEntry
      key={`${props.scopeId}/${props.workspaceId}/${props.instanceId}`}
      {...props}
    />
  );
}

function readCachedCounts(
  page: MemoryList | undefined,
  workspaceId: string,
  instanceId: string,
) {
  if (
    !page ||
    page.workspaceId !== workspaceId ||
    page.instanceId !== instanceId
  )
    return null;
  return {
    confirmed: page.counts.active,
    pending: page.counts.pending,
  };
}

function MemoryEntry(props: Props) {
  const queryScope = useOptionalWorkbenchQueryScope();
  const [counts, setCounts] = useState<{
    confirmed: number;
    pending: number;
  } | null>(() => {
    if (!queryScope || queryScope.signal.aborted) return null;
    return readCachedCounts(
      queryScope.getData<MemoryList>('memory-list'),
      props.workspaceId,
      props.instanceId,
    );
  });
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const encodedHeaders = JSON.stringify(
    Object.entries(props.headers).sort(([a], [b]) => a.localeCompare(b)),
  );
  const headers = useMemo(
    () => Object.fromEntries(JSON.parse(encodedHeaders)),
    [encodedHeaders],
  );

  // Live-sync counts when the shared employee query scope updates memory-list
  // (e.g. optimistic confirm/delete or background refresh).
  useEffect(() => {
    if (!queryScope || queryScope.signal.aborted) return;
    const sync = () => {
      if (queryScope.signal.aborted) return;
      const next = readCachedCounts(
        queryScope.getData<MemoryList>('memory-list'),
        props.workspaceId,
        props.instanceId,
      );
      if (next) {
        setCounts(next);
        setError(false);
      }
    };
    sync();
    return queryScope.subscribe(sync);
  }, [queryScope, props.workspaceId, props.instanceId]);

  useEffect(() => {
    const controller = new AbortController();
    const fetchPage = async (signal: AbortSignal) => {
      const query = new URLSearchParams({
        workspaceId: props.workspaceId,
        instanceId: props.instanceId,
      });
      const raw = await workbenchJson(
        '/api/v1/memories/manage?' + query,
        headers,
        {
          cache: 'no-store',
          signal,
        },
      );
      const page = EmployeeMemoryListSchema.parse(raw);
      if (
        page.workspaceId !== props.workspaceId ||
        page.instanceId !== props.instanceId
      )
        throw Error('Memory count target changed');
      return page;
    };

    if (queryScope && !queryScope.signal.aborted) {
      const cached = readCachedCounts(
        queryScope.getData<MemoryList>('memory-list'),
        props.workspaceId,
        props.instanceId,
      );
      if (cached && revision === 0) {
        setCounts(cached);
        setError(false);
        return () => controller.abort();
      }
      setError(false);
      if (!cached) setCounts(null);
      const read = {
        resource: 'memory-list',
        read: (scopeSignal: AbortSignal) =>
          fetchPage(AbortSignal.any([scopeSignal, controller.signal])),
        staleTime: 60_000,
      };
      const run: Promise<MemoryList> =
        revision > 0
          ? queryScope
              .revalidate('memory-list')
              .then(() => queryScope.fetch(read))
          : queryScope.fetch(read);
      void run
        .then((page) => {
          if (!controller.signal.aborted)
            setCounts({
              confirmed: page.counts.active,
              pending: page.counts.pending,
            });
        })
        .catch((cause: unknown) => {
          if (
            cause instanceof Error &&
            'status' in cause &&
            (cause.status === 401 || cause.status === 403)
          ) {
            void queryScope.evict('memory-list').catch(() => {});
            if (cause.status === 401) props.onAuthenticationRequired?.();
          }
          if (!controller.signal.aborted) {
            setCounts(null);
            setError(true);
          }
        });
      return () => controller.abort();
    }

    setCounts(null);
    setError(false);
    void fetchPage(controller.signal)
      .then((page) => {
        if (!controller.signal.aborted)
          setCounts({
            confirmed: page.counts.active,
            pending: page.counts.pending,
          });
      })
      .catch((cause: unknown) => {
        if (cause instanceof Error && 'status' in cause && cause.status === 401)
          props.onAuthenticationRequired?.();
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [
    queryScope,
    props.workspaceId,
    props.instanceId,
    props.onAuthenticationRequired,
    headers,
    revision,
  ]);

  useEffect(() => {
    const listener = (event: Event) => {
      if ((event as CustomEvent).detail?.scopeId === props.scopeId)
        setRevision((value) => value + 1);
    };
    window.addEventListener('allrice:memory-changed', listener);
    return () => window.removeEventListener('allrice:memory-changed', listener);
  }, [props.scopeId]);

  return (
    <section className={css.row} aria-label="记忆">
      <span className={css.icon}>
        <WorkbenchIcon kind="experience" size={16} />
      </span>
      <span className={css.label}>记忆</span>
      <span className={css.summary} role={error ? 'alert' : 'status'}>
        {counts
          ? `${counts.confirmed} 条 · 待确认 ${counts.pending} 条`
          : error
            ? '记忆读取失败，请重试。'
            : '正在读取…'}
      </span>
      <span className={css.actions}>
        {error && (
          <Button
            type="button"
            variant="ghost"
            className={css.link}
            onClick={() => setRevision((value) => value + 1)}
          >
            重试
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          className={css.link}
          endIcon={<IconChevronRightOutlineRegular size={14} />}
          onClick={() => props.onOpen(props.instanceId)}
        >
          查看
        </Button>
      </span>
    </section>
  );
}
