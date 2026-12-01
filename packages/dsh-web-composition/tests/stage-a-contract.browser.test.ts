import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { startInstalledProfile } from './installed-profile';

declare global {
  interface Window {
    __allriceStageAContract?: {
      hasSession(sessionId: string): boolean;
      openSession(sessionId: string): void;
      files(sessionId: string): Promise<unknown>;
      preview(sessionId: string): void;
      terminal(sessionId: string): Promise<boolean>;
    };
  }
}

const nativeSession = z.object({
  sessionId: z.string().min(1),
  agentPreset: z.string(),
});
const cut = z.object({ cursor: z.number().int(), preset: z.string() });
const receipt = z.object({
  workspaceId: z.string().min(1),
  original: nativeSession,
  standard: nativeSession,
  restored: nativeSession,
  nextRevision: nativeSession,
  child: z.object({
    id: z.string().min(1),
    parent: z.string(),
    preset: z.string(),
    continuation: z.object({
      firstId: z.string().min(1),
      nextId: z.string().min(1),
      preset: z.literal('a0-employee-v1'),
      completed: z.literal(true),
      inJournal: z.literal(true),
    }),
  }),
  initial: cut,
  committed: z.array(z.number().int()).min(2),
  resumed: cut,
  history: z.array(z.number().int()).min(2),
  schedule: z.object({
    id: z.string().min(1),
    sessionId: z.string(),
    messageId: z.string().min(1),
    resumedPreset: z.literal('a0-employee-v2'),
    completed: z.literal(true),
    scheduledAt: z.iso.datetime(),
    deliveredAt: z.iso.datetime(),
    inJournal: z.literal(true),
  }),
  sandbox: z.object({
    mode: z.literal('workspace-write'),
    exit: z.literal(0),
    stdout: z.literal('stage-a-shell-contract'),
  }),
  terminal: z.object({
    id: z.string().min(1),
    listed: z.array(z.string()),
    remaining: z.literal(0),
  }),
  calls: z
    .array(z.object({ system: z.string(), tools: z.array(z.string()) }))
    .min(4),
});

function verifyNativeContract(input: unknown) {
  const observed = receipt.parse(input);
  const root = observed.original.sessionId;
  expect(observed.original.agentPreset).toBe('a0-employee-v1');
  expect(observed.standard).toEqual({
    sessionId: root,
    agentPreset: 'standard',
  });
  expect(observed.restored).toEqual(observed.original);
  expect(observed.nextRevision.sessionId).not.toBe(root);
  expect(observed.nextRevision.agentPreset).toBe('a0-employee-v2');
  expect(observed.child).toMatchObject({
    parent: root,
    preset: 'a0-employee-v1',
  });
  expect(observed.child.id).not.toBe(root);
  expect(observed.child.continuation.nextId).not.toBe(
    observed.child.continuation.firstId,
  );
  expect(observed.initial.preset).toBe('a0-employee-v1');
  expect(observed.resumed).toEqual({
    cursor: observed.committed.at(-1),
    preset: 'a0-employee-v1',
  });
  expect(observed.committed).toEqual(
    observed.committed.map((_, index) => observed.initial.cursor + index + 1),
  );
  expect(observed.history).toContain(observed.committed[0]);
  expect(observed.history.at(-1)).toBe(observed.resumed.cursor);
  expect(observed.schedule.sessionId).not.toBe(root);
  expect(observed.schedule.sessionId).not.toBe(observed.nextRevision.sessionId);
  expect(Date.parse(observed.schedule.deliveredAt)).toBeGreaterThanOrEqual(
    Date.parse(observed.schedule.scheduledAt),
  );
  expect(observed.terminal.listed).toContain(observed.terminal.id);
  expect(
    observed.calls.some(
      ({ system, tools }) =>
        system.includes('STAGE_A_PERSONA_V1') && tools.includes('read'),
    ),
  ).toBe(true);
  expect(
    observed.calls.some(({ system }) => system.includes('STAGE_A_PERSONA_V2')),
  ).toBe(true);
  expect(
    observed.calls.every(
      ({ system }) =>
        !system.includes('STAGE_A_PERSONA_V1') ||
        !system.includes('STAGE_A_PERSONA_V2'),
    ),
  ).toBe(true);
  return observed;
}

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('MET-299 Stage A public native upgrade contract', () => {
  it(
    'proves the Host and single-workbench contracts on the locked real release',
    { timeout: 130_000 },
    async () => {
      const host = await startInstalledProfile(
        new URL('./fixtures/stage-a-client.js', import.meta.url),
        {
          referenceOnly: true,
          expectedDshVersion: createRequire(import.meta.url)(
            '@deepseek-ai/dsh/package.json',
          ).version,
          hostFixture: {
            source: new URL('./fixtures/stage-a-host.js', import.meta.url),
            patch: [
              { id: 'ui-sidebar', disabled: false },
              { id: 'ui-layout', disabled: false },
              { id: 'allrice-controlled-ui-layout', disabled: true },
              { id: 'sandbox-policy', config: { mode: 'workspace-write' } },
              {
                id: 'agent-default-model',
                config: {
                  provider: 'allrice-stage-a-contract',
                  model: 'fixture-model',
                },
              },
            ],
          },
        },
      );
      try {
        const resultPath = join(
          host.root,
          'fixture-plugin/stage-a-contract.json',
        );
        const proof = await vi.waitFor(
          async () => {
            const read: unknown = JSON.parse(
              await readFile(resultPath, 'utf8'),
            );
            return z
              .union([
                z.object({ error: z.string() }),
                z.object({ result: z.unknown() }),
              ])
              .parse(read);
          },
          { timeout: 50_000, interval: 100 },
        );
        if ('error' in proof) throw Error(proof.error);
        const passed = verifyNativeContract(proof.result);
        const browser = await chromium.launch({
          headless: true,
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        try {
          const login = await browser.newPage();
          await login.goto(host.authUrl);
          const proceed = login.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const storageState = await login.context().storageState();
          await login.close();
          const page = await browser.newPage({
            storageState,
            viewport: { width: 1440, height: 900 },
          });
          page.setDefaultTimeout(7000);
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('console', (message) => {
            if (message.type() === 'error') errors.push(message.text());
          });
          const carriers: string[] = [];
          page.on('websocket', (socket) =>
            carriers.push(new URL(socket.url()).pathname),
          );
          await page.goto(host.origin);
          await page.waitForFunction(
            (sessionId) =>
              window.__allriceStageAContract?.hasSession(sessionId),
            passed.original.sessionId,
          );
          await page.evaluate(
            (sessionId) =>
              window.__allriceStageAContract!.openSession(sessionId),
            passed.original.sessionId,
          );
          const transcript = page
            .getByText('stage-a-contract-reply', { exact: true })
            .filter({ visible: true })
            .first();
          await transcript.waitFor({ state: 'visible' });
          const nativeSidebar = page.getByRole('button', {
            name: 'Stage A contract panel',
          });
          await nativeSidebar.click().catch(async (cause: unknown) => {
            const sidebar = await page.locator('body').innerText();
            throw Error(
              JSON.stringify({
                errors,
                sidebar: sidebar.slice(0, 900),
                carriers,
              }),
              { cause },
            );
          });
          await transcript.waitFor({ state: 'hidden' });
          await page
            .getByRole('button', { name: 'Stage A return to conversation' })
            .click();
          await transcript.waitFor({ state: 'visible' });
          expect(await nativeSidebar.getAttribute('aria-current')).toBeNull();

          const sessionId = passed.original.sessionId;
          const editor = page.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          await editor.fill('Stage A native attachment contract');
          const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4zcQOAAMAAQU0Nk5JAAAAAElFTkSuQmCC',
            'base64',
          );
          const uploaded = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname ===
                '/api/session/uploadFileBinary' &&
              response.request().method() === 'POST',
          );
          await page.locator('input[type="file"]').setInputFiles([
            { name: 'stage-a-pixel.png', mimeType: 'image/png', buffer: png },
            {
              name: 'stage-a-upload.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('Stage A original upload bytes\n'),
            },
          ]);
          const upload = await uploaded;
          expect(upload.status()).toBe(200);
          expect(await upload.json()).toMatchObject({
            ok: true,
            value: {
              receiptId: expect.any(String),
              file: { name: 'stage-a-upload.txt' },
            },
          });
          const send = page.getByRole('button', {
            name: /^(发送消息|Send message)$/,
          });
          const sent = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === '/api/session/prompt',
          );
          await send.click();
          expect(await (await sent).json()).toMatchObject({
            result: { ok: true, value: { accepted: true } },
          });
          await page
            .getByText('Stage A native attachment contract', { exact: true })
            .waitFor();
          await page.reload();
          await page.waitForFunction(
            (id) => window.__allriceStageAContract?.hasSession(id),
            sessionId,
          );
          await page.evaluate(
            (id) => window.__allriceStageAContract!.openSession(id),
            sessionId,
          );
          await page
            .getByText('stage-a-upload.txt', { exact: true })
            .first()
            .waitFor();
          expect(
            await page.evaluate(
              (id) => window.__allriceStageAContract!.files(id),
              sessionId,
            ),
          ).toMatchObject({
            listing: {
              ok: true,
              value: {
                entries: expect.arrayContaining([
                  expect.objectContaining({
                    name: 'contract-note.md',
                    type: 'file',
                  }),
                ]),
              },
            },
            read: { ok: true, value: { text: '# Stage A native document' } },
          });
          await page.evaluate(
            (id) => window.__allriceStageAContract!.preview(id),
            sessionId,
          );
          await page
            .getByText('Stage A native document', { exact: true })
            .first()
            .waitFor();
          expect(
            await page.evaluate(
              (id) => window.__allriceStageAContract!.terminal(id),
              sessionId,
            ),
          ).toBe(true);
          // One native socket for each of the two documents (initial and reload).
          expect(carriers).toEqual(['/api/remote.mux', '/api/remote.mux']);
          expect(page.frames()).toHaveLength(1);
        } finally {
          await browser.close();
        }
        for (const broken of [
          {
            ...passed,
            resumed: { ...passed.resumed, cursor: passed.resumed.cursor + 1 },
          },
          { ...passed, child: { ...passed.child, preset: 'standard' } },
          {
            ...passed,
            child: {
              ...passed.child,
              continuation: {
                ...passed.child.continuation,
                nextId: passed.child.continuation.firstId,
              },
            },
          },
          { ...passed, schedule: { ...passed.schedule, inJournal: false } },
          { ...passed, terminal: { ...passed.terminal, remaining: 1 } },
        ])
          expect(() => verifyNativeContract(broken)).toThrow();
      } finally {
        await host.close();
      }
    },
  );
});
