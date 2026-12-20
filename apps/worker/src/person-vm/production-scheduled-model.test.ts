import { createHash } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import ScheduleService, {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
  type ScheduleCatalogEntry,
  type ScheduleTask,
} from '@deepseek-ai/dsh-schedule';
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import SessionStore from '@deepseek-ai/dsh-session-store';
import { expect, it, vi } from 'vitest';
import { createFixtureSession } from '../../test/native-session.fixture.js';
import { scheduleFixtureRrule } from '../../test/native-tool-call.fixture.js';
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

it.each([1, 2])(
  'authorizes each real timed delivery for RRULE COUNT=%i, including the ended task',
  async (count) => {
    const ctx = new Context();
    try {
      await ctx.plugin(SessionStore).await();
      const session = await createFixtureSession(ctx, sessionId);
      const timers = new Map<string, ScheduleTask>();
      const accepted: UserMessage[] = [];
      const resolved = vi.fn(async (id: SessionId) => {
        expect(id).toBe(sessionId);
        return agent;
      });
      const agent = {
        id: sessionId,
        ctx,
        session,
        options: {},
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        followup(message: UserMessage) {
          session.append('agent/inbox/spliced', {
            target: 'next-turn',
            start: accepted.length,
            inserted: [message],
          });
        },
        whenIdle: async () => {},
      } as unknown as Agent;
      ctx.provide('agents', {
        get: (id: SessionId) => (id === sessionId ? agent : undefined),
        withoutInitiator: <T>(work: () => T) => work(),
      } as Context['agents']);
      ctx.provide('sessionPersistence', {} as Context['sessionPersistence']);
      ctx.provide('storageDomain', {
        open: async () => ({
          table: () => ({
            entries: () => timers.entries(),
            get: (id: string) => timers.get(id),
            put: async (id: string, task: ScheduleTask) => {
              timers.set(id, structuredClone(task));
            },
          }),
          close: async () => {},
        }),
      } as unknown as Context['storageDomain']);
      ctx.on('session/flush', async (target) => {
        expect(target).toBe(session);
        const events = await session.readEvents();
        const last = events.at(-1);
        if (
          last?.type !== 'agent/inbox/spliced' ||
          last.data.inserted.length !== 1
        )
          throw Error('Scheduled message did not reach the native journal');
        accepted.push(last.data.inserted[0]!);
      });
      ctx.on('schedule/resolve-agent', resolved);
      vi.useFakeTimers({
        now: new Date('2026-11-28T21:59:59.000Z'),
        toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      await ctx.plugin(ScheduleService, {}).await();
      const created = await ctx.schedule.create(
        {
          title: 'Native finite reminder',
          prompt: 'Keep the active session and receipt together.',
          timing: {
            kind: 'rrule',
            rrule: scheduleFixtureRrule(
              Date.parse(occurrenceAt),
              `FREQ=DAILY;COUNT=${count}`,
            ),
          },
          target: { kind: 'session', sessionId },
        },
        sessionId,
      );
      expect(created.scheduledAt).toBe(occurrenceAt);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      for (let occurrence = 1; occurrence <= count; occurrence++) {
        await vi.advanceTimersByTimeAsync(
          occurrence === 1 ? 1_100 : 86_400_000,
        );
        const catalog = await ctx.schedule.catalog();
        // On the next timer the runtime checks for the preceding receipt in
        // the original inbox before resolving the target of the new delivery.
        expect(resolved).toHaveBeenCalledTimes(occurrence === 1 ? 1 : 3);
        expect(accepted).toHaveLength(occurrence);
        const message = readScheduledMessage(accepted.at(-1));
        expect(message).toMatchObject({ scheduleIds: [created.id] });
        expect(catalog).toHaveLength(1);
        expect(catalog[0]).toMatchObject({
          kind: 'rrule',
          status: occurrence === count ? 'ended' : 'active',
          lastDelivery: {
            targetSessionId: sessionId,
            messageId: message.messageId,
          },
        });
        expect(checkScheduledDelivery(catalog, sessionId, [message])).toBe(
          true,
        );
        expect(
          checkScheduledDelivery(catalog, sessionId, [
            { ...message, messageId: 'not-the-committed-message' },
          ]),
        ).toBe(false);
        expect(() =>
          checkScheduledDelivery(
            catalog.map((row) => ({ ...row, status: 'paused' })),
            sessionId,
            [message],
          ),
        ).toThrow('AUTHORIZATION_DENIED');
      }
      const history = await ctx.schedule.history({ id: created.id, limit: 16 });
      expect(
        'records' in history &&
          history.records.map(({ messageId }) => messageId),
      ).toEqual(accepted.map(({ id }) => id).reverse());
    } finally {
      vi.useRealTimers();
      await ctx.fiber.dispose();
    }
  },
);

it('verifies an older adopted message against its retained delivery, with a fresh active catalog', async () => {
  const next = rows.map((row) => ({
    ...row,
    prompt: 'Next occurrence changed prompt',
    lastDelivery: { ...row.lastDelivery, messageId: MessageId('newer') },
  }));
  const history = vi.fn(
    async () =>
      new Map(
        rows.map((original) => [
          JSON.stringify([original.id, proof.messageId]),
          { ...original.lastDelivery, prompt: original.prompt },
        ]),
      ),
  );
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
  expect(history).toHaveBeenCalledExactlyOnceWith([proof], signal);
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
