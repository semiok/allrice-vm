import { ModelGatewayError } from './contract.ts';
import type { ModelCallBinding, ModelGatewayAdmission } from './contract.ts';
import {
  createLinkedAbortSignal,
  PersonVmAdmissionHost,
  PersonVmError,
  type LinkedAbortSignal,
  type PersonVmAdmissionPermit,
} from '@allrice/person-vm';

/** Consumer-local value, not a wire contract or a new person-vm API. */
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
type QueuedWork<T> = (
  signal: AbortSignal,
  activate: () => Promise<void>,
) => Promise<Outcome<T>>;
type ActiveWork<T> = (signal: AbortSignal) => Promise<Outcome<T>>;
type RetainUnfinished = (permit: PersonVmAdmissionPermit) => void;

// Keep the original denial for the HTTP handler and its diagnostic allowlist.
// In particular, the Worker reports a binding mismatch by its exact message.
export function deniedByIdentityOrData(error: unknown): boolean {
  return (
    (error instanceof PersonVmError && error.code === 'AUTHORIZATION_DENIED') ||
    (error instanceof Error &&
      error.message === 'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED') ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'authorization_denied')
  );
}

/** Local Promise ownership only. Gate/permit/ACK/cursor authority stays in the
 * injected shared host. One activation owns the SAME real request, including
 * iterator shutdown, HTTP drain and the credential owner's complete transaction. */
export function runGatewayAdmission<T>(
  admission: ModelGatewayAdmission,
  binding: ModelCallBinding,
  operationId: string,
  signal: AbortSignal,
  operation: QueuedWork<T>,
  unfinished?: RetainUnfinished,
): Promise<T> {
  return ownGatewayPermit(
    admission,
    binding,
    operationId,
    signal,
    { queued: operation },
    unfinished,
  );
}

// References have no pre-dispatch wait to own. Admission still writes a
// queued permit, and activate installs its own listener and reauthorizes it
// before entering the callback.
export function runGatewayReferenceAdmission<T>(
  admission: ModelGatewayAdmission,
  binding: ModelCallBinding,
  operationId: string,
  signal: AbortSignal,
  operation: ActiveWork<T>,
  unfinished?: RetainUnfinished,
): Promise<T> {
  return ownGatewayPermit(
    admission,
    binding,
    operationId,
    signal,
    { active: operation },
    unfinished,
  );
}

async function ownGatewayPermit<T>(
  admission: ModelGatewayAdmission,
  binding: ModelCallBinding,
  operationId: string,
  signal: AbortSignal,
  operation: { queued: QueuedWork<T> } | { active: ActiveWork<T> },
  unfinished?: RetainUnfinished,
): Promise<T> {
  const { boundary } = admission;
  let permit: PersonVmAdmissionPermit;
  try {
    permit = await boundary.admit(
      binding.context,
      binding.vm,
      { participant: 'gateway', operationId },
      signal,
    );
  } catch (error) {
    if (boundary instanceof PersonVmAdmissionHost) {
      const uncertain = boundary.takeUnconfirmedGatewayRegistration(error);
      if (uncertain) unfinished?.(uncertain);
    }
    throw error;
  }
  let work: Promise<Outcome<T>> | undefined;
  let activation: Promise<Outcome<T>> | undefined;
  let workLifetime: LinkedAbortSignal | undefined;
  let outcome: Outcome<T> | undefined;
  const callbackFailures: unknown[] = [];
  let failed = false;
  let failure: unknown;
  let cleanupFailed = false;
  let cleanupFailure: unknown;
  try {
    signal.throwIfAborted();
    if (permit.disposition === 'deferred') {
      // The host alone owns exact dual-release reconciliation and true ready.
      // Its VM result cannot reauthorize this immutable native call envelope.
      await boundary.waitUntilReady(binding.context, permit, signal);
      signal.throwIfAborted();
      throw new ModelGatewayError('EXECUTION_REBIND_REQUIRED');
    }
    if ('active' in operation) {
      activation = boundary.activate(
        permit,
        (activeSignal) => {
          const current = (workLifetime = createLinkedAbortSignal([
            signal,
            permit.signal,
            activeSignal,
          ])).signal;
          work = Promise.resolve().then(() => operation.active(current));
          return work;
        },
        signal,
      );
    } else {
      const prepare = operation.queued;
      await boundary.queued(
        permit,
        (queuedSignal) => {
          const activeCancellation = new AbortController();
          const active = (workLifetime = createLinkedAbortSignal([
            signal,
            permit.signal,
            queuedSignal,
            activeCancellation.signal,
          ])).signal;
          let entered: Promise<void>;
          const activate = () => {
            if (!activation) {
              let accept!: () => void;
              let reject!: (error: unknown) => void;
              entered = new Promise<void>((yes, no) => {
                accept = yes;
                reject = no;
              });
              activation = boundary.activate(
                permit,
                async (activeSignal) => {
                  const cancel = () =>
                    activeCancellation.abort(activeSignal.reason);
                  activeSignal.addEventListener('abort', cancel, {
                    once: true,
                  });
                  try {
                    if (activeSignal.aborted) cancel();
                    accept(); // The callback really entered; dispatch may proceed.
                    return await work!;
                  } finally {
                    activeSignal.removeEventListener('abort', cancel);
                  }
                },
                active,
              );
              // Reject a blocked dispatch if the host refuses activation. This
              // handler also owns a rejection while the real work is unwinding.
              void activation.catch(reject);
            }
            return entered;
          };
          // Defer invocation one microtask so activate always sees this exact
          // real Promise. No synthetic never-settling work or completion signal.
          work = Promise.resolve().then(async () => {
            if (boundary instanceof PersonVmAdmissionHost) {
              try {
                await boundary.prepareGatewayStream(permit, active);
              } catch (error) {
                // Preparation has settled before prepare() can claim a call,
                // activate the permit or open a provider. Even a lost SQL ACK
                // is not running VM work. Preserve the error without replaying
                // the write. Rejections from real work below remain unsafe.
                return {
                  ok: false,
                  error:
                    error instanceof ModelGatewayError ||
                    deniedByIdentityOrData(error)
                      ? error
                      : new ModelGatewayError('LEDGER_UNAVAILABLE', {
                          cause: error,
                        }),
                };
              }
            }
            return prepare(active, activate);
          });
          return work;
        },
        signal,
      );
    }
    await activation;
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    const [workResult, activeResult] = await Promise.allSettled([
      work,
      activation,
    ]);
    // The host can reject its listener cleanup after work has fulfilled.
    // Read the outcome from that SAME real work, independent of either host
    // callback's cleanup; retaining evidence never converts rejection to join.
    if (workResult.status === 'fulfilled') outcome = workResult.value;
    else callbackFailures.push(workResult.reason);
    if (activeResult.status === 'rejected')
      callbackFailures.push(activeResult.reason);
    // finish() aborts the signal itself. Record any earlier withdrawal after
    // both callbacks joined, before releasing the real permit.
    if (outcome?.ok && workLifetime?.signal.aborted)
      outcome = { ok: false, error: workLifetime.signal.reason };
    // c041d94c finish still cancels/joins its own resources after an entered
    // callback rejects. Its sticky unsafe proof retains the durable permit.
    // The host can retry the first lock of an exact joined release here.
    // This scope never calls the provider or settles usage a second time.
    try {
      await boundary.finish(permit);
    } catch (cleanupError) {
      // The shared Host owns retries for a joined release. Retain only
      // permits that still need the Gateway's dispatcher stop proof.
      if (
        !(boundary instanceof PersonVmAdmissionHost) ||
        !boundary.isPermitJoined(permit)
      )
        unfinished?.(permit);
      cleanupFailed = true;
      cleanupFailure = cleanupError;
    } finally {
      workLifetime?.dispose();
    }
  }
  // A boundary can reject its own listener cleanup AFTER work returned a
  // confirmed-join business failure. Keep that earlier outcome as well as both
  // callback/finish errors; never replace the original evidence in finally.
  const errors: unknown[] = outcome && !outcome.ok ? [outcome.error] : [];
  for (const error of [...callbackFailures, ...(failed ? [failure] : [])])
    if (!errors.includes(error)) errors.push(error);
  if (cleanupFailed) errors.push(cleanupFailure);
  if (cleanupFailed || (failed && errors.length > 1))
    throw new ModelGatewayError('LEDGER_UNAVAILABLE', {
      cause:
        errors.length === 1
          ? errors[0]
          : new AggregateError(errors, 'admission cleanup failed'),
    });
  if (failed) throw failure;
  const result = outcome!;
  if (!result.ok) throw result.error;
  return result.value;
}
