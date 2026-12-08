import { expect, it } from 'vitest';
import {
  accountScheduleRegistrationHeader,
  accountScheduleStartHeader,
  readAccountScheduleStartDeadline,
} from './schedule-wire.js';

it('keeps the schedule receipt usable after waiting for the preceding Host pin', () => {
  const guestSend = 1_000;
  const hostReceive = 1_012;
  const hostPin = 1_747;
  const guestReceipt = 1_759;
  const hold = 700;
  const headers = new Headers({
    [accountScheduleRegistrationHeader]: String(hostPin - hostReceive),
    [accountScheduleStartHeader]: String(hold),
  });
  const deadline = readAccountScheduleStartDeadline(headers, guestSend);
  expect(deadline).toBeGreaterThan(guestReceipt);
  expect(deadline).toBeLessThan(hostPin + hold);
});

it('accepts a legacy duration and rejects an out-of-budget registration receipt', () => {
  const headers = new Headers({ [accountScheduleStartHeader]: '700' });
  expect(readAccountScheduleStartDeadline(headers, 100)).toBe(800);
  headers.set(accountScheduleRegistrationHeader, '3000');
  expect(() => readAccountScheduleStartDeadline(headers, 100)).toThrow(
    'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
  );
});
