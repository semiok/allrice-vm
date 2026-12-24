import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import './dsh-upstream/design-platform.css';
import './dsh-upstream/base.css';
import './dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import './styles/base.css';
import './styles/auth.css';
import './styles/focus.css';

import { ThemeController } from '../components/theme/theme-controller';
import { DshIconSprite } from '../components/theme/dsh-icon-sprite';
import { FocusController } from '../components/theme/focus-controller';
import { readFrameworkRolloutPolicy } from '../lib/framework/rollout';
import { themeScript } from '../lib/theme/theme-script';
import { loginLandingScript } from '../lib/portal/login-landing';

const thirdPartyErrorGuard = `
(() => {
  const isExternalBrowserError = (value) => {
    if (!value) return false;
    const text = typeof value === 'string'
      ? value
      : [value.message, value.stack, value.filename].filter(Boolean).join(' ');
    return text.includes('chrome-extension://')
      || text.includes('func sseError not found')
      || text.includes('Access to storage is not allowed from this context');
  };

  const stopExternalError = (event) => {
    if (!isExternalBrowserError(event.error || event.message || event.reason)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  window.addEventListener('error', stopExternalError, true);
  window.addEventListener('unhandledrejection', stopExternalError, true);
})();
`;

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  interactiveWidget: 'resizes-content',
};

export const metadata: Metadata = {
  title: 'AllRice',
  description: 'AI workspace for enterprise employees',
  icons: {
    icon: [
      { url: '/favicon.ico?v=rice-star-1', sizes: '16x16 32x32 48x48' },
      {
        url: '/brand/allrice-icon-v1.svg',
        type: 'image/svg+xml',
        sizes: 'any',
      },
    ],
    apple: { url: '/brand/apple-touch-icon-v1.png', sizes: '180x180' },
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  const policy = readFrameworkRolloutPolicy();
  const framework =
    policy.emergencyOff || !policy.defaultEnabled ? 'legacy' : 'v2';
  return (
    // The theme script sets data-theme / data-ds-dark-theme before hydration.
    <html
      data-allrice-framework={framework}
      lang="zh-CN"
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: loginLandingScript }} />
        <script dangerouslySetInnerHTML={{ __html: thirdPartyErrorGuard }} />
      </head>
      <body suppressHydrationWarning>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <DshIconSprite />
        <ThemeController />
        <FocusController />
        {children}
      </body>
    </html>
  );
}
