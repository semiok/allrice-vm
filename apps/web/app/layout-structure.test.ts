import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const layoutSource = readFileSync(
  new URL('./layout.tsx', import.meta.url),
  'utf8',
);
const sharedStyles = readFileSync(
  new URL('../../../packages/ui/src/styles.css', import.meta.url),
  'utf8',
);
const chatFlowStyles = readFileSync(
  new URL('./chatflow/dsh-saas.module.css', import.meta.url),
  'utf8',
);

describe('root layout structure', () => {
  it('mounts the active page directly without the retired AppShell', () => {
    expect(layoutSource).toMatch(
      /<body suppressHydrationWarning>\s*<script dangerouslySetInnerHTML=\{\{ __html: themeScript \}\} \/>\s*<DshIconSprite \/>\s*<ThemeController \/>\s*<FocusController \/>\s*\{children\}\s*<\/body>/,
    );
    expect(layoutSource).not.toMatch(/AppShell|app-shell/);
  });

  it.each(['chatflow', 'workspace', 'automation'])(
    'paints the saved appearance before any %s content',
    (segment) => {
      const source = readFileSync(
        new URL(`./${segment}/layout.tsx`, import.meta.url),
        'utf8',
      );
      expect(source).toMatch(
        /return \(\s*<>\s*<AppearanceScript \/>\s*\{children\}\s*<\/>\s*\);/,
      );
      expect(source).not.toMatch(/Suspense|loading/);
    },
  );

  it('keeps the global stylesheet cascade explicit and stable', () => {
    const expectedImports = [
      "import './dsh-upstream/design-platform.css';",
      "import './dsh-upstream/base.css';",
      "import './dsh-upstream/scrollbar.css';",
      "import '@allrice/ui/tokens.css';",
      "import './styles/base.css';",
      "import './styles/auth.css';",
      "import './styles/focus.css';",
    ];

    const positions = expectedImports.map((statement) =>
      layoutSource.indexOf(statement),
    );

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual(
      [...positions].sort((left, right) => left - right),
    );
    expect(layoutSource).not.toContain('@allrice/ui/styles.css');
  });

  it('declares resizes-content interactiveWidget viewport for mobile keyboard stability', () => {
    expect(layoutSource).toMatch(
      /export const viewport:\s*Viewport\s*=\s*\{[^}]*interactiveWidget:\s*'resizes-content'/s,
    );
  });

  it('loads the login showcase and its artwork from the login route', () => {
    const login = readFileSync(
      new URL('./login/page.tsx', import.meta.url),
      'utf8',
    );
    expect(login).toContain("import './login-v1.css';");
    expect(layoutSource).not.toContain('login-v1.css');
    const sharedAuth = readFileSync(
      new URL('./styles/auth.css', import.meta.url),
      'utf8',
    );
    expect(sharedAuth).not.toMatch(/url\s*\(/);
  });

  it('does not retain selectors for deleted shell surfaces', () => {
    expect(sharedStyles).not.toMatch(
      /\.app-shell|\.app-sidebar|\.employee-panel-only|\.automation-shell|\.automation-main|\.automation-context/,
    );
  });

  it('pins the ChatFlow shell to the dynamic viewport', () => {
    expect(chatFlowStyles).toMatch(
      /main\.shell\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*height:\s*100dvh;[^}]*max-height:\s*100dvh;[^}]*overflow:\s*hidden;/s,
    );
  });
});
