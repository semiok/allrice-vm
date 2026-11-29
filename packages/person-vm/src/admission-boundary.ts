import type { RequestContext } from '@allrice/contracts';
import { PersonVmError, type PersonVmBinding } from './contract.ts';
import type { PersonVmAdmissionParticipant } from './admission-contract.ts';

export const NATIVE_ROSTER_PREPARATION_OPERATION = 'native-roster-preparation';

export const PERSON_VM_ADMISSION_BOUNDARY_VERSION = 1 as const;

/** Trusted Host startup reached local join without obtaining a guest job ID. */
export class NativeWebGuestLaunchUnacknowledged extends PersonVmError {
  readonly binding: PersonVmBinding;

  constructor(binding: PersonVmBinding, cause: PersonVmError) {
    super('CLEANUP_INCOMPLETE', { cause });
    this.binding = Object.freeze({ ...binding });
  }
}

/** No admitted work remains locally. Exact PG retirement is still pending
 * and must be retried before this host issues another entry permit. */
export class EntryPermitReleasePending extends PersonVmError {
  constructor(cause: unknown) {
    super('CLEANUP_INCOMPLETE', { cause });
  }
}

/** HOST ONLY. A handle belongs to its issuing boundary/operation, not JSON.
 * The signal is canceled on caller cancellation, owner loss or revocation.
 * A deferred handle never acquires permission to run an old execution envelope. */
export type PersonVmAdmissionPermit = Readonly<{
  permitId: string;
  binding: PersonVmBinding;
  participant: PersonVmAdmissionParticipant;
  disposition: 'queued' | 'deferred';
  signal: AbortSignal;
}>;

/** Shared PG producer for BOTH participants; not a per-process gate map.
 * Enter before memory/8-slot/refresh waits or entry/native side effects.
 * Every owned wait/transport/transaction must run through queued/activate so
 * finish can cancel and JOIN actual work before releasing the durable permit.
 * Callback fulfilment certifies its actual children joined. After confirmed
 * join, return a local business/cancellation outcome and throw its original
 * error OUTSIDE all callbacks. Rejection after callback entry means unknown
 * join, even if an outer callback catches it; finish retains the permit. */
export interface PersonVmAdmissionBoundary {
  admit(
    context: RequestContext,
    binding: PersonVmBinding,
    input: {
      participant: PersonVmAdmissionParticipant;
      operationId: string;
    },
    signal: AbortSignal,
  ): Promise<PersonVmAdmissionPermit>;
  /** Own a pre-dispatch wait without changing an already admitted queued item
   * into deferred. The callback must settle all of its child operations. */
  queued<T>(
    permit: PersonVmAdmissionPermit,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
  /** Atomically activate the SAME admitted permit before calling operation.
   * No callback runs for deferred, stale binding, closing or revoked handles. */
  activate<T>(
    permit: PersonVmAdmissionPermit,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>;
  /** For deferred demand only: await BOTH exact old-freeze release ACKs, then
   * reauthorize and wake through the model host. Returns a current ready binding.
   * Finish the old permit and admit a NEW request with that binding; never
   * relabel or replay an old native execution envelope. */
  waitUntilReady(
    context: RequestContext,
    permit: PersonVmAdmissionPermit,
    signal: AbortSignal,
  ): Promise<PersonVmBinding>;
  /** Idempotent joined close: cancel and await every queued/active callback,
   * then release the durable permit. A failed join/DB write retains it as
   * unknown, never manufactures zero or automatically thaws a gate. A failure
   * before any callback enters may release after its own resources join. */
  finish(permit: PersonVmAdmissionPermit): Promise<void>;
}
