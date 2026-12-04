import type { RequestContext } from '@allrice/contracts';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryPrincipalControlScope,
  DEntryPrincipalIssue,
} from '@allrice/d-entry-principal/types';
import { PersonVmError } from '@allrice/person-vm';
import type { NativeWebOwner } from './owner.js';
import {
  waitForPromptFact,
  type NativePromptObservation,
} from './prompt-observation.js';

/** Keep the caller's write fence through positive Guest scope or job exit.
 * Each exact exit check is bounded. Host shutdown cannot cancel the join. */
export async function joinFailedAccountPrompt(input: {
  closeScope(): Promise<void>;
  joinJob(signal: AbortSignal): Promise<void>;
  quarantine(cause: unknown): void;
  cleanupTimeoutMs: number;
  exactStop: AbortSignal;
}) {
  try {
    await input.closeScope();
    return;
  } catch (cause) {
    input.quarantine(cause);
  }
  while (!input.exactStop.aborted) {
    try {
      await input.joinJob(
        AbortSignal.any([
          input.exactStop,
          AbortSignal.timeout(input.cleanupTimeoutMs),
        ]),
      );
      return;
    } catch {
      await delay(250, undefined, {
        signal: input.exactStop,
        ref: false,
      }).catch((error: unknown) => {
        if (!input.exactStop.aborted) throw error;
      });
    }
  }
}

/** The inbox write joins before returning its ACK. Its exact principal still
 * serves native Skill reads until the corresponding prompt ends or is dropped. */
export async function withAccountPromptScope<T extends { kind: 'accepted' }>(
  owner: Pick<
    NativeWebOwner,
    'acquirePrincipal' | 'observeAccountPrompt' | 'modelAdapterId' | 'revoked'
  >,
  issue: DEntryPrincipalIssue,
  context: RequestContext,
  requestId: string,
  features: Readonly<{
    memory: boolean;
    vocational?: boolean;
    allowPreStepCompaction?: boolean;
  }>,
  signal: AbortSignal,
  send: (
    scope: DEntryPrincipalControlScope,
    observer: NativePromptObservation,
    markInboxAccepted: () => void,
  ) => Promise<T>,
  preparationSignal = signal,
): Promise<T> {
  const adapterId = owner.modelAdapterId;
  if (!adapterId || issue.access !== 'execute')
    throw new PersonVmError('AUTHORIZATION_DENIED');
  signal.throwIfAborted();
  const activity = owner.acquirePrincipal(issue, owner.revoked, context);
  let observer: NativePromptObservation | undefined;
  let accepted = false;
  try {
    const scope = await waitForPromptFact(
      activity.run(owner.revoked),
      preparationSignal,
    );
    observer = owner.observeAccountPrompt(
      {
        adapterId,
        scopeId: issue.scopeId,
        requestId,
        sessionId: issue.root.nativeSessionId,
        ...(features.allowPreStepCompaction && {
          allowPreStepCompaction: true as const,
        }),
      },
      owner.revoked,
      features.memory,
      features.vocational,
    );
    await waitForPromptFact(observer.ready, preparationSignal);
    signal.throwIfAborted();
    const receipt = await send(scope, observer, () => {
      accepted = true;
    });
    accepted = true;
    return receipt;
  } finally {
    if (accepted && observer) {
      // Once the Guest ACKs, a later PG or receipt failure cannot close
      // this turn's native Skill/Memory scope before its terminal event.
      void observer.settled
        .then(activity.close, activity.close)
        .catch(() =>
          console.warn('[person-vm] native prompt principal join unconfirmed'),
        );
    } else {
      try {
        await observer?.close();
      } finally {
        await activity.close();
      }
    }
  }
}
