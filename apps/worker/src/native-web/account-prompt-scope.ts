import type { RequestContext } from '@allrice/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { ClientRequest, type IncomingMessage } from 'node:http';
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

export type AuthorizeNativeSend = (send: () => void) => Promise<void>;

export type PromptOfferWire = {
  error?: Error;
  authorize: AuthorizeNativeSend;
  destroyedBeforeWrite?: () => boolean;
};
const offerWire = new AsyncLocalStorage<PromptOfferWire>();

export function scopedPromptSendAuthorization(path: string) {
  return path === '/api/allricePrincipal/invokeScoped'
    ? offerWire.getStore()?.authorize
    : undefined;
}
const httpRequests = channel('http.client.request.created');
let activeOffers = 0;

function observeOfferRequest(event: unknown) {
  const wire = offerWire.getStore();
  if (!wire || !event || typeof event !== 'object' || !('request' in event))
    return;
  const { request } = event;
  if (
    !(request instanceof ClientRequest) ||
    request.path !== '/api/allricePrincipal/invokeScoped'
  )
    return;
  const record = (error: Error) => {
    wire.error ??= error;
  };
  // Sample synchronously at end(). A destroyed request with no socket bytes
  // can prove a local failure; a later transport error cannot prove absence.
  wire.destroyedBeforeWrite = () =>
    request.destroyed &&
    !request.reusedSocket &&
    (!request.socket || request.socket.bytesWritten === 0);
  let response: IncomingMessage | undefined;
  request.prependOnceListener('error', record);
  request.prependOnceListener('response', (incoming: IncomingMessage) => {
    response = incoming;
    incoming.prependOnceListener('error', record);
  });
  request.prependOnceListener('close', () => {
    if (response?.errored) record(response.errored);
  });
}

/** The shared transport folds socket errors before Typert returns. Capture
 * the one scoped HTTP operation without changing its reply or lifetime. */
export async function withAccountPromptOfferWire<T>(
  wire: PromptOfferWire,
  offer: () => Promise<T>,
): Promise<T> {
  if (activeOffers++ === 0) httpRequests.subscribe(observeOfferRequest);
  try {
    return await offerWire.run(wire, offer);
  } finally {
    if (--activeOffers === 0) httpRequests.unsubscribe(observeOfferRequest);
  }
}

/** Keep the caller's write fence through positive Guest scope or job exit.
 * Each exact exit check is bounded. Host shutdown cannot cancel the join.
 * Only a scope acknowledgement leaves the original Guest available to read. */
export async function joinFailedAccountPrompt(input: {
  closeScope(): Promise<void>;
  joinJob(signal: AbortSignal): Promise<void>;
  quarantine(cause: unknown): void;
  cleanupTimeoutMs: number;
  exactStop: AbortSignal;
}) {
  try {
    await input.closeScope();
    return true;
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
      break;
    } catch {
      await delay(250, undefined, {
        signal: input.exactStop,
        ref: false,
      }).catch((error: unknown) => {
        if (!input.exactStop.aborted) throw error;
      });
    }
  }
  return false;
}

/** The inbox write joins before returning its ACK. Its exact principal still
 * serves native Skill reads until the corresponding prompt ends or is dropped. */
export async function withAccountPromptScope<
  T extends { kind: 'accepted' | 'not-accepted' },
>(
  owner: Pick<
    NativeWebOwner,
    'acquirePrincipal' | 'observeAccountPrompt' | 'modelAdapterId' | 'revoked'
  >,
  issue: DEntryPrincipalIssue,
  context: RequestContext,
  requestId: string,
  features: Readonly<{
    memory: boolean;
    continuation?: true;
    resumeMessageId?: string;
    vocational?: boolean;
    allowPreStepCompaction?: boolean;
    prepareTurn?: boolean;
  }>,
  signal: AbortSignal,
  send: (
    scope: DEntryPrincipalControlScope,
    observer: NativePromptObservation,
    markInboxAccepted: () => void,
    beginInboxOffer: (active: AbortSignal) => AbortSignal,
    retainUnconfirmedOffer: () => void,
  ) => Promise<T>,
  preparationSignal = signal,
  journalTerminal?: Promise<void>,
): Promise<T> {
  const adapterId = owner.modelAdapterId;
  if (!adapterId || issue.access !== 'execute')
    throw new PersonVmError('AUTHORIZATION_DENIED');
  signal.throwIfAborted();
  preparationSignal.throwIfAborted();
  const activity = owner.acquirePrincipal(issue, owner.revoked, context);
  let observer: NativePromptObservation | undefined;
  let offered = false;
  let accepted = false;
  let unconfirmed = false;
  try {
    observer = owner.observeAccountPrompt(
      {
        adapterId,
        scopeId: issue.scopeId,
        requestId,
        sessionId: issue.root.nativeSessionId,
        ...(features.continuation && { continuation: true as const }),
        ...(features.resumeMessageId && {
          resumeMessageId: features.resumeMessageId,
        }),
        ...(features.prepareTurn !== undefined && {
          prepareTurn: features.prepareTurn,
        }),
        ...(features.allowPreStepCompaction && {
          allowPreStepCompaction: true as const,
        }),
      },
      owner.revoked,
      features.memory,
      features.vocational,
    );
    // The observer registers the exact occurrence independently of the
    // principal scope. The inbox needs both before it can accept a prompt.
    const observerLost = new AbortController();
    void observer.settled.then(
      () => {
        if (!offered) observerLost.abort(new PersonVmError('PROVIDER_FAILED'));
      },
      (cause: unknown) => {
        if (!accepted)
          observerLost.abort(new PersonVmError('PROVIDER_FAILED', { cause }));
      },
    );
    const preparing = AbortSignal.any([preparationSignal, observerLost.signal]);
    const ready = Promise.all([
      Promise.resolve().then(() => {
        preparing.throwIfAborted();
        return activity.run(owner.revoked);
      }),
      observer.ready,
    ]);
    void ready.catch(() => {});
    const [scope] = await waitForPromptFact(ready, preparing);
    preparing.throwIfAborted();
    signal.throwIfAborted();
    const receipt = await send(
      scope,
      observer,
      () => {
        accepted = true;
      },
      (active) => {
        const offering = AbortSignal.any([active, observerLost.signal]);
        offering.throwIfAborted();
        offered = true;
        return offering;
      },
      () => {
        unconfirmed = true;
      },
    );
    if (receipt.kind === 'accepted') accepted = true;
    return receipt;
  } finally {
    if ((accepted || unconfirmed) && observer) {
      const retained = observer;
      // A missing reply or failed observer is not proof the Guest is done.
      // The caller can also settle this exact scope from the durable journal.
      const observed = observer.settled.then(() => true);
      const terminal = journalTerminal
        ? Promise.any([observed, journalTerminal.then(() => false)])
        : observed;
      void waitForPromptFact(terminal, owner.revoked)
        .catch(() => false)
        .then(async (observed) => {
          try {
            if (!observed) await retained.close();
          } finally {
            await activity.close();
          }
        })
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
