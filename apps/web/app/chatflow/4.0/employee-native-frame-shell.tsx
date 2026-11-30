'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  defaultUserPreferences,
  type DEntryIdentity,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import {
  employeeEntryQuery,
  EmployeeEntryError,
  readEmployeeEntryIdentity,
} from '../../../lib/d-entry/entry-client';
import {
  emptyEmployeeFramePool,
  updateEmployeeFramePool,
  type EmployeeFrame,
  employeeFrameLimit,
} from '../../../lib/d-entry/employee-frame-pool';
import { createEmployeeMemoryPageWrites } from '../../../lib/memory/employee-memory-page-writes';
import {
  currentAppearance,
  reloadAppearance,
  setAppearance,
  subscribeAppearance,
} from '../../../lib/theme/appearance';
import {
  readWorkbenchAppearance,
  type WorkbenchCommand,
} from '../../../lib/d-entry/page-messages';
import {
  EmployeeOuterSidebar,
  type DirectoryPrincipal,
  type EmployeePrewarmTarget,
} from './employee-outer-sidebar';
import styles from './employee-native-page.module.css';

type Controller = {
  retire(): Promise<boolean>;
  refreshDirectory(): void;
  element(): HTMLIFrameElement | null;
  prewarmSource(): string | undefined;
  sealParkedIfIdle(): boolean;
  command(command: WorkbenchCommand): boolean;
  archive(id: string, stop: boolean): Promise<Response>;
  archiveEmployee(): void;
  select(selection: DEntrySelectionInput, reopen: boolean): void;
  selectRetained(selection: DEntrySelectionInput): boolean;
  restore(query: string): void;
};
type RecoverSelection = (signal: AbortSignal) => Promise<string | undefined>;

export type EmployeeFrameOwner = {
  visible(): boolean;
  interactive(): boolean;
  ready(): boolean;
  activate(
    query: string,
    loginSessionId: string | undefined,
    identity?: DEntryIdentity,
  ): void;
  register(controller: Controller): () => void;
  navigate(
    selection: DEntrySelectionInput,
    reopen: boolean,
    resumeEmployee: boolean,
  ): void;
  route(query: string, push?: boolean, creationRequestId?: string): void;
  retainedSelectionCurrent(selection: DEntrySelectionInput): boolean;
  retainedCreationCurrent(requestId: string): boolean;
  foregroundSelectionChanged(): void;
  directoryChanged(beforeReady?: boolean): void;
  workbenchState(state: Record<string, unknown>): void;
  reconnectSelection(): DEntrySelectionInput | undefined;
  workbenchReconnected(repair?: SidebarSelectionRepair): void;
  expectedLogin(): string | undefined;
  recordArchivedThread(threadId: string): void;
  wasThreadArchived(threadId: string): boolean;
  archived(path: string): void;
  resetLogin(): void;
  confirmLogin(): Promise<boolean>;
  revoked(recover?: RecoverSelection, preserveSlot?: boolean): void;
  bindMemoryWrites: ReturnType<typeof createEmployeeMemoryPageWrites>;
};

type SidebarSelectionRepair = {
  query: string;
  interrupted: DEntrySelectionInput;
};

type Intent = {
  selection: DEntrySelectionInput;
  query: string;
  reopen?: boolean;
  resumeEmployee?: boolean;
  fromHistory?: boolean;
};

type RetainedSelection = {
  id: number;
  intent: Intent;
  creationRequestId?: string;
  started?: boolean;
  confirmedQuery?: string;
  timer?: number;
};

const entryPath = '/chatflow/4.0';
const prewarmIdleDelay = 800;
const prewarmSpacing = 400;
const prewarmDwell = 275;
const prewarmTimeout = 25_000;

function subscribeVisibility(update: () => void) {
  document.addEventListener('visibilitychange', update);
  return () => document.removeEventListener('visibilitychange', update);
}
const documentVisible = () => document.visibilityState === 'visible';
const serverVisible = () => false;

export function readFrameIntent(query: string): Intent | undefined {
  try {
    return { selection: employeeEntryQuery(query, true).selection, query };
  } catch {
    return undefined;
  }
}

export function EmployeeNativeFrameShell({
  initial,
  outerSidebar = false,
  renderFrame,
  fallback,
}: {
  initial: Intent;
  outerSidebar?: boolean;
  renderFrame(
    frame: EmployeeFrame,
    owner: EmployeeFrameOwner,
    pendingArea: HTMLElement | null,
  ): ReactNode;
  fallback(
    state: 'warming' | 'failed' | 'unknown',
    stop?: () => void,
  ): ReactNode;
}) {
  const [pool, setPool] = useState(() =>
    updateEmployeeFramePool(emptyEmployeeFramePool(), {
      type: 'select',
      request: initial,
    }),
  );
  const current = useRef(pool);
  const lastIntent = useRef(initial);
  const retainedSelection = useRef<RetainedSelection | undefined>(undefined);
  const focusRetained = useRef<number | undefined>(undefined);
  const propQuery = useRef(initial.query);
  const directory = useRef(
    new Map<
      number,
      {
        controller: Controller;
        query: string;
        sessionId?: string;
        directoryRevision: number;
      }
    >(),
  );
  const [bindMemoryWrites] = useState(createEmployeeMemoryPageWrites);
  const [pendingArea, setPendingArea] = useState<HTMLElement | null>(null);
  const [unavailable, setUnavailable] = useState<'failed' | 'unknown'>(
    'failed',
  );
  const lifetime = useRef<AbortController | null>(null);
  const loginCheckSequence = useRef(0);
  const loginSessionId = useRef<string | undefined>(undefined);
  const replacingLogin = useRef(false);
  const leavingWorkspace = useRef<string | undefined>(undefined);
  const redirected = useRef(false);
  const rememberedFocus = useRef(new Map<number, HTMLElement>());
  const archivedThreads = useRef(new Set<string>());
  const selectionRevision = useRef(0);
  const pendingSelectionProof = useRef<number | undefined>(undefined);
  const directoryRevision = useRef(0);
  const directoryAnchor = useRef(initial.selection.employeeInstanceId);
  const [outerRevision, setOuterRevision] = useState(0);
  const [principal, setPrincipal] = useState<DirectoryPrincipal>();
  const [prewarmCatalog, setPrewarmTargets] = useState<{
    targets: readonly EmployeePrewarmTarget[];
    employeeCount: number;
  }>();
  const pageVisible = useSyncExternalStore(
    subscribeVisibility,
    documentVisible,
    serverVisible,
  );
  const [interest, setInterest] = useState<{
    employeeId: string;
    kind: 'pointer' | 'focus';
  }>();
  const prewarmed = useRef(new Set<string>());
  const attemptedInterest = useRef<typeof interest>(undefined);
  const lastForegroundAction = useRef(0);
  const pageLeaving = useRef(false);
  const principalRef = useRef<DirectoryPrincipal | undefined>(undefined);
  const [displayed, setDisplayed] = useState(initial.selection);
  const [drawer, setDrawer] = useState(false);
  const [blockedByDialog, setBlockedByDialog] = useState(false);
  const interactionBlocked = useRef(false);
  interactionBlocked.current = drawer || blockedByDialog;
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectionFailure, setSelectionFailure] = useState<'create' | 'open'>();
  const [workbenchRevision, setWorkbenchRevision] = useState(0);
  const settingsReturn = useRef<{ entry: number; target: HTMLElement } | null>(
    null,
  );
  const settingsWasOpen = useRef(false);
  const lastFocusedDocument = useRef<Document | undefined>(undefined);
  const appearanceWrites = useRef(Promise.resolve());
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    currentAppearance,
    () => null,
  );

  const update = useCallback(
    (action: Parameters<typeof updateEmployeeFramePool>[1]) => {
      const next = updateEmployeeFramePool(current.current, action);
      if (next !== current.current) {
        current.current = next;
        setPool(next);
      }
      return next;
    },
    [],
  );

  const pausePrewarm = useCallback(
    (selection?: DEntrySelectionInput) => {
      lastForegroundAction.current = performance.now();
      const slot = current.current.frames.find(
        (frame) => frame.backgroundSource && frame.phase === 'opening',
      );
      if (
        slot &&
        (slot.selection.workspaceId !== selection?.workspaceId ||
          slot.selection.employeeInstanceId !== selection?.employeeInstanceId)
      )
        update({ type: 'invalidate', id: slot.id });
    },
    [update],
  );

  function reportURL(query: string, push: boolean) {
    if (location.pathname !== entryPath || location.search === '?' + query)
      return;
    if (push) history.pushState(history.state, '', entryPath + '?' + query);
    else history.replaceState(history.state, '', entryPath + '?' + query);
  }

  const refreshDirectory = useCallback(
    (id: number) => {
      if (outerSidebar) return;
      const record = directory.current.get(id);
      if (
        record?.sessionId &&
        record.sessionId === loginSessionId.current &&
        !replacingLogin.current &&
        !leavingWorkspace.current
      ) {
        record.directoryRevision = directoryRevision.current;
        record.controller.refreshDirectory();
      }
    },
    [outerSidebar],
  );

  const invalidateDirectories = useCallback(() => {
    if (replacingLogin.current || leavingWorkspace.current) return;
    ++directoryRevision.current;
    if (outerSidebar) {
      setOuterRevision(directoryRevision.current);
      return;
    }
    for (const frame of current.current.frames)
      if (frame.phase === 'ready') refreshDirectory(frame.id);
  }, [outerSidebar, refreshDirectory]);

  const cancelRetainedSelection = useCallback((restoreHistory = false) => {
    const attempt = retainedSelection.current;
    window.clearTimeout(attempt?.timer);
    retainedSelection.current = undefined;
    if (
      attempt?.creationRequestId &&
      attempt.started &&
      !attempt.confirmedQuery
    )
      directory.current.get(attempt.id)?.controller.command({
        action: 'cancel-creation-selection',
      });
    if (
      restoreHistory &&
      attempt?.intent.fromHistory &&
      location.search === '?' + attempt.intent.query
    ) {
      const visible = current.current.visible;
      const record =
        visible === undefined ? undefined : directory.current.get(visible);
      if (record) reportURL(record.query, false);
    }
  }, []);

  const resetLogin = useCallback(() => {
    if (replacingLogin.current) return;
    replacingLogin.current = true;
    cancelRetainedSelection();
    if (outerSidebar) {
      principalRef.current = undefined;
      setPrincipal(undefined);
    }
    archivedThreads.current.clear();
    update({ type: 'reset' });
  }, [cancelRetainedSelection, outerSidebar, update]);

  const confirmLogin = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || replacingLogin.current) return false;
    const check = ++loginCheckSequence.current;
    const response = await fetch('/api/v1/auth/session', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
    });
    const value = response.ok ? await response.json() : undefined;
    if (signal.aborted || replacingLogin.current) return false;
    const expected = loginSessionId.current;
    if (
      response.status === 401 ||
      (expected &&
        typeof value?.context?.sessionId === 'string' &&
        value.context.sessionId !== expected)
    ) {
      if (check === loginCheckSequence.current) resetLogin();
      return false;
    }
    if (!response.ok || (expected && !value?.context?.sessionId))
      throw new EmployeeEntryError(response.status);
    return true;
  }, [resetLogin]);
  const onLoginChanged = useCallback(
    () => void confirmLogin().catch(() => {}),
    [confirmLogin],
  );

  const publish = useCallback(
    (id: number, intent: Intent, push: boolean) => {
      const record = directory.current.get(id);
      if (!record) return;
      if (intent.fromHistory) {
        record.controller.restore(intent.query);
        return;
      }
      reportURL(record.query, push);
      const selected = readFrameIntent(record.query);
      if (!selected) return;
      const target = intent.selection.threadId;
      if (outerSidebar) {
        directoryAnchor.current = selected.selection.employeeInstanceId;
        if (intent.resumeEmployee || !target) setDisplayed(selected.selection);
        record.controller.command({ action: 'conversation' });
      }
      if (
        intent.resumeEmployee ||
        (!outerSidebar && target && target === selected.selection.threadId)
      )
        return;
      const select = () =>
        record.controller.select(intent.selection, !!intent.reopen);
      select();
    },
    [outerSidebar],
  );

  const restoreVisibleRoute = useCallback(() => {
    const { visible, wanted } = current.current;
    if (visible === undefined || wanted) return;
    const record = directory.current.get(visible);
    const confirmed = record && readFrameIntent(record.query);
    if (!confirmed) return;
    lastIntent.current = confirmed;
    setDisplayed(confirmed.selection);
    reportURL(confirmed.query, false);
  }, []);

  const failRetainedSelection = useCallback(
    (attempt: RetainedSelection) => {
      if (retainedSelection.current !== attempt) return;
      cancelRetainedSelection();
      restoreVisibleRoute();
      setSelectionFailure(attempt.creationRequestId ? 'create' : 'open');
    },
    [cancelRetainedSelection, restoreVisibleRoute],
  );

  const promoteRetainedSelection = useCallback(
    (attempt: RetainedSelection) => {
      const query = attempt.confirmedQuery;
      const confirmed = query && readFrameIntent(query);
      if (!confirmed || interactionBlocked.current) return;
      void confirmLogin()
        .then((currentLogin) => {
          if (retainedSelection.current !== attempt) return;
          if (
            !currentLogin ||
            directory.current.get(attempt.id)?.query !== query ||
            !current.current.frames.some(
              ({ id, phase }) => id === attempt.id && phase === 'ready',
            )
          )
            return failRetainedSelection(attempt);
          if (interactionBlocked.current) return;
          const next = update({ type: 'select', request: confirmed });
          if (next.visible !== attempt.id || next.wanted)
            return failRetainedSelection(attempt);
          cancelRetainedSelection();
          lastIntent.current = confirmed;
          focusRetained.current = attempt.id;
          directoryAnchor.current = confirmed.selection.employeeInstanceId;
          setDisplayed(confirmed.selection);
          setSelectionFailure(undefined);
          reportURL(confirmed.query, !attempt.intent.fromHistory);
        })
        .catch(() => failRetainedSelection(attempt));
    },
    [cancelRetainedSelection, confirmLogin, failRetainedSelection, update],
  );

  const beginRetainedSelection = useCallback(
    (attempt: RetainedSelection) => {
      const record = directory.current.get(attempt.id);
      if (!record) return failRetainedSelection(attempt);
      void confirmLogin()
        .then((confirmed) => {
          if (retainedSelection.current !== attempt) return;
          if (
            !confirmed ||
            directory.current.get(attempt.id) !== record ||
            !current.current.frames.some(
              ({ id, phase }) => id === attempt.id && phase === 'ready',
            )
          )
            return failRetainedSelection(attempt);
          attempt.started = true;
          const started = attempt.creationRequestId
            ? record.controller.command({
                action: 'new-session',
                requestId: attempt.creationRequestId,
              })
            : record.controller.selectRetained(attempt.intent.selection);
          if (!started) return failRetainedSelection(attempt);
          attempt.timer = window.setTimeout(() => {
            if (retainedSelection.current !== attempt || attempt.confirmedQuery)
              return;
            if (attempt.creationRequestId) setSelectionFailure('open');
            else failRetainedSelection(attempt);
          }, 15_000);
        })
        .catch(() => failRetainedSelection(attempt));
    },
    [confirmLogin, failRetainedSelection],
  );

  useEffect(() => {
    const attempt = retainedSelection.current;
    if (!drawer && !blockedByDialog && attempt?.confirmedQuery)
      promoteRetainedSelection(attempt);
  }, [drawer, blockedByDialog, promoteRetainedSelection]);

  const request = useCallback(
    (intent: Intent) => {
      if (replacingLogin.current || leavingWorkspace.current) return;
      const preparing = retainedSelection.current;
      const cold = current.current.wanted;
      const creating = preparing?.creationRequestId
        ? preparing.intent.selection
        : cold && new URLSearchParams(cold.query).has('new')
          ? cold.selection
          : undefined;
      if (
        creating &&
        !intent.selection.threadId &&
        !intent.fromHistory &&
        !intent.reopen &&
        !intent.resumeEmployee &&
        intent.selection.workspaceId === creating.workspaceId &&
        intent.selection.employeeInstanceId === creating.employeeInstanceId
      )
        return;
      cancelRetainedSelection();
      setSelectionFailure(undefined);
      pausePrewarm(intent.selection);
      const revision = ++selectionRevision.current;
      const active = current.current.visible;
      if (outerSidebar && active !== undefined)
        directory.current.get(active)?.controller.command({
          action: 'cancel-creation-selection',
        });
      const select = () => {
        const pool = current.current;
        const { selection } = intent;
        const retained =
          outerSidebar &&
          (!intent.fromHistory || !!selection.threadId) &&
          !intent.resumeEmployee &&
          !intent.reopen &&
          pool.frames.find(
            (frame) =>
              frame.id !== pool.visible &&
              (frame.phase === 'ready' ||
                (frame.phase === 'opening' && frame.backgroundSource)) &&
              frame.selection.workspaceId === selection.workspaceId &&
              frame.selection.employeeInstanceId ===
                selection.employeeInstanceId,
          );
        if (retained) {
          // Keep the current conversation on screen until the retained pane
          // confirms its target thread or its correlated native creation.
          const attempt: RetainedSelection = {
            id: retained.id,
            intent,
            creationRequestId: selection.threadId
              ? undefined
              : crypto.randomUUID(),
          };
          retainedSelection.current = attempt;
          setDrawer(false);
          if (pool.wanted && pool.visible !== undefined) {
            const foreground = directory.current.get(pool.visible);
            const visible = foreground && readFrameIntent(foreground.query);
            if (visible) {
              lastIntent.current = visible;
              setDisplayed(visible.selection);
              update({ type: 'select', request: visible });
            }
          }
          if (retained.phase === 'ready') beginRetainedSelection(attempt);
          return;
        }
        lastIntent.current = intent;
        if (outerSidebar) {
          setDisplayed(intent.selection);
          setDrawer(false);
        }
        const previous = current.current.visible;
        const next = update({ type: 'select', request: intent });
        if (next.visible !== undefined && !next.wanted) {
          if (previous !== next.visible) refreshDirectory(next.visible);
          publish(next.visible, intent, previous !== next.visible);
        }
      };
      const threadId = intent.selection.threadId;
      if (!threadId || !archivedThreads.current.has(threadId)) return select();
      if (intent.resumeEmployee) {
        const { workspaceId, employeeInstanceId } = intent.selection;
        const selection = { workspaceId, employeeInstanceId };
        // An employee heading resumes the employee, even if its sidebar
        // snapshot still lists a now-archived first session.
        intent = {
          ...intent,
          selection,
          query: new URLSearchParams(selection).toString(),
          reopen: true,
        };
        return select();
      }
      const signal = lifetime.current?.signal;
      if (!signal) return;
      const stillCurrent = () =>
        !signal.aborted &&
        revision === selectionRevision.current &&
        !replacingLogin.current &&
        !leavingWorkspace.current;
      // History and retained sidebars can outlive a confirmed archive. An
      // explicit restore can make that same thread eligible again.
      pendingSelectionProof.current = revision;
      const finishProof = () => {
        if (pendingSelectionProof.current === revision)
          pendingSelectionProof.current = undefined;
      };
      void readEmployeeEntryIdentity(intent.selection, signal, 'execute').then(
        () => {
          finishProof();
          if (!stillCurrent()) return;
          archivedThreads.current.delete(threadId);
          select();
        },
        (error: unknown) => {
          finishProof();
          if (!stillCurrent()) return;
          if (error instanceof EmployeeEntryError && error.status === 401) {
            resetLogin();
            return;
          }
          restoreVisibleRoute();
          setSelectionFailure('open');
        },
      );
    },
    [
      beginRetainedSelection,
      cancelRetainedSelection,
      outerSidebar,
      pausePrewarm,
      publish,
      refreshDirectory,
      resetLogin,
      restoreVisibleRoute,
      update,
    ],
  );

  useEffect(() => {
    const signal = new AbortController();
    lifetime.current = signal;
    const onPop = () => {
      if (location.pathname !== entryPath) return;
      const intent = readFrameIntent(location.search.slice(1));
      if (intent) request({ ...intent, fromHistory: true });
    };
    window.addEventListener('popstate', onPop, { signal: signal.signal });
    return () => {
      signal.abort();
      lifetime.current = null;
      cancelRetainedSelection();
    };
  }, [cancelRetainedSelection, request]);

  useEffect(() => {
    if (propQuery.current !== initial.query) {
      propQuery.current = initial.query;
      request({ ...initial, fromHistory: true });
    }
  }, [initial, request]);

  const leaveWorkspace = useCallback(
    (path: string) => {
      leavingWorkspace.current = path;
      cancelRetainedSelection();
      update({ type: 'reset' });
    },
    [cancelRetainedSelection, update],
  );

  const saveAppearance = useCallback(
    (value: NonNullable<ReturnType<typeof readWorkbenchAppearance>>) => {
      const scope = principalRef.current;
      const signal = lifetime.current?.signal;
      if (!scope || !signal || signal.aborted || currentAppearance() === value)
        return;
      setAppearance(value);
      appearanceWrites.current = appearanceWrites.current
        .then(async () => {
          if (signal.aborted || principalRef.current !== scope) return;
          const response = await fetch('/api/v1/me/preferences', {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-allrice-expected-viewer-id': scope.viewerId,
              'x-allrice-expected-session-id': scope.loginSessionId,
            },
            body: JSON.stringify({ appearance: value }),
            signal,
          });
          if (
            (response.status === 401 || response.status === 409) &&
            !signal.aborted &&
            principalRef.current === scope &&
            !(await confirmLogin())
          )
            return;
          if (!response.ok) throw Error('Appearance was not saved');
        })
        .catch(() => {
          if (
            !signal.aborted &&
            principalRef.current === scope &&
            currentAppearance() === value
          )
            void reloadAppearance();
        });
    },
    [confirmLogin],
  );

  useEffect(() => {
    if (redirected.current) return;
    if (
      replacingLogin.current &&
      !pool.frames.some((frame) => frame.phase === 'closing')
    ) {
      redirected.current = true;
      location.replace(entryPath);
    } else if (leavingWorkspace.current && pool.frames.length === 0) {
      redirected.current = true;
      location.replace(leavingWorkspace.current);
    }
  }, [pool]);

  const driver = useMemo(
    () => ({
      visible(id: number) {
        return current.current.visible === id;
      },
      interactive(id: number) {
        const pool = current.current;
        return (
          pool.visible === id && !pool.wanted && !interactionBlocked.current
        );
      },
      ready(id: number) {
        return current.current.frames.some(
          (frame) => frame.id === id && frame.phase === 'ready',
        );
      },
      activate(
        id: number,
        query: string,
        sessionId: string | undefined,
        identity?: DEntryIdentity,
      ) {
        const record = directory.current.get(id);
        if (!record) return;
        if (
          sessionId &&
          loginSessionId.current &&
          loginSessionId.current !== sessionId
        ) {
          resetLogin();
          return;
        }
        loginSessionId.current ??= sessionId;
        record.sessionId = sessionId;
        record.query = query;
        const before = current.current;
        const previous = before.visible;
        const next = update({ type: 'ready', id });
        const attempt = retainedSelection.current;
        if (next !== before && attempt?.id === id && !attempt.started)
          beginRetainedSelection(attempt);
        if (next.visible === id)
          lastForegroundAction.current = performance.now();
        if (record.directoryRevision !== directoryRevision.current)
          refreshDirectory(id);
        if (next.visible === id && !next.wanted) {
          if (outerSidebar) {
            const selected = readFrameIntent(query)?.selection;
            if (selected) {
              directoryAnchor.current = selected.employeeInstanceId;
              setDisplayed(selected);
            }
            if (identity && sessionId) {
              const scope = principalRef.current;
              if (
                !scope ||
                scope.workspaceId !== identity.workspaceId ||
                scope.organizationId !== identity.organizationId ||
                scope.viewerId !== identity.personId ||
                scope.loginSessionId !== sessionId
              ) {
                const principal = {
                  organizationId: identity.organizationId,
                  workspaceId: identity.workspaceId,
                  viewerId: identity.personId,
                  loginSessionId: sessionId,
                };
                principalRef.current = principal;
                setPrincipal(principal);
              }
              invalidateDirectories();
            }
          }
          reportURL(
            query,
            previous !== undefined &&
              previous !== id &&
              !lastIntent.current.fromHistory,
          );
        }
      },
      register(id: number, query: string, controller: Controller) {
        const record = {
          controller,
          query,
          directoryRevision: directoryRevision.current,
        };
        directory.current.set(id, record);
        return () => {
          if (directory.current.get(id) === record)
            directory.current.delete(id);
        };
      },
      route(
        id: number,
        query: string,
        push?: boolean,
        creationRequestId?: string,
      ) {
        const record = directory.current.get(id);
        if (record) record.query = query;
        const attempt = retainedSelection.current;
        if (
          attempt?.started &&
          attempt.id === id &&
          record &&
          push !== undefined
        ) {
          const confirmed = readFrameIntent(query);
          const requested = attempt.intent.selection;
          if (
            !confirmed?.selection.threadId ||
            confirmed.selection.workspaceId !== requested.workspaceId ||
            confirmed.selection.employeeInstanceId !==
              requested.employeeInstanceId ||
            (attempt.creationRequestId
              ? creationRequestId !== attempt.creationRequestId
              : confirmed.selection.threadId !== requested.threadId)
          )
            return;
          attempt.confirmedQuery = query;
          promoteRetainedSelection(attempt);
          return;
        }
        if (
          push !== undefined &&
          current.current.visible === id &&
          !current.current.wanted &&
          !retainedSelection.current &&
          pendingSelectionProof.current !== selectionRevision.current
        ) {
          ++selectionRevision.current;
          if (outerSidebar) {
            const selected = readFrameIntent(query)?.selection;
            if (selected) setDisplayed(selected);
          }
          reportURL(query, push);
        }
      },
      retainedSelectionCurrent(id: number, selection: DEntrySelectionInput) {
        const attempt = retainedSelection.current;
        const target = attempt?.intent.selection;
        return (
          attempt?.id === id &&
          !!attempt.started &&
          !attempt.creationRequestId &&
          target !== undefined &&
          target.threadId === selection.threadId &&
          target.workspaceId === selection.workspaceId &&
          target.employeeInstanceId === selection.employeeInstanceId
        );
      },
      directoryChanged(id: number, beforeReady?: boolean) {
        const source = directory.current.get(id);
        const sessionId = loginSessionId.current;
        if (!source || !sessionId) return;
        if (source.sessionId === sessionId) {
          invalidateDirectories();
        } else if (beforeReady && !source.sessionId) {
          // A carrier can pin a thread before its iframe loads. Check the
          // original login before notifying the existing authenticated slots.
          void confirmLogin()
            .then((confirmed) => {
              if (confirmed && sessionId === loginSessionId.current)
                invalidateDirectories();
            })
            .catch(() => {});
        }
      },
      retainedCreationCurrent(id: number, requestId: string) {
        const attempt = retainedSelection.current;
        return (
          attempt?.started === true &&
          attempt.id === id &&
          attempt.creationRequestId === requestId
        );
      },
      recordArchivedThread(threadId: string) {
        archivedThreads.current.add(threadId);
      },
      workbenchState(id: number, state: Record<string, unknown>) {
        const attempt = retainedSelection.current;
        if (
          attempt?.id === id &&
          (attempt.creationRequestId
            ? state.sessionCreateFailed === true &&
              state.creationRequestId === attempt.creationRequestId
            : state.retainedThreadFailed === attempt.intent.selection.threadId)
        )
          failRetainedSelection(attempt);
        if (state.sessionCreateFailed === true)
          void confirmLogin().catch(() => {});
        if (current.current.visible !== id || current.current.wanted) return;
        if (state.foregroundThreadFailed === true) setSelectionFailure('open');
        if (typeof state.automationsOpen === 'boolean')
          setAutomationsOpen(state.automationsOpen);
        if (typeof state.settingsOpen === 'boolean')
          setSettingsOpen(state.settingsOpen);
        if (state.sessionCreateFailed === true && !state.creationRequestId)
          setSelectionFailure('create');
        const appearance = readWorkbenchAppearance(state.appearance);
        if (appearance) saveAppearance(appearance);
      },
      reconnectSelection(id: number) {
        if (current.current.visible === id && !current.current.wanted)
          return lastIntent.current.selection;
      },
      workbenchReconnected(id: number, repair?: SidebarSelectionRepair) {
        if (current.current.visible !== id || current.current.wanted) return;
        setWorkbenchRevision((value) => value + 1);
        if (repair) {
          const selected = readFrameIntent(repair.query)?.selection;
          if (selected)
            setDisplayed((current) =>
              current === repair.interrupted ? selected : current,
            );
        }
      },
      expectedLogin: () => loginSessionId.current,
      foregroundSelectionChanged() {
        pausePrewarm();
        cancelRetainedSelection(true);
        ++selectionRevision.current;
      },
      wasThreadArchived(threadId: string) {
        return archivedThreads.current.has(threadId);
      },
      archived(id: number, path: string) {
        if (current.current.visible === id && !current.current.wanted)
          leaveWorkspace(path);
        else update({ type: 'invalidate', id });
      },
      revoked(id: number, recover?: RecoverSelection, preserveSlot = false) {
        const currentFrame = current.current.frames.find(
          (frame) => frame.id === id,
        );
        if (
          !currentFrame ||
          (currentFrame.phase !== 'ready' && currentFrame.phase !== 'opening')
        )
          return;
        if (currentFrame.phase === 'opening') {
          if (currentFrame.backgroundSource) {
            update({ type: 'invalidate', id });
            return;
          }
          // The leaf owns its failed-open status and close proof. Keep the
          // requested target mounted so its original retry can finish safely.
          void confirmLogin().catch(() => {});
          return;
        }
        const recoverVisible =
          !preserveSlot &&
          current.current.visible === id &&
          !current.current.wanted;
        const intent = lastIntent.current;
        if (!preserveSlot) update({ type: 'invalidate', id });
        if (!lifetime.current) return;
        const signal = lifetime.current.signal;
        void confirmLogin()
          .then(async (confirmed) => {
            if (confirmed && recoverVisible && recover) {
              const path = await recover(signal);
              if (
                path &&
                !signal.aborted &&
                lastIntent.current === intent &&
                current.current.visible === undefined &&
                !replacingLogin.current &&
                !leavingWorkspace.current
              )
                leaveWorkspace(path);
            }
          })
          .catch(() => {});
      },
      navigate(
        selection: DEntrySelectionInput,
        reopen: boolean,
        resumeEmployee: boolean,
      ) {
        const params = new URLSearchParams({
          workspaceId: selection.workspaceId,
          employeeInstanceId: selection.employeeInstanceId,
        });
        if (selection.threadId) params.set('threadId', selection.threadId);
        if (!selection.threadId && !reopen)
          params.set('new', crypto.randomUUID());
        request({
          selection,
          query: params.toString(),
          reopen,
          resumeEmployee,
        });
      },
      joined(id: number, confirmed: boolean) {
        rememberedFocus.current.delete(id);
        const attempt = retainedSelection.current;
        if (attempt?.id === id) failRetainedSelection(attempt);
        if (!confirmed) setUnavailable('unknown');
        update({ type: 'joined', id, confirmed });
      },
      resetLogin,
      confirmLogin,
      bindMemoryWrites,
    }),
    [
      beginRetainedSelection,
      bindMemoryWrites,
      cancelRetainedSelection,
      confirmLogin,
      failRetainedSelection,
      invalidateDirectories,
      leaveWorkspace,
      outerSidebar,
      pausePrewarm,
      promoteRetainedSelection,
      refreshDirectory,
      request,
      resetLogin,
      saveAppearance,
      update,
    ],
  );

  useEffect(() => {
    const leaving = () => {
      pageLeaving.current = true;
    };
    window.addEventListener('pagehide', leaving);
    return () => window.removeEventListener('pagehide', leaving);
  }, []);

  const backgroundOpening = pool.frames.find(
    (frame) => frame.backgroundSource && frame.phase === 'opening',
  )?.id;
  useEffect(() => {
    if (backgroundOpening === undefined) return;
    const timeout = window.setTimeout(() => {
      if (
        current.current.frames.some(
          (frame) =>
            frame.id === backgroundOpening &&
            frame.phase === 'opening' &&
            frame.backgroundSource,
        )
      )
        update({ type: 'invalidate', id: backgroundOpening });
    }, prewarmTimeout);
    return () => window.clearTimeout(timeout);
  }, [backgroundOpening, update]);

  useEffect(() => {
    if (
      !outerSidebar ||
      !pageVisible ||
      !principal ||
      !prewarmCatalog ||
      drawer ||
      blockedByDialog ||
      pool.visible === undefined ||
      pool.wanted ||
      pool.frames.some(({ phase }) => phase !== 'ready')
    )
      return;
    const occupied = new Set(
      pool.frames.map(({ selection }) => selection.employeeInstanceId),
    );
    const catalog = prewarmCatalog.targets.filter(
      ({ workspaceId, employeeInstanceId }) =>
        workspaceId === principal.workspaceId &&
        !occupied.has(employeeInstanceId),
    );
    const hovered =
      prewarmCatalog.employeeCount > employeeFrameLimit &&
      interest &&
      interest !== attemptedInterest.current
        ? catalog.find(
            ({ employeeInstanceId }) =>
              employeeInstanceId === interest.employeeId,
          )
        : undefined;
    const target =
      hovered ||
      (pool.frames.length < employeeFrameLimit
        ? catalog.find(
            ({ employeeInstanceId }) =>
              !prewarmed.current.has(employeeInstanceId),
          )
        : undefined);
    if (!target) return;
    let timer: number;
    const start = () => {
      const active = current.current;
      if (
        active !== pool ||
        pageLeaving.current ||
        !documentVisible() ||
        principalRef.current !== principal ||
        replacingLogin.current ||
        leavingWorkspace.current ||
        interactionBlocked.current
      )
        return;
      if (
        retainedSelection.current ||
        pendingSelectionProof.current !== undefined
      ) {
        timer = window.setTimeout(start, prewarmSpacing);
        return;
      }
      const quietFor = performance.now() - lastForegroundAction.current;
      const quietDelay = hovered ? prewarmDwell : prewarmIdleDelay;
      if (quietFor < quietDelay) {
        timer = window.setTimeout(start, quietDelay - quietFor);
        return;
      }
      const source =
        active.visible === undefined
          ? undefined
          : directory.current.get(active.visible)?.controller.prewarmSource();
      if (!source) {
        timer = window.setTimeout(start, prewarmSpacing);
        return;
      }
      if (active.frames.length === employeeFrameLimit) {
        // Close the exact idle page and wait for its confirmed join before
        // spending the slot. A missing native activity proof is busy.
        const victim = [...active.frames]
          .sort((a, b) => a.lastUsed - b.lastUsed)
          .find(
            ({ id }) =>
              id !== active.visible &&
              directory.current.get(id)?.controller.sealParkedIfIdle(),
          );
        if (victim) {
          prewarmed.current.add(victim.selection.employeeInstanceId);
          update({ type: 'invalidate', id: victim.id });
        }
        return;
      }
      const selection: EmployeePrewarmTarget = target;
      const query = new URLSearchParams({
        workspaceId: selection.workspaceId,
        employeeInstanceId: selection.employeeInstanceId,
        threadId: selection.threadId,
      }).toString();
      prewarmed.current.add(selection.employeeInstanceId);
      if (hovered) attemptedInterest.current = interest;
      update({ type: 'prewarm', request: { selection, query }, source });
    };
    timer = window.setTimeout(
      start,
      hovered
        ? prewarmDwell
        : prewarmed.current.size
          ? prewarmSpacing
          : prewarmIdleDelay,
    );
    return () => window.clearTimeout(timer);
  }, [
    blockedByDialog,
    drawer,
    interest,
    outerSidebar,
    pageVisible,
    pool,
    prewarmCatalog,
    principal,
    update,
  ]);

  const opening = pool.frames.find(
    (frame) => frame.phase === 'opening' && !frame.backgroundSource,
  );
  const foreground = pool.visible ?? opening?.id;
  const wanted = pool.wanted;
  // Keep the same wait surface if the old employee closes during startup.
  const pending = !!wanted;
  const blocked =
    !!wanted &&
    (pool.frames.some(
      (frame) =>
        frame.phase === 'unconfirmed' &&
        frame.selection.employeeInstanceId ===
          wanted.selection.employeeInstanceId,
    ) ||
      (pool.frames.length === employeeFrameLimit &&
        pool.frames.every(
          (frame) => frame.phase === 'unconfirmed' || frame.id === pool.visible,
        )));
  useLayoutEffect(() => {
    for (const [id, record] of directory.current) {
      const root =
        record.controller.element()?.contentDocument?.documentElement;
      if (root)
        root.inert =
          pending || drawer || blockedByDialog || id !== pool.visible;
    }
    const visible = pool.visible;
    if (visible === undefined || pending || drawer || blockedByDialog) return;
    const frame = directory.current.get(visible)?.controller.element();
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;
    const remembered = rememberedFocus.current.get(visible);
    const rememberControl = (control: EventTarget | null) => {
      const element = control as HTMLElement | null;
      if (
        element?.nodeType === 1 &&
        element !== doc.body &&
        !element.closest(
          '[data-row-key^="workspace:"], [role="dialog"]:not(#chat-sidebar), [role="menu"]',
        )
      )
        rememberedFocus.current.set(visible, element);
    };
    if (!outerSidebar || lastFocusedDocument.current !== doc) {
      lastFocusedDocument.current = doc;
      if (document.activeElement !== frame)
        frame.focus({ preventScroll: true });
      if (remembered?.isConnected && remembered.ownerDocument === doc)
        remembered.focus({ preventScroll: true });
      else if (focusRetained.current === visible)
        doc
          .querySelector<HTMLElement>(
            '[data-composer-input][contenteditable="true"]',
          )
          ?.focus({ preventScroll: true });
    }
    if (focusRetained.current === visible) focusRetained.current = undefined;
    rememberControl(doc.activeElement);
    const remember = (event: FocusEvent) => rememberControl(event.target);
    doc.addEventListener('focusin', remember);
    return () => doc.removeEventListener('focusin', remember);
  }, [pool.visible, pending, drawer, blockedByDialog, outerSidebar]);

  useEffect(() => {
    if (!outerSidebar || pending || pool.visible === undefined) return;
    const record = directory.current.get(pool.visible);
    setAutomationsOpen(false);
    setSettingsOpen(false);
    record?.controller.command({
      action: 'appearance',
      preference:
        readWorkbenchAppearance(currentAppearance()) ??
        defaultUserPreferences.appearance,
    });
  }, [
    outerSidebar,
    pending,
    pool.visible,
    displayed.threadId,
    workbenchRevision,
  ]);

  useEffect(() => {
    if (!outerSidebar || !appearance) return;
    const preference = readWorkbenchAppearance(appearance);
    if (!preference) return;
    for (const slot of current.current.frames) {
      if (slot.phase === 'ready')
        directory.current
          .get(slot.id)
          ?.controller.command({ action: 'appearance', preference });
    }
  }, [appearance, outerSidebar]);

  useLayoutEffect(() => {
    if (settingsWasOpen.current && !settingsOpen) {
      const opener = settingsReturn.current;
      settingsReturn.current = null;
      if (
        opener &&
        opener.entry === current.current.visible &&
        !current.current.wanted &&
        opener.target.isConnected
      )
        opener.target.focus({ preventScroll: true });
    }
    settingsWasOpen.current = settingsOpen;
  }, [settingsOpen]);

  const keepSidebarDuringWait = outerSidebar && !!principal;
  const cancelUnopened =
    keepSidebarDuringWait && !opening && pool.visible !== undefined
      ? () => {
          const id = current.current.visible;
          const record =
            id === undefined ? undefined : directory.current.get(id);
          const visible = record && readFrameIntent(record.query);
          if (visible) {
            lastFocusedDocument.current = undefined;
            request({ ...visible, resumeEmployee: true });
          }
        }
      : undefined;
  const wait = pending && (
    <div
      ref={setPendingArea}
      data-employee-transition
      className={keepSidebarDuringWait ? styles.paneTransition : undefined}
      role={keepSidebarDuringWait ? 'region' : undefined}
      aria-label={keepSidebarDuringWait ? '打开员工工作台' : undefined}
    >
      {(!opening || blocked || !pendingArea) &&
        fallback(blocked ? 'unknown' : 'warming', cancelUnopened)}
    </div>
  );

  const workbench = (
    <div className={outerSidebar ? styles.outerFramePool : styles.framePool}>
      {pool.frames
        .filter((frame) => frame.phase !== 'unconfirmed')
        .map((frame) => (
          <FrameSlot
            key={frame.id}
            frame={frame}
            driver={driver}
            shown={frame.id === foreground && !pending}
            pendingArea={
              frame.id === opening?.id && pending ? pendingArea : null
            }
            renderFrame={renderFrame}
          />
        ))}
      {foreground === undefined && !pending && fallback(unavailable)}
      {pending &&
        (keepSidebarDuringWait ? (
          wait
        ) : (
          <EmployeeEntryTransition>{wait}</EmployeeEntryTransition>
        ))}
    </div>
  );
  if (!outerSidebar) return workbench;

  const command = (
    action: Exclude<
      WorkbenchCommand['action'],
      'appearance' | 'select-session' | 'cancel-creation-selection'
    >,
    returnFocus?: HTMLElement | null,
  ) => {
    const visible = current.current.visible;
    if (current.current.wanted || visible === undefined) return false;
    cancelRetainedSelection(true);
    if (action === 'new-session') pausePrewarm();
    if (action === 'new-session') ++selectionRevision.current;
    const sent =
      directory.current.get(visible)?.controller.command({ action }) === true;
    if (sent && action === 'new-session') setSelectionFailure(undefined);
    if (sent && action === 'settings')
      settingsReturn.current = returnFocus
        ? { entry: visible, target: returnFocus }
        : null;
    return sent;
  };
  return (
    <EmployeeOuterSidebar
      principal={principal}
      selection={displayed}
      pending={pending}
      revision={outerRevision}
      readAnchor={() => directoryAnchor.current}
      isCurrentDirectory={(scope, revision) =>
        principalRef.current === scope &&
        directoryRevision.current === revision &&
        !replacingLogin.current &&
        !leavingWorkspace.current
      }
      drawer={drawer}
      setDrawer={setDrawer}
      setDialogOpen={setBlockedByDialog}
      settingsOpen={settingsOpen}
      automationsOpen={automationsOpen}
      command={command}
      onPrewarmTargets={setPrewarmTargets}
      onEmployeeInterest={(employeeId, kind) => {
        setInterest((current) => {
          if (!employeeId) return current?.kind === kind ? undefined : current;
          return current?.kind === kind && current.employeeId === employeeId
            ? current
            : { employeeId, kind };
        });
      }}
      navigate={driver.navigate}
      refresh={invalidateDirectories}
      onLoginChanged={onLoginChanged}
      onEmployeeArchived={(employeeId) => {
        const slot = current.current.frames.find(
          ({ selection }) => selection.employeeInstanceId === employeeId,
        );
        if (!slot) return;
        if (slot.id === current.current.visible && !current.current.wanted)
          directory.current.get(slot.id)?.controller.archiveEmployee();
        else update({ type: 'invalidate', id: slot.id });
      }}
      archiveActiveSession={(id, stop) => {
        const visible = current.current.visible;
        const record =
          visible === undefined ? undefined : directory.current.get(visible);
        if (!record || readFrameIntent(record.query)?.selection.threadId !== id)
          return;
        return record.controller.archive(id, stop);
      }}
    >
      {workbench}
      {selectionFailure && (
        <div className={styles.reconnecting} role="alert">
          {selectionFailure === 'create'
            ? '暂时无法新建会话。'
            : '暂时无法打开这条会话。'}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSelectionFailure(undefined)}
          >
            关闭
          </Button>
        </div>
      )}
    </EmployeeOuterSidebar>
  );
}

const subscribeToPortal = () => () => {};
const browserHasPortal = () =>
  typeof document !== 'undefined' && !!document.body;
const serverHasPortal = () => false;

export function EmployeeEntryTransition({ children }: { children: ReactNode }) {
  const canPortal = useSyncExternalStore(
    subscribeToPortal,
    browserHasPortal,
    serverHasPortal,
  );
  // rc.2 Modal portals to document.body. Keep the waiting copy visible through
  // SSR and hydration, then give browser focus and keyboard ownership to Modal.
  if (!canPortal) return <div className={styles.transition}>{children}</div>;
  return (
    <Modal
      open
      headless
      title="打开员工工作台"
      className={styles.transition}
      onClose={() => {}}
    >
      {children}
    </Modal>
  );
}

type Driver = {
  visible(id: number): boolean;
  interactive(id: number): boolean;
  ready(id: number): boolean;
  activate(
    id: number,
    query: string,
    loginSessionId: string | undefined,
    identity?: DEntryIdentity,
  ): void;
  register(id: number, query: string, controller: Controller): () => void;
  route(
    id: number,
    query: string,
    push?: boolean,
    creationRequestId?: string,
  ): void;
  retainedSelectionCurrent(
    id: number,
    selection: DEntrySelectionInput,
  ): boolean;
  retainedCreationCurrent(id: number, requestId: string): boolean;
  foregroundSelectionChanged(): void;
  directoryChanged(id: number, beforeReady?: boolean): void;
  workbenchState(id: number, state: Record<string, unknown>): void;
  reconnectSelection(id: number): DEntrySelectionInput | undefined;
  workbenchReconnected(id: number, repair?: SidebarSelectionRepair): void;
  expectedLogin(): string | undefined;
  recordArchivedThread(threadId: string): void;
  wasThreadArchived(threadId: string): boolean;
  archived(id: number, path: string): void;
  resetLogin(): void;
  confirmLogin(): Promise<boolean>;
  revoked(id: number, recover?: RecoverSelection, preserveSlot?: boolean): void;
  navigate(
    selection: DEntrySelectionInput,
    reopen: boolean,
    resumeEmployee: boolean,
  ): void;
  joined(id: number, confirmed: boolean): void;
  bindMemoryWrites: ReturnType<typeof createEmployeeMemoryPageWrites>;
};

function FrameSlot({
  frame,
  driver,
  shown,
  pendingArea,
  renderFrame,
}: {
  frame: EmployeeFrame;
  driver: Driver;
  shown: boolean;
  pendingArea: HTMLElement | null;
  renderFrame(
    frame: EmployeeFrame,
    owner: EmployeeFrameOwner,
    pendingArea: HTMLElement | null,
  ): ReactNode;
}) {
  const controller = useRef<Controller | undefined>(undefined);
  const owner = useMemo<EmployeeFrameOwner>(
    () => ({
      visible: () => driver.visible(frame.id),
      interactive: () => driver.interactive(frame.id),
      ready: () => driver.ready(frame.id),
      activate: (query, loginSessionId, identity) =>
        driver.activate(frame.id, query, loginSessionId, identity),
      register(control) {
        controller.current = control;
        const unregister = driver.register(frame.id, frame.query, control);
        return () => {
          if (controller.current === control) controller.current = undefined;
          unregister();
        };
      },
      navigate: driver.navigate,
      route: (query, push, creationRequestId) =>
        driver.route(frame.id, query, push, creationRequestId),
      retainedSelectionCurrent: (selection) =>
        driver.retainedSelectionCurrent(frame.id, selection),
      retainedCreationCurrent: (requestId) =>
        driver.retainedCreationCurrent(frame.id, requestId),
      foregroundSelectionChanged: driver.foregroundSelectionChanged,
      directoryChanged: (beforeReady) =>
        driver.directoryChanged(frame.id, beforeReady),
      workbenchState: (state) => driver.workbenchState(frame.id, state),
      reconnectSelection: () => driver.reconnectSelection(frame.id),
      workbenchReconnected: (repair) =>
        driver.workbenchReconnected(frame.id, repair),
      expectedLogin: driver.expectedLogin,
      recordArchivedThread: driver.recordArchivedThread,
      wasThreadArchived: driver.wasThreadArchived,
      archived: (path) => driver.archived(frame.id, path),
      resetLogin: driver.resetLogin,
      confirmLogin: driver.confirmLogin,
      revoked: (recover, preserveSlot) =>
        driver.revoked(frame.id, recover, preserveSlot),
      bindMemoryWrites: driver.bindMemoryWrites,
    }),
    [driver, frame.id, frame.query],
  );
  const retiring = useRef(false);
  useEffect(() => {
    if (frame.phase !== 'closing' || retiring.current) return;
    retiring.current = true;
    void (controller.current?.retire() ?? Promise.resolve(true)).then(
      (confirmed) => driver.joined(frame.id, confirmed),
      () => driver.joined(frame.id, false),
    );
  }, [driver, frame.id, frame.phase]);
  return (
    <div
      className={shown ? styles.foregroundFrame : styles.backgroundFrame}
      inert={!shown}
      aria-hidden={!shown || undefined}
    >
      {renderFrame(frame, owner, pendingArea)}
    </div>
  );
}
