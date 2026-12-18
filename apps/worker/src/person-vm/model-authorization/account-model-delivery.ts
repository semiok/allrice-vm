import { DEntryA2WriteFrozenError } from '@allrice/database';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import {
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from './authority-read.js';

export async function deliverAccountModel(
  signal: AbortSignal,
  write: (active: AbortSignal) => Promise<void>,
  authorize: (
    reading: AbortSignal,
    remainingMs: () => number,
    warm: boolean,
    publish: () => void,
    abortPublished: (reason: unknown) => void,
  ) => Promise<void>,
) {
  let written: Promise<void> | undefined;
  let publishing = false;
  let retrying = false;
  const canceled = new AbortController();
  using responseSignalLink = createLinkedAbortSignal([signal, canceled.signal]);
  const responseSignal = responseSignalLink.signal;
  function publish() {
    publishing = true;
    // Enqueue synchronously while authority is pinned; join drain after SQL.
    written = write(responseSignal);
    void written.catch(() => {});
  }
  try {
    await awaitAccountAuthorityRead(
      signal,
      async (reading, remainingMs) => {
        const warm = retrying;
        retrying = true;
        await authorize(reading, remainingMs, warm, publish, (reason) => {
          if (publishing) canceled.abort(reason);
        });
      },
      (error) =>
        !publishing &&
        (error instanceof DEntryA2WriteFrozenError ||
          accountAuthorityTemporarilyUnavailable(error)),
    );
  } catch (error) {
    canceled.abort(error);
    await Promise.allSettled([written]);
    throw error;
  }
  await written;
}
