export const accountEntryWaitingPalette = {
  light: {
    background: '#fff',
    label: '#0f1115',
    caption: '#61666b',
    ring: '#81858c',
  },
  dark: {
    background: '#151517',
    label: '#f9fafb',
    caption: '#cfd3d6',
    ring: '#adb2b8',
  },
} as const;

// Both the Next wait screen and the account document paint before native settings load.
export const accountEntryWaitingCss = `
div[data-allrice-account-wait-surface] {
  color-scheme: light;
  --dsw-alias-label-primary: light-dark(${accountEntryWaitingPalette.light.label}, ${accountEntryWaitingPalette.dark.label});
  --dsw-alias-label-secondary: light-dark(${accountEntryWaitingPalette.light.caption}, ${accountEntryWaitingPalette.dark.caption});
  --dsw-alias-label-tertiary: light-dark(${accountEntryWaitingPalette.light.ring}, ${accountEntryWaitingPalette.dark.ring});
  background-color: light-dark(${accountEntryWaitingPalette.light.background}, ${accountEntryWaitingPalette.dark.background});
  color: var(--dsw-alias-label-primary);
}
body[data-ds-dark-theme] div[data-allrice-account-wait-surface] {
  color-scheme: dark;
}
:root:is([data-appearance="system"], [data-ds-theme-source="system"]) div[data-allrice-account-wait-surface] {
  color-scheme: light dark;
}
[role="status"][data-allrice-account-wait] {
  --allrice-account-wait-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif);
  max-width: 360px;
  text-align: center;
}
[role="status"][data-allrice-account-wait] > h1 {
  margin: 0 0 var(--ar-space-2, 8px);
  font: 600 20px/28px var(--allrice-account-wait-font);
}
[role="status"][data-allrice-account-wait] > p {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font: 400 14px/22px var(--allrice-account-wait-font);
}
[data-allrice-account-wait] > [data-allrice-account-wait-indicator] {
  display: grid;
  place-items: center;
  height: 36px;
  margin-block-end: var(--ar-space-4, 16px);
  color: var(--dsw-alias-label-tertiary);
}
`;
