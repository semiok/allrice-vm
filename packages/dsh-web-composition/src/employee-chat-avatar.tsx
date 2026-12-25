import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  resolveEmployeeAccent,
  type DEntryDelegationTeam,
} from '@allrice/contracts';
import { createContext, useContext, useSyncExternalStore } from 'react';
import { EmployeeAvatar } from '../../../apps/web/app/chatflow/employee-avatar';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';

const tail = 'conversation.chat.turnTail';
export const EmployeeDelegationAvatar = createContext<
  DEntryDelegationTeam['lead'] | undefined
>(undefined);

export function bindEmployeeChatAvatar(ctx: Context) {
  const port = ctx.allriceEmployeeSidebar;

  function DelegationAvatar({
    member,
  }: {
    member: DEntryDelegationTeam['lead'];
  }) {
    const color = useSyncExternalStore(port.subscribe, () => {
      const workspace = port.getSnapshot()?.tree.workspace;
      const manifest =
        workspace?.workspaceId === member.workspaceId
          ? employeeChoice(workspace, member.employeeInstanceId)?.currentVersion
              .manifest
          : undefined;
      return resolveEmployeeAccent(
        manifest?.name ?? member.employeeName,
        manifest?.appearance?.accentColor ?? member.accentColor,
      );
    });
    return (
      <span data-allrice-chat-avatar="">
        <EmployeeAvatar accentColor={color} size={24} />
      </span>
    );
  }

  function ChatAvatar({ sessionId }: PropsRuntime<typeof tail>) {
    const member = useContext(EmployeeDelegationAvatar);
    // The native Turn tail only renders for completed turns. Its avatar
    // identifies a member in the read-only delegation conversation.
    if (!member || member.nativeSessionId !== sessionId) return null;
    return <DelegationAvatar member={member} />;
  }

  ctx.slots.inject(tail, () =>
    ctx.slots.register(
      { name: tail, id: 'allrice-employee-avatar' },
      ChatAvatar,
    ),
  );
}
