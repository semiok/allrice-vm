import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  DEntryA2WriteFrozenError,
  waitForDEntryAccountRead,
  withDatabaseShortRead,
} from '@allrice/database';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import { readAccountModelForGuest } from '../account-model-selection.js';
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

export const accountTurnBindingBlocked = Symbol('account turn binding blocked');

async function readBindingDecision<T>(
  signal: AbortSignal,
  read: (tx: Transaction, active: AbortSignal) => Promise<T>,
) {
  let rejected: { error: unknown } | undefined;
  try {
    return await withDatabaseShortRead(signal, async (tx, active) => {
      try {
        return await read(tx, active);
      } catch (error) {
        rejected = { error };
        throw error;
      }
    });
  } catch (error) {
    signal.throwIfAborted();
    // A connection failure during rollback cannot undo an A2 decision.
    throw rejected ? rejected.error : error;
  }
}

export async function probeAccountTurnBinding<T>(
  signal: AbortSignal,
  read: (tx: Transaction, active: AbortSignal) => Promise<T>,
): Promise<T | typeof accountTurnBindingBlocked> {
  try {
    return await readBindingDecision(signal, async (tx, active) => {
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
const vocationalNotNeeded = Symbol('vocational tools unused');
// Charge optional preparation from receipt, including authority and A2
// checks, so late admission cannot add another projection budget.
const optionalTurnProjectionMs = 1_200;
async function optionalProjection<T>(
  signal: AbortSignal,
  until: number,
  read: (checking: AbortSignal) => Promise<T>,
): Promise<T | typeof projectionUnavailable> {
  signal.throwIfAborted();
  const timeoutMs = Math.ceil(until - performance.now());
  if (timeoutMs <= 0) return projectionUnavailable;
  try {
    return await withLinkedAbortSignal(
      [signal],
      (checking) => waitForDEntryAccountRead(read(checking), checking),
      { timeoutMs },
    );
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
  const catalog = await prepareAccountGuestVocationalRead(adapter, signal);
  signal.throwIfAborted();
  return withDatabaseShortRead(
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
  );
}

export function readAccountTurnContext(
  entry: Pick<Entry, 'adapter' | 'stop'>,
  binding: DEntryEmployeeSessionBinding,
  body: AccountTurnContextCommand,
  requestId: string,
  signal: AbortSignal,
  verifyCurrentHost: (signal: AbortSignal) => Promise<void>,
  receivedAt = performance.now(),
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
      let probed = false;
      const sessionBinding = await awaitAccountVmShortRead(active, async () => {
        if (probed) await verifyCurrentHost(active);
        probed = true;
        return probeAccountTurnBinding(active, readBinding);
      });
      if (sessionBinding === accountTurnBindingBlocked)
        return accountTurnBindingPending;

      const verifyBeforeModelRetry = async (signal: AbortSignal) => {
        await verifyCurrentHost(signal);
        await readBindingDecision(signal, readBinding);
      };
      const model = body.args.model
        ? readAccountModelForGuest(
            binding,
            adapter,
            active,
            verifyBeforeModelRetry,
          )
        : null;
      if (body.command === 'read-turn-dispatch') {
        const modelRoute = await model;
        active.throwIfAborted();
        return { sessionBinding, modelRoute };
      }

      const stopVocational = new AbortController();
      const optionalUntil = receivedAt + optionalTurnProjectionMs;
      const vocation = optionalProjection(
        AbortSignal.any([active, stopVocational.signal]),
        optionalUntil,
        (checking) =>
          readPreparedVocational(binding, adapter, requestId, checking),
      ).catch((error: unknown) => {
        if (error !== vocationalNotNeeded) throw error;
        return projectionUnavailable;
      });
      const brand = body.args.brandMedia
        ? optionalProjection(active, optionalUntil, (checking) =>
            withDatabaseShortRead(checking, (tx) =>
              readGuestBrandMediaGrant(tx, binding),
            ),
          ).then((grant) => {
            // A BrandMedia writer uses its own tools. End any speculative
            // vocational lookup as soon as the root is identified.
            if (grant !== projectionUnavailable && grant?.aiRoot)
              stopVocational.abort(vocationalNotNeeded);
            return grant;
          })
        : null;
      const reads = [vocation, model, brand] as const;
      try {
        const [vocational, modelRoute, grant] = await Promise.all(reads);
        active.throwIfAborted();
        const brandMediaGrant = grant === projectionUnavailable ? null : grant;
        const vocationalTools = brandMediaGrant?.aiRoot ? [] : vocational;
        return {
          sessionBinding: {
            ...sessionBinding,
            // A projection that ran out of time is unresolved. The Guest
            // can perform the independent, bounded vocational read.
            ...(vocationalTools !== projectionUnavailable && {
              vocational: vocationalTools,
            }),
          },
          modelRoute,
          brandMediaGrant,
        };
      } catch (error) {
        siblings.abort(error);
        await Promise.allSettled(reads);
        throw error;
      }
    },
  );
}
