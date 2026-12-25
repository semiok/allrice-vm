import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, Request, Route } from 'playwright-core';
import { BrowserProfileSchema } from '@allrice/contracts';
import {
  browserObservationUrl,
  createControlledBrowserRenderer,
} from './index.js';

it('joins repeated closes and still closes Chromium before the proxy if context close fails', async () => {
  const order: string[] = [];
  let finishContext!: () => void;
  const stalled = new Promise<void>((resolve) => {
    finishContext = resolve;
  });
  const driver = await createControlledBrowserRenderer(
    {
      newPage: async () => ({
        setDefaultTimeout() {},
        setDefaultNavigationTimeout() {},
      }),
      on() {},
      async routeWebSocket() {},
      async route() {},
      async close() {
        order.push('context');
        await stalled;
        throw Error('context close failed');
      },
    } as unknown as BrowserContext,
    {
      async close() {
        order.push('browser');
      },
    } as Browser,
    {
      profileId: randomUUID(),
      profile: BrowserProfileSchema.parse({
        version: 1,
        origins: ['https://example.com'],
      }),
      authorizeUrl: () => true,
      assertCurrent: async () => {},
      requestStarted: () => () => {},
      requestSent: () => {},
      requestApproval: async () => ({ complete: async () => {} }),
    },
    async () => {
      order.push('proxy');
    },
  );
  const first = driver.close();
  const second = driver.close();
  expect(second).toBe(first);
  expect(order).toEqual(['context']);
  finishContext();
  await expect(first).rejects.toThrow('BROWSER_STOP_UNCONFIRMED');
  await expect(second).rejects.toThrow('BROWSER_STOP_UNCONFIRMED');
  expect(order).toEqual(['context', 'browser', 'proxy']);
});

describe('click retains its bounded causal navigation barrier', () => {
  it.each(['commit', 'reject', 'no-navigation'] as const)(
    'does not confuse mouse dispatch with navigation completion: %s',
    async (outcome) => {
      let release!: () => void, entered!: () => void;
      const navigation = new Promise<void>((resolve) => {
        release = resolve;
      });
      const clicking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const click = vi.fn(
        async (options: { noWaitAfter: boolean; timeout: number }) => {
          expect(options).toEqual({ noWaitAfter: false, timeout: 120000 });
          entered();
          if (outcome === 'no-navigation') return;
          await navigation;
          if (outcome === 'reject') throw Error('navigation rejected');
        },
      );
      const handle = {
        isVisible: async () => true,
        dispose: async () => {},
        click,
      };
      const page = {
        setDefaultTimeout() {},
        setDefaultNavigationTimeout() {},
        url: () => 'https://example.com/form',
        evaluate: async (fn: () => unknown) =>
          fn.name === 'snapshotControls'
            ? {
                controls: [
                  {
                    index: 0,
                    tag: 'button',
                    inputType: '',
                    sensitive: false,
                    label: 'Submit',
                  },
                ],
                summary: { title: 'Synthetic', text: 'Synthetic form' },
              }
            : [{}],
        locator: () => ({
          elementHandles: async () => [handle],
        }),
        screenshot: async () => Buffer.from('synthetic'),
      };
      const context = {
        newPage: async () => page,
        on() {},
        route: async () => {},
        routeWebSocket: async () => {},
        close: async () => {
          release();
        },
      } as unknown as BrowserContext;
      const driver = await createControlledBrowserRenderer(
        context,
        { close: async () => {} } as unknown as Browser,
        {
          profileId: randomUUID(),
          profile: BrowserProfileSchema.parse({
            version: 1,
            origins: ['https://example.com'],
          }),
          authorizeUrl: () => true,
          assertCurrent: async () => {},
          requestStarted: () => () => {},
          requestSent: () => {},
          requestApproval: async () => ({ complete: async () => {} }),
        },
        async () => {},
      );
      const { observation } = await driver.observe(1);
      let returned = false;
      const action = driver
        .perform({ type: 'click', elementId: 'e1' }, observation)
        .then(
          () => {
            returned = true;
            return 'completed';
          },
          () => {
            returned = true;
            return 'rejected';
          },
        );
      await clicking;
      try {
        if (outcome !== 'no-navigation') expect(returned).toBe(false);
        release();
        expect(await action).toBe(
          outcome === 'reject' ? 'rejected' : 'completed',
        );
        expect(click).toHaveBeenCalledOnce();
      } finally {
        release();
        await action;
        await driver.close();
      }
    },
  );
});

describe('late network approval is not an execution permit after request closure', () => {
  it.each([
    ['renderer-close', 'approval'],
    ['request-failure', 'approval'],
    ['renderer-close', 'final authority check'],
    ['request-failure', 'final authority check'],
  ])(
    'settles permission once after %s during %s, with zero sent requests',
    async (reason, phase) => {
      const callbacks = new Map<string, (request: Request) => void>();
      let intercept!: (route: Route) => Promise<void>;
      let release!: () => void, entered!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const request = {
        url: () => 'https://example.com/submit',
        method: () => 'POST',
        redirectedFrom: () => null,
        headers: () => ({}),
        postDataBuffer: () => Buffer.from('synthetic'),
      } as unknown as Request;
      const context = {
        newPage: async () => ({
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
        }),
        on: (name: string, callback: (request: Request) => void) => {
          callbacks.set(name, callback);
        },
        routeWebSocket: async () => {},
        route: async (
          _pattern: string,
          handler: (route: Route) => Promise<void>,
        ) => {
          intercept = handler;
        },
        close: async () => {
          callbacks.get('requestfailed')?.(request);
        },
      } as unknown as BrowserContext;
      const complete = vi.fn(async () => {});
      const requestSent = vi.fn();
      let checks = 0;
      const driver = await createControlledBrowserRenderer(
        context,
        { close: async () => {} } as unknown as Browser,
        {
          profileId: 'synthetic',
          profile: BrowserProfileSchema.parse({
            version: 1,
            origins: ['https://example.com'],
          }),
          authorizeUrl: () => true,
          assertCurrent: async () => {
            if (++checks === 2 && phase === 'final authority check') {
              entered();
              await pending;
            }
          },
          requestStarted: () => () => {},
          requestSent,
          requestApproval: async () => {
            if (phase === 'approval') {
              entered();
              await pending;
            }
            return { complete };
          },
        },
        async () => {},
      );
      const fallback = vi.fn(async () => {}),
        abort = vi.fn(async () => {});
      const handled = intercept({
        request: () => request,
        fallback,
        abort,
      } as unknown as Route);
      await waiting;
      if (reason === 'renderer-close') await driver.close();
      else callbacks.get('requestfailed')?.(request);
      release();
      await handled;
      expect(complete).toHaveBeenCalledExactlyOnceWith(false);
      expect(fallback).not.toHaveBeenCalled();
      expect(requestSent).not.toHaveBeenCalled();
      callbacks.get('requestfailed')?.(request);
      expect(complete).toHaveBeenCalledTimes(1);
      await driver.close();
    },
  );
});

describe('browser observation URL', () => {
  it('preserves the empty isolated page without inventing a null origin', () => {
    expect(browserObservationUrl('about:blank')).toBe('about:blank');
  });

  it('only displays HTTP origins and paths without credentials, query or hash', () => {
    expect(
      browserObservationUrl(
        'https://user:secret@example.com/login?token=secret#secret',
      ),
    ).toBe('https://example.com/login');
    expect(browserObservationUrl('http://127.0.0.1:3000/status?q=secret')).toBe(
      'http://127.0.0.1:3000/status',
    );
  });

  it('does not expose non-web URL contents', () => {
    for (const value of [
      'file:///private/secret',
      'data:text/plain,secret',
      'javascript:secret()',
      'not a URL',
    ]) {
      expect(browserObservationUrl(value)).toBe('about:blank');
    }
  });
});

it('resets the action request budget without resetting the workspace ceiling', async () => {
  const url = 'https://example.com/resource';
  let intercept!: (route: Route) => Promise<void>;
  const context = {
    newPage: async () => ({
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      goto: async () => {},
    }),
    on() {},
    routeWebSocket: async () => {},
    route: async (
      _pattern: string,
      handler: (route: Route) => Promise<void>,
    ) => {
      intercept = handler;
    },
    close: async () => {},
  } as unknown as BrowserContext;
  const authorizeUrl = vi.fn(() => true);
  const assertCurrent = vi.fn(async () => {});
  const driver = await createControlledBrowserRenderer(
    context,
    { close: async () => {} } as Browser,
    {
      profileId: 'synthetic',
      profile: BrowserProfileSchema.parse({
        version: 1,
        origins: ['https://example.com'],
      }),
      authorizeUrl,
      assertCurrent,
      requestStarted: () => () => {},
      requestSent: () => {},
      requestApproval: async () => {
        throw Error('BROWSER_READ_ONLY');
      },
    },
    async () => {},
  );
  const request = {
    method: () => 'GET',
    url: () => url,
    redirectedFrom: () => null,
  };
  const fallback = vi.fn(async () => {}),
    abort = vi.fn(async () => {});
  const route = { request: () => request, fallback, abort } as unknown as Route;
  try {
    await Promise.all(Array.from({ length: 1201 }, () => intercept(route)));
    expect(fallback).toHaveBeenCalledTimes(1200);
    expect(abort).toHaveBeenCalledExactlyOnceWith('blockedbyclient');
    expect(authorizeUrl).toHaveBeenCalledTimes(1200);
    expect(assertCurrent).toHaveBeenCalledTimes(1200);
    await expect(driver.observeText(1)).rejects.toThrow(
      'BROWSER_ACTION_REQUEST_BUDGET_EXCEEDED',
    );
    await expect(driver.prepareForReturn()).rejects.toThrow(
      'BROWSER_ACTION_REQUEST_BUDGET_EXCEEDED',
    );

    for (const count of [1200, 1200, 1200, 1200, 1200, 1200, 1200, 400]) {
      await driver.perform({ type: 'navigate', url }, null);
      await Promise.all(Array.from({ length: count }, () => intercept(route)));
    }
    expect(fallback).toHaveBeenCalledTimes(9999);
    expect(abort).toHaveBeenCalledTimes(2);
    await expect(
      driver.perform({ type: 'navigate', url }, null),
    ).rejects.toThrow('BROWSER_WORKSPACE_REQUEST_BUDGET_EXCEEDED');
    await expect(driver.observeText(1)).rejects.toThrow(
      'BROWSER_WORKSPACE_REQUEST_BUDGET_EXCEEDED',
    );
  } finally {
    await driver.close();
  }
});
