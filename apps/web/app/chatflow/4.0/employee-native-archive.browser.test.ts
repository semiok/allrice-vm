import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type {
  Browser,
  Request as BrowserRequest,
} from '../../../../worker/node_modules/playwright-core/index.js';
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
  pageCompletion,
  pageDirectoryChanged,
  pageDirectoryRefresh,
  pageEditorMounted,
  pageNavigate,
  pageNativeThreadRegistered,
  pageNativeThreadSelected,
  type ActiveSessionArchiveHost,
} from '../../../lib/d-entry/page-messages';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('4.0 archive while viewing a session', () => {
  it.each([
    'existing',
    'new',
    'receipt-first',
    'history-new',
    'rejected',
    'signed-out',
    'unconfirmed',
    'directory-sync',
  ])(
    'reconciles retained sidebars and session archive handoffs (%s)',
    { timeout: 60_000 },
    async (replacement) => {
      const f = await fixture();
      const { organizationId, personId, employeeVersionId } = f.identity;
      const employee = {
        workspaceId: f.selection.workspaceId,
        employeeInstanceId: f.selection.employeeInstanceId,
      };
      const current = randomUUID();
      const next = randomUUID();
      const directorySync = replacement === 'directory-sync';
      const loginSessionId = randomUUID();
      const receiptFirst = replacement === 'receipt-first';
      const historyNew = replacement === 'history-new';
      const existing = replacement === 'existing' || receiptFirst;
      const remaining = replacement !== 'new' && !historyNew;
      const stamp = '2026-11-28T00:00:00.000Z';
      const session = (id: string, title: string) => ({
        ...employee,
        id,
        organizationId,
        ownerId: personId,
        employeeAssignmentId: employee.employeeInstanceId,
        employeeVersionId,
        title,
        visibility: 'private',
        createdAt: stamp,
        updatedAt: stamp,
        archivedAt: null,
      });
      const original = session(current, '当前对话');
      const successor = session(next, existing ? '已有对话' : '新建对话');
      const archive = { ...original, archivedAt: stamp };
      const colleagues =
        existing || historyNew || replacement === 'new' || directorySync
          ? (directorySync ? ['审稿助手'] : ['审稿助手', '资料助手']).map(
              (name) => ({
                name,
                employeeInstanceId: randomUUID(),
                threadId: randomUUID(),
              }),
            )
          : [];
      const initialDocuments = [
        current,
        ...colleagues.map((row) => row.threadId),
      ];
      const newEmployee = {
        id: randomUUID(),
        assignmentId: randomUUID(),
        organizationId,
        workspaceId: employee.workspaceId,
        ownerId: personId,
        kind: 'custom',
        revision: 1,
        profile: { name: '暖槽新助手' },
        creationSource: { kind: 'tenant_version', employeeVersionId },
        source: { kind: 'tenant_version', employeeVersionId },
        createdAt: stamp,
        updatedAt: stamp,
        archivedAt: null as string | null,
      };
      const forNewEmployee = (title: string) => ({
        ...session(randomUUID(), title),
        employeeInstanceId: newEmployee.id,
        employeeAssignmentId: newEmployee.assignmentId,
        archivedAt: null as string | null,
      });
      const firstNewSession = forNewEmployee('新员工首条会话');
      let newSession = forNewEmployee('待改名会话');
      let employeeCreated = false;
      let firstThreadRegistered = false;
      const allowFirstRoot = deferred<void>();
      const allowNewDocument = deferred<void>();
      const allowEmployeeArchiveReceipt = deferred<void>();
      let sessionCreated = false;
      let currentLogin = loginSessionId;
      const sockets: (string | null)[] = [];
      const directoryNotices = new Map<string, () => void>();
      const withdrawEmployees = new Map<string, () => Promise<void>>();
      const directoryRequests: string[] = [];
      let holdOriginalRead = false;
      let heldOriginalRead: BrowserRequest | undefined;
      const originalReadCancelled = deferred<void>();
      const originalReadStarted = deferred<void>();
      const releaseOriginalRead = deferred<void>();
      let holdReplacementRead = false;
      const replacementReadStarted = deferred<void>();
      const releaseReplacementRead = deferred<void>();
      const closedThreads: (string | null)[] = [];
      let archived = false;
      let created = false;
      const documents: string[] = [];
      const employeeEntryRequests: unknown[] = [];
      const allowPatchReply = deferred<void>();
      const patchStarted = deferred<void>();
      const withdrawal = deferred<() => Promise<void>>();
      const finishRemoteClose = deferred<() => Promise<void>>();
      const identityRechecked = deferred<void>();
      const replacementPrewarm = deferred<void>();
      const finalLoginRequested = deferred<void>();
      const allowFinalLogin = deferred<void>();
      let localCloseReleased = false;
      const require = createRequire(
        new URL(
          '../../../../../packages/dsh-web-composition/package.json',
          import.meta.url,
        ),
      );
      const bundle: { outputFiles: { path: string; text: string }[] } =
        await require('esbuild').build({
          stdin: {
            contents: `
              import { createRoot } from 'react-dom/client';
              import { useState, useSyncExternalStore } from 'react';
              import { EmployeeNativePage } from './app/chatflow/4.0/employee-native-page';
              import { useEmployeeSidebarManagement } from './app/chatflow/4.0/employee-sidebar-management';
              import { EmployeeCreateDialog } from './app/chatflow/employee-create-dialog';
              import { EmployeeSidebarView } from './app/chatflow/employee-sidebar-view';
              import { installEmployeeProductOwner } from '../../packages/dsh-web-composition/src/employee-product-owner';
              const app = document.getElementById('app');
              if (!app) {
                createRoot(document.getElementById('root')).render(
                  <EmployeeNativePage prepare query={location.search.slice(1)} />);
              } else {
                const owner = window.__ALLRICE_EMPLOYEE_DOCUMENT__;
                window.__ALLRICE_D_ENTRY_LIFETIME__ = owner.signal;
                window.finishFixtureClose = () => owner.finish('closed');
                owner.claim();
                addEventListener('message', (event) => {
                  if (event.source === parent && event.origin === location.origin &&
                      event.data?.type === ${JSON.stringify(pageCompletion)} &&
                      event.data.scopeId === owner.scopeId && event.data.state === 'closed')
                    document.body.dataset.remoteClosed = 'yes';
                });
                owner.signal.addEventListener('abort', () => {
                  parent.postMessage({ type: ${JSON.stringify(pageClosing)}, scopeId: owner.scopeId }, location.origin);
                  document.body.dataset.authorityRevoked = 'yes';
                  if (${directorySync}) owner.finish('closed');
                }, { once: true });
                const root = createRoot(app);
                function Sidebar({ port }) {
                  const snapshot = useSyncExternalStore(port.subscribe, port.getSnapshot);
                  const [creating, setCreating] = useState(false);
                  const management = useEmployeeSidebarManagement(snapshot?.tree.workspace ?? null, port.management);
                  if (!snapshot || !management) return null;
                  return <>
                    <div id="chat-sidebar"><EmployeeSidebarView {...snapshot.tree} archive={management.archive} collapsed={false}/></div>
                    <button onClick={management.openArchive}>查看归档</button>
                    {management.overlays}
                    {management.archive.error && <p role="alert">{management.archive.error}</p>}
                    {${directorySync} && <>
                      <button onClick={() => setCreating(true)}>创建员工</button>
                      {creating && <EmployeeCreateDialog {...port.createEmployee} personal
                        onClose={() => setCreating(false)}
                        onCreated={(instance) => {
                          setCreating(false);
                          port.createEmployee.onCreated(instance);
                        }} />}
                      <button onClick={async () => {
                        const receipt = await fetch('/fixture/new-native-thread', { method: 'POST' }).then((response) => response.json());
                        document.dispatchEvent(new CustomEvent(${JSON.stringify(pageNativeThreadRegistered)}, {
                          detail: { ...receipt, scopeId: owner.scopeId, resourceScopeId: owner.scopeId },
                        }));
                      }}>夹具登记原生会话</button>
                      {[true, false].map((archived) => <button key={String(archived)} onClick={async () => {
                        const { instance } = await fetch('/fixture/archive-employee', {
                          method: 'PATCH',
                          body: JSON.stringify({ archived }),
                        }).then((response) => response.json());
                        port.management.onEmployeeChanged(instance);
                      }}>{archived ? '夹具归档新员工' : '夹具恢复新员工'}</button>)}
                    </>}
                    <div data-conversation-content data-content-phase="active"><div data-composer-seat><label>消息<input data-composer-input /></label></div></div>
                  </>;
                }
                installEmployeeProductOwner({ effect() {}, inject() {}, provide(name, port) {
                  if (name !== 'allriceEmployeeSidebar') return;
                  root.render(<Sidebar port={port}/>);
                  parent.postMessage({ type: ${JSON.stringify(pageEditorMounted)}, scopeId: owner.scopeId }, location.origin);
                }});
              }`,
            resolveDir: join(process.cwd(), 'apps/web'),
            loader: 'tsx',
          },
          bundle: true,
          write: false,
          outdir: '/archive-active-test',
          jsx: 'automatic',
          loader: {
            '.woff': 'dataurl',
            '.woff2': 'dataurl',
            '.ttf': 'dataurl',
          },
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
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      await context.addCookies([
        { name: 'allrice_session', value: sessionToken, url: f.origin },
      ]);
      if (receiptFirst || directorySync)
        await context.addInitScript(
          ({ key, employeeIds }) => {
            if (location.pathname === '/chatflow/4.0/document')
              localStorage.setItem(
                key,
                JSON.stringify(
                  Object.fromEntries(employeeIds.map((id) => [id, true])),
                ),
              );
          },
          {
            key: `allrice.employee-tree.v1:${organizationId}:${employee.workspaceId}:${personId}`,
            employeeIds: [employee.employeeInstanceId, newEmployee.id],
          },
        );
      try {
        // Exercise the real carrier client with each receipt ordering.
        await context.routeWebSocket(
          /\/api\/v1\/d-entry\/native-mux\?/,
          (socket) => {
            const threadId = new URL(socket.url()).searchParams.get('threadId');
            const scopeId = randomUUID();
            sockets.push(threadId);
            let streamId: string;
            const send = (value: object) =>
              socket.send(JSON.stringify({ streamId, ...value }));
            const close = async () => {
              closedThreads.push(threadId);
              send({ type: 'item', value: { type: 'closed', scopeId } });
              send({ type: 'end' });
              await socket.close({ code: 1000 });
            };
            socket.onMessage((raw) => {
              const packet = JSON.parse(raw.toString());
              if (packet.type === 'open') {
                streamId = packet.streamId;
                if (threadId === firstNewSession.id)
                  firstThreadRegistered = true;
                if (threadId) {
                  directoryNotices.set(threadId, () =>
                    send({
                      type: 'item',
                      value: { type: 'directory-changed', scopeId },
                    }),
                  );
                  withdrawEmployees.set(threadId, async () => {
                    send({ type: 'item', value: { type: 'revoked', scopeId } });
                    await close();
                  });
                }
                send({
                  type: 'item',
                  value: {
                    type: 'opened',
                    scopeReference: { scopeId },
                    bindingRef: 'test-owner',
                  },
                });
                if (threadId === current)
                  withdrawal.resolve(async () => {
                    send({ type: 'item', value: { type: 'revoked', scopeId } });
                    if (replacement === 'new') finishRemoteClose.resolve(close);
                    else await close();
                  });
              } else if (
                packet.type === 'end' &&
                !(receiptFirst && threadId === current)
              )
                void close();
            });
          },
        );
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        const browserErrors: string[] = [];
        page.on('pageerror', (error) => browserErrors.push(error.message));
        await page.addInitScript((completion) => {
          if (window !== window.top) return;
          addEventListener('message', ({ data, origin }) => {
            if (
              origin === location.origin &&
              data?.type === completion &&
              data.state === 'closed'
            )
              document.documentElement.dataset.fixtureLocalClosed = 'yes';
          });
          new MutationObserver(() => {
            const visibleFailure = [...document.querySelectorAll('h1')].some(
              (heading) =>
                heading.textContent === '暂时打不开工作台' &&
                heading.getClientRects().length > 0 &&
                getComputedStyle(heading).visibility === 'visible',
            );
            if (visibleFailure)
              document.documentElement.dataset.fixtureWorkbenchFailed = 'yes';
          }).observe(document, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
          });
        }, pageCompletion);
        const patchFailures: string[] = [];
        const archivePath = '/api/v1/sessions/' + current;
        page.on('requestfailed', (request) => {
          if (request === heldOriginalRead) originalReadCancelled.resolve();
          if (
            new URL(request.url()).pathname === archivePath &&
            request.method() === 'PATCH'
          )
            patchFailures.push(request.failure()!.errorText);
        });
        await page.route('**/chatflow/4.0?**', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><link rel="stylesheet" href="/archive.css"><div id="root"></div><script src="/archive.js"></script>',
          }),
        );
        await page.route('**/chatflow/4.0', (route) =>
          route.fulfill({ body: '已退出当前工作台' }),
        );
        await page.route(/\/archive\.(?:js|css)$/, (route) => {
          const file = bundle.outputFiles.find(({ path }) =>
            route
              .request()
              .url()
              .endsWith(path.endsWith('.js') ? '.js' : '.css'),
          )!;
          return route.fulfill({
            contentType: file.path.endsWith('.js')
              ? 'application/javascript'
              : 'text/css',
            body: file.text,
          });
        });
        await page.route('**/api/v1/d-entry/native-prewarm', (route) => {
          const { selection } = route.request().postDataJSON();
          if (!selection.threadId && archived) replacementPrewarm.resolve();
          return route.fulfill({ status: 204 });
        });
        await page.route('**/api/v1/d-entry/identity?**', (route) => {
          const query = new URL(route.request().url()).searchParams;
          if (query.get('access') === 'execute') {
            if (
              query.get('threadId') === current &&
              replacement === 'unconfirmed'
            ) {
              identityRechecked.resolve();
              return route.fulfill({ status: 404 });
            }
            if (replacement !== 'unconfirmed') identityRechecked.resolve();
            if (archived && query.get('threadId') === current)
              return route.fulfill({ status: 404 });
          }
          if (archived && replacement === 'signed-out')
            return route.fulfill({ status: 401 });
          return route.fulfill({
            json: {
              identity: {
                ...f.identity,
                employeeInstanceId: query.get('employeeInstanceId'),
                threadId: query.get('threadId'),
              },
            },
          });
        });
        await page.route('**/api/v1/auth/session', async (route) => {
          if (receiptFirst && localCloseReleased) {
            finalLoginRequested.resolve();
            await allowFinalLogin.promise;
          }
          return route.fulfill({
            json: {
              context: { actor: { id: personId }, sessionId: currentLogin },
            },
          });
        });
        await page.route('**/api/v1/sessions?**', async (route) => {
          if (route.request().method() === 'POST') {
            employeeEntryRequests.push(route.request().postDataJSON());
            if (directorySync) {
              const selection = route.request().postDataJSON().selection;
              expect(selection.employeeInstanceId).toBe(newEmployee.id);
              await allowFirstRoot.promise;
              return route.fulfill({
                json: { ...selection, threadId: firstNewSession.id },
              });
            }
            if (replacement === 'new' || historyNew) created = true;
            return route.fulfill({ json: { ...employee, threadId: next } });
          }
          const query = new URL(route.request().url()).searchParams;
          expect(query.get('entry')).toBe('4.0');
          expect(query.get('archived')).toBe('only');
          return route.fulfill({
            json: {
              sessions: directorySync
                ? newSession.archivedAt
                  ? [newSession]
                  : []
                : archived
                  ? [archive]
                  : [],
              nextCursor: null,
            },
          });
        });
        await page.route('**/api/v1/employee-instances?**', (route) =>
          route.fulfill({
            json: { instances: [] },
          }),
        );
        await page.route('**' + archivePath + '?**', async (route) => {
          const request = route.request();
          expect(request.method()).toBe('PATCH');
          expect(
            Object.fromEntries(new URL(request.url()).searchParams),
          ).toEqual({ ...employee, entry: '4.0' });
          expect(request.postDataJSON()).toEqual({ archived: true });
          patchStarted.resolve();
          if (replacement === 'rejected') {
            await allowPatchReply.promise;
            return route.fulfill({
              status: 409,
              json: { error: { code: 'CONFLICT', message: '归档状态已变化' } },
            });
          }
          if (replacement === 'unconfirmed')
            return route.fulfill({
              status: 503,
              json: { error: { message: '未取得归档回执' } },
            });
          archived = true;
          if (!receiptFirst) await (await withdrawal.promise)();
          await allowPatchReply.promise;
          await route.fulfill({ json: { session: archive } });
        });
        const readDirectory = () => ({
          ...employee,
          organizationId,
          viewerId: personId,
          employees: [
            {
              id: employee.employeeInstanceId,
              isDefault: false,
              currentVersion: {
                id: employeeVersionId,
                manifest: { name: '文案助手' },
              },
            },
            ...(employeeCreated && !newEmployee.archivedAt
              ? [
                  {
                    id: newEmployee.assignmentId,
                    instanceId: newEmployee.id,
                    isDefault: false,
                    currentVersion: {
                      id: employeeVersionId,
                      manifest: { name: newEmployee.profile.name },
                    },
                  },
                ]
              : []),
            ...colleagues.map((row) => ({
              id: row.employeeInstanceId,
              isDefault: false,
              currentVersion: {
                id: employeeVersionId,
                manifest: { name: row.name },
              },
            })),
          ],
          sessions: [
            ...colleagues.map((row) => ({
              ...session(row.threadId, row.name + '的对话'),
              employeeInstanceId: row.employeeInstanceId,
              employeeAssignmentId: row.employeeInstanceId,
            })),
            ...(!archived ? [original] : []),
            ...(remaining || created ? [successor] : []),
            ...(firstThreadRegistered && !newEmployee.archivedAt
              ? [firstNewSession]
              : []),
            ...(sessionCreated &&
            !newSession.archivedAt &&
            !newEmployee.archivedAt
              ? [newSession]
              : []),
          ],
        });
        if (directorySync) {
          await page.route('**/api/v1/workspace?**', async (route) => {
            const headers = route.request().headers();
            expect(headers['x-allrice-expected-viewer-id']).toBe(personId);
            expect(headers['x-allrice-expected-session-id']).toBe(
              loginSessionId,
            );
            const query = new URL(route.request().url()).searchParams;
            const id = query.get('employeeInstanceId')!;
            expect(query.get('entry')).toBe('4.0');
            directoryRequests.push(id);
            if (currentLogin !== loginSessionId)
              return route.fulfill({ status: 401 });
            const directory = readDirectory();
            if (holdOriginalRead && id === employee.employeeInstanceId) {
              holdOriginalRead = false;
              heldOriginalRead = route.request();
              originalReadStarted.resolve();
              await releaseOriginalRead.promise;
              // A later invalidation may already have cancelled this request.
              await route.fulfill({ json: directory }).catch(() => {});
              return;
            }
            if (holdReplacementRead && id === employee.employeeInstanceId) {
              holdReplacementRead = false;
              replacementReadStarted.resolve();
              await releaseReplacementRead.promise;
            }
            await route.fulfill({ json: directory });
          });
          await page.route('**/api/v1/employee-instances', (route) => {
            expect(route.request().method()).toBe('POST');
            expect(route.request().postDataJSON().profile.name).toBe(
              newEmployee.profile.name,
            );
            employeeCreated = true;
            return route.fulfill({ json: { instance: newEmployee } });
          });
          await page.route('**/fixture/new-native-thread', (route) => {
            sessionCreated = true;
            return route.fulfill({
              json: { thread: newSession, nativeSessionId: randomUUID() },
            });
          });
          await page.route('**/fixture/archive-employee', async (route) => {
            const { archived } = route.request().postDataJSON();
            newEmployee.archivedAt = archived ? stamp : null;
            if (archived) {
              await withdrawEmployees.get(firstNewSession.id)!();
              await allowEmployeeArchiveReceipt.promise;
            }
            return route.fulfill({ json: { instance: newEmployee } });
          });
          await page.route(
            '**/api/v1/sessions/' + newSession.id + '?**',
            (route) => {
              const change = route.request().postDataJSON() as {
                title?: string;
                archived?: boolean;
              };
              if (change.title)
                newSession = { ...newSession, title: change.title };
              if (change.archived !== undefined)
                newSession = {
                  ...newSession,
                  archivedAt: change.archived ? stamp : null,
                };
              return route.fulfill({ json: { session: newSession } });
            },
          );
        }
        await page.route('**/chatflow/4.0/document?**', async (route) => {
          const query = new URL(route.request().url()).searchParams;
          const scopeId = query.get('scopeId')!;
          const threadId = query.get('threadId')!;
          const employeeInstanceId = query.get('employeeInstanceId')!;
          documents.push(threadId);
          if (threadId === firstNewSession.id) await allowNewDocument.promise;
          return route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><meta charset="utf-8">
              <script data-scope-id="${scopeId}">${initialDocumentLifecycle}</script>
              <link rel="stylesheet" href="/archive.css">
              <div id="app" data-native-session-id="root-${threadId}"
                data-scope-id="${scopeId}" data-thread-id="${threadId}"
                ${directorySync ? 'data-login-session-id="' + loginSessionId + '"' : ''}
                data-organization-id="${organizationId}" data-viewer-id="${personId}"
                data-workspace-id="${employee.workspaceId}"
                data-employee-instance-id="${employeeInstanceId}"></div>
              <script id="allrice-employee-directory" type="application/json">${JSON.stringify(readDirectory())}</script>
              <script src="/archive.js"></script>`,
          });
        });
        await page.goto(
          f.origin +
            '/chatflow/4.0?' +
            new URLSearchParams({ ...employee, threadId: current }),
        );
        const frame = page.frameLocator(
          colleagues.length ? 'iframe:visible' : 'iframe',
        );
        await frame
          .getByRole('textbox', { name: '消息' })
          .waitFor()
          .catch(async (error) => {
            throw new Error(
              JSON.stringify({
                browserErrors,
                body: await page.locator('body').innerText(),
                frames: page.frames().map((entry) => entry.url()),
              }),
              { cause: error },
            );
          });
        const switchEmployee = async (
          name: string,
          employeeInstanceId: string,
        ) => {
          await frame
            .getByRole('treeitem')
            .filter({ hasText: name })
            .first()
            .click();
          await page.waitForURL(
            (url) =>
              url.searchParams.get('employeeInstanceId') === employeeInstanceId,
          );
          await frame
            .locator(`#app[data-employee-instance-id="${employeeInstanceId}"]`)
            .waitFor();
          await frame.getByRole('textbox', { name: '消息' }).waitFor();
        };
        for (const colleague of colleagues)
          await switchEmployee(colleague.name, colleague.employeeInstanceId);
        if (directorySync) {
          const originalId = employee.employeeInstanceId;
          const reviewer = colleagues[0]!;
          const originalFrame = page
            .frames()
            .find(
              (entry) =>
                entry !== page.mainFrame() &&
                new URL(entry.url()).searchParams.get('employeeInstanceId') ===
                  originalId,
            )!;
          const originalApp = originalFrame.locator('#app');
          const originalScope = await originalApp.getAttribute('data-scope-id');
          const originalEditor = originalFrame.getByRole('textbox', {
            name: '消息',
          });
          const newEmployeeName = newEmployee.profile.name;
          await frame.getByRole('button', { name: '创建员工' }).click();
          const create = frame.getByRole('dialog', { name: '创建 AI 员工' });
          await create
            .getByRole('textbox', { name: '员工名字' })
            .fill(newEmployeeName);
          await create.locator('button[type=submit]').click();
          const originalEmployee = originalFrame.getByText(newEmployeeName, {
            exact: true,
          });
          await originalEmployee.waitFor({ state: 'attached' });
          const firstRow = originalFrame.locator(
            '[data-row-key="session:' + firstNewSession.id + '"]',
          );
          expect(await firstRow.count()).toBe(0);
          allowFirstRoot.resolve();
          // The admitted root is listable before the employee editor mounts.
          await firstRow.waitFor({ state: 'attached' });
          allowNewDocument.resolve();
          await frame
            .locator('#app[data-employee-instance-id="' + newEmployee.id + '"]')
            .waitFor();

          const rowSelector = '[data-row-key="session:' + newSession.id + '"]';
          const newRow = frame.locator(rowSelector);
          const originalRow = originalFrame.locator(rowSelector);
          const menu = async () => {
            await newRow.hover();
            await newRow.locator('button[aria-label]').last().click();
          };
          await frame.getByRole('button', { name: '夹具登记原生会话' }).click();
          await originalRow
            .getByText('待改名会话', { exact: true })
            .waitFor({ state: 'attached' });
          await menu();
          await frame.getByText('重命名', { exact: true }).click();
          const rename = frame.getByRole('dialog', { name: '重命名会话' });
          await rename
            .getByRole('textbox', { name: '会话名称' })
            .fill('新的会话标题');
          await rename.getByRole('button', { name: '保存' }).click();
          const newTitle = originalRow.getByText('新的会话标题', {
            exact: true,
          });
          await newTitle.waitFor({ state: 'attached' });
          await menu();
          await frame.getByText('归档会话', { exact: true }).click();
          await originalRow.waitFor({ state: 'detached' });
          await frame
            .getByRole('button', { name: '撤销', exact: true })
            .click();
          await newTitle.waitFor({ state: 'attached' });

          newSession = { ...newSession, title: '原生标题已提交' };
          directoryNotices.get(firstNewSession.id)!();
          await originalRow
            .getByText('原生标题已提交', { exact: true })
            .waitFor({ state: 'attached' });

          const readsBeforeSpoof = directoryRequests.length;
          await frame.locator('#app').evaluate(
            async (element, { scopeId, changed, refresh }) => {
              // B cannot impersonate A and a synthetic event cannot impersonate the shell.
              parent.postMessage({ type: changed, scopeId }, location.origin);
              window.dispatchEvent(
                new MessageEvent('message', {
                  data: {
                    type: refresh,
                    scopeId: (element as HTMLElement).dataset.scopeId,
                  },
                  source: parent,
                  origin: location.origin,
                }),
              );
              for (let i = 0; i < 2; i++)
                await new Promise(requestAnimationFrame);
            },
            {
              scopeId: originalScope,
              changed: pageDirectoryChanged,
              refresh: pageDirectoryRefresh,
            },
          );
          expect(directoryRequests).toHaveLength(readsBeforeSpoof);

          holdOriginalRead = true;
          await switchEmployee('文案助手', originalId);
          await originalReadStarted.promise;
          await originalEditor.fill('保留输入');
          expect(await originalApp.getAttribute('data-scope-id')).toBe(
            originalScope,
          );
          expect(await page.locator('iframe').count()).toBe(3);
          expect(documents).toEqual([...initialDocuments, firstNewSession.id]);
          expect(sockets).toEqual(documents);
          expect(closedThreads).toEqual([]);

          await switchEmployee(reviewer.name, reviewer.employeeInstanceId);
          holdReplacementRead = true;
          const freshRead = page.waitForRequest((request) => {
            const url = new URL(request.url());
            return (
              url.pathname === '/api/v1/workspace' &&
              url.searchParams.get('employeeInstanceId') === originalId
            );
          });
          await switchEmployee('文案助手', originalId);
          await freshRead;
          await originalReadCancelled.promise;
          await replacementReadStarted.promise;
          const originalReads = () =>
            directoryRequests.filter((id) => id === originalId).length;
          const readsBeforeBurst = originalReads();
          try {
            await page.evaluate(
              async ({ scopeId, type }) => {
                const target = Array.from(
                  document.querySelectorAll('iframe'),
                ).find(
                  (frame) =>
                    frame.contentDocument?.getElementById('app')?.dataset
                      .scopeId === scopeId,
                );
                if (!target?.contentWindow)
                  throw Error('Missing retained workbench');
                for (let index = 0; index < 6; index++)
                  target.contentWindow.postMessage(
                    { type, scopeId },
                    location.origin,
                  );
                for (let index = 0; index < 2; index++)
                  await new Promise(requestAnimationFrame);
              },
              { scopeId: originalScope, type: pageDirectoryRefresh },
            );
            expect(originalReads()).toBe(readsBeforeBurst);
          } finally {
            releaseReplacementRead.resolve();
          }
          await expect.poll(originalReads).toBe(readsBeforeBurst + 1);
          await switchEmployee(reviewer.name, reviewer.employeeInstanceId);
          await frame.getByRole('button', { name: '夹具归档新员工' }).click();
          await originalEmployee.waitFor({ state: 'detached' });
          allowEmployeeArchiveReceipt.resolve();
          releaseOriginalRead.resolve();
          await switchEmployee('文案助手', originalId);
          expect(await originalEditor.inputValue()).toBe('保留输入');
          expect(
            await originalEditor.evaluate(
              (node) => node === document.activeElement,
            ),
          ).toBe(true);
          expect(await originalEmployee.count()).toBe(0);
          expect(await originalRow.count()).toBe(0);
          expect(await originalApp.getAttribute('data-scope-id')).toBe(
            originalScope,
          );
          expect(documents).toEqual([...initialDocuments, firstNewSession.id]);
          expect(sockets).toEqual(documents);
          expect(closedThreads).toEqual([firstNewSession.id]);
          expect(browserErrors).toEqual([]);
          expect(
            await page
              .locator('html')
              .getAttribute('data-fixture-workbench-failed'),
          ).toBeNull();

          await switchEmployee(reviewer.name, reviewer.employeeInstanceId);
          const reviewerScope = await frame
            .locator('#app')
            .getAttribute('data-scope-id');
          await page.evaluate(
            ({ type, scopeId }) => {
              const sender = Array.from(
                document.querySelectorAll('iframe'),
              ).find(
                (frame) =>
                  frame.contentDocument?.getElementById('app')?.dataset
                    .scopeId === scopeId,
              )?.contentWindow;
              if (!scopeId || !sender)
                throw Error('Missing reviewer workbench for the legacy notice');
              // Simulate a shell that discards this one genuine notice,
              // regardless of which realm supplied the native send method.
              const dropLegacyNotice = (event: MessageEvent) => {
                if (
                  !event.isTrusted ||
                  event.source !== sender ||
                  event.origin !== location.origin ||
                  event.data?.type !== type ||
                  event.data.scopeId !== scopeId
                )
                  return;
                window.removeEventListener('message', dropLegacyNotice, true);
                event.stopImmediatePropagation();
                document.documentElement.dataset.fixtureLegacyNoticeDropped =
                  'yes';
              };
              window.addEventListener('message', dropLegacyNotice, true);
            },
            { type: pageDirectoryChanged, scopeId: reviewerScope },
          );
          await frame.getByRole('button', { name: '夹具恢复新员工' }).click();
          await page
            .locator('html[data-fixture-legacy-notice-dropped=yes]')
            .waitFor();
          await frame.getByText(newEmployeeName, { exact: true }).waitFor();
          await switchEmployee('文案助手', originalId);
          await originalEmployee.waitFor();

          currentLogin = randomUUID();
          await frame
            .getByRole('treeitem')
            .filter({ hasText: reviewer.name })
            .first()
            .click();
          await page.waitForURL(f.origin + '/chatflow/4.0');
          expect(await page.locator('iframe').count()).toBe(0);
          return;
        }
        if (colleagues.length) {
          await switchEmployee('文案助手', employee.employeeInstanceId);
          expect(await page.locator('iframe').count()).toBe(3);
          expect(documents).toEqual(initialDocuments);
          expect(closedThreads).toEqual([]);
        }
        if (replacement === 'existing')
          await page.evaluate((other) => {
            const beforeArchive = location.href;
            const previous = new URL(beforeArchive);
            previous.searchParams.set('threadId', other);
            history.replaceState(history.state, '', previous);
            history.pushState(history.state, '', beforeArchive);
          }, next);
        if (historyNew)
          await page.evaluate((operationId) => {
            const original = location.href;
            const previous = new URL(original);
            previous.searchParams.delete('threadId');
            previous.searchParams.set('new', operationId);
            history.replaceState(history.state, '', previous);
            history.pushState(history.state, '', original);
          }, next);
        if (receiptFirst)
          await page.evaluate(
            (scope) => {
              const archives = (window as ActiveSessionArchiveHost)
                .__ALLRICE_ARCHIVE_ACTIVE_SESSIONS__;
              const archive = scope && archives?.get(scope);
              if (!scope || !archives || !archive)
                throw Error('Missing active archive binding');
              history.pushState(history.state, '', location.href);
              archives.set(scope, (...args) =>
                archive(...args).finally(() => {
                  document.documentElement.dataset.fixtureArchiveSettled =
                    'yes';
                }),
              );
            },
            await frame.locator('#app').getAttribute('data-scope-id'),
          );
        const row = frame.locator(`[data-row-key="session:${current}"]`);
        await row.hover();
        await row.locator('button[aria-label]').last().click();
        const reply = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === archivePath &&
            response.request().method() === 'PATCH',
        );
        void reply.catch(() => {});
        await frame.getByText('归档会话', { exact: true }).click();
        await patchStarted.promise;
        if (replacement === 'rejected') {
          await frame.locator('#app').evaluate(
            (element, { selection, queued, navigate, type }) => {
              const scopeId = (element as HTMLElement).dataset.scopeId;
              parent.postMessage(
                { type: navigate, scopeId, selection: queued },
                location.origin,
              );
              parent.postMessage(
                { type, scopeId, resourceScopeId: scopeId, selection },
                location.origin,
              );
            },
            {
              selection: { ...employee, threadId: next },
              queued: { ...employee, threadId: randomUUID() },
              navigate: pageNavigate,
              type: pageNativeThreadSelected,
            },
          );
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === next,
          );
          allowPatchReply.resolve();
          expect((await reply).status()).toBe(409);
          await frame.getByRole('alert').getByText('归档状态已变化').waitFor();
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(next);
          expect(documents).toEqual(initialDocuments);
          expect(employeeEntryRequests).toEqual([]);
          return;
        }
        if (replacement === 'unconfirmed') {
          expect((await reply).status()).toBe(503);
          await frame.getByRole('alert').getByText('未取得归档回执').waitFor();
          await (
            await withdrawal.promise
          )();
          await frame
            .locator('body[data-remote-closed=yes]')
            .waitFor({ state: 'attached' });
          await frame
            .locator('#app')
            .evaluate(() => Reflect.get(window, 'finishFixtureClose')());
          await identityRechecked.promise;
          await page.waitForFunction(() =>
            Array.from(document.querySelectorAll('button')).some(
              (button) => button.textContent === '重试' && !button.disabled,
            ),
          );
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(
            current,
          );
          expect(documents).toEqual(initialDocuments);
          expect(employeeEntryRequests).toEqual([]);
          return;
        }
        if (!receiptFirst) {
          await frame
            .locator('body[data-authority-revoked=yes]')
            .waitFor({ state: 'attached' });
          if (replacement !== 'new')
            await frame
              .locator('body[data-remote-closed=yes]')
              .waitFor({ state: 'attached' });
        }
        expect(
          await page
            .locator('html')
            .getAttribute('data-fixture-workbench-failed'),
        ).toBeNull();
        expect(documents).toEqual(initialDocuments);
        if (historyNew) {
          await page.goBack();
          await page.waitForURL((url) => url.searchParams.get('new') === next);
        }
        allowPatchReply.resolve();
        expect((await reply).status()).toBe(200);
        await identityRechecked.promise;
        expect(patchFailures).toEqual([]);
        expect(documents).toEqual(initialDocuments);
        expect(employeeEntryRequests).toEqual([]);
        if (receiptFirst) {
          await page
            .locator('html[data-fixture-archive-settled=yes]')
            .waitFor({ state: 'attached' });
          await (
            await withdrawal.promise
          )();
        }
        if (replacement === 'existing') {
          await replacementPrewarm.promise;
          await page.goBack();
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === next,
          );
          await page.goForward();
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === current,
          );
          expect(documents).toEqual(initialDocuments);
        }
        localCloseReleased = true;
        await frame
          .locator('#app')
          .evaluate(() => Reflect.get(window, 'finishFixtureClose')());
        if (receiptFirst) {
          await finalLoginRequested.promise;
          expect(documents).toEqual(initialDocuments);
          expect(employeeEntryRequests).toEqual([]);
          allowFinalLogin.resolve();
        }
        if (replacement === 'new') {
          // Let the shell receive the local close first. It still cannot
          // ask for a replacement until the carrier's close is confirmed.
          await page
            .locator('html[data-fixture-local-closed=yes]')
            .waitFor({ state: 'attached' });
          expect(documents).toEqual(initialDocuments);
          expect(employeeEntryRequests).toEqual([]);
          await (
            await finishRemoteClose.promise
          )();
        }
        if (replacement === 'signed-out') {
          await page.waitForURL(f.origin + '/chatflow/4.0');
          expect(documents).toEqual(initialDocuments);
          expect(employeeEntryRequests).toEqual([]);
          expect(patchFailures).toEqual([]);
          return;
        }
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === next,
        );
        await frame.locator(`#app[data-thread-id="${next}"]`).waitFor();
        await frame.getByRole('textbox', { name: '消息' }).waitFor();
        expect(await row.count()).toBe(0);
        await frame.getByRole('button', { name: '查看归档' }).click();
        await frame.getByRole('tab', { name: '对话', exact: true }).click();
        await frame
          .getByRole('dialog', { name: '已归档' })
          .locator(`[data-row-key="session:${current}"]`)
          .waitFor();
        expect(
          await page
            .locator('html')
            .getAttribute('data-fixture-workbench-failed'),
        ).toBeNull();
        expect(documents).toEqual([...initialDocuments, next]);
        expect(employeeEntryRequests).toEqual(
          replacement === 'existing'
            ? []
            : [
                {
                  selection: employee,
                  ...(historyNew && { operationId: next }),
                },
              ],
        );
        expect(patchFailures).toEqual([]);
        expect(closedThreads).toEqual([current]);
        expect(await page.locator('iframe').count()).toBe(3);
        await frame.getByRole('button', { name: '关闭归档' }).click();
        const waitForStaleSelection = () =>
          page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname === '/api/v1/d-entry/identity' &&
              url.searchParams.get('access') === 'execute' &&
              url.searchParams.get('threadId') === current
            );
          });
        if (receiptFirst) {
          const [check] = await Promise.all([
            waitForStaleSelection(),
            page.goBack(),
          ]);
          expect(check.status()).toBe(404);
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === next,
          );
          await frame.locator(`#app[data-thread-id="${next}"]`).waitFor();
        }
        for (const colleague of colleagues)
          await switchEmployee(colleague.name, colleague.employeeInstanceId);
        if (receiptFirst) {
          const colleague = colleagues[0]!;
          await switchEmployee(colleague.name, colleague.employeeInstanceId);
          const [check] = await Promise.all([
            waitForStaleSelection(),
            row.press('Enter'),
          ]);
          expect(check.status()).toBe(404);
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(
            colleague.threadId,
          );
          await frame
            .locator(`#app[data-thread-id="${colleague.threadId}"]`)
            .waitFor();
        }
        await switchEmployee('文案助手', employee.employeeInstanceId);
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(next);
        expect(documents).toEqual([...initialDocuments, next]);
        expect(closedThreads).toEqual([current]);
        // Let the new fixture document join if it is later retired.
        await frame
          .locator('#app')
          .evaluate(() => Reflect.get(window, 'finishFixtureClose')());
      } finally {
        allowFirstRoot.resolve();
        allowNewDocument.resolve();
        allowEmployeeArchiveReceipt.resolve();
        releaseOriginalRead.resolve();
        allowPatchReply.resolve();
        allowFinalLogin.resolve();
        await context.close();
      }
    },
  );
});
