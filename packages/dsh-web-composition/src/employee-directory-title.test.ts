import { expect, it } from 'vitest';
import {
  rememberNativeTitle,
  retainNativeTitle,
} from './employee-directory-title';

it('preserves the newest native title across a pending read and an intermediate projection', () => {
  const intermediate = rememberNativeTitle('B', 'A', undefined, 10);
  const latest = rememberNativeTitle('C', 'B', intermediate, 20);

  expect(retainNativeTitle(latest, intermediate, 'A', 30)).toBe(true);
  expect(
    retainNativeTitle(latest, intermediate, '读开始后才观察到新标题', 30),
  ).toBe(true);
  expect(retainNativeTitle(latest, latest, 'B', 30)).toBe(true);
  expect(retainNativeTitle(latest, latest, 'C', 30)).toBe(true);
  expect(retainNativeTitle(latest, latest, '独立改名', 30)).toBe(false);
});

it('handles a rename back while bounding how long it can hold a stored title', () => {
  const intermediate = rememberNativeTitle('B', 'A', undefined, 10);
  const latest = rememberNativeTitle('A', 'B', intermediate, 20);

  expect(retainNativeTitle(latest, latest, 'A', 30)).toBe(true);
  expect(retainNativeTitle(latest, latest, 'B', 30)).toBe(true);
  expect(retainNativeTitle(latest, latest, '独立改名', 30)).toBe(false);
  expect(retainNativeTitle(latest, latest, 'B', latest.until)).toBe(false);
});

it('rejects a delayed intermediate projection after the earlier observation expired', () => {
  const expired = rememberNativeTitle('B', 'A', undefined, 10);
  const now = expired.until + 1;
  const latest = rememberNativeTitle('A', 'A', undefined, now, 'B');

  expect(retainNativeTitle(latest, latest, 'A', now)).toBe(true);
  expect(retainNativeTitle(latest, latest, 'B', now)).toBe(true);
  expect(retainNativeTitle(latest, latest, '独立改名', now)).toBe(false);
});

it('keeps a matching read from consuming the guard against a later intermediate title', () => {
  const expired = rememberNativeTitle('B', 'A', undefined, 10);
  const now = expired.until + 1;
  const latest = rememberNativeTitle('A', 'B', undefined, now, 'B');

  expect(retainNativeTitle(latest, latest, 'A', now + 10)).toBe(true);
  expect(retainNativeTitle(latest, latest, 'B', now + 20)).toBe(true);
  expect(retainNativeTitle(latest, latest, '独立改名', now + 30)).toBe(false);
});
