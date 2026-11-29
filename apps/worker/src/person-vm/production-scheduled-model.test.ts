import { createHash } from 'node:crypto';
import {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import { MessageId } from '@deepseek-ai/dsh-llm/brand';
import { SessionId } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import {
  assertScheduledDelivery,
  checkScheduledDelivery,
} from './production-scheduled-model.js';

const sessionId = SessionId('test-native-root');
const messageId = MessageId('test-schedule-message');
const occurrenceAt = '2026-11-28T22:00:00.000Z';
const rows = ['one', 'two'].map((id) => ({
  ...createEveryScheduleRecord(
    ScheduleId(id),
    'Reminder ' + id,
    60,
    Date.parse(occurrenceAt),
    id,
  ),
  sessionId,
  status: 'active' as const,
  lastDelivery: {
    messageId,
    scheduledAt: occurrenceAt,
    deliveredAt: occurrenceAt,
  },
})) satisfies ScheduleCatalogEntry[];
const proof = {
  messageId,
  scheduleIds: rows.map(({ id }) => id),
  digest: createHash('sha256')
    .update(
      renderRecurringReminderBatchFraming(
        rows.map((record) => ({ record, occurrenceAt })),
      ),
    )
    .digest('hex'),
};

it('requires a matching delivery from every active native schedule and binds its full content', () => {
  expect(checkScheduledDelivery(rows, sessionId, [proof])).toBe(true);
  for (const catalog of [
    rows.slice(1),
    [{ ...rows[0]!, status: 'inactive' as const }, rows[1]!],
    [{ ...rows[0]!, sessionId: SessionId('other-root') }, rows[1]!],
  ])
    expect(() => checkScheduledDelivery(catalog, sessionId, [proof])).toThrow(
      'AUTHORIZATION_DENIED',
    );
  expect(
    checkScheduledDelivery(rows, sessionId, [
      { ...proof, messageId: 'forged-message' },
    ]),
  ).toBe(false);
  expect(
    checkScheduledDelivery(
      [{ ...rows[0]!, prompt: 'changed instruction' }, rows[1]!],
      sessionId,
      [proof],
    ),
  ).toBe(false);
  expect(
    checkScheduledDelivery(rows, sessionId, [
      { ...proof, scheduleIds: [rows[0]!.id] },
    ]),
  ).toBe(false);
});

it('waits for the real delivery commit while issuing and denies superseded receipts at dispatch', async () => {
  const pending = rows.map((row) => ({ ...row, lastDelivery: undefined }));
  const read = vi.fn().mockResolvedValueOnce(pending).mockResolvedValue(rows);
  const signal = AbortSignal.timeout(1000);
  await assertScheduledDelivery(read, sessionId, [proof], signal, true);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue(pending);
  await expect(
    assertScheduledDelivery(read, sessionId, [proof], signal, false),
  ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
});

it('verifies an older adopted message against its retained delivery, with a fresh active catalog', async () => {
  const next = rows.map((row) => ({
    ...row,
    prompt: 'Next occurrence changed prompt',
    lastDelivery: { ...row.lastDelivery, messageId: MessageId('newer') },
  }));
  const history = vi.fn(async (id: string) => {
    const original = rows.find((row) => row.id === id)!;
    return { ...original.lastDelivery, prompt: original.prompt };
  });
  const read = vi.fn().mockResolvedValue(next);
  const signal = AbortSignal.timeout(1000);
  await assertScheduledDelivery(
    read,
    sessionId,
    [proof],
    signal,
    false,
    history,
  );
  expect(history).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValueOnce(next).mockResolvedValue([]);
  await expect(
    assertScheduledDelivery(read, sessionId, [proof], signal, false, history),
  ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
});
