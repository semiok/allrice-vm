import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule';

/** Account schedule readers and writers use fixed Session tasks. */
export function isFixedSessionSchedule<
  T extends Pick<ScheduleCatalogEntry, 'target' | 'involvedSessionIds'>,
>(
  row: T,
): row is T & {
  target: Extract<ScheduleCatalogEntry['target'], { kind: 'session' }>;
} {
  return (
    row.target.kind === 'session' &&
    row.involvedSessionIds.length === 1 &&
    row.involvedSessionIds[0] === row.target.sessionId
  );
}

export const accountScheduleRegistrationMs = 3_000;
export const accountScheduleRegistrationHeader =
  'x-allrice-schedule-registration-ms';
export const accountScheduleStartHeader = 'x-allrice-schedule-start-ms';
export const accountScheduleStartMs = 700;

export function readAccountScheduleStartDeadline(
  headers: Headers,
  requestStarted: number,
) {
  const hold = Number(headers.get(accountScheduleStartHeader));
  const registration = Number(headers.get(accountScheduleRegistrationHeader));
  if (
    !Number.isInteger(hold) ||
    hold <= 0 ||
    hold > 1_000 ||
    !Number.isInteger(registration) ||
    registration < 0 ||
    registration >= accountScheduleRegistrationMs
  )
    throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
  // The Host measures from receipt of this request. Measuring the same
  // interval from our earlier send expires before the Host releases its pin.
  // An older Host omits the elapsed time, giving the conservative deadline.
  return requestStarted + registration + hold;
}
