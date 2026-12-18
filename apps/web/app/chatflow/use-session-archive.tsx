'use client';

import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import { requestFailureMessage } from '../../lib/chatflow/request-failure';
import { sessionEmployeeKey } from './employee-instances';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
import { readJson, requireChatflowSignIn } from './chatflow-utils';
import { SessionRenameDialog } from './session-rename-dialog';

type Page = {
  sessions: Session[];
  nextCursor: string | null;
  employeeGroups?: EmployeeSessionGroup[];
};
type EmployeePage = {
  nextCursor?: string | null;
  loading: boolean;
  error: string;
};
type LoadedPage = Page & {
  key: string;
  firstPage: Session[];
  employees?: Record<string, EmployeePage>;
};
type ArchiveDenial = { scope: string; status: number };
// A dispatched write can outlive its dialog. Share only the denial signal,
// never history rows, between mounted readers in the same login scope.
const archiveDenials = new EventTarget();

function mergeSessionRows(previous: Session[], current: Session[]) {
  return [
    ...new Map([...previous, ...current].map((row) => [row.id, row])).values(),
  ];
}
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
  enabled = true,
  employeeInstanceId,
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
  enabled?: boolean;
  employeeInstanceId?: string;
  onShowArchived?: () => void;
  entry?: '4.0';
  lifetime?: AbortSignal;
  archiveActiveSession?: (
    id: string,
    stopActivity: boolean,
  ) => Promise<Response> | undefined;
}) {
  const loginSessionId =
    workspace?.loginSessionId ?? headers['x-allrice-expected-session-id'];
  const scope = `${workspace?.organizationId}/${workspace?.workspaceId}/${workspace?.viewerId}/${loginSessionId}`;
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
  const [page, setPage] = useState<LoadedPage | null>(null);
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
    key: string;
    message: string;
    denied?: boolean;
  } | null>(null);
  const [request, setRequest] = useState<SessionArchiveConfirmRequest | null>(
    null,
  );
  const [toast, setToast] = useState<
    (RowToastState & { employeeId?: string }) | null
  >(null);
  const listRequest = useRef<{
    controller: AbortController;
    done: Promise<void>;
  } | null>(null);
  const employeeRequests = useRef(new Map<string, AbortController>());
  const pending = useRef(new Map<string, symbol>());
  const [archiving, setArchiving] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const documentScope = `${scope}/${headers['x-allrice-account-id'] ?? ''}`;
  const currentDocument = useRef(documentScope);
  currentDocument.current = documentScope;
  const toastSeq = useRef(0);
  const workspaceId = workspace?.workspaceId;
  const readKey = JSON.stringify([
    documentScope,
    filter,
    includeArchivedEmployeeHistory,
    employeeInstanceId,
    entry,
  ]);
  const canRead =
    enabled && !!workspaceId && !(entry && initialFilter === 'default');
  const mounted = useRef(false);
  const activeRead = useRef<string | null>(null);
  const revoked = useRef<string | null>(null);
  const accessEpoch = useRef(0);
  const ports = useRef({ headers, onActivities, onAuthenticationRequired });
  ports.current = { headers, onActivities, onAuthenticationRequired };
  const refreshKey = canRead
    ? workspace?.sessions
        .map(
          (s) =>
            `${s.id}/${s.archivedAt}/${s.pinnedAt}/${s.updatedAt}/${s.running}/${s.activeRunIds?.join()}/${s.pendingInteraction}`,
        )
        .join(',')
    : undefined;

  const cancelReads = useCallback(() => {
    listRequest.current?.controller.abort();
    listRequest.current = null;
    for (const request of employeeRequests.current.values()) request.abort();
    employeeRequests.current.clear();
  }, []);
  const invalidateReads = useCallback(() => {
    cancelReads();
    setLoading(false);
    setPage((old) =>
      old?.employees
        ? {
            ...old,
            employees: Object.fromEntries(
              Object.entries(old.employees).map(([id, value]) => [
                id,
                { ...value, loading: false },
              ]),
            ),
          }
        : old,
    );
  }, [cancelReads]);
  const clearAccess = useCallback(
    (status: number) => {
      revoked.current = documentScope;
      accessEpoch.current++;
      cancelReads();
      setPage(null);
      setLoading(false);
      setError('');
      setRequest(null);
      setRename(null);
      setToast(null);
      setCopied(false);
      setLoadError({
        scope: documentScope,
        key: activeRead.current ?? '',
        message: requestFailureMessage({ status }),
        denied: true,
      });
    },
    [cancelReads, documentScope],
  );
  useLayoutEffect(() => {
    mounted.current = true;
    const receive = (event: Event) => {
      const denial = (event as CustomEvent<ArchiveDenial>).detail;
      if (denial.scope === scope) clearAccess(denial.status);
    };
    if (includeArchivedEmployeeHistory)
      archiveDenials.addEventListener('denied', receive);
    return () => {
      mounted.current = false;
      archiveDenials.removeEventListener('denied', receive);
    };
  }, [scope, clearAccess, includeArchivedEmployeeHistory]);
  useLayoutEffect(() => {
    activeRead.current = canRead ? readKey : null;
    return () => {
      activeRead.current = null;
      cancelReads();
    };
  }, [canRead, readKey, lifetime, cancelReads]);
  const rejectAccess = useCallback(
    (status: number, acceptReply?: () => void) => {
      if (status !== 401 && status !== 403 && status !== 404) return false;
      // A filtered URL alone cannot establish the extent of revocation.
      if (includeArchivedEmployeeHistory)
        archiveDenials.dispatchEvent(
          new CustomEvent<ArchiveDenial>('denied', {
            detail: { scope, status },
          }),
        );
      else if (mounted.current) clearAccess(status);
      // Retire the account document before the generic sign-in fallback. The
      // account callback may abort and throw after hiding the old document.
      acceptReply?.();
      if (status === 401)
        (ports.current.onAuthenticationRequired ?? requireChatflowSignIn)();
      return true;
    },
    [scope, includeArchivedEmployeeHistory, clearAccess],
  );
  function acceptWriteReply(response: Response) {
    const accept = () => acceptSessionChangeReply?.(response);
    if (includeArchivedEmployeeHistory && rejectAccess(response.status, accept))
      return false;
    accept();
    return true;
  }
  const readPage = useCallback(
    async (
      controller: AbortController,
      current: () => boolean,
      employeeId?: string,
      cursor?: string,
    ) => {
      const query = new URLSearchParams({
        workspaceId: workspaceId ?? '',
        ...archiveQuery,
        ...(entry && { entry }),
        ...(employeeId && { employeeInstanceId: employeeId }),
        ...(cursor && { cursor }),
      });
      const response = await fetch(`/api/v1/sessions?${query}`, {
        headers: loginSessionId
          ? {
              ...ports.current.headers,
              'x-allrice-expected-session-id': loginSessionId,
            }
          : ports.current.headers,
        cache: 'no-store',
        signal: lifetime
          ? AbortSignal.any([controller.signal, lifetime])
          : controller.signal,
      });
      if (!current() || rejectAccess(response.status)) return;
      const result = await readJson<Page>(response, { read: true });
      if (!current()) return;
      if (
        !result ||
        !Array.isArray(result.sessions) ||
        (result.employeeGroups !== undefined &&
          !Array.isArray(result.employeeGroups)) ||
        (employeeId &&
          result.sessions.some(
            (row) => sessionEmployeeKey(row) !== employeeId,
          )) ||
        (cursor && result.nextCursor === cursor)
      )
        throw new Error('工作记录响应无效，请重试');
      return result;
    },
    [workspaceId, archiveQuery, entry, loginSessionId, lifetime, rejectAccess],
  );
  const publishActivities = useCallback(
    (sessions: Session[]) =>
      ports.current.onActivities(
        sessions
          .filter((row) => Array.isArray(row.activeRunIds))
          .map(({ id, running, activeRunIds, pendingInteraction }) => ({
            id,
            running,
            activeRunIds,
            pendingInteraction,
          })),
        scope,
      ),
    [scope],
  );
  const load = useCallback(() => {
    if (
      !mounted.current ||
      !canRead ||
      activeRead.current !== readKey ||
      lifetime?.aborted
    )
      return;
    if (listRequest.current) return listRequest.current.done;

    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      !lifetime?.aborted &&
      activeRead.current === readKey;
    setLoading(true);
    setError('');
    const done = (async () => {
      try {
        const result = await readPage(controller, current, employeeInstanceId);
        if (!result || !current()) return;
        publishActivities(result.sessions);
        if (revoked.current === documentScope) revoked.current = null;
        setLoadError(null);
        setPage((old) => {
          const first = { ...result, key: readKey, firstPage: result.sessions };
          if (old?.key !== readKey) return first;
          if (!result.employeeGroups) {
            // The narrow query has no counts. Its ordered first page and
            // boundary must still match before an existing tail can continue.
            const samePrefix =
              result.nextCursor &&
              old.nextCursor === result.nextCursor &&
              result.sessions.length === old.firstPage.length &&
              result.sessions.every(
                (row, index) => row.id === old.firstPage[index]?.id,
              );
            return samePrefix
              ? {
                  ...first,
                  employees: old.employees,
                  sessions: mergeSessionRows(old.sessions, result.sessions),
                }
              : first;
          }
          const counts = new Map(
            old.employeeGroups?.map((group) => [
              sessionEmployeeKey(group),
              group.count,
            ]),
          );
          const employees: Record<string, EmployeePage> = {};
          const retained = new Set<string>();
          for (const group of result.employeeGroups) {
            const id = sessionEmployeeKey(group);
            const previous = old.employees?.[id];
            if (previous && counts.get(id) === group.count) {
              employees[id] = previous;
              if (previous.nextCursor !== undefined || previous.loading)
                retained.add(id);
            } else {
              // Changed groups can load their first page on demand. Keep a
              // pagination entry so the sidebar does not auto-fetch on focus.
              employees[id] = {
                loading: false,
                error: '',
              };
            }
          }
          return {
            ...first,
            employees,
            sessions: mergeSessionRows(
              old.sessions.filter((row) =>
                retained.has(sessionEmployeeKey(row)),
              ),
              result.sessions,
            ),
          };
        });
      } catch (cause) {
        if (current())
          setLoadError((old) =>
            old?.denied && old.scope === documentScope
              ? old
              : {
                  scope: documentScope,
                  key: readKey,
                  message:
                    cause instanceof Error ? cause.message : '工作记录加载失败',
                },
          );
      } finally {
        if (listRequest.current?.controller === controller) {
          listRequest.current = null;
          if (current()) setLoading(false);
        }
      }
    })();
    listRequest.current = { controller, done };
    return done;
  }, [
    canRead,
    readKey,
    lifetime,
    readPage,
    employeeInstanceId,
    publishActivities,
    documentScope,
  ]);

  useEffect(() => {
    if (!canRead) {
      setPage(null);
      setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    if (!canRead) return;
    const refresh = () => void load();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [canRead, load]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    setRequest(null);
    setRename(null);
    setEditing(null);
    setCopied(false);
    setToast(null);
    setError('');
    pending.current.clear();
    setArchiving(new Map());
    setFilter(initialFilter);
  }, [scope, initialFilter]);

  const currentLoadError =
    loadError?.scope === documentScope &&
    (loadError.denied || loadError.key === readKey)
      ? loadError
      : null;
  const denied = Boolean(currentLoadError?.denied);
  const currentPage = canRead && !denied && page?.key === readKey ? page : null;
  const listed = denied
    ? []
    : includeArchivedEmployeeHistory
      ? (currentPage?.sessions ?? [])
      : currentPage
        ? currentPage.sessions.map((s) => ({
            ...workspace?.sessions.find((item) => item.id === s.id),
            ...s,
          }))
        : (workspace?.sessions ?? []).filter(
            (s) =>
              filter === 'show' ||
              (filter === 'only' ? !!s.archivedAt : !s.archivedAt),
          );
  // The main navigation can keep its already-authorized selection. Archive
  // history must only use rows returned by its own current list request.
  const sessions =
    !denied &&
    !includeArchivedEmployeeHistory &&
    selectedSession &&
    !listed.some((s) => s.id === selectedSession.id) &&
    (filter === 'show' ||
      (filter === 'only'
        ? !!selectedSession.archivedAt
        : !selectedSession.archivedAt))
      ? [selectedSession, ...listed]
      : listed;
  const hasMore = (employeeId: string) => {
    const employeePage = currentPage?.employees?.[employeeId];
    if (employeePage?.nextCursor !== undefined)
      return !!employeePage.nextCursor;
    if (!currentPage?.employeeGroups) return !!currentPage?.nextCursor;
    const total =
      currentPage.employeeGroups.find(
        (g) => sessionEmployeeKey(g) === employeeId,
      )?.count ?? 0;
    const loaded = currentPage.sessions.filter(
      (s) => sessionEmployeeKey(s) === employeeId,
    ).length;
    return total > loaded;
  };
  async function loadMore(employeeId: string, fromStart = false) {
    if (
      !currentPage ||
      activeRead.current !== readKey ||
      revoked.current === documentScope ||
      listRequest.current ||
      lifetime?.aborted ||
      (!fromStart && !hasMore(employeeId)) ||
      employeeRequests.current.has(employeeId)
    )
      return;
    const pagination = currentPage.employees?.[employeeId];
    const cursor = fromStart
      ? undefined
      : pagination
        ? pagination.nextCursor
        : currentPage.nextCursor;
    const controller = new AbortController();
    employeeRequests.current.set(employeeId, controller);
    const current = () =>
      !controller.signal.aborted &&
      !lifetime?.aborted &&
      activeRead.current === readKey;
    const loadingPage: EmployeePage = {
      nextCursor: cursor ?? undefined,
      loading: true,
      error: '',
    };
    setPage((old) =>
      old?.key === readKey &&
      old.employees?.[employeeId] === pagination &&
      (pagination || old.firstPage === currentPage.firstPage)
        ? { ...old, employees: { ...old.employees, [employeeId]: loadingPage } }
        : old,
    );
    const update = (next: EmployeePage, added: Session[] = []) => {
      setPage((old) =>
        old?.key === readKey && old.employees?.[employeeId] === loadingPage
          ? {
              ...old,
              sessions: mergeSessionRows(old.sessions, added),
              employees: { ...old.employees, [employeeId]: next },
            }
          : old,
      );
    };
    try {
      const result = await readPage(
        controller,
        current,
        employeeId,
        cursor ?? undefined,
      );
      if (!result || !current()) return;
      update(
        { nextCursor: result.nextCursor, loading: false, error: '' },
        result.sessions,
      );
      publishActivities(result.sessions);
    } catch (cause) {
      if (current())
        update({
          nextCursor: cursor ?? undefined,
          loading: false,
          error: cause instanceof Error ? cause.message : '工作记录加载失败',
        });
    } finally {
      if (employeeRequests.current.get(employeeId) === controller)
        employeeRequests.current.delete(employeeId);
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
    const epoch = accessEpoch.current;
    pending.current.set(sessionId, operation);
    if (archived)
      setArchiving((old) => new Map(old).set(sessionId, documentScope));
    setError('');
    const sameContext = () =>
      !lifetime?.aborted && currentDocument.current === documentScope;
    const current = () =>
      sameContext() && pending.current.get(sessionId) === operation;
    // Revocation fences presentation, not the receipt of a dispatched write.
    // A later denial still has to invalidate reads started after an earlier one.
    const canPublishAfterWrite = () =>
      sameContext() && accessEpoch.current === epoch;
    const canPublish = () =>
      canPublishAfterWrite() && pending.current.get(sessionId) === operation;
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
        confirmed = response.status >= 400 && response.status < 500;
        if (!acceptWriteReply(response)) return;
        if (response.status === 409) {
          const body = await response.json();
          if (!canPublish()) return;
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
        if (!acceptWriteReply(receipt)) return;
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
      if (handedOff || !canPublish() || applyReceipt?.(session) === false)
        return;
      if (activeRead.current === readKey) invalidateReads();
      setPage((old) =>
        old?.key === readKey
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
          .then(
            () => canPublishAfterWrite() && !applyReceipt && onUpdated(session),
          )
          .then(() => {
            if (canPublishAfterWrite()) void load();
          })
          .catch(() => {});
      } else {
        await onUpdated(session);
        if (canPublish()) await load();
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
    const epoch = accessEpoch.current;
    void mutate(id, archived, false, employeeId, displayTitle).catch(
      (cause) => {
        if (
          !lifetime?.aborted &&
          currentDocument.current === documentScope &&
          accessEpoch.current === epoch
        )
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
    const epoch = accessEpoch.current;
    pending.current.set(id, operation);
    const current = () =>
      !lifetime?.aborted &&
      currentDocument.current === documentScope &&
      pending.current.get(id) === operation;
    const canPublish = () => current() && accessEpoch.current === epoch;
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
      if (!current()) return false;
      confirmed = response.status >= 400 && response.status < 500;
      if (!acceptWriteReply(response)) return false;
      const result = await readJson<{ session: Session }>(response, {
        onAuthenticationRequired,
      });
      confirmed =
        result.session?.id === id &&
        (update.title === undefined || result.session.title === update.title) &&
        (update.pinned === undefined ||
          Boolean(result.session.pinnedAt) === update.pinned);
      if (!confirmed) throw new Error('工作记录响应无效，请重试');
      if (!canPublish()) return false;
      if (activeRead.current === readKey) invalidateReads();
      const change =
        update.title === undefined ? undefined : { title: update.title };
      if (applyReceipt) {
        if (!applyReceipt(result.session, change)) return true;
      } else await onUpdated(result.session, change);
      if (!canPublish()) return false;
      setPage((old) =>
        old?.key === readKey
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
      if (canPublish())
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
    const epoch = accessEpoch.current;
    const current = () =>
      currentDocument.current === documentScope &&
      accessEpoch.current === epoch;
    setError('');
    setCopied(false);
    try {
      await navigator.clipboard.writeText(id);
      if (current()) setCopied(true);
    } catch {
      if (current()) setError('复制失败，请检查浏览器剪贴板权限后重试');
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
          cached?.key === readKey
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
        invalidateReads();
        const activity = {
          id: sessionId,
          activeRunIds,
          running: true,
          pendingInteraction:
            pageRow?.pendingInteraction ?? workspaceRow?.pendingInteraction,
        };
        onActivities([activity], scope);
        setPage((before) =>
          before?.key === readKey
            ? {
                ...before,
                sessions: before.sessions.map((row) =>
                  row.id === sessionId ? { ...row, ...activity } : row,
                ),
              }
            : before,
        );
      },
      [scope, readKey, onActivities, invalidateReads],
    ),
    filter,
    setFilter,
    loading: canRead && (loading || (!currentPage && !currentLoadError)),
    error,
    loadError: currentLoadError?.message ?? '',
    denied,
    reload: load,
    employeeGroups: currentPage?.employeeGroups,
    employeePages: currentPage?.employees,
    hasMore,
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
