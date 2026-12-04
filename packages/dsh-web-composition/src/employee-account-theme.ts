import type { Context } from '@deepseek-ai/cordis';
import type { DshWindow } from '@deepseek-ai/dsh-client-modules/client';
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client';
import { AppearanceSchema } from '@allrice/contracts';
import { accountWorkbenchAppearance } from '../../../apps/web/lib/theme/account-workbench-appearance';

const themeModule = '@deepseek-ai/dsh-client-ui-theme';

function waitForNativeAppearance(
  settings: SettingsDescribeFace,
  signal: AbortSignal,
) {
  // Keep the startup palette during short outages. Let the normal failed
  // document recovery take over if the native mirror never answers.
  const startup = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  startup.throwIfAborted();
  if (settings.getSnapshot().status === 'ready') return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let delay = 250;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    function finish() {
      finished = true;
      clearTimeout(retry);
      unsubscribe();
      startup.removeEventListener('abort', abort);
    }
    function abort() {
      finish();
      reject(startup.reason);
    }
    function ready() {
      if (settings.getSnapshot().status !== 'ready' || finished) return;
      finish();
      resolve();
    }
    async function read() {
      try {
        await settings.ensure();
      } catch (error) {
        if (finished) return;
        finish();
        reject(error);
      }
      if (finished) return;
      ready();
      if (finished) return;
      retry = setTimeout(() => void read(), delay);
      delay = Math.min(delay * 2, 2_000);
    }
    const unsubscribe = settings.subscribe(ready);
    startup.addEventListener('abort', abort, { once: true });
    void read();
  });
}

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
            await waitForNativeAppearance(ctx.configForms.describe(), signal);
            signal.throwIfAborted();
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
