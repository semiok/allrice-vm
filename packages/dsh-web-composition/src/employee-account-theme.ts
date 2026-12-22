import type { Context } from '@deepseek-ai/cordis';
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { ThemeSettings } from '@deepseek-ai/dsh-client-ui-theme';
import { AppearanceSchema } from '@allrice/contracts';
import { accountWorkbenchAppearance } from '../../../apps/web/lib/theme/account-workbench-appearance';

const themeNamespace = 'ui-theme';

/** Give the sealed theme a paint hint until the Host form owns the palette. */
export function accountThemeContext(
  ctx: Context,
  signal: AbortSignal,
  viewerId: string,
) {
  signal.throwIfAborted();
  const forms = ctx.configForms;
  const appearance = forms.get<ThemeSettings>(themeNamespace);
  const settings = forms.describe();
  const preference =
    AppearanceSchema.safeParse(document.documentElement.dataset.dsThemeSource)
      .data ?? 'system';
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
    const remember = () => {
      if (signal.aborted) return;
      const value = appearance.getSnapshot().value?.preference;
      if (value) accountWorkbenchAppearance(viewerId, value);
    };
    remember();
    return appearance.subscribe(remember);
  }, 'account workbench appearance');
  return ctx.extend({
    configForms: {
      get: (key: string) => (key === themeNamespace ? paint : forms.get(key)),
    },
  });
}
