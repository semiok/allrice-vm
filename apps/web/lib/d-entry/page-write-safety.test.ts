import { afterEach, expect, it, vi } from 'vitest';
import { borrowPageMux } from './page-mux-client';
import {
  acknowledgePageNavigation,
  beginEmployeePageWrite,
  installPageWriteFence,
  queuePageNavigation,
  recordEmployeePageWrite,
  sealIdlePageWrites,
} from './page-write-safety';

function fixture() {
  const app = {} as HTMLElement;
  const doc = { getElementById: () => app } as unknown as Document;
  const writes = installPageWriteFence(app, (scope) => scope === 'owned');
  return { app, doc, writes };
}

afterEach(() => vi.unstubAllGlobals());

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

it('unfences an exact recorded write after all its in-flight attempts join', () => {
  const { app, doc, writes } = fixture();
  const lost = writes.begin('same');
  lost(false);
  writes.begin('same')(true);
  writes.begin('other')('recorded');
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  const retry = writes.begin('same');
  recordEmployeePageWrite(doc, 'same');
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  retry(false);
  expect(sealIdlePageWrites(app, 'owned')).toBe(true);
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

it('fences a native uplink before the parent consumes the MessagePort task', () => {
  const { app, writes } = fixture();
  const child = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
  };
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = child;
      port2 = {};
    },
  );
  vi.stubGlobal('parent', { postMessage: vi.fn() });
  vi.stubGlobal('window', { postMessage: vi.fn(), clearInterval });
  vi.stubGlobal('location', { origin: 'https://example.test' });
  const socket = borrowPageMux(
    {
      scopeId: 'owned',
      resourceScopeId: 'owned',
      bindingRef: 'binding',
      muxGeneration: 0,
    },
    new AbortController().signal,
    undefined,
    undefined,
    undefined,
    writes.begin,
  );
  child.onmessage?.({ data: { type: 'open' } });
  socket.send(
    JSON.stringify({
      type: 'open',
      endpoint: 'job/list',
      streamId: 'watch',
      payload: { args: {} },
    }),
  );
  socket.send(
    JSON.stringify({ type: 'item', streamId: 'watch', value: 'input' }),
  );
  expect(child.postMessage).toHaveBeenCalledTimes(2);
  expect(sealIdlePageWrites(app, 'owned')).toBe(false);
  child.onmessage?.({
    data: {
      type: 'frame',
      data: JSON.stringify({ type: 'end', streamId: 'watch' }),
    },
  });
  expect(sealIdlePageWrites(app, 'owned')).toBe(true);
});
