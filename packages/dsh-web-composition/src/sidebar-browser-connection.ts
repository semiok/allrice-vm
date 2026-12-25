import {
  accountDisabledCode,
  accountDisabledEvent,
  accountDisabledSocketCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  UuidSchema,
  sidebarBrowserSocketPath,
  sidebarBrowserView,
  sidebarBrowserViewerReplaced,
  type SidebarBrowserControl,
  type SidebarBrowserInput,
  type SidebarBrowserView,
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

/** The renderer holds one in-flight decode and one recent replacement. Input
 * belongs to this socket only and is cleared on every fence change or close. */
export function connectSidebarBrowser(
  selection: SidebarSelection,
  view: Pick<SidebarBrowserView, 'id' | 'fence'>,
  canvas: HTMLCanvasElement,
  events: {
    ready(view: SidebarBrowserView): void;
    painted(): void;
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
  let latest: Blob | undefined;
  let decoding = false;
  const input: SidebarBrowserInput[] = [];
  let control: SidebarBrowserControl | undefined;
  let controlInFlight = false;
  function transmit() {
    if (
      disposed ||
      !ready ||
      awaiting ||
      controlInFlight ||
      ws.readyState !== WebSocket.OPEN
    )
      return;
    const next = input.shift();
    if (next) {
      awaiting = ++seq;
      ws.send(JSON.stringify({ kind: 'input', seq, input: next }));
    } else if (control) {
      controlInFlight = true;
      ws.send(JSON.stringify({ kind: 'control', control }));
      control = undefined;
    }
  }
  function reset() {
    ready = false;
    awaiting = 0;
    controlInFlight = false;
    input.length = 0;
    control = undefined;
    latest = undefined;
    canvas.width = 0;
    canvas.height = 0;
  }
  async function paint() {
    const frame = latest;
    if (!frame || decoding || disposed) return;
    latest = undefined;
    decoding = true;
    try {
      const image = await createImageBitmap(frame);
      try {
        if (disposed || !ready) return;
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        canvas.getContext('2d', { alpha: false })?.drawImage(image, 0, 0);
        events.painted();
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
      if (data.byteLength < 6 || new DataView(data).getUint32(0) !== view.fence)
        return;
      latest = new Blob([data.slice(4)], { type: 'image/jpeg' });
      if (ready) void paint();
      return;
    }
    try {
      const message = JSON.parse(data);
      if (message.kind === 'state') {
        const state = sidebarBrowserView.parse(message.view);
        if (state.id !== view.id || state.fence !== view.fence) return;
        if (!ready) {
          ready = true;
          events.ready(state);
          void paint();
        } else events.ready(state);
      } else if (message.kind === 'ack' && awaiting === message.seq) {
        awaiting = 0;
        if (message.failed) {
          control = undefined;
          events.notice('此次输入未确认，请核对页面。');
        }
        transmit();
      } else if (message.kind === 'point' && ready) {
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
      }
    } catch {
      ws.close();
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
    input(event: SidebarBrowserInput) {
      if (
        !ready ||
        disposed ||
        control ||
        controlInFlight ||
        ws.readyState !== WebSocket.OPEN
      )
        return;
      const recent = input.at(-1);
      if (
        (event.type === 'move' || event.type === 'composition') &&
        recent?.type === event.type
      )
        input[input.length - 1] = event;
      else if (input.length < 48) input.push(event);
      else {
        // Require the user to verify the page after losing queued input.
        // Closing also prevents handing the page back with an unnoticed gap.
        ws.close();
        events.notice('连接较慢，请核对页面后继续输入。');
        return;
      }
      transmit();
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
