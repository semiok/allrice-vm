import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-llm';

type Inspection = Pick<
  Awaited<ReturnType<Context['sessionController']['inspect']>>,
  'events' | 'inheritedEventCount'
>;
export type PendingAccountRecovery = Readonly<{
  messageId: string;
  requestId: string;
  cursor: number;
  nativeSessionId: string;
}>;

/** Recover an unclaimed input only. A removed, replaced, seeded or consumed
 * item cannot retry, even if some later event reused its native identity. */
export function readPendingAccountRecovery(
  inspection: Inspection,
  wanted: PendingAccountRecovery,
) {
  if (inspection.inheritedEventCount !== 0) return null;
  const pending = {
    'next-turn': [] as UserMessage[],
    'next-step': [] as UserMessage[],
  };
  let original: UserMessage | undefined;
  for (const event of inspection.events) {
    if (event.type === 'user/message' && event.data.id === wanted.messageId)
      return null;
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, inserted, removedCount = 0 } = event.data;
    const queue = pending[target];
    if (
      !queue ||
      start < 0 ||
      start + removedCount > queue.length ||
      queue
        .slice(start, start + removedCount)
        .some(({ id }) => id === wanted.messageId)
    )
      return null;
    for (const message of inserted) {
      if (message.id !== wanted.messageId) continue;
      const { source } = message;
      if (
        original ||
        event.seq !== wanted.cursor ||
        target !== 'next-turn' ||
        source?.kind !== 'user' ||
        !('rpcId' in source) ||
        source.rpcId !== wanted.requestId ||
        source.principal?.kind !== 'allrice-d-entry'
      )
        return null;
      original = message;
    }
    queue.splice(start, removedCount, ...inserted);
  }
  if (
    !original ||
    pending['next-turn'].length !== 1 ||
    pending['next-turn'][0] !== original ||
    pending['next-step'].length !== 0
  )
    return null;

  return {
    message: original,
    checkpointId: createHash('sha256')
      .update(JSON.stringify([wanted.nativeSessionId, wanted.cursor, original]))
      .digest('hex'),
  };
}

/** rc.2 has public Inbox ownership but no public pure wake. Move only the
 * original unclaimed message, preserving its id, bytes and authentic source. */
export async function activatePendingAccountRecovery(
  agent: Agent,
  message: UserMessage,
  flush: () => Promise<boolean>,
  signal: AbortSignal,
) {
  if (
    agent.status !== 'idle' ||
    agent.inbox.nextTurn.length !== 1 ||
    agent.inbox.nextStep.length !== 0 ||
    !isDeepStrictEqual(agent.inbox.nextTurn[0], message)
  )
    throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
  signal.throwIfAborted();
  const before = agent.session.snapshotEvents().length;
  const original = agent.inbox.nextTurn[0]!;
  if (!agent.inbox.remove(original.id))
    throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
  agent.followup(original);
  const moved = agent.session
    .snapshotEvents()
    .slice(before)
    .some(
      (event) =>
        event.type === 'agent/inbox/spliced' &&
        event.data.inserted.some((inserted) =>
          isDeepStrictEqual(inserted, original),
        ),
    );
  if (!moved || !(await flush()))
    throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
  signal.throwIfAborted();
  return original.id;
}
