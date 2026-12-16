'use client';

import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import { sessionEmployeeKey } from './employee-instances';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconPinOutlineRegular,
  MenuItemButton,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  EmployeeSessionGroup,
  Session,
  SessionActivity,
  Workspace,
} from './chatflow-types';
import type { ArchivedFilter } from './dsh-upstream/workspace/tree';
import type { PropsRenderSlots } from './dsh-upstream/workspace/contracts';
import {
  ArchiveSessionMenuItem,
  SessionArchiveConfirmDialog,
} from './dsh-upstream/archive/ArchiveSession';
import { RowActionToast } from './dsh-upstream/archive/RowActionToast';
import type {
  RowToastState,
  SessionArchiveConfirmRequest,
} from './dsh-upstream/archive/contracts';
import { employeeTranslate } from './employee-navigation';
import { readJson } from './chatflow-utils';
import { SessionRenameDialog } from './session-rename-dialog';

type Page = {
  sessions: Session[];
  nextCursor: string | null;
  employeeGroups?: EmployeeSessionGroup[];
  employees?: Record<
    string,
    { nextCursor: string | null; loading: boolean; error: string }
  >;
};
export type SessionChangeReceipt = (
  session: Session,
  change?: { title: string },
) => boolean;

export function useSessionArchive({
  workspace,
  headers,
  onUpdated,
  captureSessionChange,
  onActivities,
  selectedSession,
  initialFilter = 'default',
  includeArchivedEmployeeHistory = false,
  onShowArchived,
  entry,
  lifetime,
  archiveActiveSession,
  listRoot,
  onAuthenticationRequired,
  acceptSessionChangeReply,
}: {
  onAuthenticationRequired?: () => void;
  acceptSessionChangeReply?: ((reply: Response) => Response) | undefined;
  listRoot?: React.RefObject<HTMLElement | null>;
  selectedSession?: Session;
  workspace: Workspace | null;
  headers: Record<string, string>;
  onUpdated: (
    session: Session,
    change?: { title: string },
  ) => void | Promise<void>;
  captureSessionChange?: (id: string) => SessionChangeReceipt;
  onActivities: (sessions: SessionActivity[], scope: string) => void;
  initialFilter?: ArchivedFilter;
  includeArchivedEmployeeHistory?: boolean;
  onShowArchived?: () => void;
  entry?: '4.0';
  lifetime?: AbortSignal;
  archiveActiveSession?: (
    id: string,
    stopActivity: boolean,
  ) => Promise<Response> | undefined;
}) {
  const scope = `${workspace?.organizationId}/${workspace?.workspaceId}/${workspace?.viewerId}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [filter, setFilter] = useState<ArchivedFilter>(initialFilter);
  const archiveQuery = useMemo(
    () => ({
      archived: filter === 'only' ? 'only' : String(filter === 'show'),
      ...(includeArchivedEmployeeHistory && {
        includeArchivedEmployeeHistory: 'true',
      }),
    }),
    [filter, includeArchivedEmployeeHistory],
  );
  const [page, setPage] = useState<
    (Page & { scope: string; filter: ArchivedFilter }) | null
  >(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [rename, setRename] = useState<{
    scope: string;
    sessionId: string;
    title: string;
    returnFocus?: () => void;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [loadError, setLoadError] = useState<{
    scope: string;
    filter: ArchivedFilter;
    message: string;
  } | null>(null);
  const [request, setRequest] = useState<SessionArchiveConfirmRequest | null>(
    null,
  );
  const [toast, setToast] = useState<
    (RowToastState & { employeeId?: string }) | null
  >(null);
  const generation = useRef(0);
  const employeeRequests = useRef(new Map<string, symbol>());
  const pending = useRef(new Map<string, symbol>());
  const [archiving, setArchiving] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const documentScope = headers['x-allrice-account-id'] ?? scope;
  const currentDocument = useRef(documentScope);
  currentDocument.current = documentScope;
  const toastSeq = useRef(0);
  const workspaceId = workspace?.workspaceId;
  const refreshKey = workspace?.sessions
    .map(
      (s) =>
        `${s.id}/${s.archivedAt}/${s.pinnedAt}/${s.updatedAt}/${s.running}/${s.activeRunIds?.join()}/${s.pendingInteraction}`,
    )
    .join(',');
  const load = useCallback(
    async (cursor?: string) => {
      if (!workspaceId || (entry && initialFilter === 'default')) return;
      const cached = pageRef.current;
      const previous =
        cached?.scope === scope && cached.filter === filter ? cached : null;
      const ticket = ++generation.current;
      const current = () =>
        ticket === generation.current && currentScope.current === scope;
      employeeRequests.current.clear();
      setPage((old) =>
        old
          ? {
              ...old,
              employees: Object.fromEntries(
                Object.entries(old.employees ?? {}).map(([id, item]) => [
                  id,
                  { ...item, loading: false },
                ]),
              ),
            }
          : old,
      );
      setLoading(true);
      setError('');
      try {
        const query = new URLSearchParams({
          workspaceId,
          ...archiveQuery,
          ...(entry && { entry }),
        });
        if (cursor) query.set('cursor', cursor);
        const response = await fetch(`/api/v1/sessions?${query}`, {
          headers,
          cache: 'no-store',
          signal: lifetime,
        });
        // readJson can navigate on 401 before reading the response body.
        if (!current()) return;
        const result = await readJson<Page>(response, {
          onAuthenticationRequired,
        });
        if (!current()) return;
        if (!Array.isArray(result.sessions))
          throw new Error('工作记录响应无效，请重试');
        // The global first page may contain only the busiest employee. Refresh
        // previously loaded employee pages in the background and publish them
        // together, so focus/run updates never erase a visible employee list.
        // Re-read rows instead of keeping an unbounded stale cache: archives,
        // removals and pagination cursors must still reflect the server.
        const refreshed = cursor
          ? []
          : await Promise.all(
              Object.keys(previous?.employees ?? {}).map(async (employeeId) => {
                const before = previous!.sessions.filter(
                  (s) => sessionEmployeeKey(s) === employeeId,
                );
                const total = result.employeeGroups?.find(
                  (g) => sessionEmployeeKey(g) === employeeId,
                )?.count;
                if (result.employeeGroups && !total) return null;
                const sessions: Session[] = [];
                let nextCursor: string | null = null;
                do {
                  const employeeQuery = new URLSearchParams(query);
                  employeeQuery.set('employeeInstanceId', employeeId);
                  if (nextCursor) employeeQuery.set('cursor', nextCursor);
                  const response = await fetch(
                    `/api/v1/sessions?${employeeQuery}`,
                    { headers, cache: 'no-store', signal: lifetime },
                  );
                  if (!current()) return null;
                  const next = await readJson<Page>(response, {
                    onAuthenticationRequired,
                  });
                  if (!current()) return null;
                  if (
                    !Array.isArray(next.sessions) ||
                    next.sessions.some(
                      (s) => sessionEmployeeKey(s) !== employeeId,
                    ) ||
                    (next.nextCursor && next.nextCursor === nextCursor)
                  )
                    throw new Error('工作记录响应无效，请重试');
                  sessions.push(...next.sessions);
                  nextCursor = next.nextCursor;
                } while (nextCursor && sessions.length < before.length);
                return {
                  employeeId,
                  sessions,
                  pagination: { nextCursor, loading: false, error: '' },
                };
              }),
            );
        if (!current()) return;
        // Replace both projections with current server facts. Never union an
        // old running=true into a terminal read or discard a successor Run.
        onActivities(
          [
            ...result.sessions,
            ...refreshed.flatMap((item) => item?.sessions ?? []),
          ]
            .filter((session) => Array.isArray(session.activeRunIds))
            .map(({ id, running, activeRunIds, pendingInteraction }) => ({
              id,
              running,
              activeRunIds,
              pendingInteraction,
            })),
          scope,
        );
        setLoadError(null);
        setPage((old) => {
          const before =
            cursor && old?.scope === scope && old.filter === filter
              ? old.sessions
              : [];
          return {
            scope,
            filter,
            nextCursor: result.nextCursor,
            employeeGroups: result.employeeGroups,
            employees: cursor
              ? previous?.employees
              : Object.fromEntries(
                  refreshed.flatMap((item) =>
                    item ? [[item.employeeId, item.pagination]] : [],
                  ),
                ),
            sessions: [
              ...new Map(
                [
                  ...before,
                  ...result.sessions.filter(
                    (s) =>
                      !refreshed.some(
                        (item) => item?.employeeId === sessionEmployeeKey(s),
                      ),
                  ),
                  ...refreshed.flatMap((item) => item?.sessions ?? []),
                ].map((s) => [s.id, s]),
              ).values(),
            ],
          };
        });
      } catch (cause) {
        if (current())
          setLoadError({
            scope,
            filter,
            message:
              cause instanceof Error ? cause.message : '工作记录加载失败',
          });
      } finally {
        if (ticket === generation.current) setLoading(false);
      }
    },
    [
      filter,
      headers,
      scope,
      workspaceId,
      onActivities,
      entry,
      initialFilter,
      archiveQuery,
      lifetime,
    ],
  );
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [load, refreshKey]);
  useEffect(() => {
    setPage(null);
    setRequest(null);
    setRename(null);
    setEditing(null);
    setCopied(false);
    setToast(null);
    setError('');
    setLoadError(null);
    pending.current.clear();
    setFilter(initialFilter);
  }, [scope, initialFilter]);
  useEffect(() => {
    const refresh = () => {
      void load();
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [load]);
  const listed =
    page?.scope === scope && page.filter === filter
      ? page.sessions.map((s) => ({
          ...workspace?.sessions.find((item) => item.id === s.id),
          ...s,
        }))
      : (workspace?.sessions ?? []).filter(
          (s) =>
            filter === 'show' ||
            (filter === 'only' ? !!s.archivedAt : !s.archivedAt),
        );
  // A selected deep link can be older than the first server page. Keep its
  // already-authorized snapshot visible without treating the page as a full index.
  const sessions =
    selectedSession &&
    !listed.some((s) => s.id === selectedSession.id) &&
    (filter === 'show' ||
      (filter === 'only'
        ? !!selectedSession.archivedAt
        : !selectedSession.archivedAt))
      ? [selectedSession, ...listed]
      : listed;
  const currentPage =
    page?.scope === scope && page.filter === filter ? page : null;
  const cursorFor = (employeeId: string) => {
    const employeePage = currentPage?.employees?.[employeeId];
    if (employeePage) return employeePage.nextCursor;
    const total = currentPage?.employeeGroups
      ? (currentPage.employeeGroups.find(
          (g) => sessionEmployeeKey(g) === employeeId,
        )?.count ?? 0)
      : undefined;
    const loaded =
      currentPage?.sessions.filter((s) => sessionEmployeeKey(s) === employeeId)
        .length ?? 0;
    return total !== undefined && total <= loaded
      ? null
      : currentPage?.nextCursor;
  };
  async function loadMore(employeeId: string, fromStart = false) {
    const cursor = fromStart ? undefined : cursorFor(employeeId);
    if (
      !workspaceId ||
      (entry && initialFilter === 'default') ||
      loading ||
      (!fromStart && !cursor) ||
      employeeRequests.current.has(employeeId)
    )
      return;
    const ticket = generation.current;
    const request = Symbol();
    employeeRequests.current.set(employeeId, request);
    const current = () =>
      ticket === generation.current &&
      currentScope.current === scope &&
      employeeRequests.current.get(employeeId) === request;
    const update = (
      next: { nextCursor: string | null; loading: boolean; error: string },
      added: Session[] = [],
    ) => {
      if (!current()) return;
      setPage((old) =>
        old?.scope === scope && old.filter === filter
          ? {
              ...old,
              sessions: [
                ...new Map(
                  [...old.sessions, ...added].map((s) => [s.id, s]),
                ).values(),
              ],
              employees: { ...old.employees, [employeeId]: next },
            }
          : old,
      );
    };
    update({ nextCursor: cursor ?? null, loading: true, error: '' });
    try {
      const query = new URLSearchParams({
        workspaceId,
        employeeInstanceId: employeeId,
        ...archiveQuery,
        ...(entry && { entry }),
      });
      if (cursor) query.set('cursor', cursor);
      const response = await fetch(`/api/v1/sessions?${query}`, {
        headers,
        cache: 'no-store',
        signal: lifetime,
      });
      if (!current()) return;
      const result = await readJson<Page>(response, {
        onAuthenticationRequired,
      });
      if (!current()) return;
      if (
        !Array.isArray(result.sessions) ||
        result.sessions.some((s) => sessionEmployeeKey(s) !== employeeId)
      )
        throw new Error('工作记录响应无效，请重试');
      update(
        { nextCursor: result.nextCursor, loading: false, error: '' },
        result.sessions,
      );
      if (current())
        onActivities(
          result.sessions
            .filter((session) => Array.isArray(session.activeRunIds))
            .map(({ id, running, activeRunIds, pendingInteraction }) => ({
              id,
              running,
              activeRunIds,
              pendingInteraction,
            })),
          scope,
        );
    } catch (cause) {
      update({
        nextCursor: cursor ?? null,
        loading: false,
        error: cause instanceof Error ? cause.message : '工作记录加载失败',
      });
    } finally {
      if (current()) employeeRequests.current.delete(employeeId);
    }
  }
  function updateUrl(id: string, employeeId?: string) {
    const row = sessions.find((item) => item.id === id);
    const target = employeeId ?? (row ? sessionEmployeeKey(row) : undefined);
    const query = new URLSearchParams({ workspaceId: workspaceId ?? '' });
    if (entry && target) {
      query.set('entry', entry);
      query.set('employeeInstanceId', target);
    }
    if (entry && !target) throw Error('无法读取对话，请刷新后重试。');
    return `/api/v1/sessions/${encodeURIComponent(id)}?${query}`;
  }
  async function mutate(
    sessionId: string,
    archived: boolean,
    stopActivity = false,
    employeeId?: string,
    displayTitle?: string,
  ) {
    if (!workspaceId || pending.current.has(sessionId)) return;
    const operation = Symbol();
    pending.current.set(sessionId, operation);
    if (archived)
      setArchiving((old) => new Map(old).set(sessionId, documentScope));
    setError('');
    const current = () =>
      !lifetime?.aborted &&
      currentScope.current === scope &&
      currentDocument.current === documentScope;
    const matches = (session?: Session): session is Session =>
      session?.id === sessionId &&
      Boolean(session.archivedAt) === archived &&
      (!entry || session.ownerId === workspace?.viewerId);
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    try {
      const applyReceipt = captureSessionChange?.(sessionId);
      const handedOff = archived
        ? archiveActiveSession?.(sessionId, stopActivity)
        : undefined;
      const url = handedOff ? undefined : updateUrl(sessionId, employeeId);
      if (url) settle = beginEmployeePageWrite(document);
      let session: Session | undefined;
      try {
        const response = await (handedOff ??
          fetch(url!, {
            method: 'PATCH',
            headers: { ...headers, 'content-type': 'application/json' },
            signal: lifetime,
            body: JSON.stringify({
              archived,
              ...(stopActivity ? { stopActivity: true } : {}),
            }),
          }));
        if (!current()) return;
        acceptSessionChangeReply?.(response);
        confirmed = response.status >= 400 && response.status < 500;
        if (response.status === 409) {
          const body = await response.json();
          if (!current()) return;
          if (body.error?.code === 'SESSION_ACTIVE') {
            setRequest({
              sessionId,
              displayTitle:
                displayTitle ||
                sessions.find((row) => row.id === sessionId)?.title ||
                '当前对话',
              activity: body.error.activity,
            });
            return;
          }
          throw new Error(body.error?.message ?? '归档失败');
        }
        const result = await readJson<{ session: Session }>(response, {
          onAuthenticationRequired,
        });
        if (!matches(result.session))
          throw new Error('工作记录响应无效，请重试');
        session = result.session;
      } catch (reason) {
        if (!current()) return;
        if (!entry || !url || confirmed) throw reason;
        // An interrupted write can already have committed. Read the same
        // authorized record and do not repeat the mutation.
        const receipt = await fetch(url, {
          headers,
          cache: 'no-store',
          signal: lifetime,
        });
        if (!current()) return;
        acceptSessionChangeReply?.(receipt);
        const { history } = await readJson<{ history?: { session?: Session } }>(
          receipt,
          {
            onAuthenticationRequired,
          },
        );
        if (!current()) return;
        if (!matches(history?.session)) throw reason;
        session = history.session;
      }
      confirmed = true;
      if (handedOff || !current() || applyReceipt?.(session) === false) return;
      generation.current++;
      employeeRequests.current.clear();
      setPage((old) =>
        old?.scope === scope
          ? {
              ...old,
              sessions: old.sessions.map((s) =>
                s.id === sessionId
                  ? {
                      ...s,
                      ...session,
                      running: false,
                      activeRunIds: [],
                      pendingInteraction: undefined,
                    }
                  : s,
              ),
            }
          : old,
      );
      if (archived)
        setToast({
          kind: stopActivity ? 'stoppedAndArchived' : 'archived',
          sessionId,
          ...(entry && { employeeId: sessionEmployeeKey(session) }),
          seq: ++toastSeq.current,
        });
      if (entry) {
        void Promise.resolve()
          .then(() => !applyReceipt && onUpdated(session))
          .then(() => {
            if (current()) void load();
          })
          .catch(() => {});
      } else {
        await onUpdated(session);
        if (current()) await load();
      }
    } finally {
      settle?.(confirmed);
      if (pending.current.get(sessionId) === operation) {
        pending.current.delete(sessionId);
        if (archived)
          setArchiving((old) => {
            const next = new Map(old);
            next.delete(sessionId);
            return next;
          });
      }
    }
  }
  const act = (
    id: string,
    archived: boolean,
    employeeId?: string,
    displayTitle?: string,
  ) => {
    void mutate(id, archived, false, employeeId, displayTitle).catch(
      (cause) => {
        if (!lifetime?.aborted && currentScope.current === scope)
          setError(cause instanceof Error ? cause.message : '归档操作失败');
      },
    );
  };
  async function editSession(
    id: string,
    update: { pinned?: boolean; title?: string },
  ) {
    if (!workspaceId || pending.current.has(id)) return false;
    const operation = Symbol();
    pending.current.set(id, operation);
    setEditing(id);
    setError('');
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    try {
      const applyReceipt = captureSessionChange?.(id);
      const url = updateUrl(id);
      settle = beginEmployeePageWrite(document);
      const response = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        signal: lifetime,
        body: JSON.stringify(update),
      });
      if (lifetime?.aborted || currentScope.current !== scope) return false;
      acceptSessionChangeReply?.(response);
      confirmed = response.status >= 400 && response.status < 500;
      const result = await readJson<{ session: Session }>(response, {
        onAuthenticationRequired,
      });
      confirmed =
        result.session?.id === id &&
        (update.title === undefined || result.session.title === update.title) &&
        (update.pinned === undefined ||
          Boolean(result.session.pinnedAt) === update.pinned);
      if (!confirmed) throw new Error('工作记录响应无效，请重试');
      if (lifetime?.aborted || currentScope.current !== scope) return false;
      generation.current++;
      const change =
        update.title === undefined ? undefined : { title: update.title };
      if (applyReceipt) {
        if (!applyReceipt(result.session, change)) return true;
      } else await onUpdated(result.session, change);
      if (lifetime?.aborted || currentScope.current !== scope) return false;
      setPage((old) =>
        old?.scope === scope
          ? {
              ...old,
              sessions: old.sessions.map((s) =>
                s.id === id ? { ...s, ...result.session } : s,
              ),
            }
          : old,
      );
      await load();
      return true;
    } catch (cause) {
      if (!lifetime?.aborted && currentScope.current === scope)
        setError(
          cause instanceof Error
            ? cause.message
            : '对话没有修改成功，请稍后再试',
        );
      return false;
    } finally {
      settle?.(confirmed);
      if (
        currentScope.current === scope &&
        pending.current.get(id) === operation
      ) {
        pending.current.delete(id);
        setEditing((current) => (current === id ? null : current));
      }
    }
  }
  async function copySessionId(id: string) {
    setError('');
    setCopied(false);
    try {
      await navigator.clipboard.writeText(id);
      if (currentScope.current === scope) setCopied(true);
    } catch {
      if (currentScope.current === scope)
        setError('复制失败，请检查浏览器剪贴板权限后重试');
    }
  }
  const archived = new Set(
    sessions.filter((s) => s.archivedAt).map((s) => s.id),
  );
  const renderActions: PropsRenderSlots<
    | 'sidebar.workspaces.session.menu.item'
    | 'sidebar.workspaces.session.row.action'
  >['renderSlot'] = (name, props, context) => {
    const session = sessions.find((s) => s.id === props.sessionId);
    if (
      (entry && session?.visibility !== 'private') ||
      ((entry || session?.ownerId) && session?.ownerId !== workspace?.viewerId)
    )
      return null;
    if (session && archiving.get(session.id) === documentScope) return null;
    const injected = {
      sessionId: props.sessionId,
      useArchived: <R,>(select: (value: ReadonlySet<string>) => R) =>
        select(archived),
      archiveSession: (id: string) =>
        act(id, true, undefined, props.displayTitle),
      unarchiveSession: (id: string) => act(id, false),
      t: (...labels: Parameters<typeof employeeTranslate>) =>
        entry && labels[0] === 'menu.unarchiveSession'
          ? '恢复对话'
          : employeeTranslate(...labels),
    };
    if (
      name === 'sidebar.workspaces.session.row.action' ||
      !context ||
      !session
    )
      return null;
    const closeMenu = () => context.hookContext[1](false);
    const readOnlyHistory =
      includeArchivedEmployeeHistory &&
      filter === 'only' &&
      !session.archivedAt;
    return (
      <>
        {!readOnlyHistory && !entry && !session.archivedAt ? (
          <MenuItemButton
            icon={<IconPinOutlineRegular size={14} />}
            disabled={editing === session.id}
            onSelect={() => {
              closeMenu();
              void editSession(session.id, { pinned: !session.pinnedAt });
            }}
          >
            {session.pinnedAt ? '取消置顶' : '置顶对话'}
          </MenuItemButton>
        ) : null}
        {!readOnlyHistory && (!entry || !session.archivedAt) && (
          <MenuItemButton
            icon={<IconEditOutlineRegular size={14} />}
            disabled={editing === session.id}
            onSelect={() => {
              const root =
                listRoot?.current ??
                document.getElementById('chat-sidebar') ??
                document;
              const row = root.querySelector<HTMLElement>(
                `[data-row-key="session:${CSS.escape(session.id)}"]`,
              );
              const label = employeeTranslate('actions.session.aria', {
                name: props.displayTitle,
              });
              const trigger = Array.from(
                row?.querySelectorAll('button') ?? [],
              ).find((button) => button.getAttribute('aria-label') === label);
              closeMenu();
              setError('');
              setRename({
                scope,
                sessionId: session.id,
                title: props.displayTitle || session.title,
                returnFocus: () => {
                  if (!row?.isConnected) return;
                  const newer = row.ownerDocument.activeElement?.closest(
                    '[aria-modal="true"]',
                  );
                  if (newer && !newer.contains(row)) return;
                  // The trailing menu is hidden until its row has hover or focus.
                  row.focus({ preventScroll: true });
                  trigger?.focus({ preventScroll: true });
                },
              });
            }}
          >
            重命名
          </MenuItemButton>
        )}
        {!readOnlyHistory && (
          <ArchiveSessionMenuItem
            {...injected}
            useMenuOpenState={() => context.hookContext}
          />
        )}
        {(!entry || readOnlyHistory) && (
          <MenuItemButton
            icon={<IconCopyOutlineRegular size={14} />}
            onSelect={() => {
              closeMenu();
              void copySessionId(session.id);
            }}
          >
            复制对话编号
          </MenuItemButton>
        )}
      </>
    );
  };
  return {
    sessions,
    isArchiving: (id: string) => archiving.get(id) === documentScope,
    acceptRuns: useCallback(
      (sessionId: string, runIds: string[]) => {
        if (!runIds.length || currentScope.current !== scope) return;
        const cached = pageRef.current;
        const pageRow =
          cached?.scope === scope && cached.filter === filter
            ? cached.sessions.find((row) => row.id === sessionId)
            : undefined;
        const workspaceRow = workspaceRef.current?.sessions.find(
          (row) => row.id === sessionId,
        );
        const activeRunIds = [
          ...new Set([
            ...(workspaceRow?.activeRunIds ?? []),
            ...(pageRow?.activeRunIds ?? []),
            ...runIds,
          ]),
        ].sort();
        const same = (row?: Session) =>
          !row ||
          (row.running && row.activeRunIds?.join() === activeRunIds.join());
        if (same(pageRow) && same(workspaceRow)) return;
        generation.current++;
        employeeRequests.current.clear();
        setLoading(false);
        const activity = {
          id: sessionId,
          activeRunIds,
          running: true,
          pendingInteraction:
            pageRow?.pendingInteraction ?? workspaceRow?.pendingInteraction,
        };
        onActivities([activity], scope);
        setPage((before) =>
          before?.scope === scope && before.filter === filter
            ? {
                ...before,
                sessions: before.sessions.map((row) =>
                  row.id === sessionId ? { ...row, ...activity } : row,
                ),
                employees: Object.fromEntries(
                  Object.entries(before.employees ?? {}).map(([id, value]) => [
                    id,
                    { ...value, loading: false },
                  ]),
                ),
              }
            : before,
        );
      },
      [scope, filter, onActivities],
    ),
    filter,
    setFilter,
    loading,
    error,
    loadError:
      loadError?.scope === scope && loadError.filter === filter
        ? loadError.message
        : '',
    reload: useCallback(() => load(), [load]),
    employeeGroups: currentPage?.employeeGroups,
    employeePages: currentPage?.employees,
    hasMore: (employeeId: string) => !!cursorFor(employeeId),
    loadPreview: (employeeId: string) => void loadMore(employeeId, true),
    loadMore: (employeeId: string) => void loadMore(employeeId),
    restore: (id: string) => act(id, false),
    renderActions,
    dialogOpen: rename !== null || request !== null,
    overlays: (
      <>
        {rename?.scope === scope ? (
          <SessionRenameDialog
            key={rename.sessionId}
            title={rename.title}
            returnFocus={rename.returnFocus}
            busy={editing === rename.sessionId}
            error={error}
            onClose={() => setRename(null)}
            onSubmit={async (title) => {
              if (await editSession(rename.sessionId, { title }))
                if (currentScope.current === scope)
                  setRename((current) => (current === rename ? null : current));
            }}
          />
        ) : null}
        {copied ? (
          <Toast
            text="已复制对话编号"
            tone="success"
            onDone={() => setCopied(false)}
          />
        ) : null}
        <SessionArchiveConfirmDialog
          useArchiveRequest={(select) => select(request)}
          settleSessionArchive={() => setRequest(null)}
          stopAndArchiveSession={(id) => mutate(id, true, true)}
          t={employeeTranslate}
        />
        <RowActionToast
          useToast={(select) => select(toast)}
          dismissToast={() => setToast(null)}
          undoArchive={(id) => act(id, false, toast?.employeeId)}
          showArchived={onShowArchived ?? (() => setFilter('only'))}
          t={employeeTranslate}
        />
      </>
    ),
  };
}
