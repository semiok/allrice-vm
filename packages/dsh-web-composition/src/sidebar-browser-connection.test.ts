import { afterEach, expect, it, vi } from 'vitest';
import { sidebarBrowserStatus } from './sidebar-browser-connection';

const selection = {
  organizationId: 'organization',
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  threadId: 'thread',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('reads only in the foreground without a live viewer and stops after denial', async () => {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), { hidden: true });
  const fetch = vi.fn(async () => Response.json({ view: null }));
  vi.stubGlobal('document', document);
  vi.stubGlobal('fetch', fetch);
  const source = sidebarBrowserStatus(selection, new AbortController().signal);
  const off = source.subscribe(() => {});
  const show = (hidden: boolean) => {
    document.hidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).not.toHaveBeenCalled();
    show(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.snapshot().availability).toBe('available');
    expect(fetch).toHaveBeenCalledTimes(1);
    source.setViewerConnected(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    source.setViewerConnected(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.snapshot().availability).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(source.snapshot().availability).toBe('available');
    fetch.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(source.snapshot().availability).toBe('denied');
    source.refresh();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    show(true);
    show(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(source.snapshot().availability).toBe('denied');
  } finally {
    off();
  }
});
