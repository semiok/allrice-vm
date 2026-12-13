import type { Context } from '@deepseek-ai/cordis';
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { useSyncExternalStore } from 'react';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';

const tail = 'conversation.chat.turnTail';
const continuableErrors = new Set(['PI_AI_ERROR', 'SERVER', 'TRANSPORT']);
const continuationDraft =
  '请接着处理上一轮中断的任务。先核对已有进度、结果和执行回执，从尚未完成的步骤继续。已完成的操作无需重复。如果有操作结果无法确认，请先告诉我需要核对什么。';

function sessionIdle(session: SessionSnapshot) {
  return (
    session.openState === 'open' &&
    !session.removed &&
    !session.running &&
    !session.awaitingFirstTurn &&
    !session.pendingSubmissions.length
  );
}

export function bindEmployeeTurnContinuation(
  ctx: Context,
  selection: EmployeeAccountSelection,
) {
  // The existing input dock owns the durable queue read. A turn footer shares
  // its idle verdict without starting a second request or touching the queue.
  let idleView: EmployeeAccountActiveRoot | undefined;
  const listeners = new Set<() => void>();
  function publish(view: EmployeeAccountActiveRoot | undefined) {
    idleView = view;
    for (const listener of listeners) listener();
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  ctx.inject(['conversation', 'sessions'], (native) => {
    function Continuation({ slot }: { slot: PropsRuntime<typeof tail> }) {
      const { sessionId, turn, useAccess, useSession, useChat } = slot;
      const view = useSyncExternalStore(subscribe, () => idleView);
      const idle = useSession(sessionIdle);
      const latest = useChat((chat) => chat.timeline.turnOrder.at(-1));
      const canPrompt = useAccess('session/prompt');
      const current = () =>
        view &&
        idleView === view &&
        selection.getSnapshot() === view &&
        !view.signal.aborted &&
        view.root.target.nativeSessionId === sessionId;
      if (!idle || latest !== turn.turn || !canPrompt || !current())
        return null;

      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            if (!current()) return;
            const binding = native.sessions.binding(sessionId);
            if (!binding || !sessionIdle(binding.session.getSnapshot())) return;
            const result = native.conversation.input.requestDraftInitialization(
              binding,
              { prompt: continuationDraft, clearPreviousDraft: false },
            );
            const input = native.conversation.input.for(binding.ctx);
            if (result === 'applied') input.focus();
            else if (result === 'preserved')
              input.notify('info', '当前对话已有草稿，原输入已保留。');
            else input.notify('info', '输入框暂不可编辑，请稍后再试。');
          }}
        >
          填入续办草稿
        </Button>
      );
    }

    function TurnTail(props: PropsRuntime<typeof tail>) {
      const reason = props.turn.end?.data.reason;
      if (
        props.turn.status !== 'closed' ||
        reason?.kind !== 'error' ||
        !reason.error.code ||
        !continuableErrors.has(reason.error.code)
      )
        return null;
      return <Continuation slot={props} />;
    }

    native.slots.inject(tail, () =>
      native.slots.register(
        { name: tail, id: 'allrice-turn-continuation' },
        TurnTail,
      ),
    );
  });

  return (view: EmployeeAccountActiveRoot) => {
    publish(view);
    return () => {
      if (idleView === view) publish(undefined);
    };
  };
}
