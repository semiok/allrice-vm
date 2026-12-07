import { randomUUID } from 'node:crypto';
import type { NativeModelAttemptKind } from '../../native-web/owner.js';
import type { PromptOwner } from './types.js';

export const promptKey = (
  adapterId: string,
  sessionId: string,
  requestId: string,
) => JSON.stringify([adapterId, sessionId, requestId]);

export function readNativePromptContributors<
  Id,
  T extends Pick<PromptOwner, 'authorityKey' | 'revoked'>,
>(ids: readonly Id[], read: (id: Id) => T | undefined) {
  const first = read(ids[0]!);
  if (!first || first.revoked.aborted) return null;
  const contributors = [first];
  for (const id of ids.slice(1)) {
    const next = read(id);
    if (
      !next ||
      next.revoked.aborted ||
      next.authorityKey !== first.authorityKey
    )
      return null;
    contributors.push(next);
  }
  return { first, contributors };
}

export function nativeRunExecutionIds(
  executions: Map<string, string>,
  originalRunId: string,
  attempt: {
    sessionId: string;
    sourceTurn: number;
    delegated: boolean;
    kind: NativeModelAttemptKind;
    id: string;
  },
) {
  const { sessionId, sourceTurn, delegated, kind, id } = attempt;
  const runKey = JSON.stringify(['turn', sessionId, sourceTurn]);
  const runId = delegated
    ? (executions.get(runKey) ?? randomUUID())
    : originalRunId;
  if (delegated) executions.set(runKey, runId);
  // The Run can span both schedule legs. An attempt result belongs to
  // its exact native occurrence, including its Session and turn.
  const executionKey = JSON.stringify([runId, sessionId, sourceTurn, kind, id]);
  const executionId = executions.get(executionKey) ?? randomUUID();
  executions.set(executionKey, executionId);
  return { runId, executionId };
}
