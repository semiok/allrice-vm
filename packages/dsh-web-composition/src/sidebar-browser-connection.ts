import {
  sidebarBrowserSocketPath,
  sidebarBrowserView,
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
  pending: boolean;
  denied: boolean;
};
const initial: Status = { view: null, pending: true, denied: false };

/** One read loop for the native conversation and its right pane. */
export function sidebarBrowserStatus(
  selection: SidebarSelection,
  authority: AbortSignal,
) {
  let status = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let read: AbortController | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: Status) => {
    if (JSON.stringify(status) === JSON.stringify(next)) return;
    status = next;
    for (const listener of listeners) listener();
  };
  function refresh() {
    clearTimeout(timer);
    if (read || authority.aborted || !listeners.size) return;
    const owner = new AbortController();
    const signal = AbortSignal.any([authority, owner.signal]);
    read = owner;
    void fetch(sidebarBrowserUrl(selection), { signal, cache: 'no-store' })
      .then(async (response) => {
        if (signal.aborted) return;
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status))
            publish({ view: null, pending: false, denied: true });
          else throw Error();
          return;
        }
        const { view } = (await response.json()) as { view: unknown };
        if (!signal.aborted)
          publish({
            view: view ? sidebarBrowserView.parse(view) : null,
            pending: false,
            denied: false,
          });
      })
      .catch(() => {
        if (!signal.aborted)
          publish({ view: null, pending: false, denied: false });
      })
      .finally(() => {
        if (read === owner) read = undefined;
        if (!signal.aborted && listeners.size && !status.denied)
          timer = setTimeout(
            refresh,
            status.view && status.view.mode !== 'closed' ? 1100 : 3000,
          );
      });
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      refresh();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          clearTimeout(timer);
          read?.abort();
          read = undefined;
          status = initial;
        }
      };
    },
    snapshot: () => status,
    refresh,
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
    disconnected(): void;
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
  function transmit() {
    if (disposed || !ready || awaiting || ws.readyState !== WebSocket.OPEN)
      return;
    const next = input.shift();
    if (next) {
      awaiting = ++seq;
      ws.send(JSON.stringify({ kind: 'input', seq, input: next }));
    } else if (control) {
      ws.send(JSON.stringify({ kind: 'control', control }));
      control = undefined;
    }
  }
  function reset() {
    ready = false;
    awaiting = 0;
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
  ws.onclose = () => {
    if (disposed) return;
    reset();
    events.disconnected();
  };
  return {
    input(event: SidebarBrowserInput) {
      if (!ready || disposed) return;
      const recent = input.at(-1);
      if (
        (event.type === 'move' || event.type === 'composition') &&
        recent?.type === event.type
      )
        input[input.length - 1] = event;
      else if (input.length < 48) input.push(event);
      else {
        // Preserve causal input when the receiver cannot keep up. Reconnect
        // with an empty queue and ask the user to check the actual page.
        events.notice('连接较慢，请核对页面后继续输入。');
        ws.close();
      }
      transmit();
    },
    control(request: SidebarBrowserControl) {
      if (!ready || disposed || ws.readyState !== WebSocket.OPEN) return false;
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
