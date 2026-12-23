import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  resolveEmployeeAccent,
  type DEntryDelegationTeam,
} from '@allrice/contracts';
import { createContext, useContext, useSyncExternalStore } from 'react';
import { EmployeeAvatar } from '../../../apps/web/app/chatflow/employee-avatar';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';

const tail = 'conversation.chat.turnTail';
export const EmployeeDelegationAvatar = createContext<
  DEntryDelegationTeam['lead'] | undefined
>(undefined);

export function bindEmployeeChatAvatar(ctx: Context) {
  const port = ctx.allriceEmployeeSidebar;

  function ChatAvatar({
    sessionId,
    turn,
    useSession,
  }: PropsRuntime<typeof tail>) {
    const running = useSession((session) => Boolean(session.running));
    const member = useContext(EmployeeDelegationAvatar);
    const color = useSyncExternalStore(port.subscribe, () => {
      const snapshot = port.getSnapshot();
      if (member && member.nativeSessionId === sessionId) {
        const workspace = snapshot?.tree.workspace;
        const manifest =
          workspace?.workspaceId === member.workspaceId
            ? employeeChoice(workspace, member.employeeInstanceId)
                ?.currentVersion.manifest
            : undefined;
        return resolveEmployeeAccent(
          manifest?.name ?? member.employeeName,
          manifest?.appearance?.accentColor ?? member.accentColor,
        );
      }
      if (!snapshot) return;
      const { tree, nativeSessionIds, activeNativeEmployee } = snapshot;
      const session = nativeSessionIds
        ? tree.workspace.sessions.find(
            (item) => nativeSessionIds.get(item.id) === sessionId,
          )
        : undefined;
      const employeeId =
        activeNativeEmployee?.sessionId === sessionId
          ? activeNativeEmployee.employeeInstanceId
          : session && sessionEmployeeKey(session);
      if (!employeeId) return;
      const employee = employeeChoice(tree.workspace, employeeId);
      return resolveEmployeeAccent(
        employee?.currentVersion.manifest.name ?? session?.employeeName ?? '',
        employee?.currentVersion.manifest.appearance?.accentColor,
      );
    });
    if (!color) return null;
    return (
      <span data-allrice-chat-avatar="">
        <EmployeeAvatar
          accentColor={color}
          size={24}
          working={turn.status === 'open' && running}
        />
      </span>
    );
  }

  ctx.slots.inject(tail, () =>
    ctx.slots.register(
      { name: tail, id: 'allrice-employee-avatar' },
      ChatAvatar,
    ),
  );
}
