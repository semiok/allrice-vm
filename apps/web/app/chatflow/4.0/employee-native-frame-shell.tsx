'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { DEntrySelectionInput } from '@allrice/contracts';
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
import styles from './employee-native-page.module.css';

type Controller = {
  retire(): Promise<boolean>;
  refreshDirectory(): void;
  element(): HTMLIFrameElement | null;
  select(selection: DEntrySelectionInput, reopen: boolean): void;
  restore(query: string): void;
};
type RecoverSelection = (signal: AbortSignal) => Promise<string | undefined>;

export type EmployeeFrameOwner = {
  visible(): boolean;
  ready(): boolean;
  activate(query: string, loginSessionId: string | undefined): void;
  register(controller: Controller): () => void;
  navigate(
    selection: DEntrySelectionInput,
    reopen: boolean,
    resumeEmployee: boolean,
  ): void;
  route(query: string, push?: boolean): void;
  foregroundSelectionChanged(): void;
  directoryChanged(beforeReady?: boolean): void;
  recordArchivedThread(threadId: string): void;
  wasThreadArchived(threadId: string): boolean;
  archived(path: string): void;
  resetLogin(): void;
  confirmLogin(): Promise<boolean>;
  revoked(recover?: RecoverSelection, preserveSlot?: boolean): void;
  bindMemoryWrites: ReturnType<typeof createEmployeeMemoryPageWrites>;
};

type Intent = {
  selection: DEntrySelectionInput;
  query: string;
  reopen?: boolean;
  resumeEmployee?: boolean;
  fromHistory?: boolean;
};

const entryPath = '/chatflow/4.0';
const chatBody = '[data-conversation-region="chat"]';

export function readFrameIntent(query: string): Intent | undefined {
  try {
    return { selection: employeeEntryQuery(query, true).selection, query };
  } catch {
    return undefined;
  }
}

export function EmployeeNativeFrameShell({
  initial,
  renderFrame,
  fallback,
}: {
  initial: Intent;
  renderFrame(
    frame: EmployeeFrame,
    owner: EmployeeFrameOwner,
    pendingArea: HTMLElement | null,
  ): ReactNode;
  fallback(state: 'failed' | 'unknown'): ReactNode;
}) {
  const [pool, setPool] = useState(() =>
    updateEmployeeFramePool(emptyEmployeeFramePool(), {
      type: 'select',
      request: initial,
    }),
  );
  const current = useRef(pool);
  const lastIntent = useRef(initial);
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
  const rememberedFocus = useRef(new Map<number, HTMLElement>());
  const archivedThreads = useRef(new Set<string>());
  const selectionRevision = useRef(0);
  const directoryRevision = useRef(0);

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

  function reportURL(query: string, push: boolean) {
    if (location.pathname !== entryPath || location.search === '?' + query)
      return;
    if (push) history.pushState(history.state, '', entryPath + '?' + query);
    else history.replaceState(history.state, '', entryPath + '?' + query);
  }

  const refreshDirectory = useCallback((id: number) => {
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
  }, []);

  const invalidateDirectories = useCallback(() => {
    if (replacingLogin.current || leavingWorkspace.current) return;
    ++directoryRevision.current;
    for (const frame of current.current.frames)
      if (frame.phase === 'ready') refreshDirectory(frame.id);
  }, [refreshDirectory]);

  const publish = useCallback((id: number, intent: Intent, push: boolean) => {
    const record = directory.current.get(id);
    if (!record) return;
    if (intent.fromHistory) {
      record.controller.restore(intent.query);
      return;
    }
    reportURL(record.query, push);
    const selected = readFrameIntent(record.query);
    if (
      selected &&
      !intent.resumeEmployee &&
      (intent.selection.threadId !== selected.selection.threadId ||
        !intent.selection.threadId)
    )
      record.controller.select(intent.selection, !!intent.reopen);
  }, []);

  const resetLogin = useCallback(() => {
    replacingLogin.current = true;
    archivedThreads.current.clear();
    update({ type: 'reset' });
  }, [update]);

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

  const request = useCallback(
    (intent: Intent) => {
      if (replacingLogin.current || leavingWorkspace.current) return;
      const revision = ++selectionRevision.current;
      const select = () => {
        lastIntent.current = intent;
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
      void readEmployeeEntryIdentity(intent.selection, signal, 'execute').then(
        () => {
          if (!stillCurrent()) return;
          archivedThreads.current.delete(threadId);
          select();
        },
        (error: unknown) => {
          if (!stillCurrent()) return;
          if (error instanceof EmployeeEntryError && error.status === 401) {
            resetLogin();
            return;
          }
          const id = current.current.visible;
          const visible =
            id === undefined ? undefined : directory.current.get(id);
          if (
            visible &&
            intent.fromHistory &&
            location.search === '?' + intent.query
          )
            reportURL(visible.query, false);
        },
      );
    },
    [publish, refreshDirectory, resetLogin, update],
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
    };
  }, [request]);

  useEffect(() => {
    if (propQuery.current !== initial.query) {
      propQuery.current = initial.query;
      request({ ...initial, fromHistory: true });
    }
  }, [initial, request]);

  const leaveWorkspace = useCallback(
    (path: string) => {
      leavingWorkspace.current = path;
      update({ type: 'reset' });
    },
    [update],
  );

  useEffect(() => {
    if (
      replacingLogin.current &&
      !pool.frames.some((frame) => frame.phase === 'closing')
    )
      location.replace(entryPath);
    else if (leavingWorkspace.current && pool.frames.length === 0)
      location.replace(leavingWorkspace.current);
  }, [pool]);

  const driver = useMemo(
    () => ({
      visible(id: number) {
        return current.current.visible === id;
      },
      ready(id: number) {
        return current.current.frames.some(
          (frame) => frame.id === id && frame.phase === 'ready',
        );
      },
      activate(id: number, query: string, sessionId: string | undefined) {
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
        const previous = current.current.visible;
        const next = update({ type: 'ready', id });
        if (record.directoryRevision !== directoryRevision.current)
          refreshDirectory(id);
        if (next.visible === id) {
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
      route(id: number, query: string, push?: boolean) {
        const record = directory.current.get(id);
        if (record) record.query = query;
        if (push !== undefined && current.current.visible === id) {
          ++selectionRevision.current;
          reportURL(query, push);
        }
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
      recordArchivedThread(threadId: string) {
        archivedThreads.current.add(threadId);
      },
      foregroundSelectionChanged() {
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
        if (!confirmed) setUnavailable('unknown');
        update({ type: 'joined', id, confirmed });
      },
      resetLogin,
      confirmLogin,
      bindMemoryWrites,
    }),
    [
      bindMemoryWrites,
      confirmLogin,
      invalidateDirectories,
      leaveWorkspace,
      refreshDirectory,
      request,
      resetLogin,
      update,
    ],
  );

  const opening = pool.frames.find((frame) => frame.phase === 'opening');
  const foreground = pool.visible ?? opening?.id;
  const wanted = pool.wanted;
  const pending = pool.visible !== undefined && !!wanted;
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
    if (!pending || pool.visible === undefined) return;
    const frame = directory.current.get(pool.visible)?.controller.element();
    const doc = frame?.contentDocument;
    const area = doc?.querySelector<HTMLElement>(chatBody);
    if (!doc?.body || !area) return;
    const mount = doc.createElement('div');
    mount.dataset.employeeTransition = '';
    Object.assign(mount.style, {
      position: 'fixed',
      display: 'grid',
      placeItems: 'center',
      background: 'var(--ar-surface, var(--dsw-alias-bg-base))',
      color: 'var(--ar-text-secondary, var(--dsw-alias-label-secondary))',
      zIndex: '1',
    });
    const measure = () => {
      const rect = area.getBoundingClientRect();
      Object.assign(mount.style, {
        left: rect.x + 'px',
        top: rect.y + 'px',
        width: rect.width + 'px',
        height: rect.height + 'px',
      });
    };
    const inert = area.inert;
    area.inert = true;
    doc.body.append(mount);
    measure();
    const layout = new ResizeObserver(measure);
    layout.observe(area);
    frame?.contentWindow?.addEventListener('resize', measure);
    setPendingArea(mount);
    return () => {
      layout.disconnect();
      frame?.contentWindow?.removeEventListener('resize', measure);
      area.inert = inert;
      mount.remove();
      setPendingArea(null);
    };
  }, [pending, pool.visible]);

  useLayoutEffect(() => {
    for (const [id, record] of directory.current) {
      const root =
        record.controller.element()?.contentDocument?.documentElement;
      if (root) root.inert = id !== pool.visible;
    }
    const visible = pool.visible;
    if (visible === undefined) return;
    const frame = directory.current.get(visible)?.controller.element();
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;
    const remembered = rememberedFocus.current.get(visible);
    const rememberControl = (control: EventTarget | null) => {
      const element = control as HTMLElement | null;
      if (
        element?.nodeType === 1 &&
        element !== doc.body &&
        !element.closest('[data-row-key^="workspace:"]')
      )
        rememberedFocus.current.set(visible, element);
    };
    if (document.activeElement !== frame) frame.focus({ preventScroll: true });
    if (remembered?.isConnected && remembered.ownerDocument === doc)
      remembered.focus({ preventScroll: true });
    rememberControl(doc.activeElement);
    const remember = (event: FocusEvent) => rememberControl(event.target);
    doc.addEventListener('focusin', remember);
    return () => doc.removeEventListener('focusin', remember);
  }, [pool.visible]);

  return (
    <div className={styles.framePool}>
      {pool.frames
        .filter((frame) => frame.phase !== 'unconfirmed')
        .map((frame) => (
          <FrameSlot
            key={frame.id}
            frame={frame}
            driver={driver}
            shown={frame.id === foreground}
            pendingArea={
              frame.id === opening?.id && pending ? pendingArea : null
            }
            renderFrame={renderFrame}
          />
        ))}
      {foreground === undefined && fallback(unavailable)}
      {pendingArea &&
        (!opening || blocked) &&
        pending &&
        renderVacancy(pendingArea, blocked)}
    </div>
  );
}

function renderVacancy(target: HTMLElement, unconfirmed: boolean) {
  return createPortal(
    unconfirmed ? (
      <div role="alert">
        无法确认旧连接已关闭。{' '}
        <button type="button" onClick={() => location.reload()}>
          刷新页面
        </button>
      </div>
    ) : (
      <div role="status">正在打开工作台</div>
    ),
    target,
  );
}

type Driver = {
  visible(id: number): boolean;
  ready(id: number): boolean;
  activate(id: number, query: string, loginSessionId: string | undefined): void;
  register(id: number, query: string, controller: Controller): () => void;
  route(id: number, query: string, push?: boolean): void;
  foregroundSelectionChanged(): void;
  directoryChanged(id: number, beforeReady?: boolean): void;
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
      ready: () => driver.ready(frame.id),
      activate: (query, loginSessionId) =>
        driver.activate(frame.id, query, loginSessionId),
      register(control) {
        controller.current = control;
        const unregister = driver.register(frame.id, frame.query, control);
        return () => {
          if (controller.current === control) controller.current = undefined;
          unregister();
        };
      },
      navigate: driver.navigate,
      route: (query, push) => driver.route(frame.id, query, push),
      foregroundSelectionChanged: driver.foregroundSelectionChanged,
      directoryChanged: (beforeReady) =>
        driver.directoryChanged(frame.id, beforeReady),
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
