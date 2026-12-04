import type { Context } from '@deepseek-ai/cordis';
import type { DshWindow } from '@deepseek-ai/dsh-client-modules/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';

const themeModule = '@deepseek-ai/dsh-client-ui-theme';

/** Use the public ClientBundleRegistration to order native theme activation
 * after the native settings mirror's first answer. The sealed factory and
 * every other plugin keep their own implementations and lifecycle. */
export function appendAccountBundle(
  script: HTMLScriptElement,
  signal: AbortSignal,
) {
  const loader = (window as DshWindow).__ModuleLoader__;
  if (!loader) {
    document.head.append(script);
    return;
  }
  const load = loader.load;
  loader.load = function (registration) {
    if (registration.id !== themeModule || registration.chunk !== undefined)
      return load.call(this, registration);
    return load.call(this, {
      ...registration,
      factory(require) {
        const original = registration.factory(require);
        const { apply } = original;
        if (typeof apply !== 'function')
          throw Error('Native theme plugin unavailable');
        return {
          ...original,
          async apply(ctx: Context) {
            const settings = ctx.configForms.describe();
            await settings.ensure();
            signal.throwIfAborted();
            if (settings.getSnapshot().status !== 'ready')
              throw Error('Native appearance unavailable');
            return apply(ctx);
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
