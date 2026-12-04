import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  Menu,
  StateDot,
  type MenuEntry,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  employeeColorForeground,
  employeeColorPalette,
  resolveEmployeeAccent,
  type DEntryDelegationTeam,
  type DEntryTaskQueueState,
} from '@allrice/contracts';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import type { bindEmployeeDelegationSidebar } from './employee-delegation-sidebar';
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

function MemberLabel({
  member,
  status,
  lead,
}: {
  member: Person;
  status: [string, StateDotState];
  lead?: boolean;
}) {
  const accent = resolveEmployeeAccent(member.employeeName, member.accentColor);
  return (
    <span className={css.member}>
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
    </span>
  );
}

function TaskLabel({ task }: { task: DEntryDelegationTeam['tasks'][number] }) {
  return (
    <span className={css.task}>
      <strong>{task.description || '委派任务'}</strong>
      <span className={css.taskMeta}>
        <small>{task.employeeName}</small>
        <Status status={statuses[task.state]} />
        <span className={css.taskAction}>
          查看会话 <IconChevronRightOutlineRegular size={14} />
        </span>
      </span>
    </span>
  );
}

export function bindEmployeeDelegationTeam(
  ctx: Context,
  dock: EmployeeTeamTaskDock,
  read: NonNullable<EmployeeAccountWorkbenchPort['readDelegationTeam']>,
  sidebar: ReturnType<typeof bindEmployeeDelegationSidebar>,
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
        const [pinned, setPinned] = useState(false);
        const [keyboard, setKeyboard] = useState(false);
        const hover = useRef<number>(undefined);
        const active = !!owner && owner === opened && !owner.signal.aborted;

        useEffect(() => {
          if (!owner) setOpened(null);
          return () => window.clearTimeout(hover.current);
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

        if (!owner) return null;
        const reveal = () => {
          if (active || owner.signal.aborted) return;
          setView(undefined);
          setFailed(false);
          setOpened(owner);
        };
        const close = () => {
          window.clearTimeout(hover.current);
          setOpened(null);
          setPinned(false);
          setKeyboard(false);
        };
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

        const targets = new Map<string, Person>();
        const items: MenuEntry[] = [];
        if (failed) {
          items.push(
            { type: 'label', id: 'error', text: '暂时无法读取团队进展。' },
            { id: 'retry', label: '重试' },
          );
        } else if (view) {
          items.push({
            type: 'label',
            id: 'members',
            text: '成员 ' + (members.size + 1),
          });
          const addMember = (
            member: Person,
            status: [string, StateDotState],
            lead?: boolean,
          ) => {
            const id = 'member:' + member.employeeInstanceId;
            targets.set(id, member);
            items.push({
              id,
              label: (
                <MemberLabel member={member} status={status} lead={lead} />
              ),
              disabled: !sidebar.canOpen(member),
            });
          };
          addMember(
            view.lead,
            view.leadRunning ? statuses.running : ['未运行', 'idle'],
            true,
          );
          for (const member of members.values())
            addMember(member, statuses[member.state]);
          items.push(
            { type: 'separator', id: 'groups' },
            {
              type: 'label',
              id: 'tasks',
              text: '共享任务 ' + view.tasks.length,
            },
          );
          if (!view.tasks.length)
            items.push({
              type: 'label',
              id: 'empty',
              text: '还没有委派任务。',
            });
          for (const task of view.tasks) {
            const id = 'task:' + task.id;
            targets.set(id, task);
            items.push({
              id,
              label: <TaskLabel task={task} />,
              disabled: !sidebar.canOpen(task),
            });
          }
        }
        return (
          <Menu
            portal
            open={active}
            closeOnPointerLeave={!pinned}
            autoFocus={keyboard && (!!view || failed)}
            listClassName={css.panel}
            anchor={
              <Button
                className={css.trigger}
                size="sm"
                variant="ghost"
                aria-haspopup="menu"
                aria-expanded={active}
                onPointerEnter={(event) => {
                  if (event.pointerType !== 'mouse' || active) return;
                  hover.current = window.setTimeout(reveal, 150);
                }}
                onPointerLeave={() => window.clearTimeout(hover.current)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown' || active) return;
                  event.preventDefault();
                  setKeyboard(true);
                  setPinned(true);
                  reveal();
                }}
                onClick={() => {
                  window.clearTimeout(hover.current);
                  if (active && pinned) return close();
                  setPinned(true);
                  reveal();
                }}
              >
                智能体团队
                <IconChevronDownOutlineRegular size={14} />
              </Button>
            }
            items={items}
            onClose={close}
            onSelect={(id) => {
              if (id === 'retry') {
                setRetry((previous) => previous + 1);
                return;
              }
              const target = targets.get(id);
              if (!target) return;
              close();
              sidebar.open(target);
            }}
          >
            {!view && !failed && (
              <span className={css.notice} role="status">
                <StateDot state="ongoing" /> 正在读取团队进展
              </span>
            )}
          </Menu>
        );
      },
    ),
  );
}
