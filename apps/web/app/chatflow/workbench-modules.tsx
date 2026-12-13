'use client';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from 'react';
import {
  Button,
  IconFolderOpenOutlineRegular,
  IconClockOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { z } from 'zod';
import { workbenchJson } from '../../lib/chatflow/workbench-model';
import css from './workbench-modules.module.css';
/** `experience` is the persisted dock kind for current V2 employee memory. */
export type WorkbenchModule = 'files' | 'materials' | 'experience' | 'workflow';
export const moduleLabels = {
  files: '交付成果',
  materials: '企业资料',
  experience: '记忆',
  workflow: '能力',
};
export function WorkbenchIcon({
  kind,
  size = 20,
  filled = false,
  strokeWidth,
}: {
  kind:
    | WorkbenchModule
    | 'panel'
    | 'fullscreen'
    | 'restore'
    | 'start'
    | 'schedule'
    | 'subagent'
    | 'star'
    | 'chevron-right';
  size?: number;
  filled?: boolean;
  strokeWidth?: number;
}) {
  if (kind === 'files')
    return <IconFolderOpenOutlineRegular size={size} className={css.glyph} />;
  if (kind === 'schedule')
    return <IconClockOutlineRegular size={size} className={css.glyph} />;
  if (kind === 'panel')
    return (
      <IconPanelLeftOutlineRegular
        size={size}
        className={`${css.glyph} ${css.panelGlyph}`}
      />
    );
  if (kind === 'chevron-right')
    return <IconChevronRightOutlineRegular size={size} className={css.glyph} />;
  return (
    <svg
      className={strokeWidth === undefined ? css.glyph : undefined}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth ?? 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 'materials' ? (
        <>
          <path d="M3 4h6a3 3 0 0 1 3 3v14a3 3 0 0 0-3-3H3V4Z" />
          <path d="M12 7a3 3 0 0 1 3-3h6v14h-6a3 3 0 0 0-3 3" />
        </>
      ) : kind === 'star' ? (
        <path
          fill={filled ? 'currentColor' : 'none'}
          d="m12 2.75 2.85 5.78 6.38.93-4.62 4.5 1.09 6.36L12 17.32l-5.7 3 1.09-6.36-4.62-4.5 6.38-.93L12 2.75Z"
        />
      ) : kind === 'subagent' ? (
        <>
          <circle cx="8" cy="7" r="2.75" />
          <path d="M3 18v-1.5a5 5 0 0 1 5-5h1a5 5 0 0 1 3.2 1.2M14 4.5a2.75 2.75 0 0 1 0 5.5M15.5 11.5a4.5 4.5 0 0 1 3.5 1.8" />
          <path d="M14 16.5a3.5 3.5 0 0 1 5.8-1.2L21 16.5m0-2.5v2.5h-2.5M20.5 19a3.5 3.5 0 0 1-5.8 1.2L13.5 19m0 2.5V19H16" />
        </>
      ) : kind === 'experience' ? (
        <>
          <path d="M12 5a3 3 0 0 0-5.8-1 4 4 0 0 0-3 6.5A4 4 0 0 0 5 18a3.5 3.5 0 0 0 7 1V5Zm0 0a3 3 0 0 1 5.8-1 4 4 0 0 1 3 6.5A4 4 0 0 1 19 18a3.5 3.5 0 0 1-7 1" />
          <path d="M8 8a3 3 0 0 1-3-2m11 2a3 3 0 0 0 3-2M7 13a3 3 0 0 0-3 1m13-1a3 3 0 0 1 3 1M8 17a3 3 0 0 0 1-3m7 3a3 3 0 0 1-1-3" />
        </>
      ) : kind === 'workflow' ? (
        <>
          <circle cx="5" cy="5" r="2.5" />
          <circle cx="5" cy="15" r="2.5" />
          <circle cx="19" cy="19" r="2.5" />
          <path d="M7.5 5H16a5 5 0 0 1 0 10H7.5M5 17.5A1.5 1.5 0 0 0 6.5 19h10" />
        </>
      ) : kind === 'start' ? (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m16 8-2.5 5.5L8 16l2.5-5.5L16 8Z" />
        </>
      ) : kind === 'restore' ? (
        <path d="M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6" />
      ) : (
        <path d="M9 3H3v6m12-6h6v6M9 21H3v-6m12 6h6v-6" />
      )}
    </svg>
  );
}
export function WorkbenchEntries(props: {
  counts: Record<WorkbenchModule, number>;
  workflow: boolean;
  experience: boolean;
  memoryPending?: boolean;
  open: boolean;
  selected?: WorkbenchModule | 'schedule' | null;
  schedule?: boolean;
  onSchedule?: () => void;
  onOpen: (kind: WorkbenchModule) => void;
  onPrefetch?: (kind: WorkbenchModule) => void;
  onToggle: () => void;
  entryRef?: Ref<HTMLButtonElement>;
  showToggle?: boolean;
}) {
  const prefetchTimer = useRef<number | undefined>(undefined);
  const cancelPrefetch = useCallback(() => {
    if (prefetchTimer.current !== undefined) {
      window.clearTimeout(prefetchTimer.current);
      prefetchTimer.current = undefined;
    }
  }, []);
  const schedulePrefetch = useCallback(
    (kind: WorkbenchModule) => {
      cancelPrefetch();
      if (!props.onPrefetch) return;
      prefetchTimer.current = window.setTimeout(() => {
        prefetchTimer.current = undefined;
        props.onPrefetch?.(kind);
      }, 80);
    },
    [cancelPrefetch, props.onPrefetch],
  );
  useEffect(() => cancelPrefetch, [cancelPrefetch]);
  return (
    <div className={css.entries} aria-label="工作台入口">
      {(
        [
          'files',
          'materials',
          ...(props.experience ? ['experience'] : []),
          ...(props.workflow ? ['workflow'] : []),
        ] as WorkbenchModule[]
      ).map((kind) => {
        const memoryPending = kind === 'experience' && props.memoryPending;
        return (
          <Tooltip key={kind} label={moduleLabels[kind]} side="bottom" portal>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              className={`${css.entry} ${css[kind]}`}
              aria-pressed={props.open && props.selected === kind}
              aria-label={`${moduleLabels[kind]}${memoryPending ? '，有待确认记忆' : props.counts[kind] ? `，${props.counts[kind]} 项新增` : ''}`}
              onPointerEnter={() => schedulePrefetch(kind)}
              onPointerLeave={cancelPrefetch}
              onFocus={() => schedulePrefetch(kind)}
              onBlur={cancelPrefetch}
              onPointerDown={cancelPrefetch}
              onClick={() => {
                cancelPrefetch();
                props.onOpen(kind);
              }}
            >
              <WorkbenchIcon kind={kind} />
              {memoryPending ? (
                <span
                  className={`${css.badge} ${css.pendingDot}`}
                  aria-hidden="true"
                />
              ) : (
                props.counts[kind] > 0 && (
                  <span
                    className={`${css.badge} ${css.neutralBadge}`}
                    aria-hidden="true"
                  >
                    {props.counts[kind] > 99 ? '99+' : props.counts[kind]}
                  </span>
                )
              )}
            </Button>
          </Tooltip>
        );
      })}
      {props.schedule && (
        <Button
          size="sm"
          variant="ghost"
          type="button"
          className={`${css.entry} ${css.schedule}`}
          aria-label="当前对话的自动化任务"
          title="当前对话的自动化任务"
          aria-pressed={props.open && props.selected === 'schedule'}
          onClick={props.onSchedule}
        >
          <WorkbenchIcon kind="schedule" />
        </Button>
      )}
      {!props.open && props.showToggle !== false && (
        <Button
          size="sm"
          variant="ghost"
          type="button"
          className={css.toggle}
          ref={props.entryRef}
          title={props.open ? '收起工作台' : '展开工作台'}
          aria-label={props.open ? '收起工作台' : '展开工作台'}
          aria-expanded={props.open}
          aria-controls="artifact-workbench"
          onClick={props.onToggle}
        >
          <WorkbenchIcon kind="panel" />
        </Button>
      )}
    </div>
  );
}
export function WorkbenchStart(props: {
  experience: boolean;
  workflow: boolean;
  onOpen: (kind: WorkbenchModule) => void;
  terminal?: ReactNode;
  additionalEntry?: ReactNode;
}) {
  return (
    <div className={css.guide}>
      <span className={css.compass}>
        <WorkbenchIcon kind="start" size={54} />
      </span>
      <div className={css.cards}>
        {(
          [
            'files',
            'materials',
            ...(props.experience ? ['experience'] : []),
            ...(props.workflow ? ['workflow'] : []),
          ] as WorkbenchModule[]
        ).map((kind) => (
          <WorkbenchGuideAction
            key={kind}
            onClick={() => props.onOpen(kind)}
            icon={<WorkbenchIcon kind={kind} size={27} />}
            kind={kind}
            title={moduleLabels[kind]}
            description={
              kind === 'materials'
                ? '公司、部门和你自己可用的参考资料'
                : kind === 'files'
                  ? '员工交付的文件和你在对话中上传的文件'
                  : kind === 'experience'
                    ? '员工记住的你的偏好和工作习惯'
                    : '打开这位员工的业务工作台'
            }
          />
        ))}
        {props.additionalEntry}
        {props.terminal}
      </div>
    </div>
  );
}

export function WorkbenchGuideAction({
  icon,
  kind,
  title,
  description,
  onClick,
}: {
  icon: ReactNode;
  kind?: WorkbenchModule;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      type="button"
      className={css.card}
      onClick={onClick}
    >
      <span className={kind ? `${css.tile} ${css[kind]}` : css.tile}>
        {icon}
      </span>
      <span>
        <strong>{title}</strong>
        <small>{description}</small>
      </span>
      <span className={css.chevron} aria-hidden="true">
        <WorkbenchIcon kind="chevron-right" />
      </span>
    </Button>
  );
}

/** Metadata refreshes on completed work, focus or a file mutation. No preview
 * requests or polling run just to keep a notification badge up to date. */
export function useWorkbenchDirectory(input: {
  enabled: boolean;
  workspaceId?: string;
  instanceId?: string;
  scope: string;
  headers: Record<string, string>;
  refreshKey: string;
}) {
  const [snapshot, setSnapshot] = useState<{
    scope: string;
    fileIds: string[] | null;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const active = useRef(input.scope);
  active.current = input.scope;
  const headers = useRef(input.headers);
  headers.current = input.headers;
  const lastRead = useRef(0);
  useEffect(() => {
    const focus = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastRead.current > 15000
      )
        reload();
    };
    window.addEventListener('focus', focus);
    window.addEventListener('allrice:workbench-files-changed', reload);
    return () => {
      window.removeEventListener('focus', focus);
      window.removeEventListener('allrice:workbench-files-changed', reload);
    };
  }, [reload]);
  useEffect(() => {
    if (!input.enabled || !input.workspaceId) return;
    const controller = new AbortController(),
      scope = input.scope;
    const query = new URLSearchParams({
      workspaceId: input.workspaceId,
      ...(input.instanceId ? { instanceId: input.instanceId } : {}),
    });
    const timer = window.setTimeout(() => {
      lastRead.current = Date.now();
      void workbenchJson(
        '/api/v1/workbench/updates?' + query,
        headers.current,
        { signal: controller.signal },
      )
        .then((value) =>
          z
            .object({
              fileIds: z.array(z.string()).nullable(),
            })
            .parse(value),
        )
        .then((value) => {
          if (!controller.signal.aborted && active.current === scope)
            setSnapshot({ scope, ...value });
        })
        .catch(() => {
          if (!controller.signal.aborted && active.current === scope)
            setSnapshot({ scope, fileIds: null });
        });
    }, 120);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    input.enabled,
    input.scope,
    input.workspaceId,
    input.instanceId,
    input.refreshKey,
    revision,
  ]);
  return {
    fileIds: snapshot?.scope === input.scope ? snapshot.fileIds : null,
    reload,
  };
}

export function unreadKeys(raw: string | null): Set<string> | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    return Array.isArray(value) &&
      value.length <= 2000 &&
      value.every((item) => typeof item === 'string')
      ? new Set(value)
      : null;
  } catch {
    return null;
  }
}
/** Per viewer/company browser read markers; a failed or denied catalog is never
 * acknowledged as an empty successful read. Other modules keep their counts. */
export function useWorkbenchUnread(
  key: string,
  keys: readonly string[] | null,
) {
  const [seen, setSeen] = useState<{ key: string; ids: Set<string> } | null>(
    null,
  );
  const identity = JSON.stringify(keys),
    latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    const storageKey = 'allrice:workbench-read:v1:' + key;
    let stored: Set<string> | null = null;
    try {
      stored = unreadKeys(localStorage.getItem(storageKey));
    } catch {
      /* Session memory works in private mode. */
    }
    if (stored) {
      setSeen({ key, ids: stored });
      return;
    }
    if (latest.current) {
      const ids = new Set(latest.current);
      setSeen({ key, ids });
      try {
        localStorage.setItem(storageKey, JSON.stringify([...ids]));
      } catch {
        /* Nonpersistent read state remains usable. */
      }
    } else setSeen(null);
  }, [key, keys === null]);
  const markRead = useCallback(() => {
    if (!latest.current) return;
    const ids = new Set(latest.current);
    setSeen({ key, ids });
    try {
      localStorage.setItem(
        'allrice:workbench-read:v1:' + key,
        JSON.stringify([...ids].slice(-2000)),
      );
    } catch {
      /* Keep in-memory state. */
    }
  }, [key]);
  const current = seen?.key === key ? seen.ids : null;
  return {
    count: keys && current ? keys.filter((id) => !current.has(id)).length : 0,
    markRead,
    identity,
  };
}
