import type { Context } from '@deepseek-ai/cordis';
import type { DshWindow } from '@deepseek-ai/dsh-client-modules/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { ComponentType } from 'react';
import { accountThemeContext } from './employee-account-theme';
import { registerEmployeeSlotView } from './employee-slot-lifetime';

const themeModule = '@deepseek-ai/dsh-client-ui-theme';
const settingsModule = '@deepseek-ai/dsh-client-ui-settings-general';

/** Bind the native SettingsRoot occurrence to its own registration. Native
 * whenAccess still owns authorization, registration options and shell state. */
function settingsContext(
  ctx: Context,
  signal: AbortSignal,
  react: typeof import('react'),
  flushSync: typeof import('react-dom').flushSync,
) {
  const slots = ctx.slots;
  // Forward the native component and its typed options opaquely across the
  // loader boundary. The originating register call defines both shares.
  type Register = (
    options: { name: string },
    View: ComponentType<object>,
  ) => () => void;
  const register = slots.register.bind(slots) as Register;
  const scopedRegister: Register = (options, View) =>
    options.name === 'sidebar.settings'
      ? registerEmployeeSlotView(
          ctx,
          (LiveView) => register(options, LiveView),
          View,
          react,
          flushSync,
          signal,
        )
      : register(options, View);
  return ctx.extend({
    slots: new Proxy(slots, {
      get(target, key) {
        if (key === 'register') return scopedRegister;
        const member = Reflect.get(target, key);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    }),
  });
}

/** Adapt the plugin Context at the public module registration boundary. */
export function appendAccountBundle(
  script: HTMLScriptElement,
  signal: AbortSignal,
  viewerId: string,
) {
  const loader = (window as DshWindow).__ModuleLoader__;
  if (!loader) {
    document.head.append(script);
    return;
  }
  const load = loader.load;
  loader.load = function (registration) {
    const { id } = registration;
    if (
      registration.chunk !== undefined ||
      (id !== themeModule && id !== settingsModule)
    )
      return load.call(this, registration);
    return load.call(this, {
      ...registration,
      factory(require) {
        const original = registration.factory(require);
        const { apply } = original;
        if (typeof apply !== 'function')
          throw Error(`Native account plugin unavailable: ${id}`);
        return {
          ...original,
          apply(ctx: Context) {
            signal.throwIfAborted();
            return apply(
              id === themeModule
                ? accountThemeContext(ctx, signal, viewerId)
                : settingsContext(
                    ctx,
                    signal,
                    require('react') as typeof import('react'),
                    (require('react-dom') as typeof import('react-dom'))
                      .flushSync,
                  ),
            );
          },
        };
      },
    });
  };
  try {
    document.head.append(script);
  } finally {
    loader.load = load;
  }
}
