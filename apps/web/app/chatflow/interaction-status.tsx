'use client';
import { StatusNotice } from './workbench-panel-alert';
import { useCallback, useEffect, useState, useRef } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  InteractionStatusSchema as schema,
  SessionRunTimingsSchema,
  type InteractionStatus,
} from '@allrice/contracts';
import { shortDateTime } from '../../lib/chatflow/browser-workspace-presenter';

export function useInteractionStatus(
  workbenchEnabled: boolean,
  sessionId: string | null,
  workspaceId: string | undefined,
  headers: Record<string, string>,
  localActivity = false,
) {
  const [value, setValue] = useState<{
      scope: string;
      data: InteractionStatus;
    } | null>(null),
    [error, setError] = useState('');
  const scope = `${workspaceId}/${sessionId}`;
  const latestQuery = useRef({
    scope,
    headers,
    workbenchEnabled,
    localActivity,
  });
  latestQuery.current = { scope, headers, workbenchEnabled, localActivity };
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const nextPollAt = useRef(0);
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      if (
        latestQuery.current.scope !== scope ||
        latestQuery.current.headers !== headers ||
        latestQuery.current.workbenchEnabled !== workbenchEnabled ||
        !sessionId ||
        !workspaceId ||
        signal?.aborted ||
        document.visibilityState === 'hidden'
      )
        return;
      // Background ticks join the current read; explicit actions can refresh it.
      if (signal && request.current && !request.current.signal.aborted) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const requestGeneration = ++generation.current;
      const startedAt = Date.now();
      try {
        const response = await fetch(
          `/api/v1/sessions/${sessionId}/${workbenchEnabled ? 'interactions' : 'timings'}?workspaceId=${workspaceId}${workbenchEnabled ? '' : '&inputs=1'}`,
          { headers, cache: 'no-store', signal: controller.signal },
        );
        if (!response.ok) throw new Error('交互状态暂不可用');
        const body = await response.json();
        const timings = workbenchEnabled
          ? null
          : SessionRunTimingsSchema.parse(body);
        const data = timings
          ? {
              ...timings,
              runtime: null,
              // Answer receipts still follow their inputs without the workbench.
              inputs: timings.inputs ?? [],
              pendingActions: [],
            }
          : schema.parse(body);
        if (
          !controller.signal.aborted &&
          requestGeneration === generation.current
        ) {
          const active =
            latestQuery.current.localActivity ||
            data.runtime?.state === 'running' ||
            data.pendingActions.length > 0 ||
            data.inputs.some((input) =>
              ['pending', 'received', 'queued', 'running'].includes(
                input.status,
              ),
            ) ||
            data.runTimings?.some((run) => run.timing.phase !== 'terminal');
          nextPollAt.current = startedAt + (active ? 2_000 : 15_000);
          setValue({ scope, data });
          setError('');
        }
      } catch {
        if (
          !controller.signal.aborted &&
          requestGeneration === generation.current
        ) {
          nextPollAt.current = Date.now() + 2_000;
          setValue(null);
          setError(
            workbenchEnabled
              ? '暂时读不到需要你确认的操作，会自动重试。'
              : '运行时间暂不可用',
          );
        }
      } finally {
        signal?.removeEventListener('abort', abort);
        if (request.current === controller) request.current = null;
      }
    },
    [workbenchEnabled, sessionId, workspaceId, headers, scope],
  );
  useEffect(() => {
    const abort = new AbortController();
    nextPollAt.current = 0;
    void reload(abort.signal);
    const timer = setInterval(() => {
      if (latestQuery.current.localActivity || Date.now() >= nextPollAt.current)
        void reload(abort.signal);
    }, 2000);
    const visible = () => {
      if (document.visibilityState === 'hidden') request.current?.abort();
      else void reload(abort.signal);
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      generation.current++;
      abort.abort();
      request.current?.abort();
      request.current = null;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [reload]);
  return { data: value?.scope === scope ? value.data : null, error, reload };
}
export function InteractionStatusPanel({
  data,
  error,
  sessionId,
  onArtifact,
  onOperation,
  onRetry,
}: {
  data: InteractionStatus | null;
  error: string;
  sessionId: string;
  onArtifact: (id: string) => void;
  onOperation?: (id: string) => void;
  /** Reads the state again at once; polling keeps retrying regardless. */
  onRetry?: () => void;
}) {
  if (!error && !data?.pendingActions.length) return null;
  return (
    <section>
      {error ? (
        <StatusNotice>
          <span>{error}</span>{' '}
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              刷新
            </Button>
          )}
        </StatusNotice>
      ) : null}
      {data?.pendingActions.length ? (
        <section aria-label="等你确认的操作">
          <strong>等你确认的操作</strong>
          <ul>
            {data.pendingActions.map((a) => (
              <li key={a.approvalId}>
                {a.artifactId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onArtifact(a.artifactId!)}
                  >
                    查看并确认文件修改
                  </Button>
                ) : onOperation ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onOperation(a.operationId)}
                  >
                    查看并确认
                  </Button>
                ) : (
                  <a href={`?session=${sessionId}#operation-${a.operationId}`}>
                    查看并确认
                  </a>
                )}
                <small> · {shortDateTime(a.expiresAt)} 前有效</small>
              </li>
            ))}
          </ul>
          <p>
            请在对应的卡片里确认。在对话里回复或认可计划，不等于允许这些操作。
          </p>
        </section>
      ) : null}
    </section>
  );
}
