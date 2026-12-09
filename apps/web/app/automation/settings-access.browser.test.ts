import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AutomationSchema,
  cloudProjectCapabilityId,
  defaultUserPreferences,
} from '@allrice/contracts';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';

const id = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const organizationId = id(1);
const workspaceId = id(2);
const timestamp = '2026-11-01T00:00:00Z';
const login = (viewer: number, session: number) => ({
  organizationId,
  sessionId: id(session),
  actor: { type: 'user', id: id(viewer) },
});
const gate = () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
};
const rule = (value: number, name: string, ownerId = id(3)) =>
  AutomationSchema.parse({
    id: id(value),
    organizationId,
    workspaceId,
    ownerId,
    name,
    description: '',
    prompt: '读取合成夹具中的表格',
    triggerType: 'folder',
    schedule: null,
    folder: {
      contractVersion: 1,
      deviceId: id(10),
      folderGrantId: id(11),
      folderGrantVersion: 1,
      relativePath: '.',
      extensions: ['csv'],
      ignorePaths: ['成果'],
    },
    revision: 1,
    status: 'enabled',
    conversationMode: 'new_each_run',
    employeeAssignmentId: id(12),
    lastSessionId: null,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
const history = (path: string) => ({
  observation: null,
  events: [
    {
      id: id(80),
      path,
      state: 'completed',
      errorMessage: null,
      observedAt: timestamp,
      sessionId: null,
      runId: null,
      runStatus: 'succeeded',
    },
  ],
});

describe.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'folder rules and personal preferences authorization lifetime',
  () => {
    let browser: Browser, server: Server, origin: string;
    beforeAll(async () => {
      const require = createRequire(import.meta.url);
      const { build } = createRequire(require.resolve('tsx'))('esbuild');
      const assets = await build({
        stdin: {
          contents: `import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {FolderRules} from './app/automation/folder-rules';
import {usePersonalPreferences} from './app/chatflow/use-personal-preferences';
import {WorkAutomationSettings} from './app/chatflow/work-automation-settings';
import {CloudProjectDevelopmentSetting} from './app/chatflow/cloud-project-development-setting';
import {ConnectedApps} from './app/workspace/mcp/connected-apps';
const headers = {'x-allrice-organization-id': '${organizationId}', 'x-allrice-workspace-id':'${workspaceId}'};
const workspace = { organizationId: '${organizationId}', workspaceId: '${workspaceId}', viewerId: '${id(3)}', loginSessionId: '${id(4)}', preferences: {fontSize: 21} };
function Preferences() {
  const [bootstrap, setBootstrap] = useState(workspace);
  const prefs = usePersonalPreferences(bootstrap, headers);
  return <><output aria-label="字号">{prefs.value.fontSize}</output><button onClick={prefs.reload}>读取偏好</button><button onClick={()=>prefs.setPreferences({fontSize: 20})}>保存偏好</button><button onClick={()=>setBootstrap({...workspace, preferences: {fontSize: 24}})}>收到工作区快照</button>{prefs.error && <p role="alert">{prefs.error}</p>}</>;
}
function Settings() {
  const first = location.search.includes('first=work') ? 'work' : 'apps';
  const [panel, setPanel] = useState(first);
  const [visited, setVisited] = useState(location.search.includes('noPrefs=1') ? [first] : [first, 'prefs']);
  function open(next) {
    setVisited(prev => prev.includes(next) ? prev : [...prev, next]);
    setPanel(next);
  }
  return <><button onClick={()=>open('apps')}>打开应用</button><button onClick={()=>open('work')}>打开工作方式</button><button onClick={()=>open('prefs')}>打开偏好</button><div hidden={panel !== 'apps'}>{visited.includes('apps') && <ConnectedApps workspaceId="${workspaceId}"/>}</div><div hidden={panel !== 'work'}>{visited.includes('work') && <WorkAutomationSettings workspaceId="${workspaceId}" capabilities={<CloudProjectDevelopmentSetting viewerId="${id(3)}"/>}/>}</div><div hidden={panel !== 'prefs'}>{visited.includes('prefs') && <Preferences/>}</div></>;
}
createRoot(document.getElementById('root')).render(location.pathname === '/prefs' ? <Preferences/> : location.pathname === '/settings' ? <Settings/> : <FolderRules workspaceId="${workspaceId}"/>);`,
          resolveDir: resolve('apps/web'),
          loader: 'tsx',
        },
        bundle: true,
        write: false,
        outdir: '/unused-settings-access',
        format: 'iife',
        platform: 'browser',
        jsx: 'automatic',
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
        define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
      });
      server = createServer((request, response) => {
        const path = new URL(request.url!, 'http://localhost').pathname;
        const suffix =
          path === '/app.js' ? '.js' : path === '/app.css' ? '.css' : '';
        response.setHeader(
          'content-type',
          suffix === '.js'
            ? 'application/javascript'
            : suffix === '.css'
              ? 'text/css'
              : 'text/html',
        );
        response.end(
          suffix
            ? assets.outputFiles.find((file: { path: string }) =>
                file.path.endsWith(suffix),
              ).contents
            : '<meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('listener');
      origin = `http://127.0.0.1:${address.port}`;
      const { chromium } = createRequire(resolve('apps/worker/package.json'))(
        'playwright-core',
      );
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 60_000);
    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
    });

    it('clears authorized folder rules and history on denial and drops late replies across a login switch', async () => {
      const page = await browser.newPage();
      const previous = rule(21, '第一位的规则');
      const another = rule(22, '第二条旧规则');
      const replacement = rule(23, '新登录的规则', id(5));
      let currentLogin = login(3, 4);
      let items = [previous, another];
      let denyOptions = false;
      const historyStarted = gate(),
        releaseHistory = gate();
      const listStarted = gate(),
        releaseList = gate();
      await page.route('**/api/v1/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/v1/auth/session')
          return route.fulfill({ json: { context: currentLogin } });
        expect(route.request().headers()['x-allrice-expected-session-id']).toBe(
          currentLogin.sessionId,
        );
        if (path.endsWith('folder-options')) {
          if (denyOptions) {
            await listStarted.pending;
            return route.fulfill({ status: 403, json: {} });
          }
          return route.fulfill({
            json: { workspaceId, editable: true, employees: [], devices: [] },
          });
        }
        if (path.endsWith('folder-events')) {
          if (path.includes(another.id)) {
            historyStarted.release();
            await releaseHistory.pending;
            return route
              .fulfill({ json: history('迟到的旧文件.csv') })
              .catch(() => {});
          }
          if (path.includes(replacement.id))
            return route.fulfill({ status: 404, json: {} });
          return route.fulfill({ json: history('以前可见.csv') });
        }
        const list = items;
        if (denyOptions) {
          listStarted.release();
          await releaseList.pending;
        }
        return route.fulfill({ json: { automations: list } }).catch(() => {});
      });
      try {
        await page.goto(origin);
        await page
          .getByRole('region', { name: '文件夹规则 第一位的规则' })
          .getByRole('button', { name: '最近处理' })
          .click();
        await page.getByText('以前可见.csv').waitFor();
        await page
          .getByRole('region', { name: '文件夹规则 第二条旧规则' })
          .getByRole('button', { name: '最近处理' })
          .click();
        await historyStarted.pending;
        denyOptions = true;
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await page.getByRole('alert').waitFor();
        expect(await page.getByText('以前可见.csv').count()).toBe(0);
        expect(
          await page.getByRole('region', { name: /文件夹规则/ }).count(),
        ).toBe(0);
        releaseHistory.release();
        releaseList.release();
        denyOptions = false;
        items = [replacement];
        currentLogin = login(5, 6);
        await page.evaluate(() =>
          document.dispatchEvent(new Event('visibilitychange')),
        );
        const next = page.getByRole('region', {
          name: '文件夹规则 新登录的规则',
        });
        await next.waitFor();
        expect(await page.getByText('迟到的旧文件.csv').count()).toBe(0);
        expect(await page.getByText(previous.prompt).count()).toBe(1);
        await next.getByRole('button', { name: '最近处理' }).click();
        await page.getByRole('alert').waitFor();
        expect(await next.count()).toBe(0);
      } finally {
        releaseHistory.release();
        releaseList.release();
        await page.close();
      }
    }, 20_000);

    it('loads a background folder tab only after checking the foreground login', async () => {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'hidden',
        });
      });
      let currentLogin = login(3, 4);
      const sessions: string[] = [];
      await page.route('**/api/v1/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('auth/session')) {
          sessions.push(currentLogin.sessionId);
          return route.fulfill({ json: { context: currentLogin } });
        }
        if (path.endsWith('folder-options'))
          return route.fulfill({
            json: { workspaceId, editable: true, employees: [], devices: [] },
          });
        return route.fulfill({
          json: {
            automations: [rule(25, '前台打开的规则', currentLogin.actor.id)],
          },
        });
      });
      try {
        await page.goto(origin);
        await page.getByRole('status').waitFor();
        currentLogin = login(5, 6);
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page
          .getByRole('region', { name: '文件夹规则 前台打开的规则' })
          .waitFor();
        expect(sessions).toEqual([id(6)]);
      } finally {
        await page.close();
      }
    });

    it('requires fresh login proof before showing a later preferences bootstrap', async () => {
      const page = await browser.newPage();
      const started = gate();
      const allowProof = gate();
      let currentLogin = login(3, 4);
      await page.route('**/api/v1/me/preferences', (route) =>
        route.fulfill({
          json: {
            viewerId: id(3),
            preferences: { ...defaultUserPreferences, fontSize: 19 },
          },
        }),
      );
      await page.route('**/api/v1/auth/session', async (route) => {
        const context = currentLogin;
        if (context.sessionId === id(6)) {
          started.release();
          await allowProof.pending;
        }
        return route.fulfill({ json: { context } }).catch(() => {});
      });
      try {
        await page.goto(origin + '/prefs');
        const size = page.getByLabel('字号');
        await expect.poll(() => size.textContent()).toBe('21');
        await page.getByRole('button', { name: '读取偏好' }).click();
        await expect.poll(() => size.textContent()).toBe('19');
        currentLogin = login(5, 6);
        await page.getByRole('button', { name: '收到工作区快照' }).click();
        await started.pending;
        expect(await size.textContent()).toBe(
          String(defaultUserPreferences.fontSize),
        );
        allowProof.release();
        await page.getByRole('alert').waitFor();
        expect(await size.textContent()).toBe(
          String(defaultUserPreferences.fontSize),
        );
      } finally {
        allowProof.release();
        await page.close();
      }
    }, 15_000);

    it.each([
      'preferences',
      401,
      403,
      'different login',
      'overlapping logins',
      'new proof first',
      'MCP 403',
      'work PATCH 403',
      'MCP second page failure',
      'read-only work membership',
      'MCP POST 403',
      'late viewer proof',
    ] as const)(
      'clears retained settings when another panel reports %s',
      async (check) => {
        const page = await browser.newPage();
        let current = login(3, 4);
        let deniedSessionStatus: number | undefined;
        let preferencesDenied = false;
        let connectionsDenied = false;
        let workDenied = false;
        let workReadOnly = false;
        let creationDenied = false;
        const overlap =
          check === 'overlapping logins' || check === 'new proof first';
        const oldListStarted = gate(),
          oldListReady = gate(),
          nextLoginStarted = gate(),
          nextLoginReady = gate(),
          roleProofStarted = gate(),
          roleProofReady = gate();
        // Keep the original document inspectable after the real 401 redirect.
        await page.route('**/login?**', (route) =>
          route.fulfill({ status: 204 }),
        );
        await page.route('**/api/v1/**', async (route) => {
          const identity = current;
          const url = new URL(route.request().url());
          switch (url.pathname) {
            case '/api/v1/auth/session':
              if (overlap && identity.sessionId === id(6)) {
                nextLoginStarted.release();
                await nextLoginReady.pending;
              }
              if (check === 'late viewer proof' && workReadOnly) {
                roleProofStarted.release();
                await roleProofReady.pending;
              }
              return deniedSessionStatus
                ? route.fulfill({ status: deniedSessionStatus, json: {} })
                : route.fulfill({
                    json: {
                      context: {
                        ...identity,
                        workspaceId,
                        ...(workReadOnly && {
                          memberships: [
                            {
                              id: id(65),
                              userId: identity.actor.id,
                              organizationId,
                              workspaceId,
                              active: true,
                              role: 'viewer',
                            },
                          ],
                        }),
                      },
                    },
                  });
            case '/api/v1/connections':
              if (
                connectionsDenied ||
                (creationDenied && route.request().method() === 'POST')
              )
                return route.fulfill({ status: 403, json: {} });
              if (overlap) {
                oldListStarted.release();
                await oldListReady.pending;
              }
              if (url.searchParams.has('afterId'))
                return route.fulfill({ status: 503, json: {} });
              return route.fulfill({
                json: {
                  scope: {
                    workspaceId,
                    organizationId,
                    sessionId: identity.sessionId,
                    viewerId: identity.actor.id,
                  },
                  connections: [
                    {
                      id: id(42),
                      definitionId: id(42),
                      workspaceId,
                      name: '旧登录应用',
                      endpoint: 'https://mcp.example.test/mcp',
                      enabled: true,
                      revision: 1,
                      credentialConfigured: false,
                      credentialReference: 'synthetic',
                      managed: true,
                      shared: false,
                      discoveryState: 'ready',
                      discoveryCode: null,
                      checkedAt: null,
                      tools: [],
                    },
                  ],
                  ...(check === 'MCP second page failure' && {
                    nextCursor: id(42),
                  }),
                },
              });
            case '/api/v1/me/work-automation':
              if (workDenied && route.request().method() === 'PATCH')
                return route.fulfill({ status: 403, json: {} });
              return route.fulfill({
                json: {
                  workspaceId,
                  revision: 1,
                  settings: { cloud: true, computer: false },
                  editable: !workReadOnly,
                },
              });
            case '/api/v1/me/preferences':
              return preferencesDenied
                ? route.fulfill({
                    status: 401,
                    json: { error: { message: '登录已变化' } },
                  })
                : route.fulfill({
                    json: {
                      viewerId: current.actor.id,
                      preferences: {
                        ...defaultUserPreferences,
                        ...(check === 'late viewer proof' && { fontSize: 18 }),
                        capabilities: {
                          ...defaultUserPreferences.capabilities,
                          [cloudProjectCapabilityId]: {
                            configVersion: 1,
                            enabled: true,
                          },
                        },
                      },
                    },
                  });
            default:
              return route.fulfill({ status: 404, json: {} });
          }
        });
        try {
          const query =
            check === 'MCP 403' || check === 'MCP second page failure'
              ? '?first=work'
              : overlap
                ? '?noPrefs=1'
                : '';
          await page.goto(origin + '/settings' + query);
          const oldConnection = page.getByRole('heading', {
            name: '旧登录应用',
          });
          const oldSwitch = page.getByRole('switch', { name: '云端自动工作' });
          const cloudDevelopment = page.getByRole('switch', {
            name: '云端项目开发',
            checked: true,
          });
          if (check === 'late viewer proof') {
            await oldConnection.waitFor();
            await page.getByRole('button', { name: '打开偏好' }).click();
            const font = page.getByLabel('字号');
            await expect.poll(() => font.textContent()).toBe('21');
            workReadOnly = true;
            await page.getByRole('button', { name: '收到工作区快照' }).click();
            await roleProofStarted.pending;
            await page.getByRole('button', { name: '读取偏好' }).click();
            await expect.poll(() => font.textContent()).toBe('18');
            roleProofReady.release();
            await page.getByRole('button', { name: '打开应用' }).click();
            await oldConnection.waitFor({ state: 'detached' });
            return;
          } else if (overlap) {
            await oldListStarted.pending;
            current = login(5, 6);
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await nextLoginStarted.pending;
            if (check === 'overlapping logins') {
              oldListReady.release();
              await page
                .getByText('旧登录应用', { exact: true })
                .waitFor({ state: 'attached' });
              nextLoginReady.release();
              await oldSwitch.waitFor();
            } else {
              nextLoginReady.release();
              await oldSwitch.waitFor();
              oldListReady.release();
              await page.getByRole('button', { name: '打开应用' }).click();
              await page.getByRole('alert').waitFor();
            }
          } else if (check === 'MCP 403') {
            await oldSwitch.waitFor();
            await cloudDevelopment.waitFor();
            connectionsDenied = true;
            await page.getByRole('button', { name: '打开应用' }).click();
          } else if (check === 'MCP second page failure') {
            await oldSwitch.waitFor();
            await cloudDevelopment.waitFor();
            current = login(5, 6);
            await page.getByRole('button', { name: '打开应用' }).click();
          } else if (check === 'work PATCH 403') {
            await oldConnection.waitFor();
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await oldSwitch.waitFor();
            workDenied = true;
            await oldSwitch.click();
          } else if (check === 'read-only work membership') {
            await oldConnection.waitFor();
            workReadOnly = true;
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await oldSwitch.waitFor();
            expect(await oldSwitch.isEnabled()).toBe(false);
          } else if (check === 'MCP POST 403') {
            await oldConnection.waitFor();
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await oldSwitch.waitFor();
            creationDenied = true;
            await page.getByRole('button', { name: '打开应用' }).click();
            await page.getByRole('button', { name: '连接 Linear' }).click();
          } else if (check === 'preferences') {
            await oldConnection.waitFor();
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await oldSwitch.waitFor();
            await cloudDevelopment.waitFor();
            current = login(5, 6);
            preferencesDenied = true;
            await page.getByRole('button', { name: '打开偏好' }).click();
            const signIn = page.waitForResponse(
              (response) => new URL(response.url()).pathname === '/login',
            );
            await page.getByRole('button', { name: '读取偏好' }).click();
            expect((await signIn).status()).toBe(204);
          } else if (check === 'different login') {
            await oldConnection.waitFor();
            current = login(5, 6);
            await page.getByRole('button', { name: '打开工作方式' }).click();
            await oldSwitch.waitFor();
          } else {
            await oldConnection.waitFor();
            deniedSessionStatus = check;
            await page.getByRole('button', { name: '打开工作方式' }).click();
          }
          const switched = check === 'different login' || overlap;
          if (!switched && !workReadOnly)
            await page.getByRole('alert').waitFor();
          await page.getByRole('button', { name: '打开应用' }).click();
          expect(await oldConnection.count()).toBe(0);
          await page.getByRole('button', { name: '打开工作方式' }).click();
          if (switched || workReadOnly) await oldSwitch.waitFor();
          else expect(await oldSwitch.count()).toBe(0);
          if (!workReadOnly) expect(await cloudDevelopment.count()).toBe(0);
        } finally {
          oldListReady.release();
          nextLoginReady.release();
          roleProofReady.release();
          await page.close();
        }
      },
      15_000,
    );

    it('keeps one submitted folder creation while the same login leaves and returns', async () => {
      const page = await browser.newPage();
      const started = gate();
      const acknowledge = gate();
      const item = rule(35, '新规则收到回执');
      let creates = 0;
      await page.route('**/api/v1/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path.endsWith('auth/session'))
          return route.fulfill({ json: { context: login(3, 4) } });
        if (path.endsWith('folder-options'))
          return route.fulfill({
            json: {
              workspaceId,
              editable: true,
              employees: [{ id: id(12), name: '员工' }],
              devices: [
                {
                  id: id(10),
                  name: '电脑',
                  ready: true,
                  grants: [{ id: id(11), label: '文件夹', version: 1 }],
                },
              ],
            },
          });
        if (request.method() === 'POST') {
          creates++;
          started.release();
          await acknowledge.pending;
          return route.fulfill({ status: 201, json: { automation: item } });
        }
        return route.fulfill({ json: { automations: creates ? [item] : [] } });
      });
      async function setVisibility(value: 'hidden' | 'visible') {
        await page.evaluate((value) => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value,
          });
          document.dispatchEvent(new Event('visibilitychange'));
        }, value);
      }
      try {
        await page.goto(origin);
        await page.getByRole('button', { name: '添加文件夹规则' }).click();
        const dialog = page.getByRole('dialog', { name: '添加文件夹规则' });
        await dialog.getByLabel('规则名称').fill(item.name);
        await dialog.getByLabel('处理要求').fill(item.prompt);
        await dialog.getByRole('button', { name: '保存规则' }).click();
        await started.pending;
        await setVisibility('hidden');
        await dialog.waitFor({ state: 'hidden' });
        await setVisibility('visible');
        acknowledge.release();
        await page
          .getByRole('region', { name: '文件夹规则 新规则收到回执' })
          .waitFor();
        expect(await dialog.count()).toBe(0);
        expect(creates).toBe(1);
      } finally {
        acknowledge.release();
        await page.close();
      }
    }, 15_000);

    it.each([403, 404])(
      'drops the saved and bootstrap personal preferences on %s and rebinds a new login',
      async (denial) => {
        const page = await browser.newPage();
        let currentLogin = login(3, 4);
        let readFont = 18;
        await page.route('**/api/v1/**', async (route) => {
          const request = route.request();
          if (new URL(request.url()).pathname === '/api/v1/auth/session')
            return route.fulfill({ json: { context: currentLogin } });
          expect(request.headers()['x-allrice-expected-session-id']).toBe(
            currentLogin.sessionId,
          );
          if (request.method() === 'PATCH')
            return route.fulfill({
              status: denial,
              json: { error: { message: '偏好不可用' } },
            });
          return route.fulfill({
            json: {
              viewerId: currentLogin.actor.id,
              preferences: { ...defaultUserPreferences, fontSize: readFont },
            },
          });
        });
        try {
          await page.goto(origin + '/prefs');
          const size = page.getByLabel('字号');
          await expect.poll(() => size.textContent()).toBe('21');
          currentLogin = login(3, 8);
          await page.evaluate(() =>
            document.dispatchEvent(new Event('visibilitychange')),
          );
          await page.getByRole('alert').waitFor();
          expect(await size.textContent()).toBe(
            String(defaultUserPreferences.fontSize),
          );
          await page.getByRole('button', { name: '读取偏好' }).click();
          await expect.poll(() => size.textContent()).toBe('18');
          await page.getByRole('button', { name: '保存偏好' }).click();
          await page.getByRole('alert').waitFor();
          expect(await size.textContent()).toBe(
            String(defaultUserPreferences.fontSize),
          );
          currentLogin = login(3, 7);
          readFont = 17;
          await page.getByRole('button', { name: '读取偏好' }).click();
          await expect.poll(() => size.textContent()).toBe('17');
          currentLogin = login(5, 6);
          await page.evaluate(() =>
            document.dispatchEvent(new Event('visibilitychange')),
          );
          await page.getByText('登录已变化，请重新读取个人偏好。').waitFor();
          expect(await size.textContent()).toBe(
            String(defaultUserPreferences.fontSize),
          );
        } finally {
          await page.close();
        }
      },
    );
  },
);
