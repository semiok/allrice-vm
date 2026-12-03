import type { RequestContext } from '@allrice/contracts';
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
  features: Readonly<{ memory: boolean; vocational?: boolean }>,
  signal: AbortSignal,
  send: (
    scope: DEntryPrincipalControlScope,
    observer: NativePromptObservation,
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
      },
      owner.revoked,
      features.memory,
      features.vocational,
    );
    await waitForPromptFact(observer.ready, preparationSignal);
    signal.throwIfAborted();
    const receipt = await send(scope, observer);
    accepted = true;
    // Principal control tracks this activity through native close and Host
    // shutdown, even if the remote close acknowledgement is missing.
    void observer.settled
      .then(activity.close, activity.close)
      .catch(() =>
        console.warn('[person-vm] native prompt principal join unconfirmed'),
      );
    return receipt;
  } finally {
    if (!accepted) {
      try {
        await observer?.close();
      } finally {
        await activity.close();
      }
    }
  }
}
