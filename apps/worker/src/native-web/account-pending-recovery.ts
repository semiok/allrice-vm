import { accountNativePromptRequestId } from './native-inbox-facts.mjs';
import type { inspectNativeSession } from './native-session-observation.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import { isNativeContinuationInput } from './account-capabilities/session-binding-wire.js';

type Inspection = Pick<
  Awaited<ReturnType<typeof inspectNativeSession>>,
  'events' | 'inheritedEventCount'
>;
export type PendingAccountRecovery = Readonly<{
  messageId: string;
  requestId: string;
  cursor: number;
  nativeSessionId: string;
  continuation?: true;
  scopeId?: string;
}>;

/** Recover an unclaimed input only. A removed, replaced, seeded or consumed
 * item cannot retry, even if some later event reused its native identity. */
export function readPendingAccountRecovery(
  inspection: Inspection,
  wanted: PendingAccountRecovery,
) {
  const cut = readAccountRecoveryCut(inspection, wanted);
  return cut?.kind === 'pending'
    ? { message: cut.message, checkpointId: cut.checkpointId }
    : null;
}

/** A matching durable cancellation is evidence even if its RPC reply was lost. */
export function readAccountRecoveryCut(
  inspection: Inspection,
  wanted: PendingAccountRecovery,
) {
  if (
    inspection.inheritedEventCount !== 0 ||
    (wanted.continuation && !wanted.scopeId)
  )
    return null;
  const pending = {
    'next-turn': [] as UserMessage[],
    'next-step': [] as UserMessage[],
  };
  let original: UserMessage | undefined;
  let discarded = false;
  for (const event of inspection.events) {
    if (event.type === 'user/message' && event.data.id === wanted.messageId)
      return null;
    if (event.type !== 'agent/inbox/spliced') continue;
    const { target, start, inserted, removedCount = 0 } = event.data;
    const queue = pending[target];
    if (!queue || start < 0 || start + removedCount > queue.length) return null;
    if (
      queue
        .slice(start, start + removedCount)
        .some(({ id }) => id === wanted.messageId)
    ) {
      if (!original || discarded || event.data.outcome !== 'canceled')
        return null;
      discarded = true;
    }
    for (const message of inserted) {
      if (message.id !== wanted.messageId) continue;
      if (original) {
        // A recovery wake removes and reinserts the same immutable retry.
        // A later Host may recover this cut only while it is still unclaimed.
        if (
          !wanted.continuation ||
          !discarded ||
          target !== 'next-turn' ||
          start !== 0 ||
          queue.length !== 0 ||
          inserted.length !== 1 ||
          !isDeepStrictEqual(message, original)
        )
          return null;
        discarded = false;
        original = message;
        continue;
      }
      const { source } = message;
      if (
        event.seq !== wanted.cursor ||
        target !== 'next-turn' ||
        (wanted.continuation
          ? !isNativeContinuationInput(message)
          : source?.kind !== 'user') ||
        !('rpcId' in source) ||
        accountNativePromptRequestId(source) !== wanted.requestId ||
        source.principal?.kind !== 'allrice-d-entry' ||
        (wanted.scopeId !== undefined &&
          (!('scopeId' in source.principal) ||
            source.principal.scopeId !== wanted.scopeId))
      )
        return null;
      original = message;
    }
    queue.splice(start, removedCount, ...inserted);
  }
  if (
    !original ||
    (!discarded &&
      (pending['next-turn'].length !== 1 ||
        pending['next-turn'][0] !== original ||
        pending['next-step'].length !== 0))
  )
    return null;

  return {
    kind: discarded ? ('discarded' as const) : ('pending' as const),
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
  onWake?: () => void,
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
  onWake?.();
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
