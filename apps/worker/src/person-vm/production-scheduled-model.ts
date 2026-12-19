import { isFixedSessionSchedule } from '../d-entry/schedule-snapshot.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  isRecurringScheduleRecord,
  renderRecurringReminderBatchFraming,
  type ScheduleCatalogEntry,
  type ScheduleDeliveryRecord,
} from '@deepseek-ai/dsh-schedule';
import { ModelGatewayError } from '@allrice/model-gateway';
import type {
  NativeScheduledMessage,
  NativeWebOwner,
} from '../native-web/owner.js';
import { AccountAuthorityLeaseBusy } from './model-authorization/authority-read.js';

function deny(): never {
  throw new ModelGatewayError('AUTHORIZATION_DENIED');
}

/** A current active row alone is not a delivery proof. Every entry in a
 * coalesced native message must still belong to its original session, and
 * its committed delivery and exact canonical content must match the journal. */
export function checkScheduledDelivery(
  catalog: readonly ScheduleCatalogEntry[],
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  history: ReadonlyMap<string, ScheduleDeliveryRecord> = new Map(),
) {
  const tasks = new Map(catalog.map((entry) => [String(entry.id), entry]));
  if (tasks.size !== catalog.length || messages.length === 0) return deny();
  let pending = false;
  for (const message of messages) {
    const reminders: Parameters<
      typeof renderRecurringReminderBatchFraming
    >[0][number][] = [];
    for (const id of message.scheduleIds) {
      const record = tasks.get(id);
      if (
        !record ||
        !isFixedSessionSchedule(record) ||
        record.target.sessionId !== sessionId ||
        (record.status !== 'active' &&
          !(record.kind === 'rrule' && record.status === 'ended')) ||
        !isRecurringScheduleRecord(record)
      )
        return deny();
      const saved = history.get(JSON.stringify([id, message.messageId]));
      const last = record.lastDelivery;
      const receipt = last?.messageId === message.messageId ? last : undefined;
      if (
        (saved && saved.targetSessionId !== sessionId) ||
        (receipt && receipt.targetSessionId !== sessionId)
      )
        return deny();
      const occurrenceAt = saved?.scheduledAt ?? receipt?.scheduledAt;
      if (!occurrenceAt) {
        pending = true;
        continue;
      }
      reminders.push({
        record:
          saved?.prompt === undefined
            ? record
            : { ...record, prompt: saved.prompt },
        occurrenceAt,
      });
    }
    if (reminders.length !== message.scheduleIds.length) continue;
    const digest = createHash('sha256')
      .update(renderRecurringReminderBatchFraming(reminders))
      .digest('hex');
    if (digest !== message.digest) pending = true;
  }
  return !pending;
}

type ReadHistory = (
  id: string,
  messageId: string,
  active: AbortSignal,
) => Promise<ScheduleDeliveryRecord | undefined>;

async function readDeliveryHistory(
  messages: readonly NativeScheduledMessage[],
  active: AbortSignal,
  read: ReadHistory,
) {
  const history = new Map<string, ScheduleDeliveryRecord>();
  for (const { messageId, scheduleIds } of messages)
    for (const id of scheduleIds) {
      const record = await read(id, messageId, active);
      active.throwIfAborted();
      if (record?.messageId === messageId)
        history.set(JSON.stringify([id, messageId]), record);
    }
  return history;
}

export async function assertScheduledDelivery(
  read: (active: AbortSignal) => Promise<readonly ScheduleCatalogEntry[]>,
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  signal: AbortSignal,
  issuing: boolean,
  readHistory?: ReadHistory,
) {
  // Native followup adopts the message before the scheduler persists its
  // receipt. Bound just this readback wait, never replay the native message.
  const active = issuing
    ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    : signal;
  for (let delay = 0; ; delay = Math.min(500, (delay || 25) * 2)) {
    if (delay) await wait(delay, undefined, { signal: active, ref: false });
    active.throwIfAborted();
    const catalog = await read(active);
    active.throwIfAborted();
    if (checkScheduledDelivery(catalog, sessionId, messages)) return;
    if (readHistory) {
      const history = await readDeliveryHistory(messages, active, readHistory);
      if (history.size) {
        const current = await read(active);
        active.throwIfAborted();
        if (checkScheduledDelivery(current, sessionId, messages, history))
          return;
      }
    }
    if (!issuing) return deny();
  }
}

type ScheduleOwner = Pick<
  NativeWebOwner,
  'readScheduleCatalog' | 'readScheduleDelivery'
>;

function deliveryHeads(
  catalog: readonly ScheduleCatalogEntry[],
  messages: readonly NativeScheduledMessage[],
) {
  const ids = new Set(messages.flatMap(({ scheduleIds }) => scheduleIds));
  return new Map(
    catalog
      .filter(({ id }) => ids.has(String(id)))
      .map(({ id, lastDelivery }) => [String(id), lastDelivery]),
  );
}

const preparedSchedule = new AsyncLocalStorage<{
  owner: ScheduleOwner;
  sessionId: string;
  messages: readonly NativeScheduledMessage[];
  history: ReadonlyMap<string, ScheduleDeliveryRecord>;
  heads: ReturnType<typeof deliveryHeads>;
  current: boolean;
}>();

/** History pages are immutable until an append can prune them. Keep only this
 * write's exact receipts and require a fresh active catalog and unchanged heads
 * when consuming history. Never carry a read scope into a retry. */
export async function withPreparedOwnerSchedule(
  owner: ScheduleOwner,
  verify: (active: AbortSignal) => Promise<void>,
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  signal: AbortSignal,
  write: () => Promise<void>,
) {
  const reading = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const catalog = await owner.readScheduleCatalog(verify, reading);
  const heads = deliveryHeads(catalog, messages);
  const history = new Map<string, ScheduleDeliveryRecord>();
  if (!checkScheduledDelivery(catalog, sessionId, messages)) {
    const receipts = await readDeliveryHistory(
      messages,
      reading,
      (id, messageId, active) =>
        owner.readScheduleDelivery(sessionId, id, messageId, verify, active),
    );
    const current = await owner.readScheduleCatalog(verify, reading);
    const live = checkScheduledDelivery(current, sessionId, messages);
    if (!live) {
      if (!isDeepStrictEqual(heads, deliveryHeads(current, messages)))
        throw new AccountAuthorityLeaseBusy();
      if (!checkScheduledDelivery(current, sessionId, messages, receipts))
        return deny();
      for (const [key, receipt] of receipts) history.set(key, receipt);
    }
  }
  reading.throwIfAborted();
  const scope = {
    owner,
    sessionId,
    messages: structuredClone(messages),
    history,
    heads,
    current: true,
  };
  try {
    await preparedSchedule.run(scope, write);
  } finally {
    scope.current = false;
  }
}

export async function assertOwnerSchedule(
  owner: ScheduleOwner,
  verify: (active: AbortSignal) => Promise<void>,
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  signal: AbortSignal,
  issuing = false,
) {
  const prepared = preparedSchedule.getStore();
  if (!issuing && prepared?.current && prepared.owner === owner) {
    if (
      prepared.sessionId !== sessionId ||
      !isDeepStrictEqual(prepared.messages, messages)
    )
      return deny();
    const current = await owner.readScheduleCatalog(verify, signal);
    signal.throwIfAborted();
    if (checkScheduledDelivery(current, sessionId, messages)) return;
    if (
      !prepared.history.size ||
      !isDeepStrictEqual(prepared.heads, deliveryHeads(current, messages))
    )
      throw new AccountAuthorityLeaseBusy();
    if (checkScheduledDelivery(current, sessionId, messages, prepared.history))
      return;
    return deny();
  }
  return assertScheduledDelivery(
    (active) => owner.readScheduleCatalog(verify, active),
    sessionId,
    messages,
    signal,
    issuing,
    (id, messageId, active) =>
      owner.readScheduleDelivery(sessionId, id, messageId, verify, active),
  );
}

/** Stable correlation for all sequential model attempts in one exact turn. */
export function scheduledRunId(fields: readonly unknown[]) {
  const bytes = createHash('sha256').update(JSON.stringify(fields)).digest();
  bytes[6] = (bytes[6]! & 15) | 80;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
