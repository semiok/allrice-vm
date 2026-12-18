import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  holdReleasedProfile,
  readWorkerEmployeeWebSeal,
} from '../../d-entry/released-profile.js';

import type { CarrierInput, NativeDocument } from './types.js';

export type OwnAccountOperation = <T>(operation: Promise<T>) => Promise<T>;

export async function openAccountCarrierLifetime(
  native: Pick<NativeDocument, 'revoked' | 'owner'>,
  input: Pick<CarrierInput, 'context' | 'signal'>,
  terminalRetirements: ReadonlyMap<string, Promise<void>>,
) {
  const closing = new AbortController();
  const revoked = createLinkedAbortSignal([
    native.revoked,
    closing.signal,
  ]).signal;
  const operations = new Set<Promise<unknown>>();
  const stop = () => closing.abort(input.signal.reason);
  input.signal.addEventListener('abort', stop, { once: true });
  const verification = createLinkedAbortSignal([input.signal, revoked]);
  const verify = verification.signal;
  let held: Awaited<ReturnType<typeof holdReleasedProfile>>;
  try {
    const seal = await readWorkerEmployeeWebSeal(verify, 'account');
    held = await holdReleasedProfile(
      seal.directory,
      {
        revoked,
        verificationOwner: native.owner,
        readImmutableGraph: (signal) =>
          native.owner.readImmutableGraphFor(input.context, signal),
        readImmutableBundle: (reference, expectedBytes, signal) =>
          native.owner.readImmutableBundleFor(
            input.context,
            reference,
            expectedBytes,
            signal,
          ),
      },
      revoked,
      seal.manifestSha256,
    );
    verify.throwIfAborted();
  } catch (error) {
    closing.abort(error);
    throw error;
  } finally {
    input.signal.removeEventListener('abort', stop);
    verification.dispose();
  }

  function own<T>(operation: Promise<T>) {
    operations.add(operation);
    const done = () => operations.delete(operation);
    void operation.then(done, done);
    return operation;
  }
  async function close() {
    closing.abort();
    await Promise.allSettled([...operations, ...terminalRetirements.values()]);
  }
  return { revoked, held, own, close };
}
