import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Route } from 'playwright-core';

export async function waitForAccountFixture<T>(
  stage: string,
  observed: Promise<T>,
  timeoutMs = 7_000,
): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      observed,
      delay(timeoutMs, undefined, { signal: timer.signal, ref: false }).then(
        () => {
          throw Error(`Account browser fixture did not observe ${stage}`);
        },
      ),
    ]);
  } finally {
    timer.abort();
  }
}

export async function observeBrandInventory(entry: Locator, pathname: string) {
  const header = 'x-allrice-fixture-inventory-source';
  const restore = await entry.evaluateHandle(
    (button, { pathname, header }) => {
      const original = window.fetch;
      const lifetime = new AbortController();
      const openingSignals = new WeakSet<AbortSignal>();
      let openingClick = false;
      let dispatchingNotice = false;
      button.addEventListener(
        'click',
        () => {
          openingClick = true;
          // React's delegated click runs before the next timer task.
          setTimeout(() => (openingClick = false), 0);
        },
        { capture: true, signal: lifetime.signal },
      );
      const watchedFetch: typeof window.fetch = (input, init) => {
        const signal = init?.signal;
        if (
          !signal ||
          typeof input !== 'string' ||
          new URL(input, location.href).pathname !== pathname
        )
          return original(input, init);
        if (openingClick) {
          openingSignals.add(signal);
          openingClick = false;
        }
        // readCurrent uses the same signal when it repeats a superseded read.
        const source = dispatchingNotice
          ? 'notice'
          : openingSignals.has(signal)
            ? 'opening'
            : undefined;
        if (!source) return original(input, init);
        const headers = new Headers(init?.headers);
        headers.set(header, source);
        return original(input, { ...init, headers });
      };
      window.fetch = watchedFetch;
      return {
        notify(event: string) {
          dispatchingNotice = true;
          try {
            window.dispatchEvent(new Event(event));
          } finally {
            dispatchingNotice = false;
          }
        },
        close() {
          if (window.fetch === watchedFetch) window.fetch = original;
          lifetime.abort();
        },
      };
    },
    { pathname, header },
  );
  const page = entry.page();
  const matches = (url: URL) => url.pathname === pathname;
  return {
    async hold(source: 'opening' | 'notice') {
      const requested = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      let intercepted = false;
      const handle = async (route: Route) => {
        const request = route.request();
        if (
          intercepted ||
          request.method() !== 'GET' ||
          request.headers()[header] !== source
        )
          return route.fallback();
        intercepted = true;
        requested.resolve();
        await held.promise;
        await route.fallback().catch(() => {});
      };
      await page.route(matches, handle);
      return {
        requested: requested.promise,
        async release() {
          held.resolve();
          await page.unroute(matches, handle);
        },
      };
    },
    async notify(event: string) {
      await restore.evaluate((probe, event) => probe.notify(event), event);
    },
    async close() {
      try {
        await restore.evaluate((probe) => probe.close());
      } finally {
        await restore.dispose();
      }
    },
  };
}
