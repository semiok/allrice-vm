import type { GenerateOptions, UserMessage } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type {} from '@deepseek-ai/dsh-compaction/types';

import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';

export type AccountToolTurn =
  'human' | 'schedule' | 'mixed' | 'goal' | 'continuation' | 'other';

export function isAutomatedToolTurn(turn: AccountToolTurn | undefined) {
  return turn === 'schedule' || turn === 'goal';
}

// rc.2 publishes this source in the native journal without the public type.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed;
  }
}

export function classifyAccountToolTurn(
  turn: AccountToolTurn | undefined,
  goalRound: boolean,
  aiRoot: boolean,
  unscoped: boolean,
) {
  const automated = isAutomatedToolTurn(turn) || goalRound;
  return {
    turn,
    automated,
    aiRoot,
    human: !automated && !aiRoot && (unscoped || turn === 'human'),
  };
}

export const accountHistoryRecord = 'plugin:allrice/account-history-proof';
export const accountDisclosurePolicy = 2;

export function repeatedAccountTool(
  message: GenerateOptions['messages'][number],
) {
  const source = message.role === 'user' && message.source;
  if (
    !source ||
    source.kind !== 'repeat-tool-reminder' ||
    source.form !== 'notice' ||
    typeof source.summary !== 'string'
  )
    return undefined;
  const separator = source.summary.lastIndexOf(' × ');
  return separator > 0 ? source.summary.slice(0, separator) : undefined;
}

export function admittedAccountSteerTarget({ source }: UserMessage) {
  if (source.kind !== 'user' || !('rpcId' in source)) return undefined;
  const principal = source.principal;
  return principal?.kind === 'allrice-d-entry' &&
    'steerTargetMessageId' in principal &&
    typeof principal.steerTargetMessageId === 'string'
    ? principal.steerTargetMessageId
    : undefined;
}

export function isNativeCompactionRecord(
  event: Extract<SessionEvent, { type: 'user/message' }>,
) {
  const source = event.data.source;
  return (
    source.kind === 'compact-checkpoint' &&
    typeof source.compactionId === 'string' &&
    source.compactionId.length > 0 &&
    typeof event.surfaceOp === 'object' &&
    event.surfaceOp.op === 'replace' &&
    event.sourceEventSeqs !== undefined &&
    event.sourceEventSeqs.length > 2 &&
    event.sourceEventSeqs.every((seq) => Number.isSafeInteger(seq))
  );
}

/** Follow the native source events for an actually replaced user message. */
export function accountHistoryCheckpoint(session: Session, messageId: string) {
  let source: number | undefined;
  let checkpoint: string | undefined;
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'user/message') continue;
    if (event.data.id === messageId) source = event.seq;
    else if (
      source !== undefined &&
      event.data.source?.kind === 'compact-checkpoint' &&
      typeof event.surfaceOp === 'object' &&
      event.surfaceOp.op === 'replace' &&
      event.sourceEventSeqs?.some((seq) => seq === source)
    ) {
      source = event.seq;
      checkpoint = event.data.id;
    }
  }
  return checkpoint;
}
