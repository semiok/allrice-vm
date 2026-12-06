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

async function readPreparedVocational(
  session: DEntryEmployeeSessionBinding,
  adapter: Entry['adapter'],
  requestId: string,
  signal: AbortSignal,
) {
  if (!adapter?.vocationalTools?.length) return [];
  const catalog = await optionalProjection(signal, async () =>
    prepareAccountGuestVocationalRead(adapter, signal),
  );
  if (catalog === projectionUnavailable) return;
  const vocational = await optionalProjection(signal, () =>
    withDatabaseShortRead(
      signal,
      (tx, active) =>
        readAccountGuestVocational(
          {
            session,
            adapter,
            requestId,
            signal: active,
            readVocational: catalog,
          },
          tx,
        ),
      undefined,
      { repeatableRead: true },
    ),
  );
  return vocational === projectionUnavailable ? undefined : vocational;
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
      const readBinding = turnBindingRead(binding, requestId);
      const sessionBinding = await probeAccountTurnBinding(
        active,
        readBinding,
      ).catch((error: unknown) => {
        active.throwIfAborted();
        if (
          body.command === 'read-turn-prep' &&
          accountAuthorityTemporarilyUnavailable(error)
        )
          throw new AccountTurnPrepUnavailable(error);
        throw error;
      });
      if (sessionBinding === accountTurnBindingBlocked)
        return body.command === 'read-turn-prep'
          ? null
          : accountTurnBindingPending;

      if (body.command === 'read-turn-dispatch') {
        const modelRoute = body.args.model
          ? await readAccountModelForGuest(
              binding,
              adapter,
              active,
              async (signal) => {
                await verifyModelRetry(signal);
                await withDatabaseShortRead(signal, readBinding);
              },
              // The first successful model read can have waited on SQL.
              // Recheck A2 after selection, with a fresh statement snapshot.
              readBinding,
            )
          : null;
        active.throwIfAborted();
        return { sessionBinding, modelRoute };
      }

      // Begin each domain's projection only once A2 is ready.
      const reads = [
        readPreparedVocational(binding, adapter, requestId, active),
        Promise.resolve(
          body.args.model
            ? readAccountModelForGuest(
                binding,
                adapter,
                active,
                verifyModelRetry,
              )
            : null,
        ).catch((error: unknown) => {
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
        const [vocational, modelRoute, grant] = await Promise.all(reads);
        const current = await withDatabaseShortRead(active, readBinding);
        active.throwIfAborted();
        return {
          sessionBinding: { ...current, ...(vocational && { vocational }) },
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
