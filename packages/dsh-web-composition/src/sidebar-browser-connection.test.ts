import { afterEach, expect, it, vi } from 'vitest';
import {
  connectSidebarBrowser,
  sidebarBrowserPoint,
  sidebarBrowserStatus,
} from './sidebar-browser-connection';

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

it('discards an older decode and refuses input until the new viewport is painted', async () => {
  const sent: Array<Record<string, unknown>> = [];
  class FakeSocket {
    static OPEN = 1;
    static CLOSING = 2;
    readonly readyState = 1;
    close() {}
    send(message: string) {
      sent.push(JSON.parse(message));
    }
    onopen?: () => void;
    onmessage?: (message: { data: string | ArrayBuffer }) => void;
  }
  const socket = new FakeSocket();
  vi.stubGlobal(
    'WebSocket',
    vi.fn(function () {
      return socket;
    }),
  );
  Object.assign(WebSocket, {
    OPEN: FakeSocket.OPEN,
    CLOSING: FakeSocket.CLOSING,
  });
  vi.stubGlobal('location', new URL('https://workbench.test/'));
  const stale = Promise.withResolvers<ImageBitmap>();
  const fresh = Promise.withResolvers<ImageBitmap>();
  const decode = vi
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise);
  vi.stubGlobal('createImageBitmap', decode);
  const drawImage = vi.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  } as unknown as HTMLCanvasElement;
  const events = {
    ready: vi.fn(),
    painted: vi.fn(),
    point: vi.fn(),
    notice: vi.fn(),
    disconnected: vi.fn(),
  };
  const view = {
    id: '00000000-0000-4000-8000-000000000099',
    fence: 7,
    mode: 'human',
    address: null,
    occupyingEmployee: null,
  };
  const renderer = connectSidebarBrowser(selection, view, canvas, events);
  const json = (data: unknown) =>
    socket.onmessage?.({ data: JSON.stringify(data) });
  const frame = (revision: number) => {
    const bytes = new ArrayBuffer(10);
    const header = new DataView(bytes);
    header.setUint32(0, view.fence);
    header.setUint32(4, revision);
    header.setUint16(8, 0xffd8);
    socket.onmessage?.({ data: bytes });
  };
  try {
    socket.onopen?.();
    json({
      kind: 'state',
      view,
      viewport: { width: 1280, height: 720, viewportRevision: 1 },
    });
    frame(1);
    expect(decode).toHaveBeenCalledTimes(1);
    renderer.resize({ width: 390, height: 780 });
    expect(sent.at(-1)).toMatchObject({ kind: 'viewport', seq: 1 });
    renderer.input({ type: 'click', x: 0.5, y: 0.5 });
    json({
      kind: 'viewport',
      seq: 1,
      viewport: { width: 390, height: 780, viewportRevision: 2 },
    });
    frame(2);
    frame(1);
    const closed = vi.fn();
    stale.resolve({
      width: 640,
      height: 360,
      close: closed,
    } as unknown as ImageBitmap);
    await expect.poll(() => decode.mock.calls.length).toBe(2);
    expect(closed).toHaveBeenCalledOnce();
    expect(drawImage).not.toHaveBeenCalled();
    expect(renderer.paintedRect()).toBeNull();

    const image = {
      width: 195,
      height: 390,
      close: vi.fn(),
    } as unknown as ImageBitmap;
    fresh.resolve(image);
    await expect.poll(() => drawImage.mock.calls.length).toBe(1);
    const rect = renderer.paintedRect();
    expect(rect).toEqual({ left: 100, top: 0, width: 200, height: 400 });
    expect(sidebarBrowserPoint(rect, 50, 200)).toBeNull();
    expect(sidebarBrowserPoint(rect, 200, 200)).toEqual({ x: 0.5, y: 0.5 });
    renderer.input({ type: 'click', x: 0.5, y: 0.5 });
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)).toMatchObject({
      kind: 'input',
      seq: 2,
      viewportRevision: 2,
    });
    json({ kind: 'ack', seq: 2 });
    const beforeZoom = Promise.withResolvers<ImageBitmap>();
    const afterZoom = Promise.withResolvers<ImageBitmap>();
    decode
      .mockReturnValueOnce(beforeZoom.promise)
      .mockReturnValueOnce(afterZoom.promise);
    frame(2);
    expect(renderer.input({ type: 'zoom', scale: 1.25 })).toBe(true);
    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(false);
    json({
      kind: 'ack',
      seq: 3,
      viewport: { width: 390, height: 780, viewportRevision: 3 },
    });
    frame(3);
    beforeZoom.resolve(image);
    await expect.poll(() => decode.mock.calls.length).toBe(4);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(renderer.paintedRect()).toBeNull();
    afterZoom.resolve(image);
    await expect.poll(() => drawImage.mock.calls.length).toBe(2);
    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      kind: 'input',
      seq: 4,
      viewportRevision: 3,
    });
  } finally {
    renderer.close();
  }
});
