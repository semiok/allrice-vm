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

function stubSidebarSocket() {
  const sent: Array<Record<string, unknown>> = [];
  class FakeSocket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = FakeSocket.OPEN;
    close() {
      this.readyState = FakeSocket.CLOSING;
    }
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
  const json = (data: unknown) =>
    socket.onmessage?.({ data: JSON.stringify(data) });
  return { sent, socket, json };
}

const view = {
  id: '00000000-0000-4000-8000-000000000099',
  fence: 7,
  mode: 'human',
  address: null,
  occupyingEmployee: null,
};

function deliverFrame(
  socket: ReturnType<typeof stubSidebarSocket>['socket'],
  revision: number,
) {
  const bytes = new ArrayBuffer(10);
  const header = new DataView(bytes);
  header.setUint32(0, view.fence);
  header.setUint32(4, revision);
  header.setUint16(8, 0xffd8);
  socket.onmessage?.({ data: bytes });
}

function sidebarEvents() {
  return {
    ready: vi.fn(),
    viewport: vi.fn(),
    painted: vi.fn(),
    inputAvailable: vi.fn(),
    zoomAvailable: vi.fn(),
    point: vi.fn(),
    notice: vi.fn(),
    disconnected: vi.fn(),
  };
}

it('discards an older decode and refuses input until the new viewport is painted', async () => {
  const { sent, socket, json } = stubSidebarSocket();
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
  const events = sidebarEvents();
  const renderer = connectSidebarBrowser(selection, view, canvas, events);
  const frame = (revision: number) => deliverFrame(socket, revision);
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
    expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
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
    expect(renderer.input({ type: 'zoom', scale: 1.25 })).toBe(true);
    expect(events.viewport).toHaveBeenLastCalledWith(
      expect.objectContaining({ zoom: 1 }),
    );
    json({ kind: 'ack', seq: 3, failed: true });
    expect(events.viewport).toHaveBeenLastCalledWith(
      expect.objectContaining({ zoom: 1 }),
    );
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
      seq: 4,
      viewport: { width: 390, height: 780, viewportRevision: 3, zoom: 1.25 },
    });
    expect(events.viewport).toHaveBeenLastCalledWith(
      expect.objectContaining({ zoom: 1.25 }),
    );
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
      seq: 5,
      viewportRevision: 3,
    });
    json({ kind: 'ack', seq: 5 });
    expect(renderer.input({ type: 'move', x: 0.5, y: 0.5 })).toBe(true);
    expect(renderer.input({ type: 'refresh' })).toBe(true);
    expect(events.inputAvailable).toHaveBeenLastCalledWith(false);
    expect(renderer.paintedRect()).toBeNull();
    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(false);
    json({ kind: 'ack', seq: 6 });
    expect(sent.at(-1)).toMatchObject({
      kind: 'input',
      seq: 7,
      input: { type: 'refresh' },
      viewportRevision: 3,
    });
    json({
      kind: 'ack',
      seq: 7,
      viewport: { width: 390, height: 780, viewportRevision: 4, zoom: 1 },
    });
    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(false);
    expect(events.inputAvailable).toHaveBeenLastCalledWith(false);
    expect(sent.at(-1)).toMatchObject({ seq: 7 });
    decode.mockResolvedValueOnce(image);
    frame(4);
    await expect.poll(() => drawImage.mock.calls.length).toBe(3);
    expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(true);
    expect(sent.at(-1)).toMatchObject({ seq: 8, viewportRevision: 4 });
    json({ kind: 'ack', seq: 8 });

    socket.onmessage?.({ data: '{' });
    expect(socket.readyState).toBe(WebSocket.CLOSING);
    expect(events.disconnected).not.toHaveBeenCalled();
    expect(events.inputAvailable).toHaveBeenLastCalledWith(false);
    expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
    expect(renderer.input({ type: 'refresh' })).toBe(false);
  } finally {
    renderer.close();
  }
});

it.each([{ type: 'commit', text: '你' }, { type: 'blur' }] as const)(
  'retries a busy viewport after composition ends with $type and coalesces a newer target while waiting',
  async (endComposition) => {
    vi.useFakeTimers();
    const { sent, socket, json } = stubSidebarSocket();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 640, height: 360, close() {} })),
    );
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
    } as unknown as HTMLCanvasElement;
    const events = sidebarEvents();
    const renderer = connectSidebarBrowser(selection, view, canvas, events);
    const portrait = { width: 390, height: 780 };
    const larger = { width: 520, height: 950 };
    try {
      json({
        kind: 'state',
        view,
        viewport: { width: 1280, height: 720, viewportRevision: 1 },
      });
      deliverFrame(socket, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);
      expect(renderer.input({ type: 'composition', text: 'ni' })).toBe(true);
      json({ kind: 'ack', seq: 1 });
      expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
      renderer.resize(portrait);
      expect(sent).toHaveLength(1);
      expect(renderer.input(endComposition)).toBe(true);
      expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
      json({ kind: 'ack', seq: 2 });
      expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 3, size: portrait });
      expect(events.inputAvailable).toHaveBeenLastCalledWith(false);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
      json({ kind: 'viewport', seq: 3, failed: true });
      expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);
      await vi.advanceTimersByTimeAsync(99);
      expect(sent).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 4, size: portrait });
      renderer.resize(larger);
      json({ kind: 'viewport', seq: 4, failed: true });
      expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 5, size: larger });
      json({
        kind: 'viewport',
        seq: 5,
        viewport: { ...larger, viewportRevision: 2 },
      });
      expect(events.viewport).toHaveBeenLastCalledWith({
        ...larger,
        viewportRevision: 2,
        zoom: 1,
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent).toHaveLength(5);
      renderer.resize(portrait);
      json({ kind: 'viewport', seq: 6, failed: true });
      renderer.close();
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent).toHaveLength(6);
    } finally {
      renderer.close();
    }
  },
);

it('caps retries for an unchanged target and keeps the last frame visible', async () => {
  vi.useFakeTimers();
  const { sent, socket, json } = stubSidebarSocket();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ width: 640, height: 360, close() {} })),
  );
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  } as unknown as HTMLCanvasElement;
  const events = sidebarEvents();
  const renderer = connectSidebarBrowser(selection, view, canvas, events);
  const portrait = { width: 390, height: 780 };
  try {
    json({
      kind: 'state',
      view,
      viewport: { width: 1280, height: 720, viewportRevision: 1 },
    });
    expect(events.inputAvailable).not.toHaveBeenCalledWith(true);
    expect(renderer.input({ type: 'refresh' })).toBe(false);
    expect(sent).toHaveLength(0);
    deliverFrame(socket, 1);
    await vi.advanceTimersByTimeAsync(0);
    const painted = renderer.paintedRect();
    expect(painted).not.toBeNull();
    expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
    expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);
    events.painted.mockClear();

    renderer.resize(portrait);
    for (const [index, delay] of [100, 200, 400, 800, 1600].entries()) {
      const seq = index + 1;
      expect(sent.at(-1)).toEqual({ kind: 'viewport', seq, size: portrait });
      expect(events.inputAvailable).toHaveBeenLastCalledWith(false);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
      expect(renderer.input({ type: 'refresh' })).toBe(false);
      expect(renderer.input({ type: 'zoom', scale: 1.25 })).toBe(false);
      json({ kind: 'viewport', seq, failed: true });
      expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
      expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sent).toHaveLength(seq);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 6, size: portrait });
    json({ kind: 'viewport', seq: 6, failed: true });
    renderer.resize(portrait);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(6);
    expect(events.painted).not.toHaveBeenCalledWith(false);
    expect(events.inputAvailable).toHaveBeenLastCalledWith(true);
    expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);
    expect(renderer.paintedRect()).toEqual(painted);

    expect(renderer.input({ type: 'click', x: 0.5, y: 0.5 })).toBe(true);
    expect(sent.at(-1)).toMatchObject({ kind: 'input', viewportRevision: 1 });
    expect(events.zoomAvailable).toHaveBeenLastCalledWith(false);
    json({ kind: 'ack', seq: 7 });
    expect(sent).toHaveLength(7);
    expect(events.zoomAvailable).toHaveBeenLastCalledWith(true);

    const wider = { width: 520, height: 950 };
    renderer.resize(wider);
    expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 8, size: wider });
    json({ kind: 'viewport', seq: 8, failed: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.at(-1)).toEqual({ kind: 'viewport', seq: 9, size: wider });
  } finally {
    renderer.close();
  }
});
