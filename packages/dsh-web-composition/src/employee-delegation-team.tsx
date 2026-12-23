import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  IconUsersOutlineRegular,
  StateDot,
  Tag,
  Tooltip,
  useDismissOnOutsidePointer,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  employeeColorPalette,
  resolveEmployeeAccent,
  type DEntryDelegationTeam,
  type DEntryTaskQueueState,
} from '@allrice/contracts';
import type { EmployeeTeamTaskDock } from './employee-team-display';
import type { ReadonlyEmployeeDirectory } from './workbench-features/scope';
import type { EmployeeAccountActiveRoot } from './employee-account-workbench';
import type { bindEmployeeDelegationSidebar } from './employee-delegation-sidebar';
import { DelegationTaskActions } from './employee-delegation-card';
import { DelegationTeamPopover } from './employee-delegation-popover';
import { sessionHistoryDenied } from './employee-sidebar-history';
import { durationText } from '../../../apps/web/lib/chatflow/cloud-operation-presenter';
import { EmployeeAvatar } from '../../../apps/web/app/chatflow/employee-avatar';
import css from './employee-delegation-team.module.css';

const header = 'conversation.session.header.actions';
const panelGap = 5;
const compactTokens = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const status: Record<DEntryTaskQueueState, [string, StateDotState]> = {
  queued: ['待处理', 'idle'],
  reserved: ['准备中', 'ongoing'],
  dispatching: ['准备中', 'ongoing'],
  running: ['运行中', 'ongoing'],
  recovering: ['正在恢复', 'ongoing'],
  uncertain: ['结果待核对', 'warning'],
  succeeded: ['已完成', 'done'],
  failed: ['失败', 'error'],
  cancelled: ['已取消', 'idle'],
};

type Member = DEntryDelegationTeam['lead'];
type Task = DEntryDelegationTeam['tasks'][number];

function useMemberAccent(directory: ReadonlyEmployeeDirectory, member: Member) {
  return useSyncExternalStore(directory.subscribe, () => {
    const employee = directory.get(member.employeeInstanceId);
    return employee?.workspaceId === member.workspaceId
      ? employee.accentColor
      : undefined;
  });
}

function teamMembers(view: DEntryDelegationTeam, threadId: string) {
  const colleagues = new Map<string, Task>();
  for (const task of view.tasks) {
    const saved = colleagues.get(task.employeeInstanceId);
    if (
      !saved ||
      task.threadId === threadId ||
      (saved.threadId !== threadId &&
        status[task.state][1] === 'ongoing' &&
        status[saved.state][1] !== 'ongoing')
    )
      colleagues.set(task.employeeInstanceId, task);
  }
  return [
    {
      member: view.lead,
      label: view.leadRunning ? '运行中' : '未运行',
      dot: view.leadRunning ? ('ongoing' as const) : undefined,
    },
    ...[...colleagues.values()].map((member) => {
      const [label, dot] = status[member.state];
      return { member, label, dot };
    }),
  ];
}

function MemberCard({
  member,
  label,
  dot,
  current,
  highlight,
  directory,
  disabled,
  onOpen,
}: {
  member: Member;
  label: string;
  dot?: StateDotState;
  current: boolean;
  highlight: boolean;
  directory: ReadonlyEmployeeDirectory;
  disabled: boolean;
  onOpen(): void;
}) {
  const accent = useMemberAccent(directory, member);
  const currentStyle = current
    ? ({
        '--dsw-alias-state-business-primary':
          employeeColorPalette[
            resolveEmployeeAccent(
              member.employeeName,
              accent ?? member.accentColor,
            )
          ].value,
      } as CSSProperties)
    : undefined;
  return (
    <Tooltip
      label="打开成员会话"
      side="bottom"
      gap={4}
      disabled={current || disabled}
    >
      <Button
        className={
          highlight ? css.member + ' ' + css.memberCurrent : css.member
        }
        variant="ghost"
        size="sm"
        style={currentStyle}
        disabled={disabled}
        onClick={onOpen}
      >
        <span className={css.memberDot}>
          <EmployeeAvatar
            name={member.employeeName}
            accentColor={accent ?? member.accentColor}
            working={dot === 'ongoing'}
            size={18}
          />
        </span>
        <span className={css.memberText}>
          <span className={css.memberName}>
            <span className={css.memberNameText}>{member.employeeName}</span>
            {current && (
              <Tag tone="info" className={css.currentTag}>
                当前会话
              </Tag>
            )}
          </span>
          <small>{label}</small>
        </span>
        {(member.tokenUsage !== undefined ||
          member.durationMs !== undefined) && (
          <small className={css.memberMetrics}>
            {member.tokenUsage !== undefined && (
              <span>{compactTokens.format(member.tokenUsage)} tok</span>
            )}
            {member.durationMs !== undefined && (
              <span className={css.memberDuration}>
                {durationText(member.durationMs)}
              </span>
            )}
          </small>
        )}
      </Button>
    </Tooltip>
  );
}

export function DelegationTeamTaskCard({
  task,
  disabled,
  onOpen,
  stop,
}: {
  task: Task;
  disabled: boolean;
  onOpen(): void;
  stop?: { pending: boolean; failed: boolean; run(): void };
}) {
  const [label, dot] = status[task.state];
  const summary = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const paragraph = summary.current;
    if (expanded || !paragraph) return;
    const measure = () =>
      setClamped(paragraph.scrollHeight > paragraph.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(paragraph);
    return () => observer.disconnect();
  }, [expanded, task.description]);
  return (
    <article className={css.task}>
      <div className={css.taskTitle}>
        <EmployeeAvatar
          name={task.employeeName}
          accentColor={task.accentColor}
          working={dot === 'ongoing'}
          size={24}
        />
        <strong>{task.employeeName}</strong>
        <span className={css.taskState}>
          <StateDot state={dot} /> {task.state === 'running' ? '进行中' : label}
        </span>
      </div>
      {task.description && (
        <p
          ref={summary}
          className={expanded ? undefined : css.clampedDescription}
        >
          {task.description}
        </p>
      )}
      <DelegationTaskActions
        className={css.meta}
        toggleClassName={css.taskAction}
        expanded={expanded}
        toggle={clamped || expanded ? () => setExpanded(!expanded) : undefined}
        open={onOpen}
        disabled={disabled}
        stop={stop}
      />
      {stop?.failed && <p role="alert">取消失败，请重试。</p>}
    </article>
  );
}

export function bindEmployeeDelegationTeam(
  ctx: Context,
  dock: EmployeeTeamTaskDock,
  sidebar: ReturnType<typeof bindEmployeeDelegationSidebar>,
  isTeamSession: (threadId: string) => boolean,
  employeeDirectory: ReadonlyEmployeeDirectory,
) {
  // The upstream TeamAction is registered as a closed component and jumps
  // between native child sessions. Use its public primitives and layout for
  // the account's delegation roots, with this tab destination.
  function TeamAction({ owner }: { owner: EmployeeAccountActiveRoot }) {
    const [open, setOpen] = useState(false);
    const [failed, setFailed] = useState<{
      owner: EmployeeAccountActiveRoot;
      generation: number;
    }>();
    const view = useSyncExternalStore(sidebar.subscribe, () =>
      sidebar.currentTeam(owner),
    );
    const denied = useSyncExternalStore(sidebar.subscribe, () =>
      sidebar.teamDenied(owner),
    );
    const generation = useSyncExternalStore(sidebar.subscribe, () =>
      sidebar.grantGeneration(owner),
    );
    const failure = denied
      ? 'denied'
      : !view && failed?.owner === owner && failed.generation === generation
        ? 'temporary'
        : undefined;
    const [retry, setRetry] = useState(0);
    const pinned = useRef(false);
    const hover = useRef<number>(undefined);
    const root = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const label = useRef<HTMLSpanElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const body = useRef<HTMLDivElement>(null);
    const footprint = useRef<{
      owner: EmployeeAccountActiveRoot;
      height: number;
      compact: boolean;
    }>(undefined);
    const threadId = owner.root.target.threadId;
    const stopHover = useCallback(() => window.clearTimeout(hover.current), []);
    const close = useCallback(() => {
      stopHover();
      pinned.current = false;
      setOpen(false);
    }, [stopHover]);

    useEffect(() => stopHover, [stopHover]);
    useDismissOnOutsidePointer(
      root,
      open,
      (next) => {
        if (!next) close();
      },
      panel,
    );

    useEffect(() => {
      if (!open) return;
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, owner.signal]);
      let timer: number | undefined;
      let reading = false;
      async function refresh() {
        if (signal.aborted || reading) return;
        reading = true;
        window.clearTimeout(timer);
        try {
          const current = await sidebar.readTeam(owner, signal);
          if (signal.aborted || sidebar.grantGeneration(owner) !== generation)
            return;
          setFailed(undefined);
          if (
            current.leadRunning ||
            current.tasks.some(
              ({ state }) =>
                state !== 'succeeded' &&
                state !== 'failed' &&
                state !== 'cancelled',
            )
          )
            timer = window.setTimeout(refresh, 2000);
        } catch (error) {
          if (signal.aborted || sidebar.grantGeneration(owner) !== generation)
            return;
          if (!sessionHistoryDenied(error)) {
            setFailed({ owner, generation });
            timer = window.setTimeout(refresh, 2000);
          }
        } finally {
          reading = false;
        }
      }
      const off = sidebar.subscribeDirectory(() => void refresh());
      void refresh();
      return () => {
        off();
        stop.abort();
        window.clearTimeout(timer);
      };
    }, [open, owner, retry, generation]);

    function reveal() {
      stopHover();
      if (open || owner.signal.aborted) return;
      setOpen(true);
    }
    function scheduleOpen() {
      stopHover();
      if (
        open ||
        !label.current ||
        getComputedStyle(label.current).display === 'none'
      )
        return;
      hover.current = window.setTimeout(reveal, 150);
    }
    function scheduleClose() {
      stopHover();
      if (!pinned.current) hover.current = window.setTimeout(close, 120);
    }
    function openConversation(member: Member) {
      close();
      sidebar.open(member);
    }

    const members = view ? teamMembers(view, threadId) : [];
    const previous =
      footprint.current?.owner === owner ? footprint.current : undefined;
    const compact = view
      ? members.length === 1 && view.tasks.length === 0
      : previous?.compact;
    useLayoutEffect(() => {
      const node = body.current;
      if (!open || !view || !node) return;
      const measure = () => {
        footprint.current = {
          owner,
          height: node.getBoundingClientRect().height,
          compact: !!compact,
        };
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }, [open, view, owner, compact]);
    return (
      <DelegationTeamPopover
        open={open}
        compact={!!compact}
        sideOffset={panelGap}
        rootRef={root}
        rootClassName={css.root}
        panelRef={panel}
        panelClassName={
          compact ? css.panel + ' ' + css.panelCompact : css.panel
        }
        ariaLabel="智能体团队"
        shouldFocusOnOpen={() => pinned.current}
        onOpenChange={(nextOpen, details) => {
          if (nextOpen) {
            if (owner.signal.aborted) {
              details.cancel();
              return;
            }
            stopHover();
            pinned.current = true;
            if (open) {
              panel.current?.focus();
              return;
            }
            setOpen(true);
            return;
          }
          if (details.reason === 'trigger-press') {
            details.cancel();
            stopHover();
            pinned.current = true;
            panel.current?.focus();
            return;
          }
          // Stock rc.2 TeamAction dismisses outside clicks via bubbling-phase
          // pointerdown (`useDismissOnOutsidePointer`), not Base UI's click-based
          // `outside-press`. Non-guard `focus-out` (e.g. composer focus on thread
          // restore) is also canceled, while Base UI focus-guard Tab exit remains
          // enabled to prevent a keyboard focus trap under `<Popover>`.
          if (
            details.reason === 'outside-press' ||
            (details.reason === 'focus-out' && !details.fromFocusGuard)
          ) {
            details.cancel();
            return;
          }
          if (
            details.reason === 'escape-key' &&
            panel.current?.contains(document.activeElement)
          )
            trigger.current?.focus();
          close();
        }}
        onRootMouseLeave={scheduleClose}
        onPanelMouseEnter={stopHover}
        onPanelMouseLeave={scheduleClose}
        trigger={
          <Button
            ref={trigger}
            className={css.trigger}
            variant="ghost"
            size="sm"
            aria-label="智能体团队"
            aria-haspopup="dialog"
            aria-expanded={open}
            onMouseEnter={scheduleOpen}
            onClick={() => {
              stopHover();
              pinned.current = true;
              if (open) panel.current?.focus();
              else reveal();
            }}
          >
            <IconUsersOutlineRegular size={14} />
            <span ref={label} className={css.triggerLabel}>
              智能体团队
            </span>
          </Button>
        }
      >
        <div
          ref={body}
          className={css.body}
          style={{ flexBasis: view ? undefined : previous?.height }}
        >
          <section>
            <h3>成员 {members.length > 1 && <span>{members.length}</span>}</h3>
            {failure && (
              <div className={css.notice} role="alert">
                <StateDot state="error" />
                {failure === 'denied'
                  ? '团队进展已失去访问权限。'
                  : '暂时无法读取团队进展。'}
                {failure === 'temporary' && (
                  <Button
                    size="sm"
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    重试
                  </Button>
                )}
              </div>
            )}
            {view ? (
              <div className={css.roster}>
                {members.map(({ member, label, dot }) => (
                  <MemberCard
                    key={member.threadId}
                    member={member}
                    label={label}
                    dot={dot}
                    current={member.threadId === threadId}
                    highlight={
                      member.threadId === threadId && members.length > 1
                    }
                    directory={employeeDirectory}
                    disabled={!sidebar.canOpen(member)}
                    onOpen={() => openConversation(member)}
                  />
                ))}
              </div>
            ) : (
              !failure && (
                <div className={css.notice} role="status">
                  <StateDot state="ongoing" /> 正在加载团队…
                </div>
              )
            )}
          </section>
          {view && (
            <section>
              {view.tasks.length ? (
                <>
                  <h3>
                    共享任务 <span>{view.tasks.length}</span>
                  </h3>
                  <div className={css.tasks}>
                    {view.tasks.map((task) => (
                      <SharedTaskCard
                        key={task.id}
                        owner={owner}
                        task={task}
                        disabled={!sidebar.canOpen(task)}
                        onOpen={() => openConversation(task)}
                      />
                    ))}
                  </div>
                </>
              ) : (
                <p className={css.emptyNotice}>
                  暂无共享任务，可以通过对话创建
                </p>
              )}
            </section>
          )}
        </div>
      </DelegationTeamPopover>
    );
  }

  function SharedTaskCard({
    owner,
    task,
    ...actions
  }: Omit<Parameters<typeof DelegationTeamTaskCard>[0], 'stop'> & {
    owner: EmployeeAccountActiveRoot;
  }) {
    const accentColor =
      useMemberAccent(employeeDirectory, task) ?? task.accentColor;
    const stopStatus = useSyncExternalStore(sidebar.subscribe, () =>
      sidebar.canCancelTask(owner, task)
        ? (sidebar.stopStatus(owner, task) ?? 'ready')
        : undefined,
    );
    return (
      <DelegationTeamTaskCard
        {...actions}
        task={{ ...task, accentColor }}
        stop={
          stopStatus
            ? {
                pending: stopStatus === 'stopping',
                failed: stopStatus === 'failed',
                run: () => void sidebar.cancelTask(owner, task),
              }
            : undefined
        }
      />
    );
  }

  return ctx.slots.inject(header, () =>
    ctx.slots.register(
      { name: header, id: 'allrice-delegation-team', order: -20 },
      function DelegationTeam({ sessionId }) {
        const state = useSyncExternalStore(dock.subscribe, dock.getSnapshot);
        const owner = state.root;
        const receiving = useSyncExternalStore(
          sidebar.subscribeDirectory,
          () => !!owner && isTeamSession(owner.root.target.threadId),
        );
        const current =
          owner &&
          !owner.signal.aborted &&
          owner.root.target.nativeSessionId === sessionId;
        const authorized =
          current && (state.historyGrant === true || receiving);
        const preview = current && !authorized && state.showPendingTrigger;
        return (
          <div className={preview ? `${css.slot} ${css.root}` : css.slot}>
            {authorized ? (
              <TeamAction key={owner.root.target.threadId} owner={owner} />
            ) : preview ? (
              <span
                className={`${css.trigger} ${css.preview}`}
                data-team-trigger-preview=""
                aria-hidden="true"
              >
                <IconUsersOutlineRegular size={14} />
                <span className={css.triggerLabel}>智能体团队</span>
              </span>
            ) : null}
          </div>
        );
      },
    ),
  );
}
