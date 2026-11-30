export const shortDate = (value: string, timezone: string) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric',
  }).format(new Date(value));
export const localDate = (date: Date, timezone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
export function naturalWeeks(month: string) {
  const [year, mm] = month.split('-').map(Number),
    first = new Date(Date.UTC(year!, mm! - 1, 1));
  first.setUTCDate(first.getUTCDate() - ((first.getUTCDay() + 6) % 7));
  const end = new Date(Date.UTC(year!, mm!, 1)),
    weeks: { start: string; end: string }[] = [];
  while (first < end) {
    const last = new Date(first);
    last.setUTCDate(last.getUTCDate() + 6);
    weeks.push({
      start: first.toISOString().slice(0, 10),
      end: last.toISOString().slice(0, 10),
    });
    first.setUTCDate(first.getUTCDate() + 7);
  }
  return weeks;
}
export function shiftMonth(month: string, delta: number) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1 + delta, 1)).toISOString().slice(0, 7);
}
/** Input dates use the browser's local IANA timezone.
 * The server resolves calendar month boundaries independently across DST. */
export function localSchedule(value: string, timezone: string) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime()))
    throw Error('请选择有效日期和时间。');
  return { plannedAt: date.toISOString(), timezone };
}
