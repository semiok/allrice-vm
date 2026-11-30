import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';

export type PluginNativeSessionId = Parameters<
  Context['sessions']['retainInfo']
>[0];

/** The mounted Conversation disappears when a main panel opens. The native
 * workspace keeps its selected Session retained under mainView. */
export function trackEmployeePluginSelection(ctx: Context) {
  const screen = ctx.sidebarRight.mounted;
  let lastMounted: PluginNativeSessionId | undefined;
  return {
    selected() {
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
      mounted();
      return () => {
        offScreen();
        offRetain?.();
      };
    },
  };
}
