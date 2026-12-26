import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import {
  browserOriginAllowed,
  sidebarBrowserEnabled,
} from '@allrice/contracts';
import {
  createControlledBrowserRenderer,
  type BrowserDriver,
  type BrowserDriverOptions as RendererOptions,
  type LiveBrowserDriver,
} from '@allrice/browser-control';
import {
  createManagedBrowserPinnedAddressResolver,
  managedBrowserChromiumSandboxEnabled,
  resolveManagedBrowserExecutable,
  resolveManagedBrowserHostnamePublic,
  startManagedBrowserPinnedProxy,
} from '../managed-browser.js';
import {
  browserProcessPresent,
  sidebarBrowserProcessGroup,
} from './sidebar-recovery.js';
export type {
  BrowserDriver,
  BrowserRequestEffect,
} from '@allrice/browser-control';
export type BrowserDriverOptions = Omit<RendererOptions, 'authorizeUrl'> & {
  onStarting?: () => void;
  onClosed?: () => void;
  onIdle?: () => void;
  idleTimeoutMs?: number;
  /** The native stream requires the Chromium revision bundled with Playwright. */
  live?: true;
  loginCookies?: Awaited<ReturnType<BrowserContext['cookies']>>;
  onChromiumProcess?: (group: number) => Promise<void>;
};
export type BrowserDriverFactory = (
  options: BrowserDriverOptions,
) => Promise<BrowserDriver | LiveBrowserDriver>;

const nodeSlots = new Set<{ uncertainGroup?: number }>();
const connectedBrowsers = new Map<Browser, boolean>();

export function hasConnectedBrowserDriver(live: boolean) {
  return [...connectedBrowsers].some(
    ([browser, streamed]) => live === streamed && browser.isConnected(),
  );
}

function nodeBrowserLimit() {
  const configured = Number(process.env.ALLRICE_BROWSER_NODE_LIMIT ?? 4);
  if (!Number.isSafeInteger(configured) || configured < 1 || configured > 64)
    throw Error('BROWSER_NODE_LIMIT_INVALID');
  return configured;
}

/** This only configures a new cloud context; it cannot attach to a user's Chrome. */
export async function startBrowserControlDriver(
  options: BrowserDriverOptions,
): Promise<LiveBrowserDriver> {
  const executablePath = options.live
    ? chromium.executablePath()
    : await resolveManagedBrowserExecutable();
  if (!executablePath) throw Error('BROWSER_EXECUTABLE_MISSING');
  await access(executablePath, constants.X_OK).catch(() => {
    throw Error('BROWSER_EXECUTABLE_MISSING');
  });
  const origins = new Set(
    options.profile.origins.map((o) => new URL(o).hostname),
  );
  const resolvePublicAddresses = createManagedBrowserPinnedAddressResolver(
    async (hostname) => {
      if (options.profile.network !== 'public_https' && !origins.has(hostname))
        throw Error('BROWSER_ORIGIN_DENIED');
      return resolveManagedBrowserHostnamePublic(hostname);
    },
  );
  const chromiumSandbox = managedBrowserChromiumSandboxEnabled();
  await options.assertCurrent();
  const enforceNodeBudget = options.live || sidebarBrowserEnabled();
  if (enforceNodeBudget) {
    for (const slot of nodeSlots)
      if (slot.uncertainGroup && !browserProcessPresent(-slot.uncertainGroup))
        nodeSlots.delete(slot);
    if (nodeSlots.size >= nodeBrowserLimit())
      throw Error('BROWSER_NODE_CAPACITY');
  }
  const slot: { uncertainGroup?: number } = {};
  nodeSlots.add(slot);
  let group: number | undefined;
  function retainUntilChromiumExits() {
    if (!group) return;
    if (browserProcessPresent(-group)) slot.uncertainGroup = group;
    else nodeSlots.delete(slot);
  }
  let proxy:
    Awaited<ReturnType<typeof startManagedBrowserPinnedProxy>> | undefined;
  let starting = false;
  let browser: Browser | undefined, context: BrowserContext | undefined;
  try {
    proxy = await startManagedBrowserPinnedProxy({
      resolvePublicAddresses,
      maximumBytes: 40000000,
    });
    await options.assertCurrent();
    options.onStarting?.();
    starting = true;
    browser = await chromium.launch({
      executablePath: options.live ? undefined : executablePath,
      channel: options.live ? 'chromium' : undefined,
      headless: true,
      chromiumSandbox,
      proxy: {
        server: proxy.server,
        username: proxy.username,
        password: proxy.password,
      },
      args: [
        '--lang=zh-CN',
        '--disable-quic',
        '--disable-features=DnsOverHttps',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--proxy-bypass-list=<-loopback>',
        ...(options.live
          ? ['--disable-breakpad', '--disable-crash-reporter']
          : []),
      ],
    });
    if (enforceNodeBudget || options.onChromiumProcess) {
      const admin = await browser.newBrowserCDPSession();
      try {
        const { processInfo } = await admin.send('SystemInfo.getProcessInfo');
        const main = processInfo.find(({ type }) => type === 'browser');
        if (!main) throw Error('BROWSER_PROCESS_PROOF_UNAVAILABLE');
        group = await sidebarBrowserProcessGroup(main.id);
        await options.onChromiumProcess?.(group);
      } finally {
        await admin.detach();
      }
    }
    context = await browser.newContext({
      locale: 'zh-CN',
      acceptDownloads: options.profile.allowDownloads,
      serviceWorkers: 'block',
      viewport: { width: 1280, height: 720 },
    });
    if (options.live && options.loginCookies?.length)
      await context.addCookies(options.loginCookies);
    const renderer = await attachControlledContext(
      context,
      browser,
      options,
      proxy.close,
    );
    const connected = browser;
    connectedBrowsers.set(connected, Boolean(options.live));
    let timer: NodeJS.Timeout | undefined;
    let active = 0;
    let closing: Promise<void> | undefined;
    const idleTimeout = options.idleTimeoutMs ?? 120_000;
    const close = () => {
      clearTimeout(timer);
      connectedBrowsers.delete(connected);
      return (closing ??= renderer.close().then(
        () => {
          nodeSlots.delete(slot);
          options.onClosed?.();
        },
        (error: unknown) => {
          // Another teardown step can fail after Chromium physically exited.
          // Release only the node slot here; the lease proof owns PG recovery.
          retainUntilChromiumExits();
          throw error;
        },
      ));
    };
    const scheduleIdle = () => {
      if (!options.onIdle || closing || active) return;
      timer = setTimeout(() => {
        void close().catch(() => undefined);
        options.onIdle?.();
      }, idleTimeout);
      timer.unref();
    };
    const run = async <T>(operation: () => Promise<T>) => {
      if (closing) throw Error('BROWSER_CONTROLLER_UNAVAILABLE');
      clearTimeout(timer);
      active++;
      try {
        return await operation();
      } finally {
        if (--active === 0) scheduleIdle();
      }
    };
    scheduleIdle();
    return {
      ...renderer,
      observe: (fence) => run(() => renderer.observe(fence)),
      observeText: (fence) => run(() => renderer.observeText(fence)),
      perform: (...args) => run(() => renderer.perform(...args)),
      input: (event) => run(() => renderer.input(event)),
      resizeViewport: (size) => run(() => renderer.resizeViewport(size)),
      close,
    };
  } catch (error) {
    const closed = await Promise.allSettled([
      (async () => {
        try {
          await context?.close();
        } finally {
          await browser?.close();
        }
      })(),
      proxy?.close(),
    ]);
    // A failed launch can have crossed the process start boundary without
    // returning a Browser. Keep the operation charged until it can be proven.
    const beforeSpawn =
      !browser &&
      error instanceof Error &&
      /^browserType\.launch:\s*(?:Executable doesn't exist at|Host system is missing dependencies to run browsers)/.test(
        error.message,
      );
    if (
      (!starting || browser || beforeSpawn) &&
      closed.every(({ status }) => status === 'fulfilled')
    ) {
      nodeSlots.delete(slot);
      if (starting) options.onClosed?.();
    } else if (!starting || beforeSpawn) nodeSlots.delete(slot);
    else retainUntilChromiumExits();
    throw Error('BROWSER_START_FAILED');
  }
}

/** This cloud adapter's trusted origin policy cannot be overridden by callers. */
export function attachControlledContext(
  context: BrowserContext,
  browser: Browser,
  options: BrowserDriverOptions,
  closeProxy: () => Promise<void>,
) {
  return createControlledBrowserRenderer(
    context,
    browser,
    {
      ...options,
      authorizeUrl: (url) => browserOriginAllowed(url, options.profile),
    },
    closeProxy,
  );
}
