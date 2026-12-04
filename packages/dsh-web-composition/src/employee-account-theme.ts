import type { Context } from '@deepseek-ai/cordis';
import type { DshWindow } from '@deepseek-ai/dsh-client-modules/client';
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { ThemeSettings } from '@deepseek-ai/dsh-client-ui-theme';
import { AppearanceSchema } from '@allrice/contracts';
import { accountWorkbenchAppearance } from '../../../apps/web/lib/theme/account-workbench-appearance';

const themeModule = '@deepseek-ai/dsh-client-ui-theme';
const themeNamespace = 'ui-theme';

function accountThemeContext(
  ctx: Context,
  signal: AbortSignal,
  viewerId: string,
) {
  const forms = ctx.configForms;
  const appearance = forms.get<ThemeSettings>(themeNamespace);
  const settings = forms.describe();
  const preference =
    AppearanceSchema.safeParse(document.documentElement.dataset.dsThemeSource)
      .data ?? 'light';
  // rc.2 defaults for typography until the original form has its first answer.
  // Only the theme plugin receives a paint hint; the form owns all real writes.
  const initial: ThemeSettings = {
    preference,
    fontSize: 14,
    codeFontSize: 11,
    terminalFontSize: 13,
    textFontFamily: '',
    codeFontFamily: '',
    terminalFontFamily: '',
  };
  const paint: ConfigForm<ThemeSettings> = {
    getSnapshot() {
      const snapshot = appearance.getSnapshot();
      return snapshot.value || settings.getSnapshot().status === 'ready'
        ? snapshot
        : { ...snapshot, value: initial };
    },
    subscribe: (listener) => appearance.subscribe(listener),
    set: (field, value) => appearance.set(field, value),
    unset: (field) => appearance.unset(field),
    mutate: (ops, revision) => appearance.mutate(ops, revision),
  };
  ctx.effect(() => {
    let retries = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const remember = () => {
      if (signal.aborted) return;
      const value = appearance.getSnapshot().value?.preference;
      if (value) accountWorkbenchAppearance(viewerId, value);
    };
    const observe = () => {
      const { status, error } = settings.getSnapshot();
      if (
        signal.aborted ||
        status !== 'idle' ||
        !error ||
        retry ||
        retries >= 3
      )
        return;
      retry = setTimeout(
        () => {
          retry = undefined;
          if (!signal.aborted) void settings.ensure().catch(() => {});
        },
        250 * 2 ** retries++,
      );
    };
    const stop = () => {
      clearTimeout(retry);
      stopAppearance();
      stopObserved();
    };
    const stopAppearance = appearance.subscribe(remember);
    const stopObserved = settings.subscribe(observe);
    signal.addEventListener('abort', stop, { once: true });
    remember();
    observe();
    return () => {
      signal.removeEventListener('abort', stop);
      stop();
    };
  }, 'account workbench appearance');
  return ctx.extend({
    configForms: {
      get: (key: string) => (key === themeNamespace ? paint : forms.get(key)),
    },
  });
}

/** The sealed theme starts with the document's palette through its public
 * config form. Keep the native update and write paths on the original form. */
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
          apply(ctx: Context) {
            signal.throwIfAborted();
            return apply(accountThemeContext(ctx, signal, viewerId));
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
