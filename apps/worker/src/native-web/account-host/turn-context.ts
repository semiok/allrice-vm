import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  DEntryA2WriteFrozenError,
  isDEntryAccountReadConflict,
  withDatabaseShortRead,
} from '@allrice/database';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import { accountAuthorityTemporarilyUnavailable } from '../../person-vm/model-authorization/authority-read.js';
import { readAccountModelForGuest } from '../account-model-selection.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';
import {
  prepareAccountGuestVocationalRead,
  readAccountGuestSession,
  readAccountGuestVocational,
} from './sessions.js';
import { denied, type Entry } from './state.js';
import type { AccountHostReverseCommand } from './wire.js';

export type AccountTurnContextCommand = Extract<
  AccountHostReverseCommand,
  { command: 'read-turn-prep' | 'read-turn-dispatch' }
>;

export class AccountTurnBindingUnavailable extends Error {
  constructor(cause: unknown) {
    super('D_ENTRY_ACCOUNT_TURN_BINDING_UNAVAILABLE', { cause });
  }
}

const projectionUnavailable = Symbol('turn projection unavailable');
async function optionalProjection<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T | typeof projectionUnavailable> {
  try {
    return await read();
  } catch {
    signal.throwIfAborted();
    return projectionUnavailable;
  }
}

function readTurnBinding(
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
  signal: AbortSignal,
) {
  return withDatabaseShortRead(signal, (tx, active) =>
    readAccountGuestSession(
      {
        session: binding,
        request: { id: binding.nativeSessionId },
        requestId,
        signal: active,
      },
      tx,
    ),
  );
}

async function readPreparedSession(
  session: DEntryEmployeeSessionBinding,
  adapter: Entry['adapter'],
  requestId: string,
  signal: AbortSignal,
) {
  const catalog = await optionalProjection(signal, async () =>
    prepareAccountGuestVocationalRead(adapter, signal),
  );
  if (catalog === projectionUnavailable)
    return readTurnBinding(session, requestId, signal);
  const projection = await withDatabaseShortRead(
    signal,
    async (tx, active) => {
      const input = {
        session,
        adapter,
        requestId,
        signal: active,
        readVocational: catalog,
      };
      const binding = await readAccountGuestSession(
        {
          ...input,
          request: { id: session.nativeSessionId },
        },
        tx,
      );
      try {
        return {
          ...binding,
          vocational: await readAccountGuestVocational(input, tx),
        };
      } catch (error) {
        active.throwIfAborted();
        throw new AccountTurnBindingUnavailable(error);
      }
    },
    undefined,
    { repeatableRead: true },
  ).catch((error: unknown): typeof projectionUnavailable => {
    if (error instanceof AccountTurnBindingUnavailable)
      return projectionUnavailable;
    throw error;
  });
  return projection === projectionUnavailable
    ? readTurnBinding(session, requestId, signal)
    : projection;
}

export function readAccountTurnContext(
  entry: Pick<Entry, 'adapter' | 'stop'>,
  binding: DEntryEmployeeSessionBinding,
  body: AccountTurnContextCommand,
  requestId: string,
  signal: AbortSignal,
  verifyModelRetry: (signal: AbortSignal) => Promise<void>,
  startModelBudget?: () => void,
) {
  if (
    binding.nativeSessionId !== body.args.id ||
    binding.parentNativeSessionId !== null
  )
    throw denied();
  const siblings = new AbortController();
  return withLinkedAbortSignal(
    [signal, entry.stop.signal, siblings.signal],
    async (active) => {
      const adapter = entry.adapter;
      const readModel = (verify = verifyModelRetry) =>
        body.args.model
          ? readAccountModelForGuest(
              binding,
              adapter,
              active,
              verify,
              startModelBudget,
            )
          : null;
      if (body.command === 'read-turn-dispatch') {
        // Resolve the current binding before starting a model lookup. A
        // classified binding wait can use the old independently bounded
        // model command, but a started lookup must not trigger that fallback.
        const sessionBinding = await readTurnBinding(
          binding,
          requestId,
          active,
        ).catch((error: unknown) => {
          if (
            body.args.model &&
            (error instanceof DEntryA2WriteFrozenError ||
              isDEntryAccountReadConflict(error))
          )
            throw new AccountTurnBindingUnavailable(error);
          throw error;
        });
        const modelRoute = await readModel(async (signal) => {
          await verifyModelRetry(signal);
          await readTurnBinding(binding, requestId, signal);
        });
        active.throwIfAborted();
        return { sessionBinding, modelRoute };
      }

      // Prepare independent assembly projections concurrently. An unavailable
      // optional projection can be reacquired by its original Guest reader.
      const reads = [
        readPreparedSession(binding, adapter, requestId, active).catch(
          (error: unknown) => {
            active.throwIfAborted();
            if (accountAuthorityTemporarilyUnavailable(error))
              throw new AccountTurnBindingUnavailable(error);
            throw error;
          },
        ),
        readModel(),
        body.args.brandMedia
          ? optionalProjection(active, () =>
              withDatabaseShortRead(active, (tx) =>
                readGuestBrandMediaGrant(tx, binding),
              ),
            )
          : null,
      ] as const;
      try {
        const [sessionBinding, modelRoute, grant] = await Promise.all(reads);
        active.throwIfAborted();
        return {
          sessionBinding,
          modelRoute,
          brandMediaGrant: grant === projectionUnavailable ? null : grant,
        };
      } catch (error) {
        siblings.abort(error);
        await Promise.allSettled(reads);
        throw error;
      }
    },
  );
}
