import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {} from '@deepseek-ai/dsh-client-ui-schedule/client';
import { EmployeeAvatar } from '../../../apps/web/app/chatflow/employee-avatar';
import {
  type getScheduleDirectory,
  getScheduleSnapshot,
  getSchedulePresentation,
  hasAccountScheduleDirectory,
  registerScheduleManager,
  scheduleManagerHasRequestedCatalog,
  subscribeScheduleDirectory,
} from '../../../apps/web/lib/d-entry/schedule-directory';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import styles from './employee-automations.module.css';
import catalogCss from './employee-vocational-catalog.module.css';
import mobileCss from './employee-mobile-shell.module.css';

type Employee = { id: string; name: string; workspaceId: string };
type Navigation = {
  create(employee: Employee, prompt?: string): void;
  open(employee: Employee, threadId: string): void;
  recommendations?: true;
  canReadSession(sessionId: string): boolean;
  subscribe?(listener: () => void): () => void;
};
type Sessions = {
  ids: readonly string[];
  byId: Record<string, { title?: string }>;
};
type Catalog = {
  records: readonly { id: string }[];
  status: string;
  settled?: boolean;
};
type ScheduleCatalogProps = Pick<NativeProps, 'useCatalog'> & {
  scheduleSessionId?: string;
  openTaskDetail?(id: string): void;
};
type TabTarget = { id: string; kind: string; contentId: string };
type TaskTabProps = {
  sessionId?: string;
  useTabInfo?: () => {
    tab: TabTarget & {
      navigation: { params?: { id?: string } };
      actions: { close(): void };
    };
  };
  taskBindings?: {
    read(sessionId: string, tab: TabTarget): { id: string } | undefined;
  };
};
type TaskEditorState = { drafts: Record<string, unknown> };
type NativeProps = {
  useSessions: <T>(select: (value: Sessions) => T) => T;
  useCatalog: <T>(select: (value: Catalog) => T) => T;
  onOpenSession(sessionId: string): void;
  onDelete?(id: string): Promise<string>;
  onNewTask?(): void;
  onRetry(): Promise<void>;
  useStore: <T>(select: (value: TaskEditorState) => T) => T;
  actions: {
    clearDraft(key: string): void;
    setDraft?(key: string, value: unknown): void;
  };
  hostActions?: {
    edit(request: {
      id: string;
      patch?: { target?: unknown };
    }): Promise<unknown>;
    run(id: string): Promise<unknown>;
    loadNewSessionInterval(): Promise<number | undefined>;
  };
  t(key: string, ...values: unknown[]): string;
};

function panelSchedule(manager: boolean, snapshot = getScheduleSnapshot()) {
  if (manager && hasAccountScheduleDirectory() && !snapshot?.catalog?.manager)
    return null;
  return snapshot;
}

const taskRow = '[data-testid="task-manager-page"] li button[aria-describedby]';
const ignoreSubscription = () => () => {};
const unsupportedScheduleAction = { failed: 'host.saveError' };

function taskRowId(row: Element) {
  return row.getAttribute('aria-describedby')?.split('-metadata-')[1];
}

function showEmployeeLabels(
  root: HTMLElement,
  directory: NonNullable<ReturnType<typeof getScheduleDirectory>>,
) {
  const employees = new Map(
    directory.employees.map(({ id, name }) => [id, name]),
  );
  const tasks = new Map(
    directory.tasks.map((task) => [task.id, employees.get(task.employeeId)]),
  );
  const update = () => {
    const rows = root.querySelectorAll(taskRow);
    for (const row of rows) {
      const target = row.getAttribute('aria-describedby');
      const id = taskRowId(row);
      const metadata = target && document.getElementById(target);
      if (!id || !metadata || !row.contains(metadata)) continue;
      const name = tasks.get(id);
      let label = metadata.querySelector<HTMLElement>(
        '[data-allrice-schedule-employee]',
      );
      if (!name) {
        label?.remove();
        continue;
      }
      if (!label) {
        label = document.createElement('span');
        label.dataset.allriceScheduleEmployee = '';
        label.className = styles.employeeLabel!;
        metadata.prepend(label);
      }
      if (label.textContent !== name) label.textContent = name;
    }
  };
  const observer = new MutationObserver(update);
  observer.observe(root, { childList: true, subtree: true });
  update();
  return () => {
    observer.disconnect();
    root
      .querySelectorAll('[data-allrice-schedule-employee]')
      .forEach((node) => node.remove());
  };
}

function wrapSchedule(
  Native: ComponentType<NativeProps>,
  navigation: Navigation,
  manager: boolean,
  beginNavigation: () => AbortSignal,
  toggleSidebar: () => void,
) {
  return function EmployeeSchedule(input: object) {
    const props = input as NativeProps;
    const snapshot = useSyncExternalStore(
      subscribeScheduleDirectory,
      getScheduleSnapshot,
    );
    const { generation, refreshing } = useSyncExternalStore(
      subscribeScheduleDirectory,
      getSchedulePresentation,
    );
    const account = hasAccountScheduleDirectory();
    const schedule = panelSchedule(manager, snapshot);
    const lastSchedule = useRef<{
      generation: number;
      schedule: typeof schedule;
    }>(undefined);
    useLayoutEffect(() => {
      if (schedule) lastSchedule.current = { generation, schedule };
      else if (!refreshing) lastSchedule.current = undefined;
    }, [generation, refreshing, schedule]);
    const retained =
      !schedule && refreshing && lastSchedule.current?.generation === generation
        ? lastSchedule.current.schedule
        : null;
    const directory = schedule?.directory;
    const editor = props.useStore((state) => state);
    const authorizedEditor = (snapshot ?? retained)?.catalog;
    const authorizedDraftIds = new Set(
      authorizedEditor?.records.map(({ id }) => `task:${id}`),
    );
    const retiredDrafts = account
      ? Object.keys(editor.drafts).filter((key) => !authorizedDraftIds.has(key))
      : [];
    const editorView = retiredDrafts.length
      ? {
          ...editor,
          drafts: Object.fromEntries(
            Object.entries(editor.drafts).filter(([key]) =>
              authorizedDraftIds.has(key),
            ),
          ),
        }
      : editor;
    useLayoutEffect(() => {
      for (const key of retiredDrafts) props.actions.clearDraft(key);
    }, [retiredDrafts, props.actions]);
    const [selection, setSelection] = useState<string>();
    const [editorRevision, resetEditor] = useState(0);
    if (
      account &&
      schedule &&
      selection &&
      !schedule.directory.tasks.some(({ id }) => id === selection)
    ) {
      setSelection(undefined);
      resetEditor(editorRevision + 1);
    }
    const tabProps: NativeProps & TaskTabProps = props;
    const tab = tabProps.useTabInfo?.().tab;
    const tabTask = tab
      ? (tab.navigation.params?.id ??
        (tabProps.sessionId && tab.navigation.params === undefined
          ? tabProps.taskBindings?.read(tabProps.sessionId, tab)?.id
          : undefined))
      : undefined;
    const missingTabTask =
      !manager &&
      tabTask !== undefined &&
      !!schedule &&
      !schedule.directory.tasks.some(({ id }) => id === tabTask);
    const suspended = !!retained;
    const [choosing, setChoosing] = useState(false);
    const { ignoreEscape } = useEmployeeDialogKeyboard(choosing);
    const picker = useEmployeeDialogLayer(() => setChoosing(false), choosing);
    const [failure, setFailure] = useState(false);
    const [readingEmployees, setReadingEmployees] = useState(false);
    const container = useRef<HTMLDivElement>(null);
    const firstChoice = useRef<HTMLButtonElement>(null);
    const choosingIntent = useRef<AbortSignal | null>(null);
    const newTaskPending = useRef<AbortController | null>(null);
    const directoryRead = useRef<Promise<void>>(undefined);
    const mounted = useRef(false);
    useLayoutEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    const editorTask = manager ? selection : tabTask;
    const editorTaskRef = useRef(editorTask);
    useLayoutEffect(() => {
      editorTaskRef.current = editorTask;
    }, [editorTask]);
    const canAccessTask = (id: string) =>
      mounted.current &&
      getSchedulePresentation().generation === generation &&
      panelSchedule(manager)?.directory.tasks.some((task) => task.id === id) ===
        true;
    const canWriteDraft = (key: string) =>
      key.startsWith('task:') &&
      key === `task:${editorTaskRef.current}` &&
      canAccessTask(key.slice('task:'.length));
    const readDirectory = useCallback(() => {
      if (directoryRead.current) return directoryRead.current;
      const pending = Promise.resolve()
        .then(props.onRetry)
        .finally(() => {
          if (directoryRead.current === pending)
            directoryRead.current = undefined;
        });
      directoryRead.current = pending;
      return pending;
    }, [props.onRetry]);
    const sessions = props.useSessions((value) => value);
    const catalog = props.useCatalog((value) => value);
    const employees = new Map(
      directory?.employees.map((employee) => [employee.id, employee]),
    );
    const links = new Map(directory?.tasks.map((row) => [row.sessionId, row]));
    const projected = {
      ...sessions,
      ids: [...sessions.ids],
      byId: { ...sessions.byId },
    };
    for (const {
      sessionId,
      threadId,
      employeeId,
      sessionTitle,
    } of links.values()) {
      if (!threadId) {
        projected.ids = projected.ids.filter((id) => id !== sessionId);
        continue;
      }
      if (!projected.ids.includes(sessionId)) projected.ids.push(sessionId);
      const title = projected.byId[sessionId]?.title ?? sessionTitle;
      projected.byId[sessionId] = {
        ...projected.byId[sessionId],
        title: title
          ? [employees.get(employeeId)?.name, title].filter(Boolean).join(' · ')
          : undefined,
      };
    }
    useLayoutEffect(() => {
      if (manager && container.current && directory)
        return showEmployeeLabels(container.current, directory);
    }, [directory]);

    useLayoutEffect(() => {
      if (manager) return registerScheduleManager();
    }, []);
    useEffect(() => {
      if (!manager) return;
      let mounted = true;
      // The first native subscriber may already have requested a manager
      // catalog. Only upgrade a read that began before the panel mounted.
      queueMicrotask(() => {
        if (mounted && !scheduleManagerHasRequestedCatalog())
          void readDirectory().catch(() => {
            if (mounted) setFailure(true);
          });
      });
      return () => {
        mounted = false;
      };
    }, [manager, readDirectory]);

    useEffect(() => {
      if (
        manager &&
        hasAccountScheduleDirectory() &&
        !schedule &&
        catalog.status === 'ready'
      )
        void readDirectory().catch(() => setFailure(true));
    }, [schedule, catalog.status, readDirectory]);

    useEffect(() => () => newTaskPending.current?.abort(), []);
    useLayoutEffect(() => {
      const intent = choosingIntent.current;
      if (!choosing || !intent) return;
      const close = () => setChoosing(false);
      if (intent.aborted || !directory) close();
      else intent.addEventListener('abort', close, { once: true });
      return () => intent.removeEventListener('abort', close);
    }, [choosing, directory]);
    const recommendation = useRef<string>(undefined);
    function start(prompt?: string) {
      if (newTaskPending.current || choosing) return;
      const intent = new AbortController();
      const navigationSignal = beginNavigation();
      const isCurrent = () => !navigationSignal.aborted;
      newTaskPending.current = intent;
      const complete = () => {
        if (newTaskPending.current !== intent) return;
        newTaskPending.current = null;
        setReadingEmployees(false);
      };
      const superseded = () => {
        intent.abort();
        complete();
      };
      navigationSignal.addEventListener('abort', superseded, { once: true });
      const canRead = () => !intent.signal.aborted && isCurrent();
      const ready = async () => {
        if (!canRead() || panelSchedule(manager)?.directory) return;
        setReadingEmployees(true);
        await readDirectory().catch(() => {});
        // A manager mount or directory change can supersede the first read.
        // Keep the explicit picker intent through one fresh authorized read.
        if (canRead() && !panelSchedule(manager)?.directory)
          await readDirectory();
      };
      void ready()
        .then(
          () => {
            if (intent.signal.aborted || !isCurrent()) return;
            const people = panelSchedule(manager)?.directory.employees ?? [];
            setFailure(people.length === 0);
            if (people.length === 1) navigation.create(people[0]!, prompt);
            else if (people.length > 1) {
              choosingIntent.current = navigationSignal;
              recommendation.current = prompt;
              setChoosing(true);
            }
          },
          () => {
            if (!intent.signal.aborted && isCurrent()) setFailure(true);
          },
        )
        .finally(() => {
          navigationSignal.removeEventListener('abort', superseded);
          if (!intent.signal.aborted) complete();
        });
    }

    const offline = directory?.employees.filter(
      ({ available, snapshotTooLarge }) => !available && !snapshotTooLarge,
    );
    const oversized = directory?.employees.filter(
      ({ snapshotTooLarge }) => snapshotTooLarge,
    );
    const panelCatalog = account
      ? {
          ...catalog,
          records: (schedule ?? retained)?.catalog?.records ?? [],
          status: schedule?.catalog
            ? 'ready'
            : catalog.status === 'error'
              ? 'error'
              : 'loading',
        }
      : manager
        ? {
            ...catalog,
            records: catalog.records.filter(({ id }) =>
              directory?.tasks.some((task) => task.id === id),
            ),
          }
        : catalog;
    const native = (
      <Native
        key={`${generation}:${editorRevision}:${missingTabTask}`}
        {...props}
        useSessions={(select) => select(projected)}
        useCatalog={(select) => select(panelCatalog)}
        useStore={(select) => select(editorView)}
        actions={{
          ...props.actions,
          setDraft(key, value) {
            if (canWriteDraft(key)) props.actions.setDraft?.(key, value);
          },
        }}
        {...(props.hostActions && {
          hostActions: {
            edit: (
              request: Parameters<
                NonNullable<NativeProps['hostActions']>['edit']
              >[0],
            ) =>
              canAccessTask(request.id) && request.patch?.target === undefined
                ? props.hostActions!.edit(request)
                : Promise.resolve(unsupportedScheduleAction),
            run: async () => unsupportedScheduleAction,
            loadNewSessionInterval: async () => undefined,
          },
        })}
        onDelete={
          props.onDelete &&
          (async (id) => {
            if (!canAccessTask(id)) return 'failed';
            const outcome = await props.onDelete!(id);
            if (outcome === 'deleted' && id === tabTask) tab?.actions.close();
            return outcome;
          })
        }
        onOpenSession={(id) => {
          const current = panelSchedule(manager)?.directory;
          const link = current?.tasks.find(({ sessionId }) => sessionId === id);
          const employee =
            link && current?.employees.find(({ id }) => id === link.employeeId);
          if (link?.threadId && employee)
            navigation.open(employee, link.threadId);
          else setFailure(true);
        }}
        {...(manager && {
          onNewTask: () => start(),
          onUseRecommendation: (prompt: string) => {
            if (navigation.recommendations) start(prompt);
          },
          onClearEnded: async () => {},
          onCreateTask: async () => unsupportedScheduleAction,
        })}
        t={(key, ...values) => {
          // RC.4 renders these controls unconditionally. Empty labels identify
          // their buttons for the managed stylesheet, including the run menu.
          if (
            [
              'host.createMethod',
              'list.more',
              'host.target',
              'host.run',
            ].includes(key)
          )
            return '';
          return readingEmployees &&
            (key === 'new.action' || key === 'empty.action')
            ? '正在读取员工…'
            : props.t(key, ...values);
        }}
      />
    );

    const surface = (
      <>
        {suspended && <div role="status">正在更新自动化任务…</div>}
        <div
          className={styles.scheduleSurface}
          data-no-schedule-recommendations={
            navigation.recommendations ? undefined : ''
          }
          hidden={suspended}
          inert={suspended}
          style={suspended ? undefined : { display: 'contents' }}
          onClickCapture={(event) => {
            if (!(event.target instanceof Element) || !manager) return;
            const button = event.target.closest('button');
            // r1-exempt(own-text): Match the label of the native empty-state button that this adapter renders.
            if (
              button?.closest(
                '[data-testid="task-manager-page"] [role="status"]',
              ) &&
              button.textContent?.trim() ===
                (readingEmployees ? '正在读取员工…' : props.t('empty.action'))
            ) {
              event.preventDefault();
              event.stopPropagation();
              start();
              return;
            }
            const row = event.target.closest(taskRow);
            const id = row && taskRowId(row);
            if (id) setSelection(id);
          }}
        >
          {native}
        </div>
      </>
    );

    return (
      <>
        {manager ? (
          <div
            className={styles.panel}
            ref={container}
            data-allrice-automation-manager
          >
            <div
              className={`${catalogCss.back} ${mobileCss.automationToolbar}`}
            >
              <Button
                variant="outline"
                className={catalogCss.backButton}
                startIcon={<IconChevronLeftOutlineRegular size={16} />}
                aria-label="展开侧边栏"
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  toggleSidebar();
                }}
              >
                展开侧边栏
              </Button>
            </div>
            {offline?.length || oversized?.length || failure ? (
              <div className={styles.noticeColumn}>
                <div className={styles.notice} role="status">
                  <Badge className={styles.warningTag}>
                    <span className={styles.noticeText}>
                      {failure
                        ? '暂时无法打开，请重试。'
                        : [
                            offline?.length
                              ? `暂未取得任务清单：${offline.map(({ name }) => name).join('、')}`
                              : '',
                            oversized?.length
                              ? `任务记录较大，请先打开${oversized.map(({ name }) => name).join('、')}的工作台，再重试。`
                              : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                    </span>
                  </Badge>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setFailure(false);
                      void readDirectory().catch(() => setFailure(true));
                    }}
                  >
                    重试
                  </Button>
                </div>
              </div>
            ) : null}
            {surface}
          </div>
        ) : (
          surface
        )}
        {choosing && (
          <Dialog
            open
            onOpenChange={(open, event) => {
              if (open) return;
              if (ignoreEscape(event.reason, event.event)) event.cancel();
              else setChoosing(false);
            }}
          >
            <DialogContent
              ref={picker}
              aria-modal="true"
              size="confirm"
              initialFocus={firstChoice}
            >
              <DialogHeader className={styles.pickerHeader}>
                <div>
                  <DialogTitle>选择员工</DialogTitle>
                  <DialogDescription>
                    选一名员工，在对话中交代要创建的任务。
                  </DialogDescription>
                </div>
                <DialogClose
                  render={
                    <IconButton aria-label="关闭">
                      <IconCloseOutlineRegular />
                    </IconButton>
                  }
                />
              </DialogHeader>
              <DialogBody className={styles.choices}>
                {directory?.employees.map((employee, index) => (
                  <Button
                    key={employee.id}
                    ref={index === 0 ? firstChoice : undefined}
                    variant="outline"
                    className={styles.choice}
                    startIcon={
                      <EmployeeAvatar
                        name={employee.name}
                        accentColor={employee.accentColor}
                        size={20}
                      />
                    }
                    endIcon={<IconChevronRightOutlineRegular />}
                    onClick={() => {
                      const intent = choosingIntent.current;
                      choosingIntent.current = null;
                      const prompt = recommendation.current;
                      recommendation.current = undefined;
                      setChoosing(false);
                      if (!intent || intent.aborted) return;
                      const current = panelSchedule(
                        manager,
                      )?.directory.employees.find(
                        ({ id }) => id === employee.id,
                      );
                      if (current) navigation.create(current, prompt);
                    }}
                  >
                    <span>{employee.name}</span>
                  </Button>
                ))}
              </DialogBody>
              <DialogFooter>
                <DialogClose render={<Button variant="outline">取消</Button>} />
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </>
    );
  };
}

/** Scope native schedule_create card title (14/20) and subtitle/deleted status
 * (12/18) through pure CSS without mutating React-managed nodes or patching
 * DSH bundles. */
export function bindScheduleCreateCardScope(root: HTMLElement) {
  const scopeClass = styles.scheduleCardScope;
  if (!scopeClass) return () => {};
  root.classList.add(scopeClass);
  return () => {
    root.classList.remove(scopeClass);
  };
}

/** Ambient native consumers get the same authorized records as the manager. */
function wrapScheduleCatalog(
  Native: ComponentType<ScheduleCatalogProps>,
  sessionCatalog: boolean,
  navigation?: Navigation,
) {
  return function AuthorizedScheduleCatalog(input: object) {
    const props = input as ScheduleCatalogProps;
    const schedule = useSyncExternalStore(
      subscribeScheduleDirectory,
      getScheduleSnapshot,
    );
    const catalog = props.useCatalog((value) => value);
    const nativeSession = props.scheduleSessionId;
    const currentSession = useSyncExternalStore(
      navigation?.subscribe ?? ignoreSubscription,
      () => !!(nativeSession && navigation?.canReadSession(nativeSession)),
    );
    if (navigation && !currentSession) return null;
    if (!navigation && !hasAccountScheduleDirectory())
      return <Native {...props} />;
    const allowed = nativeSession
      ? (schedule?.directory.tasks.filter(
          (task) => task.sessionId === nativeSession,
        ) ?? [])
      : (schedule?.catalog?.records ?? []);
    const allowedIds = sessionCatalog
      ? new Set(allowed.map(({ id }) => id))
      : undefined;
    const records = allowedIds
      ? catalog.records.filter(({ id }) => allowedIds.has(id))
      : allowed;
    return (
      <Native
        {...props}
        {...(navigation && {
          openTaskDetail(id: string) {
            if (
              nativeSession &&
              navigation.canReadSession(nativeSession) &&
              getScheduleSnapshot()?.directory.tasks.some(
                (task) => task.id === id && task.sessionId === nativeSession,
              )
            )
              props.openTaskDetail?.(id);
          },
        })}
        useCatalog={(select) =>
          select({
            ...catalog,
            records,
            settled: !!schedule && catalog.settled === true,
          })
        }
      />
    );
  };
}

export function bindEmployeeAutomationNavigation(
  ctx: Context,
  lifetime: AbortSignal,
  scope: {
    current(): { workspaceId: string; accountId?: string } | undefined;
    subscribe(listener: () => void): () => void;
    cancelPendingSessionOpening(): void;
    bindGrant(authority: AbortSignal): void;
  },
) {
  if (lifetime.aborted) return;
  const panel = 'schedules' as MainPanelId;
  const hasSchedules = () =>
    ctx.slots.entries('main').some(({ options }) => options.key === panel);
  let cancelPending: (() => void) | undefined;
  // The account navigation is present before the native grant arrives.
  let grant: AbortController | undefined;
  const isAuthorized = () => grant?.signal.aborted === false;
  const access = ctx.inject(['remoteAccess'], (native) =>
    native.remoteAccess.whenAccess('schedule/catalog', () => {
      if (lifetime.aborted) return [];
      const authority = new AbortController();
      scope.bindGrant(authority.signal);
      grant = authority;
      return () => {
        authority.abort();
        cancelPending?.();
      };
    }),
  );
  const disposeAccess = () => {
    cancelPending?.();
    grant?.abort();
    void access.dispose();
  };
  if (lifetime.aborted) disposeAccess();
  else lifetime.addEventListener('abort', disposeAccess, { once: true });

  return {
    open() {
      const target = scope.current();
      if (lifetime.aborted || !isAuthorized() || !target) return;
      cancelPending?.();
      scope.cancelPendingSessionOpening();
      if (hasSchedules()) {
        ctx.layout.selectPanel(panel);
        return;
      }
      const signal = AbortSignal.any([lifetime, ctx.layout.beginNavigation()]);
      const isCurrent = () => {
        const current = scope.current();
        return (
          !signal.aborted &&
          isAuthorized() &&
          current?.workspaceId === target.workspaceId &&
          current.accountId === target.accountId
        );
      };
      const offMain = ctx.slots.subscribe('main', openWhenReady);
      const offScope = scope.subscribe(() => {
        if (!isCurrent()) cleanup();
      });
      const eventRoot = typeof document === 'undefined' ? undefined : document;
      function cancelForDialogFocus(event: FocusEvent) {
        if (!(event.target instanceof Element)) return;
        const dialog = event.target.closest('[role="dialog"]');
        if (dialog && dialog.id !== 'chat-sidebar') cleanup();
      }
      function cancelForDialogClick(event: MouseEvent) {
        if (
          event.target instanceof Element &&
          event.target.closest('#chat-sidebar [aria-haspopup="dialog"]')
        )
          cleanup();
      }
      function cleanup() {
        if (cancelPending !== cleanup) return;
        cancelPending = undefined;
        signal.removeEventListener('abort', cleanup);
        eventRoot?.removeEventListener('focusin', cancelForDialogFocus, true);
        eventRoot?.removeEventListener('click', cancelForDialogClick, true);
        offMain();
        offScope();
      }
      function openWhenReady() {
        if (cancelPending !== cleanup) return;
        if (!isCurrent()) cleanup();
        else if (hasSchedules()) {
          cleanup();
          ctx.layout.selectPanel(panel);
        }
      }
      cancelPending = cleanup;
      signal.addEventListener('abort', cleanup, { once: true });
      eventRoot?.addEventListener('focusin', cancelForDialogFocus, true);
      eventRoot?.addEventListener('click', cancelForDialogClick, true);
      openWhenReady();
    },
    cancel() {
      cancelPending?.();
    },
    isAuthorized,
  };
}

export function bindEmployeeAutomations(ctx: Context, navigation: Navigation) {
  ctx.inject(['slots', 'layout'], (scope) => {
    if (typeof document !== 'undefined' && document.body) {
      scope.effect(() => bindScheduleCreateCardScope(document.body));
    }
    const priority = -100;
    function decorate(
      name:
        | 'main'
        | 'sidebar.right.pane.tab'
        | 'sidebar.right.pane.tab.title'
        | 'sidebar.session.row.leading'
        | 'sidebar.session.row.hover'
        | 'conversation.session.header.utilities'
        | 'conversation.chat.turnTail',
      key: string,
    ) {
      return scope.slots.inject(name, () => {
        let active = true;
        let queued = false;
        let source: StoredEntry | undefined;
        let dispose: (() => void) | undefined;
        const reconcile = () => {
          queued = false;
          if (!active) return;
          const next = scope.slots
            .entries(name)
            .find(
              (entry) =>
                (entry.options.key ?? entry.options.id) === key &&
                entry.options.priority !== priority,
            );
          if (next === source) return;
          source = next;
          dispose?.();
          dispose = undefined;
          if (
            !next?.inject ||
            (next.locale !== 'schedule.manager' &&
              next.locale !== 'schedule.catalog')
          )
            return;
          const shared = {
            priority,
            locale: next.locale,
            inject: next.inject as () => object,
          } as const;
          if (name === 'main' || name === 'sidebar.right.pane.tab') {
            const Wrapper = wrapSchedule(
              next.component as ComponentType<NativeProps>,
              navigation,
              name === 'main',
              () => scope.layout.beginNavigation(),
              () => scope.layout.toggleSidebar(),
            );
            dispose = scope.slots.register(
              {
                name,
                key,
                ...(next.store && { store: next.store }),
                ...shared,
              },
              Wrapper,
            );
          } else {
            const Wrapper = wrapScheduleCatalog(
              next.component as ComponentType<ScheduleCatalogProps>,
              name === 'conversation.session.header.utilities' ||
                name === 'conversation.chat.turnTail',
              name === 'conversation.chat.turnTail' ? navigation : undefined,
            );
            if (name === 'sidebar.right.pane.tab.title')
              dispose = scope.slots.register({ name, key, ...shared }, Wrapper);
            else if (name === 'conversation.chat.turnTail') {
              const inject = next.inject as (sessionId: string) => object;
              dispose = scope.slots.register(
                {
                  name,
                  id: key,
                  order: next.options.order,
                  ...shared,
                  inject: (sessionId) => ({
                    ...inject(sessionId),
                    scheduleSessionId: sessionId,
                  }),
                },
                Wrapper,
              );
            } else
              dispose = scope.slots.register(
                { name, id: key, order: next.options.order, ...shared },
                Wrapper,
              );
          }
        };
        const schedule = () => {
          if (queued || !active) return;
          queued = true;
          queueMicrotask(reconcile);
        };
        const off = scope.on('slots/changed', (slot) => {
          if (slot === name) schedule();
        });
        schedule();
        return () => {
          active = false;
          off();
          dispose?.();
        };
      });
    }
    const task = '@deepseek-ai/dsh-client-ui-schedule/task';
    decorate('main', 'schedules');
    decorate('sidebar.right.pane.tab', task);
    decorate('sidebar.right.pane.tab.title', task);
    decorate('sidebar.session.row.leading', 'schedule-mark');
    decorate('sidebar.session.row.hover', 'schedule-tasks');
    decorate('conversation.session.header.utilities', 'schedule-catalog');
    decorate('conversation.chat.turnTail', 'schedule-created');
  });
}
