import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  DEntryA2WriteFrozenError,
  withDatabaseShortRead,
} from '@allrice/database';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import { accountAuthorityTemporarilyUnavailable } from '../../person-vm/model-authorization/authority-read.js';
import {
  AccountModelReadTimeout,
  readAccountModelForGuest,
} from '../account-model-selection.js';
import { accountTurnBindingPending } from '../account-capabilities/turn-context-wire.js';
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

export class AccountTurnPrepUnavailable extends Error {
  constructor(cause: unknown) {
    super('D_ENTRY_ACCOUNT_TURN_PREP_UNAVAILABLE', { cause });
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
  failIfLocked = false,
) {
  return withDatabaseShortRead(signal, async (tx, active) => {
    // Plain A2 reads do not take row locks. An incompatible relation lock
    // should hand off to read-session instead of taking the model budget.
    if (failIfLocked) await tx`set local lock_timeout = '1ms'`;
    return readAccountGuestSession(
      {
        session: binding,
        request: { id: binding.nativeSessionId },
        requestId,
        signal: active,
      },
      tx,
    );
  });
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
        throw new AccountTurnPrepUnavailable(error);
      }
    },
    undefined,
    { repeatableRead: true },
  ).catch((error: unknown): typeof projectionUnavailable => {
    if (error instanceof AccountTurnPrepUnavailable)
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
          ? readAccountModelForGuest(binding, adapter, active, verify)
          : null;
      if (body.command === 'read-turn-dispatch') {
        // Only this initial A2 check can request the legacy wait. Errors
        // from model selection or its rechecks must not start another read.
        const sessionBinding = await readTurnBinding(
          binding,
          requestId,
          active,
          true,
        ).catch((error: unknown) => {
          active.throwIfAborted();
          if (
            error instanceof DEntryA2WriteFrozenError ||
            (error instanceof Error &&
              'code' in error &&
              error.code === '55P03')
          )
            return null;
          throw error;
        });
        if (!sessionBinding) return accountTurnBindingPending;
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
              throw new AccountTurnPrepUnavailable(error);
            throw error;
          },
        ),
        Promise.resolve(readModel()).catch((error: unknown) => {
          active.throwIfAborted();
          if (
            error instanceof AccountModelReadTimeout ||
            accountAuthorityTemporarilyUnavailable(error)
          )
            return undefined;
          throw error;
        }),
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
