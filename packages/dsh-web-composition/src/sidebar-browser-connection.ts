import {
  accountDisabledCode,
  accountDisabledEvent,
  accountDisabledSocketCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  UuidSchema,
  fitSidebarBrowserViewport,
  sidebarBrowserFrameHeaderBytes,
  sidebarBrowserFrameBytes,
  sidebarBrowserScreencastMatches,
  sidebarBrowserSocketPath,
  sidebarBrowserView,
  sidebarBrowserViewerReplaced,
  sidebarBrowserViewport,
  type SidebarBrowserControl,
  type SidebarBrowserInput,
  type SidebarBrowserView,
  type SidebarBrowserViewport,
  type SidebarBrowserViewportSize,
} from '@allrice/contracts';

export type SidebarSelection = {
  organizationId: string;
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
};

export function sidebarBrowserUrl(
  selection: SidebarSelection,
  extra?: Record<string, string>,
) {
  return `${sidebarBrowserSocketPath}?${new URLSearchParams({ ...selection, ...extra })}`;
}

type Status = {
  view: SidebarBrowserView | null;
  availability: 'pending' | 'available' | 'denied' | 'unavailable';
};
const initial: Status = { view: null, availability: 'pending' };
const fastStatusModes = new Set([
  'starting',
  'queued',
  'taking_over',
  'resuming',
  'closing',
]);

/** One foreground read loop for the native conversation and its right pane. */
export function sidebarBrowserStatus(
  selection: SidebarSelection,
  authority: AbortSignal,
) {
  let status = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let read: AbortController | undefined;
  let viewerConnected = false;
  const listeners = new Set<() => void>();
  const publish = (next: Status) => {
    if (JSON.stringify(status) === JSON.stringify(next)) return;
    status = next;
    for (const listener of listeners) listener();
  };
  const canRead = () =>
    listeners.size > 0 &&
    !authority.aborted &&
    !document.hidden &&
    !viewerConnected &&
    status.availability !== 'denied';
  function pause() {
    clearTimeout(timer);
    read?.abort();
    read = undefined;
  }
  function refresh() {
    if (read || !canRead()) return;
    clearTimeout(timer);
    const owner = new AbortController();
    const signal = AbortSignal.any([authority, owner.signal]);
    read = owner;
    void fetch(sidebarBrowserUrl(selection), { signal, cache: 'no-store' })
      .then(async (response) => {
        if (signal.aborted) return;
        if (!response.ok) {
          if (
            response.status === 403 &&
            response.headers.get(sessionRevocationReasonHeader) ===
              accountDisabledCode
          ) {
            const login = UuidSchema.safeParse(
              response.headers.get(accountEntrySessionHeader),
            ).data;
            if (login)
              window.dispatchEvent(
                new CustomEvent(accountDisabledEvent, { detail: login }),
              );
          }
          if ([401, 403, 404].includes(response.status))
            publish({ view: null, availability: 'denied' });
          else throw Error();
          return;
        }
        const { view } = (await response.json()) as { view: unknown };
        if (!signal.aborted)
          publish({
            view: view ? sidebarBrowserView.parse(view) : null,
            availability: 'available',
          });
      })
      .catch(() => {
        if (!signal.aborted)
          publish({ view: null, availability: 'unavailable' });
      })
      .finally(() => {
        if (read === owner) read = undefined;
        if (!signal.aborted && canRead()) {
          const mode = status.view?.mode;
          const interval =
            mode && fastStatusModes.has(mode)
              ? 1100
              : mode && mode !== 'closed'
                ? 5000
                : 12_000;
          timer = setTimeout(refresh, interval);
        }
      });
  }
  function visibilityChanged() {
    if (document.hidden) pause();
    else refresh();
  }
  function retire() {
    pause();
    publish({ view: null, availability: 'denied' });
  }
  return {
    subscribe(listener: () => void) {
      const first = listeners.size === 0;
      listeners.add(listener);
      if (first) {
        document.addEventListener('visibilitychange', visibilityChanged);
        authority.addEventListener('abort', retire, { once: true });
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          document.removeEventListener('visibilitychange', visibilityChanged);
          authority.removeEventListener('abort', retire);
          pause();
          status = initial;
          viewerConnected = false;
        }
      };
    },
    snapshot: () => status,
    refresh,
    setViewerConnected(connected: boolean) {
      if (connected === viewerConnected) return;
      viewerConnected = connected;
      if (connected) pause();
      else refresh();
    },
  };
}

type PaintedRect = { left: number; top: number; width: number; height: number };

const changesViewport = (event: SidebarBrowserInput) =>
  event.type === 'zoom' || event.type === 'refresh';
const viewportRetryDelays = [100, 200, 400, 800, 1600];

export function sidebarBrowserPoint(
  rect: PaintedRect | null,
  clientX: number,
  clientY: number,
) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

function paintedRect(canvas: HTMLCanvasElement): PaintedRect | null {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height || !canvas.width || !canvas.height)
    return null;
  const aspect = canvas.width / canvas.height;
  const width = Math.min(bounds.width, bounds.height * aspect);
  const height = Math.min(bounds.height, bounds.width / aspect);
  return {
    left: bounds.left + (bounds.width - width) / 2,
    top: bounds.top + (bounds.height - height) / 2,
    width,
    height,
  };
}

/** The renderer holds one in-flight decode and one recent replacement. Input
 * belongs to this socket only and is cleared on every fence change or close. */
export function connectSidebarBrowser(
  selection: SidebarSelection,
  view: Pick<SidebarBrowserView, 'id' | 'fence'>,
  canvas: HTMLCanvasElement,
  events: {
    ready(view: SidebarBrowserView): void;
    viewport(current: SidebarBrowserViewport): void;
    painted(current: boolean): void;
    inputAvailable(current: boolean): void;
    zoomAvailable(current: boolean): void;
    point(x: number, y: number): void;
    notice(text: string): void;
    disconnected(replaced: boolean): void;
  },
) {
  const url = new URL(
    sidebarBrowserUrl(selection, { id: view.id, fence: String(view.fence) }),
    location.href,
  );
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  let disposed = false;
  let ready = false;
  let seq = 0;
  let awaiting = 0;
  let resizing: { seq: number; size: SidebarBrowserViewportSize } | undefined;
  let changingViewport = 0;
  let viewportInputPending = false;
  let viewport: SidebarBrowserViewport | undefined;
  let desiredViewport: SidebarBrowserViewportSize | undefined;
  let viewportRetry: ReturnType<typeof setTimeout> | undefined;
  let viewportFailures = 0;
  let paintedRevision = 0;
  let inputAvailable = false;
  let zoomAvailable = false;
  let composing = false;
  let latest: { data: Blob; revision: number } | undefined;
  let decoding = false;
  const input: Array<{ event: SidebarBrowserInput; revision: number }> = [];
  let control: SidebarBrowserControl | undefined;
  let controlInFlight = false;

  const hasCurrentPaint = () =>
    Boolean(
      viewport &&
      paintedRevision === viewport.viewportRevision &&
      !resizing &&
      !viewportInputPending &&
      !changingViewport,
    );
  const canInput = () =>
    ready &&
    !disposed &&
    !control &&
    !controlInFlight &&
    ws.readyState === WebSocket.OPEN &&
    hasCurrentPaint();
  const canZoom = () => !awaiting && !input.length && !composing && canInput();

  function updateInputAvailability() {
    const nextInput = canInput();
    const nextZoom = canZoom();
    if (nextInput !== inputAvailable) {
      inputAvailable = nextInput;
      events.inputAvailable(nextInput);
    }
    if (nextZoom !== zoomAvailable) {
      zoomAvailable = nextZoom;
      events.zoomAvailable(nextZoom);
    }
  }

  function closeSocket() {
    ws.close();
    updateInputAvailability();
  }

  function retryViewport() {
    const delay = viewportRetryDelays[viewportFailures++];
    if (delay === undefined) return;
    viewportRetry = setTimeout(() => {
      viewportRetry = undefined;
      transmit();
    }, delay);
  }

  function transmit() {
    if (
      disposed ||
      !ready ||
      !viewport ||
      awaiting ||
      resizing ||
      controlInFlight ||
      ws.readyState !== WebSocket.OPEN
    ) {
      updateInputAvailability();
      return;
    }
    const pending = input.shift();
    if (pending) {
      awaiting = ++seq;
      if (changesViewport(pending.event)) {
        changingViewport = awaiting;
      }
      ws.send(
        JSON.stringify({
          kind: 'input',
          seq,
          input: pending.event,
          viewportRevision: pending.revision,
        }),
      );
    } else if (control) {
      controlInFlight = true;
      ws.send(JSON.stringify({ kind: 'control', control }));
      control = undefined;
    } else if (
      desiredViewport &&
      !viewportRetry &&
      viewportFailures <= viewportRetryDelays.length &&
      !composing &&
      (viewport.width !== desiredViewport.width ||
        viewport.height !== desiredViewport.height)
    ) {
      resizing = { seq: ++seq, size: desiredViewport };
      // Keep the last frame on screen until a new revision is confirmed.
      ws.send(JSON.stringify({ kind: 'viewport', ...resizing }));
    }
    updateInputAvailability();
  }

  function reset() {
    ready = false;
    awaiting = 0;
    resizing = undefined;
    changingViewport = 0;
    viewportInputPending = false;
    viewport = undefined;
    desiredViewport = undefined;
    clearTimeout(viewportRetry);
    viewportRetry = undefined;
    viewportFailures = 0;
    paintedRevision = 0;
    composing = false;
    controlInFlight = false;
    input.length = 0;
    control = undefined;
    latest = undefined;
    canvas.width = 0;
    canvas.height = 0;
    updateInputAvailability();
  }

  function applyViewport(next: SidebarBrowserViewport) {
    if (viewport && next.viewportRevision <= viewport.viewportRevision) {
      if (
        next.viewportRevision === viewport.viewportRevision &&
        (next.width !== viewport.width ||
          next.height !== viewport.height ||
          next.zoom !== viewport.zoom)
      )
        closeSocket();
      return;
    }
    viewport = next;
    input.length = 0;
    events.viewport(next);
    if (latest && latest.revision < next.viewportRevision) latest = undefined;
    paintedRevision = 0;
    canvas.width = 0;
    canvas.height = 0;
    events.painted(false);
  }

  async function paint() {
    const frame = latest;
    if (
      !frame ||
      decoding ||
      disposed ||
      !ready ||
      resizing ||
      viewportInputPending ||
      changingViewport ||
      frame.revision !== viewport?.viewportRevision
    )
      return;
    latest = undefined;
    decoding = true;
    try {
      const image = await createImageBitmap(frame.data);
      try {
        if (
          disposed ||
          !ready ||
          resizing ||
          viewportInputPending ||
          changingViewport ||
          frame.revision !== viewport?.viewportRevision
        )
          return;
        if (!sidebarBrowserScreencastMatches(image, viewport)) return;
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) return;
        context.drawImage(image, 0, 0);
        paintedRevision = frame.revision;
        events.painted(true);
        updateInputAvailability();
      } finally {
        image.close();
      }
    } catch {
      // The next valid live frame can replace a decode failure.
    } finally {
      decoding = false;
      if (latest && !disposed) void paint();
    }
  }
  ws.onopen = () => ws.send(JSON.stringify({ kind: 'ready' }));
  ws.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
    if (disposed) return;
    if (data instanceof ArrayBuffer) {
      if (
        data.byteLength < sidebarBrowserFrameHeaderBytes + 2 ||
        data.byteLength >
          sidebarBrowserFrameHeaderBytes + sidebarBrowserFrameBytes
      )
        return;
      const header = new DataView(data);
      const revision = header.getUint32(4);
      if (
        header.getUint32(0) !== view.fence ||
        !revision ||
        (viewport && revision < viewport.viewportRevision) ||
        (latest && revision < latest.revision)
      )
        return;
      latest = {
        data: new Blob([data.slice(sidebarBrowserFrameHeaderBytes)], {
          type: 'image/jpeg',
        }),
        revision,
      };
      void paint();
      return;
    }
    try {
      const message = JSON.parse(data);
      if (message.kind === 'state') {
        const state = sidebarBrowserView.parse(message.view);
        if (state.id !== view.id || state.fence !== view.fence) return;
        if (!ready) {
          applyViewport(sidebarBrowserViewport.parse(message.viewport));
          ready = true;
        }
        events.ready(state);
        void paint();
        transmit();
      } else if (
        message.kind === 'viewport' &&
        resizing &&
        resizing.seq === message.seq
      ) {
        const sameTarget = resizing.size === desiredViewport;
        resizing = undefined;
        if (message.failed) {
          if (sameTarget) retryViewport();
        } else {
          viewportFailures = 0;
          applyViewport(sidebarBrowserViewport.parse(message.viewport));
        }
        void paint();
        transmit();
      } else if (message.kind === 'ack' && awaiting === message.seq) {
        if (changingViewport === awaiting) {
          changingViewport = 0;
          viewportInputPending = false;
          if (!message.failed)
            applyViewport(sidebarBrowserViewport.parse(message.viewport));
          if (hasCurrentPaint()) events.painted(true);
          void paint();
        }
        awaiting = 0;
        if (message.failed) {
          control = undefined;
          events.notice('此次输入未确认，请核对页面。');
        }
        transmit();
      } else if (
        message.kind === 'point' &&
        hasCurrentPaint() &&
        message.viewportRevision === viewport?.viewportRevision
      ) {
        events.point(message.x, message.y);
      } else if (message.kind === 'notice') {
        controlInFlight = false;
        events.notice(
          message.code === 'LOGIN_REQUIRED'
            ? '请完成登录后再交还给 AI。'
            : message.code === 'PRIVATE_INPUT_LIMIT'
              ? '为保护已输入的内容，此页面仍由你操作。'
              : '控制权已更新，请重试。',
        );
        transmit();
      }
    } catch {
      closeSocket();
    }
  };
  ws.onclose = ({ code, reason }) => {
    if (code === accountDisabledSocketCode) {
      const login = UuidSchema.safeParse(reason).data;
      if (login)
        window.dispatchEvent(
          new CustomEvent(accountDisabledEvent, { detail: login }),
        );
    }
    if (disposed) return;
    reset();
    events.disconnected(code === sidebarBrowserViewerReplaced);
  };
  return {
    resize(size: SidebarBrowserViewportSize) {
      if (disposed || !size.width || !size.height) return;
      const next = fitSidebarBrowserViewport(size);
      if (
        desiredViewport?.width === next.width &&
        desiredViewport.height === next.height
      )
        return;
      desiredViewport = next;
      clearTimeout(viewportRetry);
      viewportRetry = undefined;
      viewportFailures = 0;
      transmit();
    },
    paintedRect: () => (hasCurrentPaint() ? paintedRect(canvas) : null),
    input(event: SidebarBrowserInput) {
      const revision = viewport?.viewportRevision;
      if (!revision || !(event.type === 'zoom' ? canZoom() : canInput()))
        return false;
      if (event.type === 'composition') composing = Boolean(event.text);
      if (
        event.type === 'commit' ||
        event.type === 'blur' ||
        event.type === 'click' ||
        event.type === 'refresh'
      )
        composing = false;
      const recent = input.at(-1);
      if (
        (event.type === 'move' || event.type === 'composition') &&
        recent?.event.type === event.type
      )
        input[input.length - 1] = { event, revision };
      else if (input.length < 48) input.push({ event, revision });
      else {
        // Require the user to verify the page after losing queued input.
        // Closing also prevents handing the page back with an unnoticed gap.
        closeSocket();
        events.notice('连接较慢，请核对页面后继续输入。');
        return false;
      }
      if (changesViewport(event)) {
        viewportInputPending = true;
        events.painted(false);
      }
      transmit();
      return true;
    },
    control(request: SidebarBrowserControl) {
      if (
        !ready ||
        disposed ||
        control ||
        controlInFlight ||
        ws.readyState !== WebSocket.OPEN
      )
        return false;
      control = request;
      transmit();
      return true;
    },
    close() {
      disposed = true;
      reset();
      ws.onopen = ws.onmessage = ws.onclose = null;
      if (ws.readyState < WebSocket.CLOSING) ws.close();
    },
  };
}
