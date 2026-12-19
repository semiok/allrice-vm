import { createHash } from 'node:crypto';
import {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
// @ts-expect-error The sealed guest plugin is copied as JavaScript.
import * as guest from '../../dsh/allrice-native-web-owner.mjs';
import {
  assertScheduledDelivery,
  checkScheduledDelivery,
} from './production-scheduled-model.js';

const sessionId = SessionId('test-native-root');
const { readPromptOrigins, readScheduledMessage } = guest;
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
  target: { kind: 'session' as const, sessionId },
  involvedSessionIds: [sessionId],
  status: 'active' as const,
  lastDelivery: {
    targetSessionId: sessionId,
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

it('accepts the complete native batch of 65 due reminders on the same session', () => {
  const batch = Array.from({ length: 65 }, (_, index) => ({
    ...rows[0]!,
    id: ScheduleId('reminder-' + index),
  }));
  const content = renderRecurringReminderBatchFraming(
    batch.map((record) => ({ record, occurrenceAt })),
  );
  const observed = readScheduledMessage({
    id: messageId,
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: content }],
  });
  expect(observed).toMatchObject({ scheduleIds: batch.map(({ id }) => id) });
  expect(checkScheduledDelivery(batch, sessionId, [observed])).toBe(true);
});

it('requires a matching delivery from every active native schedule and binds its full content', () => {
  expect(checkScheduledDelivery(rows, sessionId, [proof])).toBe(true);
  for (const catalog of [
    rows.slice(1),
    [{ ...rows[0]!, status: 'paused' as const }, rows[1]!],
    [
      {
        ...rows[0]!,
        target: {
          kind: 'session' as const,
          sessionId: SessionId('other-root'),
        },
        involvedSessionIds: [SessionId('other-root')],
      },
      rows[1]!,
    ],
    [
      {
        ...rows[0]!,
        lastDelivery: {
          ...rows[0]!.lastDelivery,
          targetSessionId: SessionId('other-root'),
        },
      },
      rows[1]!,
    ],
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

it('carries both independently provable origins when native adopts a schedule and a human steer together', () => {
  const prompt = {
    sessionId,
    turn: 1,
    requestId: 'steer',
    messageId: 'human',
    scopeId: 'scope',
  };
  const input = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      data: {
        id: prompt.messageId,
        source: { kind: 'user', rpcId: prompt.requestId },
      },
    },
    {
      seq: 2,
      type: 'user/message',
      data: {
        id: messageId,
        source: { kind: 'schedule' },
        content: [
          {
            type: 'text',
            text: renderRecurringReminderBatchFraming(
              rows.map((record) => ({ record, occurrenceAt })),
            ),
          },
        ],
      },
    },
    {
      seq: 3,
      type: 'user/message',
      data: { source: { kind: 'runtime-context' } },
    },
  ];
  const prove = (events: unknown[], purpose = 'assistant') =>
    readPromptOrigins(
      events,
      3,
      1,
      purpose,
      () => null,
      0,
      () => prompt,
    );
  expect(prove(input)).toMatchObject({ prompts: [prompt], scheduled: [proof] });
  expect(prove(input, 'compaction')).toMatchObject({ scheduled: [proof] });
  expect(prove(input, 'session-title')).toBeNull();
  expect(
    prove([
      ...input.slice(0, 3),
      { ...input[3], data: { source: { kind: 'unknown' } } },
    ]),
  ).toBeNull();
});
