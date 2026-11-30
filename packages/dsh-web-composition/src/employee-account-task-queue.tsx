import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { useSyncExternalStore } from 'react';
import { NativeTaskQueueStatus } from '../../../apps/web/app/chatflow/4.0/native-task-queue-status';
import { useNativeTaskQueue } from '../../../apps/web/lib/d-entry/use-native-task-queue';
import type { EmployeeAccountSelection } from './employee-account-workbench';

const slot = 'conversation.composer.dock';

export function bindEmployeeAccountTaskQueue(
  ctx: Context,
  loginSessionId: string,
  selection: EmployeeAccountSelection,
) {
  function Queue({ sessionId }: PropsRuntime<typeof slot>) {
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
  ctx.slots.inject(slot, () =>
    ctx.slots.register({ name: slot, id: 'allrice-account-task-queue' }, Queue),
  );
}
