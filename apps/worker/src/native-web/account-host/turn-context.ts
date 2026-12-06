import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { withDatabaseShortRead } from '@allrice/database';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import { readAccountModelForRoot } from '../account-model-selection.js';
import { readGuestBrandMediaGrant } from './brand-media-grant.js';
import {
  prepareAccountGuestVocationalRead,
  readAccountGuestSession,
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

async function readOptionalPrep<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    throw new AccountTurnPrepUnavailable(error);
  }
}

export function readAccountTurnContext(
  entry: Pick<Entry, 'adapter' | 'stop'>,
  binding: DEntryEmployeeSessionBinding,
  body: AccountTurnContextCommand,
  requestId: string,
  signal: AbortSignal,
) {
  if (
    binding.nativeSessionId !== body.args.id ||
    binding.parentNativeSessionId !== null
  )
    throw denied();
  return withLinkedAbortSignal([signal, entry.stop.signal], async (active) => {
    const prep = body.command === 'read-turn-prep';
    const catalog = prep
      ? await readOptionalPrep(active, async () =>
          prepareAccountGuestVocationalRead(entry.adapter, active),
        )
      : undefined;
    return await withDatabaseShortRead(
      active,
      async (tx, readSignal) => {
        const readVocational = catalog
          ? (...args: Parameters<typeof catalog>) =>
              readOptionalPrep(readSignal, () => catalog(...args))
          : undefined;
        // The domains share one bounded read snapshot. Each retains its own
        // authorization and receives the transaction, never the business pool.
        const reads = [
          readAccountGuestSession(
            {
              session: binding,
              request: { id: body.args.id, ...(prep && { vocational: true }) },
              adapter: entry.adapter,
              requestId,
              signal: readSignal,
              readVocational,
            },
            tx,
          ),
          readAccountModelForRoot(binding, entry.adapter, tx),
          prep && body.args.brandMedia
            ? readOptionalPrep(readSignal, () =>
                readGuestBrandMediaGrant(tx, binding),
              )
            : null,
        ] as const;
        try {
          const [sessionBinding, modelRoute, brandMediaGrant] =
            await Promise.all(reads);
          readSignal.throwIfAborted();
          return {
            sessionBinding,
            modelRoute,
            ...(prep && { brandMediaGrant }),
          };
        } catch (error) {
          // A failed domain cannot leave sibling reads running after rollback.
          await Promise.allSettled(reads);
          throw error;
        }
      },
      undefined,
      { repeatableRead: true },
    );
  });
}
