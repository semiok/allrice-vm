import { expect, it } from 'vitest';
import {
  acknowledgePageNavigation,
  beginEmployeePageWrite,
  installPageWriteFence,
  queuePageNavigation,
  sealIdlePageWrites,
} from './page-write-safety';

function fixture() {
  const app = {} as HTMLElement;
  const doc = { getElementById: () => app } as unknown as Document;
  const writes = installPageWriteFence(app, (scope) => scope === 'owned');
  return { app, doc, writes };
}

it('requires current authority and confirms every concurrent native and HTTP write before sealing', () => {
  const { app, doc, writes } = fixture();
  const native = writes.begin();
  const http = beginEmployeePageWrite(doc)!;
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  native(true);
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  http(true);
  expect(sealIdlePageWrites(app, 'old')).toBe(false);
  expect(sealIdlePageWrites(app, 'owned')).toBe(true);
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  expect(() => beginEmployeePageWrite(doc)).toThrow('Native page disconnected');
  expect(() => writes.begin()).toThrow('Native page disconnected');
});

it('keeps an ambiguous outcome fenced after a later unrelated success', () => {
  const { app, doc, writes } = fixture();
  beginEmployeePageWrite(doc)!(false);
  writes.begin()(true);
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  expect(sealIdlePageWrites({} as HTMLElement, 'owned')).toBe(false);
});

it('keeps a posted selection pending until the parent receives that exact intent', () => {
  const { app, doc } = fixture();
  const previous = queuePageNavigation(doc)!;
  const latest = queuePageNavigation(doc)!;
  acknowledgePageNavigation(doc, previous);
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  acknowledgePageNavigation(doc, latest);
  expect(sealIdlePageWrites(app, 'owned')).toBe(true);
});
