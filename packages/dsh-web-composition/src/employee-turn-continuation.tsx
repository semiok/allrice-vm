import type { Context } from '@deepseek-ai/cordis';
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import { Button } from '@allrice/ui/workbench';
import { IconEditOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';
import css from './employee-turn-continuation.module.css';

const tail = 'conversation.chat.turnTail';
const continuableErrors = new Set([
  'PI_AI_ERROR',
  'SERVER',
  'TRANSPORT',
  'TIMEOUT',
]);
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
  refreshQueue: (sessionId: string) => void,
) {
  // The existing input dock owns the durable queue read. A turn footer shares
  // its idle verdict and asks that same owner to refresh after the turn closes.
  type IdleRead = { view: EmployeeAccountActiveRoot; startedAt: number };
  let idleRead: IdleRead | undefined;
  const listeners = new Set<() => void>();
  function publish(read: IdleRead | undefined) {
    idleRead = read;
    for (const listener of listeners) listener();
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  ctx.inject(['conversation', 'sessions'], (native) => {
    function Continuation({ slot }: { slot: PropsRuntime<typeof tail> }) {
      const { sessionId, turn, useAccess, useSession, useChat } = slot;
      const read = useSyncExternalStore(subscribe, () => idleRead);
      const view = read?.view;
      const authority = native.get?.('allriceWorkbenchQueries')?.document;
      const isDenied = () => !!view && !!authority?.isDenied(view.root.target);
      const denied = useSyncExternalStore(
        authority?.subscribeAccess ?? selection.subscribe,
        isDenied,
      );
      const [observedAt] = useState(() => performance.now());
      const idle = useSession(sessionIdle);
      const latest = useChat((chat) => chat.timeline.turnOrder.at(-1));
      const canPrompt = useAccess('session/prompt');
      const [notice, setNotice] = useState('');
      useEffect(() => {
        if (!denied && idle && canPrompt && latest === turn.turn)
          refreshQueue(sessionId);
      }, [denied, idle, canPrompt, latest, sessionId, turn.turn]);
      const current = () =>
        view &&
        idleRead === read &&
        read.startedAt > observedAt &&
        !isDenied() &&
        selection.getSnapshot() === view &&
        !view.signal.aborted &&
        view.root.target.nativeSessionId === sessionId;
      if (denied || !idle || latest !== turn.turn || !canPrompt || !current())
        return null;

      function stageDraft() {
        if (!current()) return;
        const binding = native.sessions.binding(sessionId);
        if (!binding || !sessionIdle(binding.session.getSnapshot())) return;
        const result = native.conversation.input.requestDraftInitialization(
          binding,
          { prompt: continuationDraft, clearPreviousDraft: false },
        );
        if (result === 'applied') {
          setNotice('');
          native.conversation.input.for(binding.ctx).focus();
        } else {
          setNotice(
            result === 'preserved'
              ? '当前对话已有草稿，原输入已保留。'
              : '输入框暂不可编辑，请稍后再试。',
          );
        }
      }

      return (
        <div className={css.actions}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            startIcon={<IconEditOutlineRegular size={14} />}
            onClick={stageDraft}
          >
            填入续办草稿
          </Button>
          <span role="status" className={css.notice}>
            {notice}
          </span>
        </div>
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
      return <Continuation key={props.turn.end?.seq} slot={props} />;
    }

    native.slots.inject(tail, () =>
      native.slots.register(
        { name: tail, id: 'allrice-turn-continuation' },
        TurnTail,
      ),
    );
  });

  return (view: EmployeeAccountActiveRoot, startedAt: number) => {
    const read = { view, startedAt };
    publish(read);
    return () => {
      if (idleRead === read) publish(undefined);
    };
  };
}
