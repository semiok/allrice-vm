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
type Catalog = { records: readonly { id: string }[]; status: string };
type NativeProps = {
  useSessions: <T>(select: (value: Sessions) => T) => T;
  useCatalog: <T>(select: (value: Catalog) => T) => T;
  onOpenSession(sessionId: string): void;
  onNewTask?(): void;
  onRetry(): Promise<void>;
  t(key: string, ...values: unknown[]): string;
};

function panelSchedule(manager: boolean, snapshot = getScheduleSnapshot()) {
  if (manager && hasAccountScheduleDirectory() && !snapshot?.catalog?.manager)
    return null;
  return snapshot;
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
    const rows = root.querySelectorAll(
      '[data-testid="task-manager-page"] li button[aria-describedby]',
    );
    for (const row of rows) {
      const target = row.getAttribute('aria-describedby');
      const id = target?.split('-metadata-')[1];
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
    const schedule = panelSchedule(manager, snapshot);
    const directory = schedule?.directory;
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
    const panelCatalog = hasAccountScheduleDirectory()
      ? {
          ...catalog,
          records: schedule?.catalog?.records ?? [],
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
        {...props}
        useSessions={(select) => select(projected)}
        useCatalog={(select) => select(panelCatalog)}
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
            {native}
          </div>
        ) : (
          native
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

/** Keep native slot, catalog state, and action callbacks. Replace only the
 * navigation callback and add the read-only owner presentation. */
export function bindEmployeeAutomations(ctx: Context, navigation: Navigation) {
  ctx.inject(['slots', 'layout'], (scope) => {
    if (typeof document !== 'undefined' && document.body) {
      scope.effect(() => bindScheduleCreateCardScope(document.body));
    }
    function decorate(name: 'main' | 'sidebar.right.pane.tab', key: string) {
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
                entry.options.key === key &&
                entry.locale === 'schedule.manager' &&
                entry.options.priority !== -100,
            );
          if (next === source) return;
          source = next;
          dispose?.();
          dispose = undefined;
          if (!next?.inject) return;
          const Native = next.component as ComponentType<NativeProps>;
          const Wrapper = wrapSchedule(
            Native,
            navigation,
            name === 'main',
            () => scope.layout.beginNavigation(),
          );
          if (name === 'main')
            dispose = scope.slots.register(
              {
                name,
                key,
                priority: -100,
                locale: 'schedule.manager',
                inject: next.inject as () => object,
              },
              Wrapper,
            );
          else
            dispose = scope.slots.register(
              {
                name,
                key,
                priority: -100,
                locale: 'schedule.manager',
                inject: next.inject as () => object,
              },
              Wrapper,
            );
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
    decorate('main', 'schedules');
    decorate(
      'sidebar.right.pane.tab',
      '@deepseek-ai/dsh-client-ui-schedule/task',
    );
  });
}
