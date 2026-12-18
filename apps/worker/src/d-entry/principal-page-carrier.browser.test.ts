import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryPageOpenedSchema,
  DEntrySelectionInput,
} from '@allrice/contracts';
import { chromium } from 'playwright-core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  fixture,
  closes,
  sessionToken,
} from './principal-page-carrier.fixture.js';

const browserExecutable =
  process.env.ALLRICE_BROWSER_EXECUTABLE ??
  process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE;

type Opened = ReturnType<typeof DEntryPageOpenedSchema.parse>;
type Identity = Awaited<ReturnType<typeof fixture>>['identity'];
type BrowserFixture = {
  DEntryCarrier: {
    openNativePageCarrier(
      identity: Identity,
      selection: DEntrySelectionInput,
      revoked: () => void,
    ): { ready: Promise<Opened>; close(): Promise<void> };
  };
  testCarrier?: { close(): Promise<void>; revoked: boolean };
};

async function phase<T>(name: string, timeout: number, operation: Promise<T>) {
  const finished = new AbortController();
  try {
    return await Promise.race([
      operation,
      delay(timeout, undefined, { signal: finished.signal }).then(() => {
        throw Error('Phase deadline reached');
      }),
    ]);
  } catch (cause) {
    throw Error('Browser carrier phase failed ' + name, { cause });
  } finally {
    finished.abort();
  }
}

describe.skipIf(!browserExecutable)('native browser page carrier', () => {
  let bundle: string;
  beforeAll(async () => {
    const require = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const result: { outputFiles: { text: string }[] } =
      await require('esbuild').build({
        entryPoints: ['apps/web/lib/d-entry/page-carrier.ts'],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        globalName: 'DEntryCarrier',
        write: false,
      });
    bundle = result.outputFiles[0]!.text;
  }, 20_000);

  it(
    'joins the native page carrier in Chromium with the original browser Cookie',
    { timeout: 100_000 },
    async () => {
      const f = await fixture();
      f.web.on('request', (_, outgoing) => {
        outgoing.writeHead(200, { 'content-type': 'text/html' });
        outgoing.end('<!doctype html><title>Owned native carrier test</title>');
      });
      const browser = await chromium.launch({
        executablePath: browserExecutable,
        // A cold hosted runner can spend longer than 12s starting Chrome.
        timeout: 30_000,
      });
      closes.push(() => browser.close());
      let documentStatus: number | undefined;
      let scopeLookup: number | 'pending' | 'timed out' | 'failed' | undefined;
      const receipts = new Set<string>();
      let socketClosed = false;
      const pageErrors: string[] = [];
      try {
        const context = await phase(
          'browser context',
          6_000,
          browser.newContext(),
        );
        closes.push(() => context.close());
        await phase(
          'original Cookie setup',
          4_000,
          context.addCookies([
            { name: 'allrice_session', value: sessionToken, url: f.origin },
          ]),
        );
        // The first renderer can start slowly on a cold hosted runner.
        const page = await phase('browser page', 30_000, context.newPage());
        page.on('pageerror', (error) => pageErrors.push(error.name));
        page.on('response', (response) => {
          if (new URL(response.url()).origin === f.origin)
            documentStatus = response.status();
        });
        page.on('websocket', (socket) => {
          socket.on('close', () => {
            socketClosed = true;
          });
          socket.on('framereceived', ({ payload }) => {
            try {
              const { type, value } = JSON.parse(payload.toString());
              const receipt = type === 'item' ? value?.type : type;
              if (['opened', 'closed', 'end', 'error'].includes(receipt))
                receipts.add(receipt);
            } catch {
              // Keep diagnostics to receipt kinds, never frame contents.
            }
          });
        });
        const document = await page.goto(f.origin, { timeout: 8_000 });
        expect(document?.status()).toBe(200);
        await phase(
          'bundle attach',
          6_000,
          page.addScriptTag({ content: bundle }),
        );
        const opened = await phase(
          'opened receipt',
          10_000,
          page.evaluate(
            ({ identity, selection }) => {
              const browser = window as unknown as BrowserFixture;
              let revoked = false;
              const carrier = browser.DEntryCarrier.openNativePageCarrier(
                identity,
                selection,
                () => {
                  revoked = true;
                },
              );
              browser.testCarrier = {
                close: () => carrier.close(),
                get revoked() {
                  return revoked;
                },
              };
              return carrier.ready;
            },
            { identity: f.identity, selection: f.selection },
          ),
        );
        const revoked = await phase(
          'close acknowledgement',
          10_000,
          page.evaluate(async () => {
            const { testCarrier } = window as unknown as BrowserFixture;
            if (!testCarrier) throw Error('Missing open carrier');
            await testCarrier.close();
            return testCarrier.revoked;
          }),
        );
        expect({ opened, revoked }).toMatchObject({
          opened: {
            type: 'opened',
            scopeReference: { scopeId: expect.any(String) },
            bindingRef: f.owner.bindingRef,
          },
          revoked: false,
        });
        scopeLookup = 'pending';
        const lookupDeadline = AbortSignal.timeout(6_000);
        try {
          const response = await f.invoke(
            opened.scopeReference.scopeId,
            sessionToken,
            {},
            lookupDeadline,
          );
          scopeLookup = response.status;
        } catch (cause) {
          scopeLookup = lookupDeadline.aborted ? 'timed out' : 'failed';
          throw Error('Browser carrier phase failed closed scope lookup', {
            cause,
          });
        }
        expect(scopeLookup).toBe(404);
        expect(f.owner.acquirePrincipal).toHaveBeenCalledTimes(2);
        expect(
          vi
            .mocked(f.owner.acquirePrincipal)
            .mock.calls.map(([, issue]) => issue.identity.threadId),
        ).toEqual(expect.arrayContaining([null, f.selection.threadId]));
      } catch (cause) {
        throw Error(
          'Browser carrier diagnostics ' +
            JSON.stringify({
              documentStatus,
              receipts: [...receipts],
              socketClosed,
              scopeLookup,
              pageErrors,
            }),
          { cause },
        );
      }
    },
  );
});
