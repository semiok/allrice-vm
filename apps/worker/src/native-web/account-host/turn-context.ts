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

class AccountTurnModelReadFailure extends Error {
  constructor(
    cause: unknown,
    readonly startedAt: number,
  ) {
    super('D_ENTRY_ACCOUNT_TURN_MODEL_READ_FAILED', { cause });
  }
}

export class AccountTurnModelReadTimeout extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_MODEL_UNAVAILABLE');
  }
}

function transactionAlreadyAborted(error: unknown) {
  const reason =
    error instanceof AccountTurnPrepUnavailable ? error.cause : error;
  return reason instanceof Error && 'code' in reason && reason.code === '25P02';
}

export async function readCurrentAccountTurnContext(
  signal: AbortSignal,
  readWithCurrentHost: <T>(
    signal: AbortSignal,
    read: (checking: AbortSignal) => Promise<T>,
  ) => Promise<T>,
  read: (checking: AbortSignal) => ReturnType<typeof readAccountTurnContext>,
) {
  const budget = new AbortController();
  const timeout = new AccountTurnModelReadTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await withLinkedAbortSignal([signal, budget.signal], (active) =>
      readWithCurrentHost(active, async (checking) => {
        try {
          return await read(checking);
        } catch (error) {
          if (!(error instanceof AccountTurnModelReadFailure)) throw error;
          checking.throwIfAborted();
          if (!timer) {
            // Start the original model retry budget only for a failure of
            // that domain. A blocked binding keeps its independent retry.
            const remaining = 3_000 - (performance.now() - error.startedAt);
            if (remaining <= 0) throw timeout;
            timer = setTimeout(() => budget.abort(timeout), remaining).unref();
          }
          throw error.cause;
        }
      }),
    );
  } finally {
    clearTimeout(timer);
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
        const startedAt = performance.now();
        const [session, model, brand] = await Promise.allSettled([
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
        ] as const);
        readSignal.throwIfAborted();
        // A query in the same snapshot may only be reporting the rollback
        // caused by a sibling. Preserve the original domain's retry policy.
        if (
          session.status === 'rejected' &&
          !transactionAlreadyAborted(session.reason)
        )
          throw session.reason;
        if (
          brand.status === 'rejected' &&
          !transactionAlreadyAborted(brand.reason)
        )
          throw brand.reason;
        if (model.status === 'rejected')
          throw new AccountTurnModelReadFailure(model.reason, startedAt);
        if (session.status === 'rejected') throw session.reason;
        if (brand.status === 'rejected') throw brand.reason;
        return {
          sessionBinding: session.value,
          modelRoute: model.value,
          ...(prep && { brandMediaGrant: brand.value }),
        };
      },
      undefined,
      { repeatableRead: true },
    );
  });
}
