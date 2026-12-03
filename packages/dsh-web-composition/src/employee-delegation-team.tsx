import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconUsersOutlineRegular,
  MenuSurface,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  employeeColorForeground,
  employeeColorPalette,
  resolveEmployeeAccent,
  type DEntryDelegationTeam,
  type DEntrySelectionInput,
  type DEntryTaskQueueState,
} from '@allrice/contracts';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import css from './employee-delegation-team.module.css';

const header = 'conversation.session.header.actions';
const statuses: Record<DEntryTaskQueueState, [string, StateDotState]> = {
  queued: ['排队中', 'idle'],
  reserved: ['排队中', 'idle'],
  dispatching: ['运行中', 'ongoing'],
  running: ['运行中', 'ongoing'],
  recovering: ['正在恢复', 'ongoing'],
  uncertain: ['结果待核对', 'warning'],
  succeeded: ['已完成', 'done'],
  failed: ['失败', 'error'],
  cancelled: ['已取消', 'idle'],
};

type Person = DEntryDelegationTeam['lead'];

function memberTaskPriority(state: DEntryTaskQueueState) {
  if (statuses[state][1] === 'ongoing') return 2;
  if (state === 'queued' || state === 'reserved' || state === 'uncertain')
    return 1;
  return 0;
}

function Status({ status: [label, dot] }: { status: [string, StateDotState] }) {
  return (
    <span className={css.status}>
      <StateDot state={dot} />
      {label}
    </span>
  );
}

function MemberRow({
  member,
  status,
  lead,
  open,
}: {
  member: Person;
  status: [string, StateDotState];
  lead?: boolean;
  open(): void;
}) {
  const accent = resolveEmployeeAccent(member.employeeName, member.accentColor);
  return (
    <Button
      className={css.member}
      onClick={open}
      aria-label={
        lead
          ? '打开' + member.employeeName + '的发起会话'
          : '查看' + member.employeeName + '的执行过程'
      }
    >
      <span
        className={css.avatar}
        style={{
          backgroundColor: employeeColorPalette[accent].value,
          color: employeeColorForeground(accent),
        }}
        aria-hidden="true"
      >
        {Array.from(member.employeeName)[0]}
      </span>
      <span className={css.identity}>
        <strong>{member.employeeName}</strong>
        <small>{lead ? '发起员工' : '协作员工'}</small>
      </span>
      <Status status={status} />
      <IconChevronRightOutlineRegular size={14} />
    </Button>
  );
}

export function bindEmployeeDelegationTeam(
  ctx: Context,
  dock: EmployeeTeamTaskDock,
  read: NonNullable<EmployeeAccountWorkbenchPort['readDelegationTeam']>,
  navigate: (target: DEntrySelectionInput & { threadId: string }) => void,
  isTeamSession: (threadId: string) => boolean,
) {
  return ctx.slots.inject(header, () =>
    ctx.slots.register(
      { name: header, id: 'allrice-delegation-team', order: 5 },
      function TeamAction({ sessionId }) {
        const state = useSyncExternalStore(dock.subscribe, dock.getSnapshot);
        const root = state.root;
        const owner =
          root &&
          root.root.target.nativeSessionId === sessionId &&
          (state.granted || isTeamSession(root.root.target.threadId))
            ? root
            : null;
        const [opened, setOpened] = useState<typeof owner>(null);
        const [view, setView] = useState<DEntryDelegationTeam>();
        const [failed, setFailed] = useState(false);
        const [retry, setRetry] = useState(0);
        const [top, setTop] = useState(0);
        const trigger = useRef<HTMLButtonElement>(null);
        const panel = useRef<HTMLDivElement>(null);
        const active = !!owner && owner === opened && !owner.signal.aborted;

        useEffect(() => {
          if (!owner) setOpened(null);
        }, [owner]);

        useEffect(() => {
          if (!active || !owner) return;
          const stop = new AbortController();
          const signal = AbortSignal.any([stop.signal, owner.signal]);
          let timer: number | undefined;
          async function refresh() {
            if (signal.aborted) return;
            try {
              if (!owner) return;
              const current = await read(owner.root.target, signal);
              if (signal.aborted) return;
              setView(current);
              setFailed(false);
            } catch {
              if (signal.aborted) return;
              setFailed(true);
            }
            timer = window.setTimeout(refresh, 2_000);
          }
          void refresh();
          return () => {
            stop.abort();
            window.clearTimeout(timer);
          };
        }, [active, owner, retry]);

        useEffect(() => {
          if (!active) return;
          panel.current?.focus();
          const place = () =>
            setTop(trigger.current?.getBoundingClientRect().bottom ?? 0);
          const outside = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (
              !panel.current?.contains(target) &&
              !trigger.current?.contains(target)
            )
              setOpened(null);
          };
          window.addEventListener('resize', place);
          document.addEventListener('pointerdown', outside, true);
          return () => {
            window.removeEventListener('resize', place);
            document.removeEventListener('pointerdown', outside, true);
          };
        }, [active]);

        if (!owner) return null;
        function close() {
          setOpened(null);
          trigger.current?.focus();
        }
        function open(member: Person) {
          setOpened(null);
          navigate({
            workspaceId: member.workspaceId,
            employeeInstanceId: member.employeeInstanceId,
            threadId: member.threadId,
          });
        }
        const members = new Map<
          string,
          DEntryDelegationTeam['tasks'][number]
        >();
        for (const task of view?.tasks ?? []) {
          const current = members.get(task.employeeInstanceId);
          if (
            !current ||
            memberTaskPriority(task.state) > memberTaskPriority(current.state)
          )
            members.set(task.employeeInstanceId, task);
        }

        return (
          <>
            <Button
              ref={trigger}
              size="sm"
              variant={active ? 'outline' : 'ghost'}
              icon={<IconUsersOutlineRegular size={14} />}
              aria-haspopup="dialog"
              aria-expanded={active}
              onClick={() => {
                if (active) return close();
                setView(undefined);
                setFailed(false);
                setTop(trigger.current?.getBoundingClientRect().bottom ?? 0);
                setOpened(owner);
              }}
            >
              智能体团队
            </Button>
            {active &&
              createPortal(
                <MenuSurface
                  className={css.panel}
                  style={{ insetBlockStart: top }}
                  ref={panel}
                  tabIndex={-1}
                  role="dialog"
                  aria-label="智能体团队"
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape') return;
                    event.stopPropagation();
                    close();
                  }}
                >
                  <header className={css.heading}>
                    <strong>智能体团队</strong>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="关闭智能体团队"
                      onClick={close}
                    >
                      <IconCloseOutlineRegular size={16} />
                    </Button>
                  </header>
                  {failed ? (
                    <div className={css.notice} role="alert">
                      暂时无法读取团队进展。
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setRetry((previous) => previous + 1)}
                      >
                        重试
                      </Button>
                    </div>
                  ) : !view ? (
                    <p className={css.notice} role="status">
                      <StateDot state="ongoing" />
                      正在读取团队进展
                    </p>
                  ) : (
                    <>
                      <section className={css.section}>
                        <h3>
                          成员 <span>{members.size + 1}</span>
                        </h3>
                        <MemberRow
                          member={view.lead}
                          lead
                          status={
                            view.leadRunning
                              ? statuses.running
                              : ['未运行', 'idle']
                          }
                          open={() => open(view.lead)}
                        />
                        {[...members.values()].map((member) => (
                          <MemberRow
                            key={member.employeeInstanceId}
                            member={member}
                            status={statuses[member.state]}
                            open={() => open(member)}
                          />
                        ))}
                      </section>
                      <section className={css.section}>
                        <h3>
                          共享任务 <span>{view.tasks.length}</span>
                        </h3>
                        {view.tasks.length === 0 && (
                          <p className={css.notice}>还没有委派任务。</p>
                        )}
                        {view.tasks.map((task) => (
                          <article className={css.task} key={task.id}>
                            <div className={css.taskTitle}>
                              <strong>
                                {task.description.length > 24
                                  ? task.description.slice(0, 24) + '…'
                                  : task.description || '委派任务'}
                              </strong>
                              <Status status={statuses[task.state]} />
                            </div>
                            {task.description.length > 24 && (
                              <p>{task.description}</p>
                            )}
                            <div className={css.taskFooter}>
                              <small>负责员工 {task.employeeName}</small>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => open(task)}
                              >
                                查看会话
                              </Button>
                            </div>
                          </article>
                        ))}
                      </section>
                    </>
                  )}
                </MenuSurface>,
                document.body,
              )}
          </>
        );
      },
    ),
  );
}
