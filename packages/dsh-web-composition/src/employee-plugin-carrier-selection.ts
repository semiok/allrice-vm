import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';

export type PluginNativeSessionId = Parameters<
  Context['sessions']['retainInfo']
>[0];

export function nativeAppFrameMainColumn(overlay: Element | null | undefined) {
  // Stock AppFrame keeps the centre column before its right-bar grid item.
  const column = overlay?.parentElement?.querySelector(
    ':scope > [data-rightbar-col]',
  )?.previousElementSibling;
  return column && column instanceof HTMLElement ? column : undefined;
}

/** The mounted Conversation disappears when a main panel opens. The native
 * workspace keeps its selected Session retained under mainView. */
export function trackEmployeePluginSelection(
  ctx: Context,
  preferWorkspace = false,
) {
  const screen = ctx.sidebarRight.mounted;
  const main = preferWorkspace
    ? ctx.get('uiSession')?.adapter.current
    : undefined;
  let lastMounted: PluginNativeSessionId | undefined;
  return {
    selected() {
      const selected = main?.getSnapshot().key as
        PluginNativeSessionId | undefined;
      if (
        selected &&
        ctx.sessions.retainInfo(selected).getSnapshot().retainedBy.mainView
      )
        return selected;
      const id = screen.getSnapshot() ?? lastMounted;
      return id && ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView
        ? id
        : undefined;
    },
    subscribe(listener: () => void) {
      let offRetain: (() => void) | undefined;
      const mounted = () => {
        const id = screen.getSnapshot();
        if (id && id !== lastMounted) {
          offRetain?.();
          lastMounted = id;
          offRetain = ctx.sessions.retainInfo(id).subscribe(listener);
        }
        listener();
      };
      const offScreen = screen.subscribe(mounted);
      const offMain = main?.subscribe(listener);
      mounted();
      return () => {
        offScreen();
        offMain?.();
        offRetain?.();
      };
    },
  };
}
