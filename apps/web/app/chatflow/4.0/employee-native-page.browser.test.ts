import type { DEntryIdentity } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Browser } from '../../../../worker/node_modules/playwright-core/index.js';
import { describe, expect, it } from 'vitest';
import {
  closes,
  fixture,
  sessionToken,
} from '../../../../worker/src/d-entry/principal-page-carrier.fixture';
import { deferred } from '../../../../../packages/d-entry-principal/test/host-fixture';
import { initialDocumentLifecycle } from '../../../lib/d-entry/initial-document';
import {
  pageClosing,
  pageEditorMounted,
  pageNavigate,
  pageNativeThreadSelected,
} from '../../../lib/d-entry/page-messages';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

async function readJson(request: IncomingMessage): Promise<unknown> {
  const bytes: Buffer[] = [];
  for await (const chunk of request) bytes.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(bytes).toString());
}

async function exerciseMultiEmployeeNavigation(
  browser: Browser,
  origin: string,
  identity: DEntryIdentity,
) {
  const names = ['甲研究员', '乙编辑', '丙分析师', '丁文案', '戊顾问'];
  const employees = names.map((name) => ({
    id: randomUUID(),
    isDefault: false,
    currentVersion: { id: String(randomUUID()), manifest: { name } },
  }));
  const [a, b, c, d, e] = employees.map((employee) => employee.id) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const createdEmployee = randomUUID();
  const createReceipt = deferred<void>();
  const createSeen = deferred<void>();
  const createPosts: unknown[] = [];
  const threads = new Map<string, string>(
    [a, b, d, e].map((employee) => [employee, randomUUID()]),
  );
  const opens: string[] = [];
  const warmups: string[] = [];
  const creates: string[] = [];
  const capacityTicket = randomUUID();
  const capacityDeletes: string[] = [];
  const capacityCancellation = deferred<void>();
  const allowCapacityCancellation = deferred<void>();
  const firstClose = deferred<void>();
  const releaseClose = deferred<void>();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  try {
    await context.routeWebSocket(
      /\/api\/v1\/d-entry\/native-mux\?/,
      (socket) => {
        const employee = new URL(socket.url()).searchParams.get(
          'employeeInstanceId',
        )!;
        const scopeId = randomUUID();
        let streamId: string;
        socket.onMessage(async (raw) => {
          const packet = JSON.parse(raw.toString());
          const send = (message: object) =>
            socket.send(JSON.stringify({ streamId, ...message }));
          if (packet.type === 'open') {
            streamId = packet.streamId;
            opens.push(employee);
            send({
              type: 'item',
              value: {
                type: 'opened',
                scopeReference: { scopeId },
                bindingRef: 'test-owner',
              },
            });
          } else if (packet.type === 'end') {
            if (employee === b) {
              firstClose.resolve();
              await releaseClose.promise;
            }
            send({ type: 'item', value: { type: 'closed', scopeId } });
            send({ type: 'end' });
            await socket.close({ code: 1000 });
          }
        });
      },
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.route('**/api/v1/d-entry/native-prewarm', async (route) => {
      const { selection } = route.request().postDataJSON();
      warmups.push(selection.employeeInstanceId);
      if (
        selection.employeeInstanceId === createdEmployee &&
        warmups.filter((id) => id === createdEmployee).length === 1
      )
        return route.fulfill({ status: 503 });
      if (selection.employeeInstanceId === c) {
        const attempt = warmups.filter((id) => id === c).length;
        if (attempt === 1) return route.fulfill({ status: 503 });
        if (attempt === 2)
          return route.fulfill({
            status: 202,
            json: {
              operationId: capacityTicket,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              pollAfterMs: 1000,
            },
          });
      }
      await route.fulfill({ status: 204 });
    });
    await page.route(
      '**/api/v1/d-entry/native-prewarm/status?**',
      async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        expect(url.origin).toBe(origin);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          workspaceId: identity.workspaceId,
          employeeInstanceId: c,
          operationId: capacityTicket,
        });
        if (request.method() === 'DELETE') {
          capacityDeletes.push(request.method());
          capacityCancellation.resolve();
          await allowCapacityCancellation.promise;
          return route.fulfill({ status: 410, json: { state: 'expired' } });
        }
        expect(request.method()).toBe('GET');
        await route.fulfill({
          json: { state: 'waiting_for_capacity', activeLimit: 3 },
        });
      },
    );
    await page.route('**/api/v1/sessions?entry=4.0', async (route) => {
      const { selection, operationId } = route.request().postDataJSON();
      expect([c, createdEmployee]).toContain(selection.employeeInstanceId);
      expect(selection).toEqual({
        workspaceId: identity.workspaceId,
        employeeInstanceId: selection.employeeInstanceId,
      });
      expect(operationId).toBeUndefined();
      creates.push(selection.employeeInstanceId);
      const threadId = randomUUID();
      threads.set(selection.employeeInstanceId, threadId);
      await route.fulfill({ json: { ...selection, threadId } });
    });
    await page.route('**/api/v1/d-entry/identity?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const employeeInstanceId = query.get('employeeInstanceId')!;
      const threadId = query.get('threadId');
      expect(threadId).toBe(threads.get(employeeInstanceId));
      expect(query.get('workspaceId')).toBe(identity.workspaceId);
      await route.fulfill({
        json: { identity: { ...identity, employeeInstanceId, threadId } },
      });
    });
    await page.route('**/chatflow/4.0/document?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const scopeId = query.get('scopeId');
      const employee = query.get('employeeInstanceId');
      const thread = query.get('threadId');
      const directory = {
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
        viewerId: identity.personId,
        employees,
        sessions: [...threads].map(([employeeInstanceId, id]) => ({
          id,
          employeeInstanceId,
          employeeAssignmentId: employeeInstanceId,
          employeeVersionId: identity.employeeVersionId,
          title: '合成对话',
          ownerId: identity.personId,
          visibility: 'private',
          updatedAt: '2026-11-27T00:00:00.000Z',
          archivedAt: null,
        })),
      };
      await route.fulfill({
        contentType: 'text/html',
        body: [
          '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/outer.css">',
          employee === createdEmployee
            ? '<script>window.__waitForEditor = true;</script>'
            : employee === b
              ? '<script>window.__resumeQuestion = true;</script>'
              : '',
          '<script data-scope-id="' +
            scopeId +
            '">' +
            initialDocumentLifecycle +
            '</script>',
          '<div id="app" data-native-session-id="same-native-id" data-organization-id="' +
            identity.organizationId +
            '" data-viewer-id="' +
            identity.personId +
            '" data-workspace-id="' +
            identity.workspaceId +
            '" data-employee-instance-id="' +
            employee +
            '" data-thread-id="' +
            thread +
            '" data-scope-id="' +
            scopeId +
            '"></div>',
          '<script id="allrice-employee-directory" type="application/json">' +
            JSON.stringify(directory) +
            '</script>',
          '<script src="/outer.js"></script>',
        ].join(''),
      });
    });
    await page.goto(
      origin +
        '/chatflow/4.0?' +
        new URLSearchParams({
          workspaceId: identity.workspaceId,
          employeeInstanceId: a,
          threadId: threads.get(a)!,
        }),
    );
    const frame = page.frameLocator('iframe:visible');
    const employeeButton = (index: number) =>
      frame.getByRole('treeitem').filter({ hasText: names[index]! }).first();
    const editor = frame.getByRole('textbox', { name: '消息' });
    await editor.waitFor();
    await editor.fill('甲的草稿');
    const evidence = process.env.ALLRICE_RUN_PASS_A_EVIDENCE;
    const captures = evidence
      ? resolve(process.env.HOME!, '..', 'evidence', evidence, 'handoff')
      : undefined;
    async function applyTheme(colorScheme: 'light' | 'dark') {
      await page.emulateMedia({ colorScheme });
      for (const document of page.frames())
        await document.evaluate((dark) => {
          window.document.body.toggleAttribute('data-ds-dark-theme', dark);
        }, colorScheme === 'dark');
    }
    async function capture(stage: string) {
      if (!captures) return;
      await mkdir(captures, { recursive: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const colorScheme of ['light', 'dark'] as const) {
          await applyTheme(colorScheme);
          await page.screenshot({
            path: join(captures, `${stage}-${width}-${colorScheme}.png`),
            animations: 'disabled',
          });
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyTheme('light');
    }
    const currentEmployee = () =>
      new URL(page.url()).searchParams.get('employeeInstanceId');
    const choose = async (index: number, id: string) => {
      await employeeButton(index).click();
      await expect.poll(currentEmployee).toBe(id);
      await frame.locator(`#app[data-employee-instance-id="${id}"]`).waitFor();
      await editor.waitFor();
    };
    await employeeButton(2).click();
    await page
      .getByRole('alert')
      .getByText('可以点重试，或者返回员工页。')
      .waitFor();
    expect(currentEmployee()).toBe(a);
    expect(warmups).toEqual([a, c]);
    expect(creates).toEqual([]);
    await page.getByRole('button', { name: '重试', exact: true }).click();
    const waiting = page
      .locator('[data-employee-transition]')
      .getByRole('status');
    await waiting
      .getByRole('heading', { name: '正在等待工作台名额' })
      .waitFor();
    expect(
      await waiting
        .getByText(
          '当前工作台的 3 个运行名额已占用。有空位会自动继续，也可以取消等待。',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(creates).toEqual([]);
    const layer = page.getByRole('dialog', { name: '打开员工工作台' });
    const overlay = await layer.boundingBox();
    expect(overlay).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    expect(await page.locator('iframe:visible').count()).toBe(0);
    const oldFrame = page.locator('iframe').first();
    expect(
      await oldFrame.evaluate(
        (node: HTMLIFrameElement) =>
          node.contentDocument?.documentElement.inert,
      ),
    ).toBe(true);
    await capture('cold-capacity-wait');
    const cancelWaiting = layer.getByRole('button', {
      name: '取消等待',
      exact: true,
    });
    await page.keyboard.press('Shift+Tab');
    expect(
      await cancelWaiting.evaluate((node) => node === document.activeElement),
    ).toBe(true);
    await page.mouse.click(40, 100);
    await page.touchscreen.tap(50, 120);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Control+k');
    expect(
      await layer.evaluate((node) => node.contains(document.activeElement)),
    ).toBe(true);
    expect(warmups).toEqual([a, c, c]);
    await cancelWaiting.click();
    await capacityCancellation.promise;
    const continueButton = page.getByRole('button', {
      name: '继续',
      exact: true,
    });
    expect(await continueButton.isDisabled()).toBe(true);
    for (const key of ['Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      expect(
        await layer.evaluate((node) => node === document.activeElement),
      ).toBe(true);
    }
    expect(capacityDeletes).toEqual(['DELETE']);
    expect(creates).toEqual([]);
    allowCapacityCancellation.resolve();
    await expect.poll(() => continueButton.isEnabled()).toBe(true);
    await continueButton.click();
    await expect.poll(currentEmployee).toBe(c);
    await editor.waitFor();
    expect(warmups).toEqual([a, c, c, c]);
    expect(await editor.inputValue()).toBe('');
    expect(creates).toEqual([c]);
    await editor.fill('丙的草稿');

    await employeeButton(1).click();
    await expect.poll(currentEmployee).toBe(b);
    await frame.getByRole('button', { name: '回答已有问题' }).click();
    await editor.waitFor();
    await choose(0, a);
    expect(await editor.inputValue()).toBe('甲的草稿');
    await choose(2, c);
    expect(await editor.inputValue()).toBe('丙的草稿');
    expect(opens).toEqual([a, c, b]);

    await choose(3, d);
    await choose(4, e);
    await choose(2, c);
    expect(opens).toEqual([a, c, b, d, e]);
    expect(creates).toEqual([c]);
    await page.route('**/api/v1/employee-instances', (route) =>
      route.fulfill({ status: 401 }),
    );
    await frame.getByRole('button', { name: '创建员工', exact: true }).click();
    const dialog = frame.getByRole('dialog', { name: '创建 AI 员工' });
    await dialog.locator('[data-employee-name]').fill('资料专员');
    await dialog.getByRole('button', { name: '确认创建' }).click();
    await dialog
      .getByRole('alert')
      .getByText('登录已过期，请重新登录')
      .waitFor();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    expect(await editor.inputValue()).toBe('丙的草稿');

    await page.route('**/api/v1/employee-instances', async (route) => {
      const payload = route.request().postDataJSON();
      createPosts.push(payload);
      createSeen.resolve();
      await createReceipt.promise;
      const version = {
        kind: 'tenant_version',
        employeeVersionId: identity.employeeVersionId,
      };
      const now = '2026-11-27T00:00:00.000Z';
      employees.push({
        id: createdEmployee,
        isDefault: false,
        currentVersion: {
          id: identity.employeeVersionId,
          manifest: { name: payload.profile.name },
        },
      });
      await route.fulfill({
        status: 201,
        json: {
          instance: {
            id: createdEmployee,
            assignmentId: createdEmployee,
            organizationId: identity.organizationId,
            workspaceId: identity.workspaceId,
            ownerId: identity.personId,
            kind: 'custom',
            revision: 1,
            profile: payload.profile,
            source: version,
            creationSource: version,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
    });
    await frame.getByRole('button', { name: '创建员工', exact: true }).click();
    await dialog.locator('[data-employee-name]').fill('刚创建的员工');
    await dialog.getByRole('button', { name: '确认创建' }).click();
    await createSeen.promise;
    await capture('create-submitting');
    createReceipt.resolve();
    await firstClose.promise;
    await expect
      .poll(() => page.locator('[data-employee-transition]').count())
      .toBe(1);
    expect(currentEmployee()).toBe(c);
    expect(opens).toEqual([a, c, b, d, e]);
    expect(await page.locator('iframe').count()).toBe(5);
    releaseClose.resolve();
    const retry = layer.getByRole('button', { name: '重试', exact: true });
    await expect.poll(() => retry.isEnabled()).toBe(true);
    expect(await page.locator('iframe:visible').count()).toBe(0);
    expect(createPosts).toHaveLength(1);
    await retry.click();
    await expect
      .poll(() =>
        page.frames().some((child) => child.url().includes(createdEmployee)),
      )
      .toBe(true);
    const pendingFrame = page
      .frames()
      .find((child) => child.url().includes(createdEmployee))!;
    await pendingFrame
      .locator('#app [role="textbox"], #app input')
      .first()
      .waitFor({ state: 'attached' });
    expect(await page.locator('iframe:visible').count()).toBe(0);
    const previous = page
      .frames()
      .find((child) => child.parentFrame() && child.url().includes(c));
    expect(previous).toBeDefined();
    await previous!.evaluate((type) => {
      const scopeId = document.getElementById('app')!.dataset.scopeId;
      parent.postMessage({ type, scopeId }, location.origin);
    }, pageEditorMounted);
    const retainedURL = page.url();
    const retainedHistory = await page.evaluate(() => history.length);
    await previous!.evaluate(
      ({ type, selection }) => {
        const scopeId = document.getElementById('app')!.dataset.scopeId;
        parent.postMessage(
          { type, scopeId, resourceScopeId: scopeId, selection },
          location.origin,
        );
      },
      {
        type: pageNativeThreadSelected,
        selection: {
          workspaceId: identity.workspaceId,
          employeeInstanceId: c,
          threadId: randomUUID(),
        },
      },
    );
    await capture('created-opening');
    expect(await layer.isVisible()).toBe(true);
    expect(page.url()).toBe(retainedURL);
    expect(await page.evaluate(() => history.length)).toBe(retainedHistory);
    await pendingFrame.evaluate(() =>
      window.dispatchEvent(new Event('release-editor')),
    );
    await expect.poll(() => layer.isVisible()).toBe(true);
    await pendingFrame.evaluate(() => {
      const conversation = document.querySelector<HTMLElement>(
        '[data-conversation-content]',
      )!;
      conversation
        .querySelector('input')!
        .setAttribute('data-composer-input', '');
    });
    expect(await layer.isVisible()).toBe(true);
    await pendingFrame.evaluate(() => {
      document.querySelector<HTMLElement>(
        '[data-conversation-content]',
      )!.dataset.contentPhase = 'hero';
    });
    await expect.poll(currentEmployee).toBe(createdEmployee);
    await editor.waitFor();
    expect(await layer.count()).toBe(0);
    expect(await editor.isEditable()).toBe(true);
    expect(await editor.inputValue()).toBe('');
    expect(createPosts).toHaveLength(1);
    expect(creates.filter((id) => id === createdEmployee)).toHaveLength(1);
  } finally {
    createReceipt.resolve();
    releaseClose.resolve();
    allowCapacityCancellation.resolve();
    await context.close();
  }
}

suite('4.0 browser cold entry', () => {
  it(
    'waits, cancels and retries prewarm, then opens the first and next owned page',
    { timeout: 90_000 },
    async () => {
      const f = await fixture();
      const { workspaceId, employeeInstanceId } = f.selection;
      const employee = { workspaceId, employeeInstanceId };
      const require = createRequire(
        new URL(
          '../../../../../packages/dsh-web-composition/package.json',
          import.meta.url,
        ),
      );
      const bundle: { outputFiles: { path: string; text: string }[] } =
        await require('esbuild').build({
          stdin: {
            contents: `import './app/dsh-upstream/design-platform.css';
          import './app/dsh-upstream/base.css';
          import '@allrice/ui/tokens.css';
          import './app/styles/base.css';
          import { createRoot, hydrateRoot } from 'react-dom/client';
          import { renderToString } from 'react-dom/server.browser';
          import { useSyncExternalStore, useState } from 'react';
          import { EmployeeNativePage } from './app/chatflow/4.0/employee-native-page';
          import { EmployeeFirstStart } from './app/chatflow/4.0/employee-first-start';
          import { EmployeeCreateDialog } from './app/chatflow/employee-create-dialog';
          import { EmployeeSidebarView } from './app/chatflow/employee-sidebar-view';
          import { installEmployeeProductOwner } from '../../packages/dsh-web-composition/src/employee-product-owner';
          import { installEmployeeDraftStorage } from '../../packages/dsh-web-composition/src/employee-draft-storage';
          import { readEmployeeDocument } from './lib/d-entry/profile-browser';
          const app = document.getElementById('app');
          if (app) {
            const owner = window.__ALLRICE_EMPLOYEE_DOCUMENT__;
            window.__ALLRICE_D_ENTRY_LIFETIME__ = owner.signal;
            installEmployeeDraftStorage(readEmployeeDocument(app.dataset));
            const storageKey = 'dsh.conversation.fixture';
            const root = createRoot(app);
            function Sidebar({ port }) {
              const snapshot = useSyncExternalStore(port.subscribe, port.getSnapshot);
              const [draft, setDraft] = useState(() => localStorage.getItem(storageKey) ?? '');
              const [creating, setCreating] = useState(false);
              const [question, setQuestion] = useState(window.__resumeQuestion);
              return snapshot && <><div id="chat-sidebar"><EmployeeSidebarView {...snapshot.tree} collapsed={false}/></div>
                {snapshot.error && <p role="alert">{snapshot.error}</p>}
                <button onClick={() => setCreating(true)}>创建员工</button>
                {creating && <EmployeeCreateDialog {...port.createEmployee} personal onClose={() => setCreating(false)}/>}
                <div data-conversation-region="chat" data-conversation-content data-content-phase={window.__waitForEditor ? 'settling' : 'active'}><span data-allrice-hero-brand>AllRice</span><div data-composer-seat>{question && <div data-plan-review-key="continued"><button onClick={() => setQuestion(false)}>回答已有问题</button></div>}<label hidden={question}>消息<input data-composer-input={!window.__waitForEditor || undefined} value={draft} onChange={e => {
                  setDraft(e.target.value); localStorage.setItem(storageKey, e.target.value);
                }}/></label></div></div></>;
            }
            installEmployeeProductOwner({ effect() {}, inject() {}, provide(name, port) {
              if (name !== 'allriceEmployeeSidebar') return;
              root.render(<Sidebar port={port}/>);
              const mounted = () => parent.postMessage({type: '${pageEditorMounted}', scopeId: owner.scopeId}, location.origin);
              if (window.__waitForEditor) window.addEventListener('release-editor', mounted, { once: true });
              else mounted();
            }});
          } else if (location.pathname === '/entry-transition-ssr') {
            const root = document.getElementById('root');
            const view = <EmployeeNativePage prepare outerSidebar query={location.search.slice(1)} />;
            root.innerHTML = renderToString(view);
            window.hydrateEntryProbe = () => hydrateRoot(root, view);
          } else createRoot(document.getElementById('root')).render(new URLSearchParams(location.search).has("employeeInstanceId")
            ? <EmployeeNativePage prepare query={location.search.slice(1)} />
            : <EmployeeFirstStart workspaceId={${JSON.stringify(workspaceId)}} organizationId={${JSON.stringify(f.identity.organizationId)}} viewerId={${JSON.stringify(f.identity.personId)}} />);`,
            loader: 'tsx',
            resolveDir: join(process.cwd(), 'apps/web'),
          },
          bundle: true,
          write: false,
          outdir: '/employee-entry-test',
          jsx: 'automatic',
          loader: {
            '.woff': 'dataurl',
            '.woff2': 'dataurl',
            '.ttf': 'dataurl',
          },
        });
      const firstRetry = deferred<ServerResponse>();
      const retryClosed = deferred<void>();
      const supersededWarmup = deferred<ServerResponse>();
      const supersededClosed = deferred<void>();
      let opening = false;
      const allowOpening = deferred<void>();
      const allowStarting = deferred<void>();
      const allowReady = deferred<void>();
      const ticket = randomUUID();
      const sameEmployeeTicket = randomUUID();
      const sameEmployeeStarting = deferred<void>();
      const sameEmployeeReady = deferred<void>();
      let polls = 0;
      let sameEmployeePolls = 0;
      const warmCalls: unknown[] = [],
        births: unknown[] = [],
        documents: string[] = [];
      f.web.on('request', async (request, response) => {
        const address = new URL(request.url!, f.origin);
        const json = (body: unknown) =>
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify(body));
        const html = (body: string) =>
          response
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(body);
        if (address.pathname === '/api/v1/d-entry/native-prewarm') {
          warmCalls.push(await readJson(request));
          if (warmCalls.length === 1 || warmCalls.length === 7)
            return response.writeHead(503).end();
          if (warmCalls.length === 2) {
            response.once('close', () => retryClosed.resolve());
            firstRetry.resolve(response);
            return;
          }
          // The foreground upgrade adds one ticket before switching chats.
          if (warmCalls.length >= 4 && warmCalls.length <= 6)
            return response
              .writeHead(202, { 'content-type': 'application/json' })
              .end(
                JSON.stringify({
                  operationId:
                    warmCalls.length <= 5 ? ticket : sameEmployeeTicket,
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                  pollAfterMs: 1000,
                }),
              );
          if (warmCalls.length === 9) {
            response.once('close', () => supersededClosed.resolve());
            supersededWarmup.resolve(response);
            return;
          }
          return response.writeHead(204).end();
        }
        if (address.pathname === '/api/v1/d-entry/native-prewarm/status') {
          if (request.method !== 'GET') return response.writeHead(404).end();
          if (address.searchParams.get('operationId') === sameEmployeeTicket) {
            if (++sameEmployeePolls === 1) return json({ state: 'starting' });
            sameEmployeeStarting.resolve();
            await sameEmployeeReady.promise;
            return json({ state: 'ready' });
          }
          if (address.searchParams.get('operationId') !== ticket)
            return response.writeHead(404).end();
          if (++polls === 1)
            return json({ state: 'failed', code: 'UPGRADE_OPEN_REQUIRED' });
          if (polls === 2) {
            await allowStarting.promise;
            return json({ state: 'restarting' });
          }
          await allowReady.promise;
          if (polls === 3) return response.writeHead(503).end();
          return json({ state: 'ready' });
        }
        if (
          address.pathname === '/api/v1/sessions' &&
          address.search === '?entry=4.0'
        ) {
          const input = (await readJson(request)) as {
            operationId?: string;
          };
          births.push(input);
          const threadId = input.operationId ?? f.selection.threadId;
          if (input.operationId) f.registerThread(threadId);
          return json({ ...employee, threadId });
        }
        if (address.pathname === '/api/v1/d-entry/identity')
          return json({
            identity: f.selectionIdentity(
              Object.fromEntries(address.searchParams),
            ),
          });
        if (address.pathname === '/chatflow/4.0/document') {
          const scopeId = address.searchParams.get('scopeId')!;
          documents.push(address.searchParams.get('threadId')!);
          return html(`<!doctype html><head><script data-scope-id="${scopeId}">${initialDocumentLifecycle}</script></head>
          <body><div id="chat-sidebar"></div><button id="new">新建对话</button><div data-conversation-content data-content-phase="active"><div data-composer-seat><label>消息<textarea data-composer-input></textarea></label></div></div>
          <script>
            window.publishMount = () => parent.postMessage(${JSON.stringify({ type: pageEditorMounted, scopeId })}, location.origin);
            document.querySelector('#new').onclick = () => parent.postMessage(${JSON.stringify({ type: pageNavigate, scopeId, selection: employee })}, location.origin);
            document.body.dataset.mountReady = 'yes';
          </script>`);
        }
        if (
          address.pathname === '/outer.js' ||
          address.pathname === '/outer.css'
        ) {
          const css = address.pathname.endsWith('.css');
          return response
            .writeHead(200, {
              'content-type': css ? 'text/css' : 'application/javascript',
            })
            .end(
              bundle.outputFiles.find((file) =>
                file.path.endsWith(css ? '.css' : '.js'),
              )!.text,
            );
        }
        if (address.pathname === '/chatflow' && !address.search)
          return response.writeHead(307, { location: '/chatflow/4.0' }).end();
        return html(
          '<!doctype html><link rel="stylesheet" href="/outer.css"><div id="root"></div><script src="/outer.js"></script>',
        );
      });
      const executablePath =
        process.env.ALLRICE_BROWSER_EXECUTABLE ??
        process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE;
      if (!executablePath)
        throw Error('Locked Chromium executable is required');
      const browser: Browser = await require('playwright-core').chromium.launch(
        { executablePath },
      );
      closes.push(() => browser.close());
      const ssr = await browser.newPage({
        viewport: { width: 1440, height: 900 },
      });
      try {
        await ssr.addInitScript(() =>
          Object.defineProperty(document, 'hidden', { get: () => true }),
        );
        await ssr.goto(
          f.origin +
            '/entry-transition-ssr?' +
            new URLSearchParams(f.selection),
        );
        const heading = ssr
          .locator('[data-employee-transition]')
          .getByRole('heading');
        const geometry = () =>
          heading.evaluate((element) => {
            const { x, width } = element.getBoundingClientRect();
            const root = document.documentElement;
            return {
              headingCenter: x + width / 2,
              viewportWidth: root.clientWidth,
              windowWidth: window.innerWidth,
              gutter: getComputedStyle(root).scrollbarGutter,
            };
          });
        const before = await geometry();
        expect(before.viewportWidth).toBe(before.windowWidth);
        expect(before.gutter).toBe('auto');
        expect(before.headingCenter).toBe(before.viewportWidth / 2);
        await ssr.evaluate(() =>
          (
            window as unknown as { hydrateEntryProbe(): void }
          ).hydrateEntryProbe(),
        );
        await ssr.getByRole('dialog', { name: '打开员工工作台' }).waitFor();
        const after = await geometry();
        expect(after).toEqual(before);
        console.info('ENTRY_SSR_CENTER_X', { before, after });
      } finally {
        await ssr.close();
      }
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        reducedMotion: 'no-preference',
      });
      await context.addCookies([
        { name: 'allrice_session', value: sessionToken, url: f.origin },
      ]);
      const page = await context.newPage();
      const status = page.getByRole('status');
      const spinner = status.locator('[data-state="ongoing"]');
      async function assertWaiting(title: string, description: string) {
        await status
          .getByRole('heading', { name: title, exact: true })
          .waitFor();
        expect(
          await status.getByText(description, { exact: true }).isVisible(),
        ).toBe(true);
        expect(await status.getAttribute('aria-atomic')).toBe('true');
        expect(await spinner.getAttribute('aria-hidden')).toBe('true');
      }
      await page.addInitScript(() => {
        if (window.top === window && !sessionStorage.getItem('entry-visible'))
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          });
      });
      await page.goto(
        f.origin + '/chatflow/4.0?' + new URLSearchParams(employee),
      );
      await assertWaiting('正在打开对话', '马上就好。');
      const extensionHint =
        '如果一直打不开，请关闭浏览器扩展或者用无痕窗口再试';
      expect(await page.getByText(extensionHint, { exact: true }).count()).toBe(
        0,
      );
      const animations = () =>
        spinner.evaluate(
          (element) => element.getAnimations({ subtree: true }).length,
        );
      await expect.poll(animations).toBeGreaterThan(0);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect.poll(animations).toBe(0);
      await assertWaiting('正在打开对话', '马上就好。');
      await page.evaluate(
        () => new Promise((painted) => requestAnimationFrame(painted)),
      );
      expect(warmCalls).toEqual([]);
      await page.evaluate(() => {
        sessionStorage.setItem('entry-visible', '1');
        Object.defineProperty(document, 'hidden', { value: false });
        document.dispatchEvent(new Event('visibilitychange'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page
        .getByRole('alert')
        .getByRole('heading', { name: '暂时打不开工作台', exact: true })
        .waitFor();
      expect(
        await page
          .getByRole('alert')
          .getByText(extensionHint, { exact: true })
          .isVisible(),
      ).toBe(true);
      expect(
        await page
          .getByRole('alert')
          .getByText('可以点重试，或者返回员工页。', { exact: true })
          .isVisible(),
      ).toBe(true);
      expect(births).toEqual([]);
      await page.getByRole('button', { name: '重试' }).click();
      const held = await firstRetry.promise;
      await page.getByRole('heading', { name: '正在打开对话' }).waitFor();
      await page.getByRole('button', { name: '取消等待' }).click();
      await retryClosed.promise;
      expect(held.writableFinished).toBe(false);
      expect(births).toEqual([]);
      expect(documents).toEqual([]);
      const watch = f.deps.watch.getMockImplementation()!;
      f.deps.watch.mockImplementationOnce(async () => {
        opening = true;
        await allowOpening.promise;
        return watch();
      });
      try {
        await page.getByRole('button', { name: '继续' }).click();
        await expect.poll(() => opening).toBe(true);
        expect(documents).toEqual([]);
        await page.getByRole('button', { name: '取消等待' }).click();
        expect(
          await page.getByRole('button', { name: '继续' }).isDisabled(),
        ).toBe(true);
      } finally {
        allowOpening.resolve();
      }
      await expect
        .poll(() => page.getByRole('button', { name: '继续' }).isEnabled())
        .toBe(true);
      expect(f.owner.acquirePrincipal).toHaveBeenCalledTimes(2);
      expect(documents).toEqual([]);
      const birthsBeforePolling = births.slice();
      await page.getByRole('button', { name: '继续' }).click();
      try {
        await assertWaiting('正在准备你的工作台', '准备好会自动打开对话。');
        await page
          .getByRole('button', { name: '打开员工', exact: true })
          .waitFor();
        expect(warmCalls).toHaveLength(4);
        await page
          .getByRole('button', { name: '打开员工', exact: true })
          .click();
        allowStarting.resolve();
        await assertWaiting(
          '版本已更新，正在重新启动员工',
          '重启后会继续打开工作台。',
        );
        expect(
          await page.getByRole('button', { name: '取消等待' }).isEnabled(),
        ).toBe(true);
        expect(documents).toEqual([]);
      } finally {
        allowStarting.resolve();
        allowReady.resolve();
      }
      const pollingFailure = page.getByRole('alert');
      await pollingFailure
        .getByRole('heading', { name: '暂时打不开工作台', exact: true })
        .waitFor();
      expect(
        await pollingFailure
          .getByText('可以点重试，或者返回员工页。', { exact: true })
          .isVisible(),
      ).toBe(true);
      expect(
        await page
          .getByRole('link', { name: '返回员工页', exact: true })
          .getAttribute('href'),
      ).toBe('/chatflow/4.0');
      expect(polls).toBe(3);
      expect(warmCalls).toHaveLength(5);
      expect(births).toEqual(birthsBeforePolling);
      await page.getByRole('button', { name: '重试', exact: true }).click();
      async function showEditor(threadId: string) {
        await assertWaiting('工作台已就绪', '正在打开对话。');
        const iframe = page.locator('iframe');
        await iframe.waitFor({ state: 'attached' });
        const currentDocument = () =>
          iframe.evaluate(
            (node) => (node as HTMLIFrameElement).contentDocument?.URL,
          );
        await expect
          .poll(async () => {
            const url = await currentDocument();
            return url && new URL(url, f.origin).searchParams.get('threadId');
          })
          .toBe(threadId);
        const source = new URL((await currentDocument())!, f.origin);
        expect(await iframe.isVisible()).toBe(false);
        const child = page.frameLocator('iframe');
        await child
          .locator('body[data-mount-ready=yes]')
          .evaluate(() =>
            (window as unknown as { publishMount(): void }).publishMount(),
          );
        await iframe.waitFor({ state: 'visible' });
        await child
          .getByRole('textbox', { name: '消息' })
          .fill('第一条工作消息');
        expect(
          await child.getByRole('textbox', { name: '消息' }).inputValue(),
        ).toBe('第一条工作消息');
        const scopeId = source.searchParams.get('scopeId')!;
        expect((await f.invokeThread(scopeId, threadId)).status).toBe(200);
        return scopeId;
      }
      const oldScope = await showEditor(f.selection.threadId);
      const originalFrame = page.locator('iframe');
      await originalFrame.evaluate((node) => {
        (node as HTMLIFrameElement).dataset.retainedFrameProof = 'current';
      });
      expect(polls).toBe(4);
      expect(warmCalls).toHaveLength(5);
      const oldDocument = page.frameLocator('iframe').locator('body');
      const claim = () =>
        oldDocument.evaluate(() =>
          (
            window as unknown as {
              __ALLRICE_EMPLOYEE_DOCUMENT__: { claim(): boolean };
            }
          ).__ALLRICE_EMPLOYEE_DOCUMENT__.claim(),
        );
      const finish = () =>
        oldDocument.evaluate(() => {
          (
            window as unknown as {
              __ALLRICE_EMPLOYEE_DOCUMENT__: { finish(state: 'closed'): void };
            }
          ).__ALLRICE_EMPLOYEE_DOCUMENT__.finish('closed');
        });
      expect(await claim()).toBe(true);
      await page
        .frameLocator('iframe')
        .getByRole('button', { name: '新建对话' })
        .click();
      await expect.poll(() => warmCalls.length).toBe(6);
      expect(births).toEqual([{ selection: employee }]);
      expect(documents).toEqual([f.selection.threadId]);
      expect(new URL(page.url()).searchParams.get('threadId')).toBe(
        f.selection.threadId,
      );
      await finish();
      await page.waitForURL((url) => url.searchParams.has('new'));
      const next = new URL(page.url()).searchParams.get('new')!;
      expect(next).not.toBe(f.selection.threadId);
      try {
        await sameEmployeeStarting.promise;
        await assertWaiting('正在打开对话', '马上就好。');
        expect(
          await page.getByRole('heading', { name: '正在启动工作台' }).count(),
        ).toBe(0);
        expect(documents).toEqual([f.selection.threadId]);
      } finally {
        sameEmployeeReady.resolve();
      }
      const newScope = await showEditor(next);
      expect(newScope).not.toBe(oldScope);
      expect(
        await originalFrame.getAttribute('data-retained-frame-proof'),
      ).toBe('current');
      expect(
        (await f.invokeThread(oldScope, f.selection.threadId)).status,
      ).toBe(404);
      expect(
        (await f.invokeThread(newScope, f.selection.threadId)).status,
      ).toBe(404);
      expect(new URL(page.url()).searchParams.get('threadId')).toBe(next);
      expect(births).toEqual([
        { selection: employee },
        { selection: employee, operationId: next },
      ]);
      expect(warmCalls).toEqual(
        [employee, employee, employee, f.selection, f.selection, employee].map(
          (selection, index) => ({
            selection,
            trigger: index === 4 ? 'open' : 'page',
          }),
        ),
      );
      expect(documents).toEqual([f.selection.threadId, next]);

      await page
        .frameLocator('iframe')
        .getByRole('button', { name: '新建对话' })
        .click();
      await page
        .getByRole('alert')
        .getByRole('heading', { name: '暂时打不开工作台', exact: true })
        .waitFor();
      expect(births).toHaveLength(2);

      await page.evaluate(() => history.back());
      await page.waitForURL((url) => url.searchParams.get('threadId') === next);
      await showEditor(next);
      expect(births).toHaveLength(2);
      expect(warmCalls.slice(6)).toEqual([
        { selection: employee, trigger: 'page' },
        { selection: { ...employee, threadId: next }, trigger: 'page' },
      ]);

      expect(await claim()).toBe(true);
      try {
        await page
          .frameLocator('iframe')
          .getByRole('button', { name: '新建对话' })
          .click();
        const waiting = await supersededWarmup.promise;
        await page.evaluate(() => history.back());
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === f.selection.threadId,
        );
        await supersededClosed.promise;
        expect(waiting.writableFinished).toBe(false);
        expect(births).toHaveLength(2);
      } finally {
        await finish();
      }
      await showEditor(f.selection.threadId);
      expect(warmCalls.slice(8)).toEqual([
        { selection: employee, trigger: 'page' },
        { selection: f.selection, trigger: 'page' },
      ]);
      expect(births).toHaveLength(2);

      const returnPage = await context.newPage();
      await returnPage.route('**/api/v1/d-entry/native-prewarm', (route) =>
        route.fulfill({ status: 503 }),
      );
      await returnPage.goto(
        f.origin + '/chatflow/4.0?' + new URLSearchParams(employee),
      );
      const back = returnPage.getByRole('link', {
        name: '返回员工页',
        exact: true,
      });
      await back.press('Enter');
      await returnPage.waitForURL(
        (url) => url.pathname === '/chatflow/4.0' && !url.search,
      );
      await returnPage.close();

      for (const [code, title] of [
        [400, '暂时打不开这条对话'],
        [401, '请重新登录'],
        [403, '当前请求未获授权'],
        [404, '暂时打不开这条对话'],
      ] as const) {
        const unavailable = await context.newPage();
        try {
          await unavailable.route('**/api/v1/d-entry/native-prewarm', (route) =>
            route.fulfill({ status: code }),
          );
          await unavailable.goto(
            f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection),
          );
          const signIn = code === 401;
          await unavailable
            .getByRole('alert')
            .getByRole('heading', {
              name: title,
              exact: true,
            })
            .waitFor();
          if (code !== 403)
            expect(
              await unavailable
                .getByRole('link', {
                  name: signIn ? '重新登录' : '返回员工页',
                  exact: true,
                })
                .getAttribute('href'),
            ).toBe(signIn ? '/login?next=%2Fchatflow%2F4.0' : '/chatflow/4.0');
          expect(
            await unavailable.getByText(extensionHint, { exact: true }).count(),
          ).toBe(0);
          expect(await unavailable.locator('iframe').count()).toBe(0);
        } finally {
          await unavailable.close();
        }
      }

      for (const source of ['new-thread', 'identity'] as const) {
        const mismatchedEntry = await context.newPage();
        try {
          await mismatchedEntry.route(
            '**/api/v1/d-entry/native-prewarm',
            (route) => route.fulfill({ status: 204 }),
          );
          const anotherThreadId = randomUUID();
          const query = new URLSearchParams(employee);
          if (source === 'new-thread') {
            query.set('new', randomUUID());
            await mismatchedEntry.route(
              (url) =>
                url.pathname === '/api/v1/sessions' &&
                url.search === '?entry=4.0',
              (route) =>
                route.fulfill({
                  json: { ...employee, threadId: anotherThreadId },
                }),
            );
          } else {
            query.set('threadId', f.selection.threadId);
            await mismatchedEntry.route(
              '**/api/v1/d-entry/identity?*',
              (route) =>
                route.fulfill({
                  json: {
                    identity: {
                      ...f.selectionIdentity(f.selection),
                      threadId: anotherThreadId,
                    },
                  },
                }),
            );
          }
          await mismatchedEntry.goto(f.origin + '/chatflow/4.0?' + query);
          await mismatchedEntry
            .getByRole('alert')
            .getByRole('heading', {
              name: '暂时打不开这条对话',
              exact: true,
            })
            .waitFor();
          expect(await mismatchedEntry.locator('iframe').count()).toBe(0);
        } finally {
          await mismatchedEntry.close();
        }
      }

      const stalledDocument = await context.newPage();
      const waitingDocument = deferred<URL>();
      const releaseDocument = deferred<void>();
      await stalledDocument.route('**/api/v1/d-entry/native-prewarm', (route) =>
        route.fulfill({ status: 204 }),
      );
      await stalledDocument.route(
        '**/chatflow/4.0/document?*',
        async (route) => {
          waitingDocument.resolve(new URL(route.request().url()));
          await releaseDocument.promise;
          await route.abort().catch(() => {});
        },
      );
      try {
        await stalledDocument.goto(
          f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection),
          { waitUntil: 'domcontentloaded' },
        );
        const documentUrl = await waitingDocument.promise;
        const scopeId = documentUrl.searchParams.get('scopeId')!;
        expect(
          (await f.invokeThread(scopeId, f.selection.threadId)).status,
        ).toBe(200);
        await stalledDocument.getByRole('button', { name: '取消等待' }).click();
        const resume = stalledDocument.getByRole('button', { name: '继续' });
        await expect.poll(() => resume.isEnabled()).toBe(true);
        expect(
          (await f.invokeThread(scopeId, f.selection.threadId)).status,
        ).toBe(404);
        expect(await stalledDocument.locator('iframe').count()).toBe(0);
      } finally {
        releaseDocument.resolve();
        await stalledDocument.close();
      }

      const stalledClose = await context.newPage();
      try {
        await stalledClose.route('**/api/v1/d-entry/native-prewarm', (route) =>
          route.fulfill({ status: 204 }),
        );
        await stalledClose.clock.install();
        await stalledClose.goto(
          f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection),
        );
        const child = stalledClose.frameLocator('iframe');
        const body = child.locator('body[data-mount-ready=yes]');
        await body.evaluate((_, type) => {
          const owner = Reflect.get(window, '__ALLRICE_EMPLOYEE_DOCUMENT__');
          owner.claim();
          parent.postMessage({ type, scopeId: owner.scopeId }, location.origin);
        }, pageClosing);
        const failure = stalledClose.getByRole('heading', {
          name: '暂时打不开工作台',
          exact: true,
        });
        await failure.waitFor();
        expect(
          await stalledClose.getByRole('button', { name: '重试' }).isDisabled(),
        ).toBe(true);
        await stalledClose.clock.fastForward(10_000);
        await stalledClose
          .getByRole('heading', { name: '正在结束上一次连接' })
          .waitFor();
        await stalledClose.clock.fastForward(50_000);
        await stalledClose
          .getByRole('alert')
          .getByText('无法确认旧连接已关闭。')
          .waitFor();
        expect(
          await stalledClose.getByRole('button', { name: '重试' }).count(),
        ).toBe(0);
        await body.evaluate(() =>
          Reflect.get(window, '__ALLRICE_EMPLOYEE_DOCUMENT__').finish('closed'),
        );
        await failure.waitFor();
        await expect
          .poll(() =>
            stalledClose.getByRole('button', { name: '重试' }).isEnabled(),
          )
          .toBe(true);
      } finally {
        await stalledClose.close();
      }

      const disconnected = await context.newPage();
      const pageSocket = deferred<Duplex>();
      const capture = (_request: IncomingMessage, socket: Duplex) =>
        pageSocket.resolve(socket);
      f.web.once('upgrade', capture);
      try {
        await disconnected.route('**/api/v1/d-entry/native-prewarm', (route) =>
          route.fulfill({ status: 204 }),
        );
        const url =
          f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection);
        const markReady = () =>
          disconnected
            .frameLocator('iframe')
            .locator('body[data-mount-ready=yes]')
            .evaluate(() => {
              Reflect.get(window, 'publishMount')();
              return Reflect.get(window, '__ALLRICE_EMPLOYEE_DOCUMENT__')
                .scopeId as string;
            });
        await disconnected.goto(url);
        const socket = await pageSocket.promise;
        const oldScope = await markReady();
        await disconnected.locator('iframe').waitFor({ state: 'visible' });
        const before = documents.length;
        await disconnected.evaluate(() => {
          document.documentElement.dataset.oldDocument = 'yes';
        });

        // A close in progress still needs the real closed/end exchange.
        socket.pause(); // keep the close request from reaching the Worker
        await disconnected
          .frameLocator('iframe')
          .locator('body')
          .evaluate((_, type) => {
            const owner = Reflect.get(window, '__ALLRICE_EMPLOYEE_DOCUMENT__');
            owner.claim();
            parent.postMessage(
              { type, scopeId: owner.scopeId },
              location.origin,
            );
            owner.finish('closed');
          }, pageClosing);
        await disconnected
          .getByRole('heading', { name: '暂时打不开工作台' })
          .waitFor();
        socket.destroy();
        await disconnected
          .getByRole('alert')
          .getByText('无法确认旧连接已关闭。', { exact: true })
          .waitFor();
        expect(
          await disconnected.getByRole('button', { name: '重试' }).count(),
        ).toBe(0);
        expect(documents).toHaveLength(before);

        const reload = disconnected.getByRole('button', {
          name: '刷新页面',
          exact: true,
        });
        expect(await reload.count()).toBe(1);
        await reload.click();
        await disconnected.waitForSelector('html:not([data-old-document])');
        expect(disconnected.url()).toBe(url);
        expect(await markReady()).not.toBe(oldScope);
        await disconnected.locator('iframe').waitFor({ state: 'visible' });
        expect(documents).toHaveLength(before + 1);
      } finally {
        f.web.off('upgrade', capture);
        await disconnected.close();
      }

      const firstStart = await context.newPage();
      try {
        const { organizationId, personId, employeeVersionId } = f.identity;
        let payload: Record<string, unknown> | undefined;
        await firstStart.route(
          '**/api/v1/employee-instances',
          async (route) => {
            expect(route.request().method()).toBe('POST');
            expect(route.request().headers()['x-allrice-organization-id']).toBe(
              organizationId,
            );
            expect(route.request().headers()['x-allrice-workspace-id']).toBe(
              workspaceId,
            );
            payload = route.request().postDataJSON();
            const version = { kind: 'tenant_version', employeeVersionId };
            const now = new Date().toISOString();
            await route.fulfill({
              status: 201,
              json: {
                instance: {
                  id: employeeInstanceId,
                  assignmentId: employeeInstanceId,
                  organizationId,
                  workspaceId,
                  ownerId: personId,
                  kind: 'custom',
                  revision: 1,
                  profile: payload?.profile,
                  source: version,
                  creationSource: version,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            });
          },
        );
        const previousBirths = births.length;
        await firstStart.goto(f.origin + '/chatflow');
        await firstStart
          .getByRole('heading', { name: '新建你的第一个员工', exact: true })
          .waitFor();
        await firstStart
          .getByText('给员工起个名字，建好后就能打开工作台。', { exact: true })
          .waitFor();
        const create = firstStart.getByRole('button', {
          name: '创建员工',
          exact: true,
        });
        await create.click();
        const dialog = firstStart.getByRole('dialog', {
          name: '创建 AI 员工',
          exact: true,
        });
        await dialog.locator('[data-employee-name]').waitFor();
        await firstStart.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        expect(
          await create.evaluate((button) => button === document.activeElement),
        ).toBe(true);
        await create.click();
        await dialog
          .getByPlaceholder('例如：文案专家、财务专员', { exact: true })
          .fill('文案专家');
        await dialog
          .getByRole('button', { name: '确认创建', exact: true })
          .click();
        await firstStart.waitForURL(
          (url) =>
            url.pathname === '/chatflow/4.0' &&
            url.searchParams.get('employeeInstanceId') === employeeInstanceId,
        );
        const frame = firstStart.frameLocator('iframe');
        await frame
          .locator('body[data-mount-ready=yes]')
          .evaluate(() =>
            (window as unknown as { publishMount(): void }).publishMount(),
          );
        await frame.getByRole('textbox', { name: '消息' }).waitFor();
        expect(births.slice(previousBirths)).toEqual([{ selection: employee }]);
        expect(payload).toMatchObject({
          workspaceId,
          profile: { name: '文案专家' },
        });
        expect(payload).not.toHaveProperty('assignmentId');
        expect(payload).toHaveProperty('expectedOwnerId', f.identity.personId);
      } finally {
        await firstStart.close();
      }

      await exerciseMultiEmployeeNavigation(browser, f.origin, f.identity);
      await page.route('**/api/v1/auth/session', (route) =>
        route.fulfill({ status: 401 }),
      );
      await page.route(f.origin + '/chatflow/4.0', (route) =>
        route.fulfill({ status: 307, headers: { location: '/login' } }),
      );
      await page.route('**/login', (route) =>
        route.fulfill({ body: 'synthetic login' }),
      );
      // An external withdrawal can coincide with an expired login in
      // another page. The still-signed-in page must stop on the denial
      // without automatically opening a different employee or thread.
      const archivedSelection = await context.newPage();
      archivedSelection.setDefaultTimeout(8_000);
      try {
        await archivedSelection.route('**/api/v1/auth/session', (route) =>
          route.fulfill({ json: { context: f.context } }),
        );
        await archivedSelection.route(
          '**/api/v1/d-entry/native-prewarm',
          (route) => route.fulfill({ status: 204 }),
        );
        const target = new URLSearchParams(f.selection);
        await archivedSelection.goto(f.origin + '/chatflow/4.0?' + target);
        const frame = archivedSelection.frameLocator('iframe');
        await frame
          .locator('body[data-mount-ready=yes]')
          .evaluate(() =>
            (window as unknown as { publishMount(): void }).publishMount(),
          );
        await frame.getByRole('textbox', { name: '消息' }).waitFor();
        await archivedSelection.route(
          '**/api/v1/d-entry/identity?**',
          (route) => route.fulfill({ status: 404 }),
        );
        f.identityRevoked.abort(new DataAccessError('authorization_denied'));
        await page.waitForURL(f.origin + '/login', { timeout: 8_000 });
        await archivedSelection
          .getByRole('heading', { name: '当前请求未获授权' })
          .waitFor();
        expect(new URL(archivedSelection.url()).searchParams.toString()).toBe(
          target.toString(),
        );
        expect(await archivedSelection.locator('iframe:visible').count()).toBe(
          0,
        );
      } finally {
        await archivedSelection.close();
      }
    },
  );
});
