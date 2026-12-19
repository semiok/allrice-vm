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
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {} from '@deepseek-ai/dsh-client-ui-schedule/client';
import {
  type getScheduleDirectory,
  getScheduleSnapshot,
  getSchedulePresentation,
  hasAccountScheduleDirectory,
  registerScheduleManager,
  subscribeScheduleDirectory,
} from '../../../apps/web/lib/d-entry/schedule-directory';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import styles from './employee-automations.module.css';

type Employee = { id: string; name: string; workspaceId: string };
type Navigation = {
  create(employee: Employee): void;
  open(employee: Employee, threadId: string): void;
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
type ScheduleCatalogProps = Pick<NativeProps, 'useCatalog'>;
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
  actions: { clearDraft(key: string): void };
  t(key: string, ...values: unknown[]): string;
};

function panelSchedule(manager: boolean, snapshot = getScheduleSnapshot()) {
  if (manager && hasAccountScheduleDirectory() && !snapshot?.catalog?.manager)
    return null;
  return snapshot;
}

const taskRow = '[data-testid="task-manager-page"] li button[aria-describedby]';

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
    if (authorizedEditor) authorizedDraftIds.add('new');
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
      // The native catalog may already have a passive subscriber. Refresh
      // once the manager is mounted even when its first response is pending.
      queueMicrotask(() => {
        if (mounted)
          void readDirectory().catch(() => {
            if (mounted) setFailure(true);
          });
      });
      return () => {
        mounted = false;
      };
    }, [readDirectory]);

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
    function start() {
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
      const ready = panelSchedule(manager)?.directory
        ? undefined
        : readDirectory();
      if (ready) setReadingEmployees(true);
      void (ready ?? Promise.resolve())
        .then(
          () => {
            if (intent.signal.aborted || !isCurrent()) return;
            const people = panelSchedule(manager)?.directory.employees ?? [];
            setFailure(people.length === 0);
            if (people.length === 1) navigation.create(people[0]!);
            else if (people.length > 1) {
              choosingIntent.current = navigationSignal;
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
        onDelete={
          props.onDelete &&
          (async (id) => {
            if (
              account &&
              !panelSchedule(manager)?.directory.tasks.some(
                (task) => task.id === id,
              )
            )
              return 'failed';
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
          onNewTask: start,
          t: (key: string, ...values: unknown[]) =>
            readingEmployees && (key === 'new.action' || key === 'empty.action')
              ? '正在读取员工…'
              : props.t(key, ...values),
        })}
      />
    );

    const surface = (
      <>
        {suspended && <div role="status">正在更新自动化任务…</div>}
        <div
          hidden={suspended}
          inert={suspended}
          style={suspended ? undefined : { display: 'contents' }}
          onClickCapture={(event) => {
            if (!(event.target instanceof Element) || !manager || !account)
              return;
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
          <div className={styles.panel} ref={container}>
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
                    startIcon={<IconUserOutlineRegular />}
                    endIcon={<IconChevronRightOutlineRegular />}
                    onClick={() => {
                      const intent = choosingIntent.current;
                      choosingIntent.current = null;
                      setChoosing(false);
                      if (!intent || intent.aborted) return;
                      const current = panelSchedule(
                        manager,
                      )?.directory.employees.find(
                        ({ id }) => id === employee.id,
                      );
                      if (current) navigation.create(current);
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
) {
  return function AuthorizedScheduleCatalog(input: object) {
    const props = input as ScheduleCatalogProps;
    const schedule = useSyncExternalStore(
      subscribeScheduleDirectory,
      getScheduleSnapshot,
    );
    const catalog = props.useCatalog((value) => value);
    if (!hasAccountScheduleDirectory()) return <Native {...props} />;
    const allowed = schedule?.catalog?.records ?? [];
    const allowedIds = sessionCatalog
      ? new Set(allowed.map(({ id }) => id))
      : undefined;
    const records = allowedIds
      ? catalog.records.filter(({ id }) => allowedIds.has(id))
      : allowed;
    return (
      <Native
        {...props}
        useCatalog={(select) =>
          select({
            ...catalog,
            records,
            settled: !!schedule?.catalog && catalog.settled === true,
          })
        }
      />
    );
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
        | 'conversation.session.header.utilities',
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
              name === 'conversation.session.header.utilities',
            );
            if (name === 'sidebar.right.pane.tab.title')
              dispose = scope.slots.register({ name, key, ...shared }, Wrapper);
            else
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
  });
}
