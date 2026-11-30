'use client';

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type ComponentProps,
} from 'react';
import {
  Button,
  IconPanelLeftOutlineRegular,
  IconSettingsOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { DEntrySelectionInput } from '@allrice/contracts';
import type { WorkbenchCommand } from '../../../lib/d-entry/page-messages';
import { ChatSidebarFrame } from '../chat-sidebar-frame';
import { EmployeeCreateDialog } from '../employee-create-dialog';
import { employeeChoice, sessionEmployeeKey } from '../employee-instances';
import { EmployeeSidebarView } from '../employee-sidebar-view';
import type { Session, Workspace } from '../chatflow-types';
import {
  useEmployeeSidebarManagement,
  type EmployeeSidebarManagement,
} from './employee-sidebar-management';
import saas from '../dsh-saas.module.css';
import styles from './employee-outer-sidebar.module.css';

type Catalog = Pick<Workspace, 'employees' | 'sessions'>;
type WorkbenchAction = Exclude<
  WorkbenchCommand['action'],
  'appearance' | 'select-session'
>;

export type DirectoryPrincipal = {
  organizationId: string;
  workspaceId: string;
  viewerId: string;
  loginSessionId: string;
};

export type EmployeePrewarmTarget = DEntrySelectionInput & { threadId: string };

const mobileQuery = '(max-width: 760px)';
function subscribeCompact(update: () => void) {
  const media = matchMedia(mobileQuery);
  media.addEventListener('change', update);
  return () => media.removeEventListener('change', update);
}
const compact = () => matchMedia(mobileQuery).matches;
const no = () => false;

export function EmployeeOuterSidebar({
  principal,
  selection,
  pending,
  revision,
  readAnchor,
  isCurrentDirectory,
  drawer,
  setDrawer,
  setDialogOpen,
  settingsOpen,
  automationsOpen,
  command,
  navigate,
  refresh,
  onLoginChanged,
  onEmployeeArchived,
  onPrewarmTargets,
  onEmployeeInterest,
  archiveActiveSession,
  children,
}: {
  principal?: DirectoryPrincipal;
  selection: DEntrySelectionInput;
  pending: boolean;
  revision: number;
  readAnchor(): string;
  isCurrentDirectory(scope: DirectoryPrincipal, revision: number): boolean;
  drawer: boolean;
  setDrawer(open: boolean): void;
  setDialogOpen(open: boolean): void;
  settingsOpen: boolean;
  automationsOpen: boolean;
  command(action: WorkbenchAction, returnFocus?: HTMLElement | null): boolean;
  navigate(
    selection: DEntrySelectionInput,
    reopen: boolean,
    resumeEmployee: boolean,
  ): void;
  refresh(): void;
  onLoginChanged(): void;
  onEmployeeArchived(employeeId: string): void;
  onPrewarmTargets(value: {
    targets: readonly EmployeePrewarmTarget[];
    employeeCount: number;
  }): void;
  onEmployeeInterest: NonNullable<
    ComponentProps<typeof EmployeeSidebarView>['onEmployeeInterest']
  >;
  archiveActiveSession: EmployeeSidebarManagement['archiveActiveSession'];
  children: ReactNode;
}) {
  const isCompact = useSyncExternalStore(subscribeCompact, compact, no);
  const [collapsed, setCollapsed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [directoryFailure, setDirectoryFailure] = useState(false);
  const [directory, setDirectory] = useState<{
    principal: DirectoryPrincipal;
    catalog: Catalog;
  }>();
  const latest = useRef({
    principal,
    readAnchor,
    isCurrentDirectory,
    onLoginChanged,
    command,
  });
  latest.current = {
    principal,
    readAnchor,
    isCurrentDirectory,
    onLoginChanged,
    command,
  };
  const menu = useRef<HTMLButtonElement>(null);
  const drawerWasOpen = useRef(drawer);
  const headers = useMemo(
    () =>
      principal && {
        'x-allrice-organization-id': principal.organizationId,
        'x-allrice-workspace-id': principal.workspaceId,
        'x-allrice-expected-viewer-id': principal.viewerId,
        'x-allrice-expected-session-id': principal.loginSessionId,
      },
    [principal],
  );
  const lifetime = useMemo(() => new AbortController(), [principal]);

  useEffect(() => () => lifetime.abort(), [lifetime]);

  useEffect(() => {
    if (!principal || !headers) return;
    const active = new AbortController();
    const signal = AbortSignal.any([active.signal, lifetime.signal]);
    const query = new URLSearchParams({
      entry: '4.0',
      workspaceId: principal.workspaceId,
      employeeInstanceId: latest.current.readAnchor(),
    });
    const current = () =>
      !signal.aborted && latest.current.isCurrentDirectory(principal, revision);
    void fetch('/api/v1/workspace?' + query, {
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    })
      .then(async (response) => {
        if (!current()) return;
        if (response.status === 401) {
          setDirectory(undefined);
          latest.current.onLoginChanged();
        } else if ([403, 404, 409].includes(response.status)) {
          setDirectory(undefined);
        }
        if (!response.ok) {
          setDirectoryFailure(true);
          return;
        }
        const raw = (await response.json()) as Catalog &
          Omit<DirectoryPrincipal, 'loginSessionId'>;
        if (
          !current() ||
          raw.viewerId !== principal.viewerId ||
          raw.workspaceId !== principal.workspaceId ||
          raw.organizationId !== principal.organizationId ||
          !Array.isArray(raw.employees) ||
          !Array.isArray(raw.sessions)
        )
          return;
        const employeeIds = new Set(
          raw.employees.map((employee) => employee.instanceId),
        );
        const sessions = raw.sessions.filter(
          (session) =>
            session.ownerId === principal.viewerId &&
            session.visibility === 'private' &&
            !session.archivedAt &&
            employeeIds.has(sessionEmployeeKey(session)),
        );
        setDirectory({
          principal,
          catalog: { employees: raw.employees, sessions },
        });
        setDirectoryFailure(false);
      })
      .catch(() => {
        if (current()) setDirectoryFailure(true);
      });
    return () => active.abort();
  }, [headers, lifetime, principal, revision]);

  const catalog =
    directory?.principal === principal ? directory?.catalog : undefined;
  const workspace = useMemo<Workspace | null>(
    () =>
      principal && catalog
        ? {
            organizationId: principal.organizationId,
            workspaceId: principal.workspaceId,
            viewerId: principal.viewerId,
            ...catalog,
            employeeProfiles: [],
            sessionModels: [],
            canAdminister: false,
          }
        : null,
    [principal, catalog],
  );
  useEffect(() => {
    const newest = new Map<string, Session>();
    for (const session of workspace?.sessions ?? []) {
      const employee = sessionEmployeeKey(session);
      const previous = newest.get(employee);
      if (
        !previous ||
        Date.parse(previous.updatedAt) < Date.parse(session.updatedAt)
      )
        newest.set(employee, session);
    }
    const targets = workspace
      ? Array.from(newest.values())
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
          .map((session) => ({
            workspaceId: workspace.workspaceId,
            employeeInstanceId: sessionEmployeeKey(session),
            threadId: session.id,
          }))
      : [];
    onPrewarmTargets({
      targets,
      employeeCount: workspace?.employees.length ?? 0,
    });
  }, [onPrewarmTargets, workspace]);

  const management = useEmployeeSidebarManagement(
    workspace,
    principal && headers
      ? {
          scopeId: principal.loginSessionId,
          headers,
          lifetime: lifetime.signal,
          onAuthenticationRequired: onLoginChanged,
          archiveActiveSession,
          onEmployeeChanged(instance) {
            if (
              instance.workspaceId !== principal.workspaceId ||
              instance.organizationId !== principal.organizationId ||
              instance.ownerId !== principal.viewerId ||
              lifetime.signal.aborted
            )
              return;
            if (instance.archivedAt) {
              onEmployeeArchived(instance.id);
              setDirectory((current) =>
                current?.principal === principal
                  ? {
                      principal,
                      catalog: {
                        employees: current.catalog.employees.filter(
                          ({ instanceId }) => instanceId !== instance.id,
                        ),
                        sessions: current.catalog.sessions.filter(
                          (session) =>
                            sessionEmployeeKey(session) !== instance.id,
                        ),
                      },
                    }
                  : current,
              );
            }
            refresh();
          },
          onSessionChanged(session) {
            if (
              lifetime.signal.aborted ||
              session.ownerId !== principal.viewerId
            )
              return;
            if (session.archivedAt)
              setDirectory((current) =>
                current?.principal === principal
                  ? {
                      principal,
                      catalog: {
                        ...current.catalog,
                        sessions: current.catalog.sessions.filter(
                          ({ id }) => id !== session.id,
                        ),
                      },
                    }
                  : current,
              );
            refresh();
          },
        }
      : undefined,
  );

  const dialogOpen = creating || management?.dialogOpen === true;
  useLayoutEffect(() => {
    setDialogOpen(dialogOpen);
    return () => setDialogOpen(false);
  }, [dialogOpen, setDialogOpen]);
  useLayoutEffect(() => {
    if (!drawer && drawerWasOpen.current && !pending)
      menu.current?.focus({ preventScroll: true });
    drawerWasOpen.current = drawer;
  }, [drawer, pending]);
  useEffect(() => {
    if (!isCompact) setDrawer(false);
  }, [isCompact, setDrawer]);

  function workbenchAction(
    action: WorkbenchAction,
    fallback?: () => void,
    opener?: HTMLElement,
  ) {
    if (dialogOpen || !principal) return;
    if (pending) {
      fallback?.();
      return;
    }
    if (drawer) {
      const employee = readAnchor();
      setDrawer(false);
      requestAnimationFrame(() => {
        if (
          latest.current.principal === principal &&
          latest.current.readAnchor() === employee
        ) {
          if (!latest.current.command(action, menu.current)) fallback?.();
        }
      });
    } else if (
      !command(
        action,
        opener ??
          (document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null),
      )
    )
      fallback?.();
  }
  const openSettings = useRef(() => {});
  openSettings.current = () => workbenchAction('settings');
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.code !== 'Comma' ||
        !event.metaKey ||
        !event.altKey ||
        event.defaultPrevented ||
        event.repeat
      )
        return;
      event.preventDefault();
      openSettings.current();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const railCollapsed = !isCompact && collapsed;
  const drawerOpen = isCompact && drawer;
  return (
    <div className={styles.host} data-outer-workbench>
      <div
        className={styles.sidebar}
        data-collapsed={railCollapsed || undefined}
        hidden={isCompact && !drawerOpen}
        inert={settingsOpen || dialogOpen}
      >
        {workspace && management && (
          <ChatSidebarFrame
            collapsed={railCollapsed}
            overlay={drawerOpen}
            archive={management.archive}
            employeeArchiveOpen={management.showArchive}
            onCollapsedChange={
              isCompact ? () => setDrawer(false) : setCollapsed
            }
            onCreateEmployee={() => {
              if (railCollapsed) setCollapsed(false);
              setCreating(true);
            }}
            onOpenArchive={management.openArchive}
            onOpenAutomations={() => workbenchAction('automations')}
            automationsActive={automationsOpen}
            employeeTree={
              <EmployeeSidebarView
                workspace={workspace}
                sessions={workspace.sessions}
                activeId={selection.threadId ?? null}
                pendingEmployeeAssignmentId={selection.employeeInstanceId}
                archive={management.archive}
                collapsed={railCollapsed}
                onDetails={management.openDetails}
                onEmployeeInterest={onEmployeeInterest}
                onSelectSession={(threadId) => {
                  const session = workspace.sessions.find(
                    ({ id }) => id === threadId,
                  );
                  if (session)
                    navigate(
                      {
                        workspaceId: workspace.workspaceId,
                        employeeInstanceId: sessionEmployeeKey(session),
                        threadId,
                      },
                      false,
                      false,
                    );
                }}
                onNewSession={(employeeInstanceId) => {
                  if (!employeeChoice(workspace, employeeInstanceId)) return;
                  const create = () =>
                    navigate(
                      {
                        workspaceId: workspace.workspaceId,
                        employeeInstanceId,
                      },
                      false,
                      false,
                    );
                  if (employeeInstanceId === selection.employeeInstanceId)
                    workbenchAction('new-session', create);
                  else create();
                }}
              />
            }
            settings={
              <Button
                size="sm"
                variant="ghost"
                className={
                  railCollapsed
                    ? styles.settingsRail
                    : saas.automationNavigation
                }
                aria-label="设置"
                aria-haspopup="dialog"
                aria-expanded={settingsOpen}
                onClick={(event) =>
                  workbenchAction('settings', undefined, event.currentTarget)
                }
              >
                <IconSettingsOutlineRegular size={18} />
                {!railCollapsed && '设置'}
              </Button>
            }
          />
        )}
        {!isCompact && !workspace && principal && directoryFailure && (
          <div className={styles.catalogFailure} role="alert">
            <p>暂时无法刷新员工列表。</p>
            <Button size="sm" variant="outline" onClick={refresh}>
              重试
            </Button>
          </div>
        )}
      </div>
      <section className={styles.workbench} aria-label="员工工作台">
        {isCompact && principal && (
          <div
            className={styles.toolbar}
            inert={drawerOpen || settingsOpen || dialogOpen}
          >
            <Button
              ref={menu}
              size="sm"
              variant="toolbar"
              aria-label={workspace ? '展开侧边栏' : '重新加载员工列表'}
              aria-expanded={drawerOpen}
              aria-controls="chat-sidebar"
              onClick={workspace ? () => setDrawer(true) : refresh}
            >
              <IconPanelLeftOutlineRegular size={18} />
            </Button>
          </div>
        )}
        <div className={styles.frames}>{children}</div>
      </section>
      {management?.overlays}
      {workspace && principal && headers && creating && (
        <EmployeeCreateDialog
          personal
          workspace={principal}
          headers={headers}
          onAuthenticationRequired={onLoginChanged}
          onClose={() => setCreating(false)}
          onCreated={(instance) => {
            if (lifetime.signal.aborted) return;
            setCreating(false);
            navigate(
              {
                workspaceId: instance.workspaceId,
                employeeInstanceId: instance.id,
              },
              true,
              false,
            );
            refresh();
          }}
        />
      )}
    </div>
  );
}
