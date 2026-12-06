import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { withDatabaseShortRead } from '@allrice/database';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import {
  accountModelSelectionEnabled,
  readAccountModelForRoot,
} from '../account-model-selection.js';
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

export class AccountTurnModelReadTimeout extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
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

async function readSessionProjection(
  session: DEntryEmployeeSessionBinding,
  adapter: Entry['adapter'],
  requestId: string,
  prep: boolean,
  signal: AbortSignal,
) {
  const readVocational = prep
    ? await readOptionalPrep(signal, async () =>
        prepareAccountGuestVocationalRead(adapter, signal),
      )
    : undefined;
  return withDatabaseShortRead(
    signal,
    async (tx, active) => {
      const input = {
        session,
        adapter,
        requestId,
        signal: active,
        readVocational,
      };
      const binding = await readAccountGuestSession(
        {
          ...input,
          request: { id: session.nativeSessionId },
        },
        tx,
      );
      if (!prep) return binding;
      const vocational = await readOptionalPrep(active, () =>
        readAccountGuestVocational(input, tx),
      );
      return { ...binding, vocational };
    },
    undefined,
    { repeatableRead: true },
  );
}

function readModelProjection(
  binding: DEntryEmployeeSessionBinding,
  adapter: Entry['adapter'],
  signal: AbortSignal,
) {
  if (!accountModelSelectionEnabled(adapter, binding.nativeSessionId))
    return null;
  return withLinkedAbortSignal(
    [signal],
    (active) =>
      awaitAccountVmShortRead(active, () =>
        withDatabaseShortRead(active, (tx) =>
          readAccountModelForRoot(binding, adapter, tx),
        ),
      ),
    { timeoutMs: 3_000, timeoutReason: new AccountTurnModelReadTimeout() },
  );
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
  const siblings = new AbortController();
  return withLinkedAbortSignal(
    [signal, entry.stop.signal, siblings.signal],
    async (active) => {
      const prep = body.command === 'read-turn-prep';
      const adapter = entry.adapter;
      // Every domain owns a bounded SQL-only read of the same exact binding.
      // One domain's query timeout cannot poison another domain's transaction.
      const reads = [
        readSessionProjection(binding, adapter, requestId, prep, active),
        readModelProjection(binding, adapter, active),
        prep && body.args.brandMedia
          ? readOptionalPrep(active, () =>
              withDatabaseShortRead(active, (tx) =>
                readGuestBrandMediaGrant(tx, binding),
              ),
            )
          : null,
      ] as const;
      try {
        const [sessionBinding, modelRoute, brandMediaGrant] =
          await Promise.all(reads);
        active.throwIfAborted();
        return { sessionBinding, modelRoute, ...(prep && { brandMediaGrant }) };
      } catch (error) {
        siblings.abort(error);
        await Promise.allSettled(reads);
        throw error;
      }
    },
  );
}
