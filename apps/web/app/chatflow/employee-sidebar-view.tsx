'use client';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  nativeSubagentActivityUnknown,
  type NativeSubagentRead,
} from './native-subagent-presentation';
import {
  Button,
  IconEllipsisOutlineRegular,
  IconArchiveOutlineRegular,
  IconEditOutlineRegular,
  IconUserOutlineRegular,
  IconClockOutlineRegular,
  IconMailReadOutlineRegular,
  IconMailUnreadOutlineRegular,
  IconPlusOutlineRegular,
  Menu,
  MenuItemButton,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { useSessionArchive } from './use-session-archive';
import type { Session, Workspace } from './chatflow-types';
import { SessionNodeItem } from './dsh-upstream/workspace/Rows';
import { Button as WorkbenchButton, IconButton } from '@allrice/ui/workbench';
import type { EmployeeSidebarOrderActions } from './4.0/use-employee-sidebar-order';
import type { EmployeeSidebarManagement } from './4.0/employee-sidebar-management';
import {
  employeeAccent,
  employeeGroups,
  isEmployeeSessionVisible,
  employeePreferenceKey,
  employeeSessionPreview,
  employeeSessionPreviewLimit,
  employeeTranslate,
  readEmployeeExpansion,
} from './employee-navigation';
import { EmployeeAvatar } from './employee-avatar';
import css from './employee-sidebar.module.css';
import workspaceCss from './dsh-upstream/archive/WorkspaceBrowser.module.css';
import {
  employeeChoice,
  employeeChoiceProfile,
  sessionEmployeeKey,
} from './employee-instances';

const emptyNativeReads: Record<string, NativeSubagentRead> = {};

const terminalStatus = {
  failed: { label: '失败', state: 'error' },
  cancelled: { label: '已取消', state: 'idle' },
  unknown: { label: '结束结果未知', state: 'idle' },
} as const;

function TerminalStatus({
  outcome,
}: {
  outcome?: Session['completionOutcome'];
}) {
  if (!outcome || outcome === 'succeeded') return null;
  const { label, state } = terminalStatus[outcome];
  return (
    <span title={label} aria-label={label} data-session-outcome={outcome}>
      <StateDot state={state} />
    </span>
  );
}

export function EmployeeSidebarView({
  workspace,
  sessions,
  activeId,
  showSelection = true,
  activeEmployeeAssignmentId,
  pendingEmployeeAssignmentId,
  onNewSession,
  nativeReads = emptyNativeReads,
  onVisibleSessionsChange,
  collapsed,
  onSelectSession,
  onEmployeeNavigate,
  onPrepareSession,
  onDetails,
  onRename,
  onArchiveEmployee,
  order,
  archive,
  directoryPages,
  scheduledSessions,
  renderSessionLeading,
  onMarkSession,
  excludedEmployeeInstanceIds,
  onlyEmployeeInstanceId,
}: {
  archive?: ReturnType<typeof useSessionArchive>;
  directoryPages?: EmployeeSidebarManagement['directoryPages'];
  scheduledSessions?: ReadonlySet<string>;
  renderSessionLeading?: (id: string) => ReactNode;
  onMarkSession?: (id: string, unread: boolean) => void;
  workspace: Workspace;
  sessions: Session[];
  activeId: string | null;
  showSelection?: boolean;
  activeEmployeeAssignmentId?: string;
  pendingEmployeeAssignmentId?: string | null;
  onNewSession?: (assignmentId: string) => void;
  nativeReads?: Record<string, NativeSubagentRead>;
  onVisibleSessionsChange?: (ids: string[]) => void;
  collapsed: boolean;
  onSelectSession: (id: string) => void | Promise<boolean>;
  onEmployeeNavigate?: (instanceId: string) => void;
  onPrepareSession?: (id: string) => void;
  onDetails?: (assignmentId: string, returnFocus?: HTMLButtonElement) => void;
  onRename?: (id: string, opener: HTMLButtonElement) => void;
  onArchiveEmployee?: (id: string, opener: HTMLButtonElement) => void;
  order?: EmployeeSidebarOrderActions;
  excludedEmployeeInstanceIds?: ReadonlySet<string>;
  onlyEmployeeInstanceId?: string;
}) {
  const key = employeePreferenceKey(workspace);
  const statusId = useId();
  const root = useRef<HTMLDivElement>(null);
  const visibleIds = useRef<string[]>([]);
  const requestedDirectoryPreviews = useRef(new Set<string>());
  const activeSession = sessions.find((session) => session.id === activeId);
  const { outcomes, readings, foreignSessionIds } = useMemo(() => {
    const outcomes = new Map<string, Session['completionOutcome']>();
    const readings = new Map<string, boolean>();
    const foreignSessionIds = new Set<string>();
    for (const { id, completionOutcome, readingUnread, ownerId } of sessions) {
      outcomes.set(id, completionOutcome);
      if (readingUnread !== undefined) readings.set(id, readingUnread);
      if (ownerId && ownerId !== workspace.viewerId) foreignSessionIds.add(id);
    }
    return { outcomes, readings, foreignSessionIds };
  }, [sessions, workspace.viewerId]);
  function sessionActions(
    id: string,
    archived: boolean,
  ): NonNullable<typeof archive>['renderActions'] | undefined {
    if (foreignSessionIds.has(id)) return;
    const unread = readings.get(id);
    if (
      archived ||
      archive?.isArchiving?.(id) ||
      unread === undefined ||
      !onMarkSession
    )
      return archive?.renderActions;
    const Icon = unread
      ? IconMailReadOutlineRegular
      : IconMailUnreadOutlineRegular;
    return (name, props, context) => (
      <>
        {archive?.renderActions(name, props, context)}
        {name === 'sidebar.workspaces.session.menu.item' && context && (
          <div className={css.menuItems} role="presentation">
            <MenuItemButton
              icon={<Icon size={14} />}
              onSelect={() => {
                context.hookContext[1](false);
                onMarkSession(id, !unread);
              }}
            >
              {unread ? '标为已读' : '标为未读'}
            </MenuItemButton>
          </div>
        )}
      </>
    );
  }
  const reads = nativeReads;
  const [expansion, setExpansion] = useState(() => readEmployeeExpansion(key));
  const [all, setAll] = useState<Record<string, boolean>>({});
  const [rail, setRail] = useState<string | null>(null);
  const latestSelection = useRef(0);
  const dragSource = useRef<string>(null);
  const touch = useRef<{ id: string; y: number }>(null);
  const suppressClick = useRef(false);
  const [drag, setDrag] = useState<{
    id: string;
    target?: string;
    position?: 'before' | 'after';
  }>();
  const [menu, setMenu] = useState<string>();
  const menuOpener = useRef<HTMLButtonElement>(null);

  function findDropTarget(element: EventTarget | null, y: number) {
    const heading =
      element instanceof Element
        ? element.closest<HTMLElement>('[data-employee-heading]')
        : null;
    const target = heading?.dataset.employeeHeading;
    if (
      !target ||
      !heading ||
      target === dragSource.current ||
      !order?.ids.includes(target)
    )
      return;
    const bounds = heading.getBoundingClientRect();
    return {
      target,
      position:
        y < bounds.top + bounds.height / 2
          ? ('before' as const)
          : ('after' as const),
    };
  }

  function endDrag() {
    dragSource.current = null;
    touch.current = null;
    setDrag(undefined);
  }
  function drop(element: EventTarget | null, y: number) {
    const id = dragSource.current;
    const next = findDropTarget(element, y);
    endDrag();
    if (id && next) void order?.move(id, next.target, next.position);
  }
  function selectSession(id: string, launcher?: HTMLElement) {
    const order = ++latestSelection.current;
    const row =
      launcher ??
      root.current?.querySelector<HTMLElement>(
        `[data-row-key="session:${CSS.escape(id)}"]`,
      );
    const selection = onSelectSession(id);
    if (!selection) {
      setRail(null);
      return;
    }
    void selection.then((opened) => {
      if (order !== latestSelection.current) return;
      if (opened) setRail(null);
      else if (row?.isConnected && document.activeElement === document.body)
        row.focus({ preventScroll: true });
    });
  }
  const activeGroup = activeSession
    ? sessionEmployeeKey(activeSession)
    : activeEmployeeAssignmentId;
  useEffect(() => {
    const target =
      onlyEmployeeInstanceId ?? activeGroup ?? pendingEmployeeAssignmentId;
    if (target)
      setExpansion((current) =>
        current[target] ? current : { ...current, [target]: true },
      );
  }, [
    activeId,
    activeGroup,
    onlyEmployeeInstanceId,
    pendingEmployeeAssignmentId,
  ]);
  useEffect(() => {
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(expansion));
    } catch {
      /* Optional preference storage. */
    }
  }, [key, expansion]);
  const groups = useMemo(() => {
    const rows = employeeGroups(
      workspace,
      sessions,
      activeId,
      expansion,
      archive?.filter,
      archive?.employeeGroups,
      reads,
    ).filter(
      (group) =>
        !excludedEmployeeInstanceIds?.has(group.key) &&
        (!onlyEmployeeInstanceId || group.key === onlyEmployeeInstanceId),
    );
    if (!order) return rows;
    const positions = new Map(order.ids.map((id, index) => [id, index]));
    return rows.sort(
      (a, b) =>
        (positions.get(a.key) ?? Infinity) - (positions.get(b.key) ?? Infinity),
    );
  }, [
    order?.ids,
    workspace,
    sessions,
    activeId,
    expansion,
    archive?.filter,
    archive?.employeeGroups,
    reads,
    excludedEmployeeInstanceIds,
    onlyEmployeeInstanceId,
  ]);
  useEffect(() => {
    if (!onVisibleSessionsChange) return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.rowKey!.slice(
            'session:'.length,
          );
          if (entry.isIntersecting) visible.add(id);
          else visible.delete(id);
        }
        const ids = [...visible].sort();
        if (visibleIds.current.join() !== ids.join()) {
          visibleIds.current = ids;
          onVisibleSessionsChange?.(ids);
        }
      },
      { root: root.current },
    );
    const rows = root.current?.querySelectorAll('[data-row-key^="session:"]');
    rows?.forEach((row) => observer.observe(row));
    if (!rows?.length && visibleIds.current.length) {
      visibleIds.current = [];
      onVisibleSessionsChange?.([]);
    }
    return () => observer.disconnect();
  }, [groups, collapsed, all, onVisibleSessionsChange]);
  useEffect(() => {
    if (collapsed || directoryPages || !archive || archive.loading) return;
    for (const group of groups) {
      if (
        group.expanded &&
        group.sessions.length <
          Math.min(employeeSessionPreviewLimit, group.sessionCount) &&
        !archive.employeePages?.[group.key]
      )
        archive.loadPreview(group.key);
    }
  }, [archive, collapsed, directoryPages, groups]);
  useEffect(() => {
    // The account cursor covers the whole directory. Grab one page when an
    // employee needs a preview and leave any further pages to the reader.
    const missing = new Set(
      !collapsed && directoryPages
        ? groups
            .filter(
              (group) =>
                group.expanded &&
                group.sessions.length <
                  Math.min(employeeSessionPreviewLimit, group.sessionCount),
            )
            .map(({ key }) => key)
        : [],
    );
    const pending = [...missing].some(
      (id) => !requestedDirectoryPreviews.current.has(id),
    );
    requestedDirectoryPreviews.current = missing;
    if (pending && directoryPages?.hasMore()) directoryPages.loadMore();
  }, [collapsed, directoryPages, groups]);
  if (!groups.length) return <p className={css.empty}>当前没有可用员工</p>;
  const prepareSession = (target: EventTarget) => {
    if (!(target instanceof Element)) return;
    const key = target.closest('[data-row-key]')?.getAttribute('data-row-key');
    if (key?.startsWith('session:'))
      onPrepareSession?.(key.slice('session:'.length));
  };
  return (
    <div
      ref={root}
      className={css.root}
      data-collapsed={collapsed || undefined}
      role="tree"
      aria-label="员工与工作"
      onPointerOver={(event) => prepareSession(event.target)}
      onFocusCapture={(event) => prepareSession(event.target)}
      onDragOver={(event) => {
        if (!dragSource.current) return;
        const next = findDropTarget(event.target, event.clientY);
        if (next) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        }
        setDrag({ id: dragSource.current, ...next });
      }}
      onDrop={(event) => {
        if (!dragSource.current) return;
        event.preventDefault();
        drop(event.target, event.clientY);
      }}
      onDragEnd={endDrag}
      onScroll={() => setMenu(undefined)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && rail) {
          event.stopPropagation();
          setRail(null);
        }
      }}
    >
      {groups.map((group) => {
        const employee = employeeChoice(workspace, group.key);
        const profile = employeeChoiceProfile(workspace, group.key);
        const hasDetails = !!(
          employee?.instanceId ||
          profile ||
          group.sessionCount
        );
        const color =
          employee?.currentVersion.manifest.appearance?.accentColor ??
          group.historicalAccent;
        const accent = employeeAccent(group.label, color);
        const working = group.working;
        if (collapsed) {
          const history: Session[] = [];
          if (rail === group.key) {
            for (const session of sessions) {
              if (
                sessionEmployeeKey(session) !== group.key ||
                !isEmployeeSessionVisible(session, activeId) ||
                (archive?.filter !== 'show' &&
                  !!session.archivedAt !== (archive?.filter === 'only'))
              )
                continue;
              history.push(session);
              if (history.length === 3) break;
            }
          }
          return (
            <div
              className={css.railItem}
              key={group.key}
              onMouseEnter={() => setRail(group.key)}
              onMouseLeave={() => setRail(null)}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget))
                  setRail(null);
              }}
            >
              <Button
                size="sm"
                type="button"
                className={css.avatar}
                data-accent={accent}
                aria-label={group.label}
                aria-expanded={rail === group.key}
                onFocus={() => setRail(group.key)}
                onClick={() => {
                  onEmployeeNavigate?.(group.key);
                  setRail(group.key);
                }}
              >
                <EmployeeAvatar
                  name={group.label}
                  accentColor={color}
                  size={28}
                  working={working}
                />
              </Button>
              {rail === group.key && (
                <div
                  className={css.flyout}
                  role="group"
                  aria-label={`${group.label}的工作`}
                >
                  <strong>{group.label}</strong>
                  {onNewSession && employee && (
                    <Button
                      size="sm"
                      type="button"
                      onClick={() => {
                        setRail(null);
                        onNewSession(group.key);
                      }}
                    >
                      和 {group.label} 开新会话
                    </Button>
                  )}
                  {history.map((session) => (
                    <Button
                      size="sm"
                      type="button"
                      key={session.id}
                      onPointerEnter={() => onPrepareSession?.(session.id)}
                      onFocus={() => onPrepareSession?.(session.id)}
                      onClick={(event) =>
                        selectSession(session.id, event.currentTarget)
                      }
                    >
                      {session.title}
                    </Button>
                  ))}
                  {onDetails && hasDetails && (
                    <Button
                      size="sm"
                      type="button"
                      onClick={(event) => {
                        const avatar = event.currentTarget
                          .closest(`.${css.railItem}`)
                          ?.querySelector<HTMLButtonElement>(`.${css.avatar}`);
                        onDetails(group.key, avatar ?? undefined);
                      }}
                    >
                      查看员工详情
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        }
        const canMove =
          !!order &&
          order.ids.includes(group.key) &&
          !order.busy &&
          !onlyEmployeeInstanceId;
        const preview = employeeSessionPreview(group.sessions, activeId);
        const rows = all[group.key] ? group.sessions : preview.rows;
        const pagination = archive?.employeePages?.[group.key];
        const needsPreview =
          !directoryPages &&
          !!archive &&
          group.sessions.length <
            Math.min(employeeSessionPreviewLimit, group.sessionCount) &&
          (!pagination || pagination.loading || !!pagination.error);
        const hasMore = directoryPages
          ? directoryPages.hasMore() &&
            group.sessions.length < group.sessionCount
          : archive?.hasMore(group.key);
        const remaining = Math.max(0, group.sessionCount - rows.length);
        const canExpand = group.sessionCount > 0 || rows.length > 0;
        const expanded = canExpand && group.expanded;
        const setGroupExpanded = (expanded: boolean) => {
          setExpansion((current) => ({ ...current, [group.key]: expanded }));
          if (!expanded)
            setAll((current) => ({ ...current, [group.key]: false }));
        };
        return (
          <section
            key={group.key}
            className={css.group}
            aria-label={group.label}
          >
            <div
              className={css.employeeCard}
              data-accent={accent}
              data-employee-heading={group.key}
              data-active={
                (showSelection &&
                  (group.containsCurrent ||
                    activeGroup === group.key ||
                    (!activeId &&
                      pendingEmployeeAssignmentId === group.key))) ||
                undefined
              }
              data-expanded={expanded || undefined}
              data-dragging={drag?.id === group.key || undefined}
              data-insert={
                drag?.target === group.key ? drag?.position : undefined
              }
              draggable={canMove}
              onDragStart={(event) => {
                if (
                  !canMove ||
                  (event.target instanceof Element &&
                    event.target.closest('[data-employee-actions]'))
                ) {
                  event.preventDefault();
                  return;
                }
                dragSource.current = group.key;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', group.key);
                setMenu(undefined);
                setDrag({ id: group.key });
              }}
            >
              <WorkbenchButton
                variant="ghost"
                size="inline"
                className={css.employeeToggle}
                type="button"
                role="treeitem"
                data-row-key={`workspace:${group.key}`}
                tabIndex={0}
                aria-label={group.label}
                aria-describedby={statusId + group.key}
                aria-expanded={canExpand ? expanded : undefined}
                aria-keyshortcuts={
                  canMove ? 'Alt+ArrowUp Alt+ArrowDown' : undefined
                }
                onClick={(event) => {
                  if (suppressClick.current && event.detail > 0) {
                    suppressClick.current = false;
                    return;
                  }
                  if (canExpand) setGroupExpanded(!expanded);
                }}
                onKeyDown={(event) => {
                  if (
                    canExpand &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.shiftKey &&
                    ((event.key === 'ArrowRight' && !expanded) ||
                      (event.key === 'ArrowLeft' && expanded))
                  ) {
                    event.preventDefault();
                    setGroupExpanded(event.key === 'ArrowRight');
                    return;
                  }
                  if (
                    !canMove ||
                    !order ||
                    !event.altKey ||
                    !['ArrowUp', 'ArrowDown'].includes(event.key)
                  )
                    return;
                  event.preventDefault();
                  const index = order.ids.indexOf(group.key);
                  const before = event.key === 'ArrowUp';
                  const target = order.ids[index + (before ? -1 : 1)];
                  if (target)
                    void order.move(
                      group.key,
                      target,
                      before ? 'before' : 'after',
                    );
                }}
              >
                <span
                  className={canMove ? css.touchDrag : undefined}
                  onPointerDown={(event) => {
                    suppressClick.current = false;
                    if (!canMove || event.pointerType !== 'touch') return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    touch.current = { id: group.key, y: event.clientY };
                  }}
                  onPointerMove={(event) => {
                    if (
                      touch.current?.id !== group.key ||
                      (Math.abs(event.clientY - touch.current.y) < 8 &&
                        !dragSource.current)
                    )
                      return;
                    dragSource.current = group.key;
                    const element = document.elementFromPoint(
                      event.clientX,
                      event.clientY,
                    );
                    setDrag({
                      id: group.key,
                      ...findDropTarget(element, event.clientY),
                    });
                  }}
                  onPointerUp={(event) => {
                    if (!touch.current) return;
                    suppressClick.current = !!dragSource.current;
                    drop(
                      document.elementFromPoint(event.clientX, event.clientY),
                      event.clientY,
                    );
                  }}
                  onPointerCancel={endDrag}
                >
                  <EmployeeAvatar
                    name={group.label}
                    accentColor={color}
                    size={28}
                    working={working}
                  />
                </span>
                <span className={css.employeeCopy}>
                  <span className={css.employeeName}>{group.label}</span>
                  <span id={statusId + group.key} className={css.meta}>
                    {working ? (
                      <span className={css.working}>工作中 · </span>
                    ) : null}
                    {group.sessionCount || working
                      ? group.sessionCount + ' 个工作'
                      : '空闲待命'}
                  </span>
                </span>
              </WorkbenchButton>
              <div className={css.actions} data-employee-actions>
                {onNewSession && employee && (
                  <Tooltip
                    label={`和 ${group.label} 开新会话`}
                    side="bottom"
                    align="end"
                  >
                    <IconButton
                      variant="ghost"
                      size="sidebar-action"
                      type="button"
                      aria-label={`和 ${group.label} 开新会话`}
                      onClick={() => {
                        setExpansion((current) =>
                          current[group.key]
                            ? current
                            : { ...current, [group.key]: true },
                        );
                        onNewSession(group.key);
                      }}
                    >
                      <IconPlusOutlineRegular size={15} />
                    </IconButton>
                  </Tooltip>
                )}
                {onDetails && hasDetails && (
                  <Menu
                    open={menu === group.key}
                    onClose={() => setMenu(undefined)}
                    align="end"
                    portal
                    autoFocus
                    listClassName={css.menuItems}
                    anchor={
                      <IconButton
                        variant="ghost"
                        size="sidebar-action"
                        aria-label={`${group.label}的员工操作`}
                        aria-haspopup="menu"
                        aria-expanded={menu === group.key}
                        onClick={(event) => {
                          menuOpener.current = event.currentTarget;
                          setMenu(menu === group.key ? undefined : group.key);
                        }}
                      >
                        <IconEllipsisOutlineRegular size={15} />
                      </IconButton>
                    }
                  >
                    <MenuItemButton
                      icon={<IconUserOutlineRegular size={15} />}
                      onSelect={() => {
                        setMenu(undefined);
                        onDetails(group.key, menuOpener.current ?? undefined);
                      }}
                    >
                      员工详情
                    </MenuItemButton>
                    <MenuItemButton
                      icon={<IconEditOutlineRegular size={15} />}
                      disabled={
                        !onRename ||
                        workspace.writable !== true ||
                        !employee?.canRename
                      }
                      onSelect={() => {
                        setMenu(undefined);
                        if (menuOpener.current)
                          onRename?.(group.key, menuOpener.current);
                      }}
                    >
                      重命名
                    </MenuItemButton>
                    <MenuItemButton
                      icon={<IconArchiveOutlineRegular size={15} />}
                      disabled={
                        !onArchiveEmployee ||
                        workspace.writable !== true ||
                        !employee?.canArchive
                      }
                      onSelect={() => {
                        setMenu(undefined);
                        if (menuOpener.current)
                          onArchiveEmployee?.(group.key, menuOpener.current);
                      }}
                    >
                      归档员工
                    </MenuItemButton>
                  </Menu>
                )}
              </div>
            </div>
            {expanded && (
              <div
                role="group"
                aria-label={`${group.label}的会话`}
                className={`${workspaceCss.flatList} ${css.sessions}`}
              >
                {rows.map((node) => (
                  <div
                    key={node.id}
                    aria-busy={archive?.isArchiving?.(node.id) || undefined}
                  >
                    {archive?.isArchiving?.(node.id) && (
                      <span role="status" className={css.empty}>
                        正在归档…
                      </span>
                    )}
                    <SessionNodeItem
                      node={node}
                      leading={
                        (outcomes.get(node.id) &&
                        outcomes.get(node.id) !== 'succeeded' ? (
                          <TerminalStatus outcome={outcomes.get(node.id)} />
                        ) : (
                          renderSessionLeading?.(node.id)
                        )) ??
                        (scheduledSessions?.has(node.id) ? (
                          <span
                            title="有启用中的自动化任务"
                            aria-label="有启用中的自动化任务"
                          >
                            <IconClockOutlineRegular size={14} />
                          </span>
                        ) : undefined)
                      }
                      currentId={
                        showSelection ? (activeId ?? undefined) : undefined
                      }
                      now={Date.now()}
                      onOpen={selectSession}
                      renderSlot={sessionActions(node.id, node.archived)}
                      t={(key, params) => {
                        const label = employeeTranslate(key, params);
                        const read = reads[node.id];
                        const notice =
                          read === 'error'
                            ? '子智能体状态读取失败'
                            : nativeSubagentActivityUnknown(read)
                              ? node.runningSubagentCount > 0
                                ? '部分子智能体当前活动状态未知'
                                : '子智能体当前活动状态未知'
                              : '';
                        return notice &&
                          ((key.startsWith('status.') &&
                            !key.startsWith('status.compact.')) ||
                            key === 'row.archived')
                          ? `${key.startsWith('status.subagentsRunning.') ? '至少 ' : ''}${label} · ${notice}`
                          : label;
                      }}
                    />
                  </div>
                ))}
                {needsPreview && !pagination?.error && (
                  <span role="status" className={css.empty}>
                    正在加载会话…
                  </span>
                )}
                {((!needsPreview &&
                  (group.sessions.length > rows.length || hasMore)) ||
                  pagination?.error) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={css.more}
                    type="button"
                    disabled={archive?.loading || pagination?.loading}
                    onClick={() => {
                      if (needsPreview) {
                        archive?.loadPreview(group.key);
                        return;
                      }
                      setAll((current) => ({ ...current, [group.key]: true }));
                      if (hasMore) {
                        if (directoryPages) directoryPages.loadMore();
                        else archive?.loadMore(group.key);
                      }
                    }}
                  >
                    {pagination?.loading
                      ? '正在加载会话…'
                      : pagination?.error
                        ? '加载失败，点击重试'
                        : remaining > 0
                          ? `展开其余 ${remaining} 个会话`
                          : '展开更多会话'}
                  </Button>
                )}
                {pagination?.error && (
                  <span role="alert" className={css.empty}>
                    {pagination.error}
                  </span>
                )}
                {all[group.key] && preview.hiddenCount > 0 && (
                  <Button
                    size="sm"
                    className={css.more}
                    type="button"
                    onClick={() =>
                      setAll((current) => ({ ...current, [group.key]: false }))
                    }
                  >
                    收起更多会话
                  </Button>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
