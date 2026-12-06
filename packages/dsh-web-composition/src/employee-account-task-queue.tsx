import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { useSyncExternalStore } from 'react';
import { NativeTaskQueueStatus } from '../../../apps/web/app/chatflow/4.0/native-task-queue-status';
import { useNativeTaskQueue } from '../../../apps/web/lib/d-entry/use-native-task-queue';
import type { EmployeeAccountSelection } from './employee-account-workbench';

const dock = 'conversation.input.dock';

export function bindEmployeeAccountTaskQueue(
  ctx: Context,
  loginSessionId: string,
  selection: EmployeeAccountSelection,
) {
  function Queue({ sessionId }: Pick<PropsRuntime<typeof dock>, 'sessionId'>) {
    const view = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const active =
      view &&
      !view.signal.aborted &&
      view.root.target.nativeSessionId === sessionId
        ? view
        : null;
    const target = active?.root.target;
    const queue = useNativeTaskQueue(
      target
        ? {
            loginSessionId,
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            viewerId: target.personId,
          }
        : null,
      target?.threadId,
      active?.signal,
    );
    return target ? (
      <NativeTaskQueueStatus queue={queue} threadId={target.threadId} />
    ) : null;
  }
  // Keep the queue adjacent to the editor, after the new-session guide.
  ctx.slots.inject(dock, () =>
    ctx.slots.register(
      { name: dock, id: 'allrice-account-task-queue', order: 1 },
      Queue,
    ),
  );
}
