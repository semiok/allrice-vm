import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAC_CHROME =
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEFAULT_LINUX_CHROME = '/opt/google/chrome/chrome';

export function resolvePlaywrightCorePath(options = {}) {
  if (options.playwrightCorePath && fs.existsSync(options.playwrightCorePath)) {
    return options.playwrightCorePath;
  }
  const repoRoot = path.resolve(
    options.repoRoot ??
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
  );

  // 1. Try workspace packages (apps/worker / packages/dsh-web-composition / root).
  for (const pkgJson of [
    path.join(repoRoot, 'apps/worker/package.json'),
    path.join(repoRoot, 'packages/dsh-web-composition/package.json'),
    path.join(repoRoot, 'package.json'),
  ]) {
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      return req.resolve('playwright-core');
    } catch {
      // Continue trying fallback locations.
    }
  }

  // 2. Fallback to shared Dev releases on M1 (same pattern as scripts/m1/smoke-test.mjs).
  const releasesDir = path.join(os.homedir(), 'allrice40-dev-releases');
  if (fs.existsSync(releasesDir)) {
    const entries = fs.readdirSync(releasesDir).sort().reverse();
    for (const rel of entries) {
      const pnpmDir = path.join(releasesDir, rel, 'node_modules', '.pnpm');
      if (!fs.existsSync(pnpmDir)) continue;
      const match = fs
        .readdirSync(pnpmDir)
        .find((d) => d.startsWith('playwright-core@'));
      if (match) {
        const candidate = path.join(
          pnpmDir,
          match,
          'node_modules',
          'playwright-core',
        );
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  return null;
}

export function resolveBrowserExecutable(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.ALLRICE_BROWSER_EXECUTABLE,
    process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE,
    DEFAULT_MAC_CHROME,
    DEFAULT_LINUX_CHROME,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function sanitizeUrlForLog(rawUrl, redact = (v) => v) {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/(?:token|secret|password|cookie|key|auth)/i.test(key)) {
        u.searchParams.set(key, 'REDACTED');
      }
    }
    return redact(u.toString()).slice(0, 300);
  } catch {
    return redact(String(rawUrl ?? '')).slice(0, 200);
  }
}

export function sanitizeFilenamePart(value) {
  return String(value ?? 'unknown')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/**
 * Launches a Playwright Chromium instance (or uses an injected browserFactory for tests)
 * and provides isolated BrowserContext/Page helpers with automatic console/pageerror/5xx
 * capture and failure screenshot recording.
 */
export function createBrowserController(options = {}) {
  const headless = options.headless !== false;
  const wave2Collector = options.wave2Collector ?? null;
  const redact = options.redact ?? ((v) => v);
  let browser = null;
  const openContexts = new Set();

  async function ensureBrowser() {
    if (browser) return browser;
    if (typeof options.browserFactory === 'function') {
      browser = await options.browserFactory({ headless });
      return browser;
    }
    const pwPath = resolvePlaywrightCorePath(options);
    if (!pwPath) {
      throw new Error(
        'playwright-core could not be resolved in workspace or ~/allrice40-dev-releases',
      );
    }
    const { chromium } = createRequire(import.meta.url)(pwPath);
    const executablePath = resolveBrowserExecutable(options.browserExecutable);
    browser = await chromium.launch({
      headless,
      ...(executablePath ? { executablePath } : {}),
    });
    return browser;
  }

  async function newIsolatedPage(pageOptions = {}) {
    const activeBrowser = await ensureBrowser();
    const viewport = pageOptions.viewport ?? { width: 1440, height: 900 };
    const colorScheme = pageOptions.colorScheme ?? 'light';
    const reducedMotion = pageOptions.reducedMotion ?? 'no-preference';
    const context = await activeBrowser.newContext({
      viewport,
      colorScheme,
      reducedMotion,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      ...(pageOptions.extraHTTPHeaders
        ? { extraHTTPHeaders: pageOptions.extraHTTPHeaders }
        : {}),
    });
    openContexts.add(context);

    if (pageOptions.cookie && pageOptions.baseUrl) {
      const origin = new URL(pageOptions.baseUrl);
      const cookies = String(pageOptions.cookie)
        .split(';')
        .map((pair) => pair.trim())
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf('=');
          if (eq <= 0) return null;
          return {
            name: pair.slice(0, eq).trim(),
            value: pair.slice(eq + 1).trim(),
            url: origin.origin,
          };
        })
        .filter(Boolean);
      if (cookies.length > 0 && typeof context.addCookies === 'function') {
        await context.addCookies(cookies);
      }
    }

    const page = await context.newPage();
    const telemetry = {
      consoleErrors: [],
      pageErrors: [],
      httpErrors: [],
      serverTimings: [],
    };

    if (typeof page.on === 'function') {
      page.on('console', (msg) => {
        const type = typeof msg.type === 'function' ? msg.type() : msg.type;
        const text = typeof msg.text === 'function' ? msg.text() : String(msg);
        const safeText = redact(text);
        if (wave2Collector && safeText.includes('[d-entry.client-timing]')) {
          wave2Collector.recordConsoleLine(safeText);
        }
        if (type === 'error') {
          telemetry.consoleErrors.push(safeText.slice(0, 400));
        }
      });

      page.on('pageerror', (err) => {
        const text = err instanceof Error ? err.message : String(err);
        telemetry.pageErrors.push(redact(text).slice(0, 400));
      });

      page.on('response', (res) => {
        const status =
          typeof res.status === 'function' ? res.status() : Number(res.status);
        const url =
          typeof res.url === 'function' ? res.url() : String(res.url ?? '');
        const headers =
          typeof res.headers === 'function'
            ? res.headers()
            : (res.headers ?? {});
        const serverTiming =
          headers['server-timing'] ?? headers['Server-Timing'] ?? '';
        if (serverTiming && wave2Collector) {
          telemetry.serverTimings.push(
            wave2Collector.recordServerTiming(
              sanitizeUrlForLog(url, redact),
              redact(serverTiming),
            ),
          );
        }
        if (status >= 500) {
          const req = typeof res.request === 'function' ? res.request() : null;
          const method =
            req && typeof req.method === 'function' ? req.method() : 'GET';
          telemetry.httpErrors.push({
            method,
            url: sanitizeUrlForLog(url, redact),
            status,
            requestId: headers['x-request-id']
              ? redact(String(headers['x-request-id']))
              : null,
          });
        }
      });
    }

    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      openContexts.delete(context);
      await context.close().catch(() => {});
    }

    return {
      page,
      context,
      telemetry,
      isClosed: () => closed,
      close,
    };
  }

  async function captureFailureScreenshot(page, outDir, submoduleId, caseId) {
    if (!page || !outDir || typeof page.screenshot !== 'function') return null;
    const shotsDir = path.join(outDir, 'screenshots');
    fs.mkdirSync(shotsDir, { recursive: true });
    const filename = `${sanitizeFilenamePart(submoduleId)}__${sanitizeFilenamePart(caseId)}__fail.png`;
    const absPath = path.join(shotsDir, filename);
    try {
      await page.screenshot({ path: absPath, fullPage: true });
      return {
        relativePath: `screenshots/${filename}`,
        absolutePath: absPath,
      };
    } catch {
      return null;
    }
  }

  async function closeAll() {
    for (const ctx of [...openContexts]) {
      openContexts.delete(ctx);
      await ctx.close().catch(() => {});
    }
    if (browser) {
      const toClose = browser;
      browser = null;
      await toClose.close().catch(() => {});
    }
  }

  return {
    newIsolatedPage,
    captureFailureScreenshot,
    closeAll,
  };
}
