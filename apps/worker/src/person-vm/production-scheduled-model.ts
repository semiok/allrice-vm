import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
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
  history = new Map<string, ScheduleDeliveryRecord>(),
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
        record.sessionId !== sessionId ||
        record.status !== 'active' ||
        !isRecurringScheduleRecord(record)
      )
        return deny();
      const saved = history.get(JSON.stringify([id, message.messageId]));
      const occurrenceAt =
        saved?.scheduledAt ??
        (record.lastDelivery?.messageId === message.messageId
          ? record.lastDelivery.scheduledAt
          : undefined);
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

export async function assertScheduledDelivery(
  read: (active: AbortSignal) => Promise<readonly ScheduleCatalogEntry[]>,
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  signal: AbortSignal,
  issuing: boolean,
  readHistory?: (
    id: string,
    messageId: string,
    active: AbortSignal,
  ) => Promise<ScheduleDeliveryRecord | undefined>,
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
      const history = new Map<string, ScheduleDeliveryRecord>();
      for (const { messageId, scheduleIds } of messages)
        for (const id of scheduleIds) {
          const record = await readHistory(id, messageId, active);
          active.throwIfAborted();
          if (record?.messageId === messageId)
            history.set(JSON.stringify([id, messageId]), record);
        }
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

export function assertOwnerSchedule(
  owner: Pick<NativeWebOwner, 'readScheduleCatalog' | 'readScheduleDelivery'>,
  verify: (active: AbortSignal) => Promise<void>,
  sessionId: string,
  messages: readonly NativeScheduledMessage[],
  signal: AbortSignal,
  issuing = false,
) {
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
