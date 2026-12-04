import type { Context } from '@deepseek-ai/cordis';
import type { DshWindow } from '@deepseek-ai/dsh-client-modules/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import { AppearanceSchema } from '@allrice/contracts';
import { accountWorkbenchAppearance } from '../../../apps/web/lib/theme/account-workbench-appearance';

const themeModule = '@deepseek-ai/dsh-client-ui-theme';

/** Use the public ClientBundleRegistration to order native theme activation
 * after the native settings mirror's first answer. The sealed factory and
 * every other plugin keep their own implementations and lifecycle. */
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
            // The native mirror returns to idle when its first read fails.
            // Keep the verified startup palette while it retries once.
            if (settings.getSnapshot().status === 'idle') {
              await settings.ensure();
              signal.throwIfAborted();
            }
            if (settings.getSnapshot().status !== 'ready')
              throw Error('Native appearance unavailable');
            const appearance = ctx.configForms.get<{ preference?: unknown }>(
              'ui-theme',
            );
            const remember = () => {
              if (signal.aborted) return;
              const value = AppearanceSchema.safeParse(
                appearance.getSnapshot().value?.preference,
              );
              if (value.success)
                accountWorkbenchAppearance(viewerId, value.data);
            };
            ctx.effect(() => {
              remember();
              return appearance.subscribe(remember);
            }, 'account workbench appearance');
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
