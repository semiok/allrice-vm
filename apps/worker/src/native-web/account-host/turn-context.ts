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

type Transaction = Parameters<typeof readAccountGuestVocational>[1];

export type AccountTurnContextCommand = Extract<
  AccountHostReverseCommand,
  { command: 'read-turn-prep' | 'read-turn-dispatch' }
>;

export class AccountTurnPrepUnavailable extends Error {
  constructor(cause: unknown) {
    super('D_ENTRY_ACCOUNT_TURN_PREP_UNAVAILABLE', { cause });
  }
}

export const accountTurnBindingBlocked = Symbol('account turn binding blocked');

export async function probeAccountTurnBinding<T>(
  signal: AbortSignal,
  read: (tx: Transaction, active: AbortSignal) => Promise<T>,
): Promise<T | typeof accountTurnBindingBlocked> {
  try {
    return await withDatabaseShortRead(signal, async (tx, active) => {
      // A2 uses unlocked reads. An incompatible relation lock should hand
      // off to read-session, even during the initial origin lookup.
      await tx`set local lock_timeout = '1ms'`;
      return read(tx, active);
    });
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof DEntryA2WriteFrozenError ||
      (error instanceof Error && 'code' in error && error.code === '55P03')
    )
      return accountTurnBindingBlocked;
    throw error;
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

function turnBindingRead(
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
) {
  return (tx: Transaction, active: AbortSignal) =>
    readAccountGuestSession(
      {
        session: binding,
        request: { id: binding.nativeSessionId },
        requestId,
        signal: active,
      },
      tx,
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
  const readBinding = turnBindingRead(session, requestId);
  if (catalog === projectionUnavailable)
    return withDatabaseShortRead(signal, readBinding);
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
    ? withDatabaseShortRead(signal, readBinding)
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
        const readBinding = turnBindingRead(binding, requestId);
        const sessionBinding = await probeAccountTurnBinding(
          active,
          readBinding,
        );
        if (sessionBinding === accountTurnBindingBlocked)
          return accountTurnBindingPending;
        const modelRoute = await readModel(async (signal) => {
          await verifyModelRetry(signal);
          await withDatabaseShortRead(signal, readBinding);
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
