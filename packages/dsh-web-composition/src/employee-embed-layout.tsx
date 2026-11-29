import { useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';

/** The embedding document sets this attribute on <html> before DSH boots. */
export function applyEmbedLayout(ctx: Context): boolean {
  if (!document.documentElement?.hasAttribute('data-allrice-embed-no-sidebar'))
    return false;

  ctx.slots.inject('shell.overlay', () => {
    const lifetime = new AbortController();
    const live = () => !lifetime.signal.aborted;
    const subscribe = (changed: () => void) => {
      lifetime.signal.addEventListener('abort', changed, { once: true });
      return () => lifetime.signal.removeEventListener('abort', changed);
    };
    function SettingsSeat({
      renderSlot,
    }: PropsRenderSlots<'sidebar.settings'>) {
      const visible = useSyncExternalStore(subscribe, live);
      return visible ? (
        <div style={{ position: 'absolute', insetInlineStart: 8, bottom: 8 }}>
          {renderSlot('sidebar.settings', { wide: false })}
        </div>
      ) : null;
    }
    const remove = ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'allrice-embedded-settings',
        children: { 'sidebar.settings': { kind: 'single', scope: 'root' } },
      },
      SettingsSeat,
    );
    return () => {
      // Unmount the original SettingsRoot before releasing its child slots.
      flushSync(() => lifetime.abort());
      remove();
    };
  });
  return true;
}
