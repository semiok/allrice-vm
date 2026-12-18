import { bindEmployeeTeamDisplay } from '../employee-team-display.js';
import type { Context } from '@deepseek-ai/cordis';
import { type DEntryDelegationStatus } from '@allrice/contracts';
import { employeeChoice } from '../../../../apps/web/app/chatflow/employee-instances';
import { bindEmployeeDelegationCard } from '../employee-delegation-card';
import { bindEmployeeDelegationSidebar } from '../employee-delegation-sidebar';
import { bindEmployeeDelegationTeam } from '../employee-delegation-team';

import type { WorkbenchFeature } from './scope';

import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountWorkbenchPort,
} from '../employee-account-workbench';

type TeamPorts = Pick<
  EmployeeAccountWorkbenchPort,
  | 'getDirectory'
  | 'subscribeDirectory'
  | 'loginSessionId'
  | 'accountId'
  | 'queryReadAuthority'
  | 'readDelegation'
  | 'retainTeamHistory'
  | 'readDelegationTeam'
  | 'principal'
  | 'holdDirectoryRoot'
  | 'isDirectoryRootUncovered'
  | 'readTeamAccess'
> & {
  getFocusedRoot(): EmployeeAccountActiveRoot | null;
  getNativeSessionId():
    Parameters<Context['sessions']['binding']>[0] | undefined;
  bindNavigation(
    coordinator?: Pick<
      ReturnType<typeof bindEmployeeDelegationSidebar>,
      'releaseForMain' | 'canStop'
    >,
  ): void;
};

export const teamFeature: WorkbenchFeature<TeamPorts> = {
  id: 'team',
  activeViews: ['conversation'],
  mount(scope) {
    const { native, ports: port, signal: active, selection } = scope;
    let teamSidebar:
      ReturnType<typeof bindEmployeeDelegationSidebar> | undefined;
    const readDelegation = port.readDelegation;
    if (readDelegation) {
      const seenDelegationThreads = new Set<string>();
      function canShowDelegation(target: DEntryDelegationStatus) {
        const workspace = port.getDirectory()?.workspace;
        if (workspace?.workspaceId !== target.workspaceId) return true;
        if (!employeeChoice(workspace, target.employeeInstanceId)) return false;
        if (workspace.sessions.some(({ id }) => id === target.threadId)) {
          seenDelegationThreads.add(target.threadId);
          return true;
        }
        return !seenDelegationThreads.has(target.threadId);
      }
      bindEmployeeDelegationCard(
        native,
        readDelegation,
        async (receipt, caller, followWorkspace, cover, authorization) => {
          const source = selection.getSnapshot();
          if (!source) return;
          const sidebar = teamSidebar;
          if (
            !followWorkspace &&
            authorization &&
            sidebar?.focusRetainedInline(source, receipt, authorization)
          )
            return;
          const opening =
            !followWorkspace &&
            sidebar?.beginInlineOpen(source, receipt.threadId, caller);
          const signal = opening
            ? opening.signal
            : AbortSignal.any([caller, source.signal]);
          const current = () =>
            !signal.aborted && selection.getSnapshot() === source;
          const root = source.root.target;
          const crossWorkspace = receipt.workspaceId !== root.workspaceId;
          try {
            const [target, team] = await Promise.all([
              readDelegation(receipt.id, signal),
              opening && sidebar?.readTeamForOpen(source, signal),
              cover(signal),
            ]);
            if (!current()) return;
            const { id, workspaceId, employeeInstanceId, threadId } = target;
            if (
              id !== receipt.id ||
              workspaceId !== receipt.workspaceId ||
              employeeInstanceId !== receipt.employeeInstanceId ||
              threadId !== receipt.threadId ||
              !canShowDelegation(target)
            )
              throw Error('Delegation unavailable');

            if (followWorkspace) {
              if (crossWorkspace) {
                const query = new URLSearchParams({
                  workspaceId,
                  employeeInstanceId,
                  threadId,
                });
                location.assign('/chatflow/4.0?' + query);
              }
              return;
            }

            if (opening && team) {
              const roster = [team.lead, ...team.tasks];
              const sourceIsMember = roster.some(
                (member) =>
                  member.threadId === root.threadId &&
                  member.workspaceId === root.workspaceId &&
                  member.employeeInstanceId === root.employeeInstanceId &&
                  member.nativeSessionId === root.nativeSessionId,
              );
              const member = team.tasks.find(
                (row) =>
                  row.id === id &&
                  row.threadId === threadId &&
                  row.workspaceId === workspaceId &&
                  row.employeeInstanceId === employeeInstanceId &&
                  row.nativeSessionId !== root.nativeSessionId,
              );
              if (
                sourceIsMember &&
                member &&
                opening.commit(member, authorization)
              )
                return;
            }
          } finally {
            if (opening) opening.close();
          }
          return crossWorkspace ? 'workspace' : 'unavailable';
        },
        active,
        {
          selection,
          isDenied: scope.isDenied,
          subscribe: port.subscribeDirectory,
          getSnapshot: port.getDirectory,
          canShow: canShowDelegation,
          employeeName(target) {
            if (
              port.getDirectory()?.workspace.workspaceId === target.workspaceId
            )
              return scope.employees.get(target.employeeInstanceId)?.name;
          },
        },
      );
    }
    const readTeamAccess = port.readTeamAccess;
    const teamDock = readTeamAccess
      ? bindEmployeeTeamDisplay(
          native,
          { ...port, signal: active },
          {
            subscribe: scope.subscribe,
            getSnapshot() {
              const owner = port.getFocusedRoot();
              const root = owner?.root;
              const id = port.getNativeSessionId();
              if (!scope.isVisible() || !root || !id) return null;
              if (id === root.target.nativeSessionId) return owner;
              const child = native.sessions.binding(id)?.session.getSnapshot()
                .subagent?.address;
              return child?.parentSessionId === root.target.nativeSessionId &&
                child.childSessionId === id
                ? owner
                : null;
            },
          },
          async (owner, signal) => {
            const { epoch } = await readTeamAccess(owner.root.target, signal);
            signal.throwIfAborted();
            if (epoch && port.getFocusedRoot() === owner && scope.isVisible())
              teamSidebar?.observeGrant(owner, epoch);
            return epoch !== null;
          },
        )
      : undefined;
    if (teamDock && port.readDelegationTeam) {
      const isTeamSession = (threadId: string) =>
        port
          .getDirectory()
          ?.workspace.sessions.some(
            (thread) => thread.id === threadId && thread.teamSession,
          ) ?? false;
      teamSidebar = bindEmployeeDelegationSidebar(
        native,
        port,
        selection,
        teamDock,
        isTeamSession,
        active,
        port.readDelegationTeam,
      );
      bindEmployeeDelegationTeam(
        native,
        teamDock,
        teamSidebar,
        isTeamSession,
        (id) => scope.employees.get(id)?.accentColor,
      );
    }
    port.bindNavigation(teamSidebar);
    return () => port.bindNavigation();
  },
};
